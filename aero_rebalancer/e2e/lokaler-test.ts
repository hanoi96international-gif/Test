// End-to-end test of the bot against the real Aero CL contracts on a local anvil chain (no real money).
// Preparation: e2e/vorbereiten.sh, then: npm run e2e
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Contract, JsonRpcProvider, MaxUint256, Wallet, getAddress, parseUnits, type Signer } from 'ethers';
import { Chain } from '../src/chain.ts';
import { readConfig } from '../src/config.ts';
import { fileDocument } from '../src/files.ts';
import { symmetricPercent } from '../src/math.ts';
import type { Notifier } from '../src/notify.ts';
import { Rebalancer } from '../src/rebalancer.ts';
import { type BotState, StateStore } from '../src/state.ts';
import { KEYS, TestWallet, createPool, deployAero } from './deploy.ts';

const BOT = fileURLToPath(new URL('..', import.meta.url));
const ANVIL = process.env.ANVIL ?? 'anvil';
const PORT = Number(process.env.E2E_PORT ?? 8546);
const RPC = `http://127.0.0.1:${PORT}`;
const WORK = mkdtempSync(join(tmpdir(), 'aero-e2e-'));
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// ------------------------------------------------------------------ chain with the real contracts
const anvil = spawn(ANVIL, ['--chain-id', '8453', '--disable-code-size-limit', '--port', String(PORT), '--silent'], {
  stdio: 'ignore',
});
anvil.on('error', (error) => {
  console.error(`anvil konnte nicht gestartet werden (${error.message}). Ist Foundry installiert?`);
  process.exit(1);
});
process.on('exit', () => anvil.kill());
for (let i = 0; ; i++) {
  try {
    await new JsonRpcProvider(RPC, 8453, { staticNetwork: true }).getBlockNumber();
    break;
  } catch {
    if (i > 100) throw new Error('anvil startet nicht');
    await sleep(100);
  }
}

const d = await deployAero(RPC);
const provider = d.provider;
const { pool, gauge, token0, token1 } = await createPool(d, d.weth, d.usdc, 100, 3000);
const npmAddress = await d.npm.getAddress();
const routerAddress = await d.router.getAddress();
const quoterAddress = await d.quoter.getAddress();
const poolAddress = await pool.getAddress();
const gaugeAddress = await gauge.getAddress();
const isWethToken0 = (await token0.symbol()) === 'WETH';
const dec1 = Number(await token1.decimals());
// a longer minimum stake time than the default 5 blocks, to see the bot wait for it
await (await d.gaugeFactory.setMinStakeBlocks(gaugeAddress, 30)).wait();

// the bot under test signs with its own Wallet; these are for the test's own transactions
const lp = new TestWallet(KEYS[1]!, provider);
const botA = new TestWallet(KEYS[2]!, provider);
const trader = new TestWallet(KEYS[3]!, provider);
const botB = new TestWallet(KEYS[4]!, provider);
const weth = (value: string) => parseUnits(value, 18);
const usdc = (value: string) => parseUnits(value, 6);
/** Token amounts in pool order (amount0, amount1). */
const amounts = (wethAmount: string, usdcAmount: string): [bigint, bigint] =>
  isWethToken0 ? [weth(wethAmount), usdc(usdcAmount)] : [usdc(usdcAmount), weth(wethAmount)];

for (const wallet of [lp, botA, trader, botB]) {
  const big = wallet === lp || wallet === trader;
  await (await d.weth.mint(wallet.address, weth(big ? '100000' : '10'))).wait();
  await (await d.usdc.mint(wallet.address, usdc(big ? '300000000' : '50000'))).wait();
}

// ------------------------------------------------------------------ helpers
async function tick(): Promise<number> {
  return Number((await pool.slot0()).tick);
}

async function approveMax(token: Contract, signer: Signer, spender: string): Promise<void> {
  await (await (token.connect(signer) as Contract).approve(spender, MaxUint256)).wait();
}

async function mintPosition(signer: Wallet, tickLower: number, tickUpper: number, [amount0, amount1]: [bigint, bigint]) {
  await approveMax(token0, signer, npmAddress);
  await approveMax(token1, signer, npmAddress);
  const receipt = await (
    await (d.npm.connect(signer) as Contract).mint({
      token0: await token0.getAddress(),
      token1: await token1.getAddress(),
      tickSpacing: 100,
      tickLower,
      tickUpper,
      amount0Desired: amount0,
      amount1Desired: amount1,
      amount0Min: 0n,
      amount1Min: 0n,
      recipient: signer.address,
      deadline: 2n ** 40n,
      sqrtPriceX96: 0n,
    })
  ).wait();
  for (const log of receipt.logs) {
    if (log.address === npmAddress && log.topics[0] === TRANSFER && log.topics.length === 4 && BigInt(log.topics[1]) === 0n) {
      return BigInt(log.topics[3]);
    }
  }
  throw new Error('keine Positions-ID');
}

function sqrtAtTick(t: number): bigint {
  return BigInt(Math.floor(Math.sqrt(1.0001 ** t) * 2 ** 48)) * 2n ** 48n;
}

/** Moves the pool price to `target` with one big trade (the price limit stops it there). */
async function moveTo(target: number): Promise<void> {
  const current = await tick();
  const zeroForOne = target < current;
  const [tokenIn, tokenOut] = zeroForOne ? [token0, token1] : [token1, token0];
  await approveMax(tokenIn, trader, routerAddress);
  const params = {
    tokenIn: await tokenIn.getAddress(),
    tokenOut: await tokenOut.getAddress(),
    tickSpacing: 100,
    recipient: trader.address,
    deadline: 2n ** 40n,
    amountIn: (await tokenIn.symbol()) === 'WETH' ? weth('50000') : usdc('150000000'),
    amountOutMinimum: 0n,
    sqrtPriceLimitX96: sqrtAtTick(target),
  };
  await (await (d.router.connect(trader) as Contract).exactInputSingle(params)).wait();
  console.log(`Preis bewegt: Tick ${current} -> ${await tick()}`);
}

async function mine(blocks: number, seconds = 0): Promise<void> {
  if (seconds) await provider.send('evm_increaseTime', [seconds]);
  await provider.send('anvil_mine', [`0x${blocks.toString(16)}`]);
}

async function balances(address: string): Promise<[bigint, bigint]> {
  return [await token0.balanceOf(address), await token1.balanceOf(address)];
}

async function positionOf(id: bigint) {
  const p = await d.npm.positions(id);
  return { tickLower: Number(p.tickLower), tickUpper: Number(p.tickUpper), liquidity: p.liquidity as bigint };
}

/** Value of a position plus extra tokens, in token1 units at the current price (floats). */
async function value(id: bigint | undefined, extra0: bigint, extra1: bigint): Promise<number> {
  const sp = Number((await pool.slot0()).sqrtPriceX96) / 2 ** 96;
  let amount0 = Number(extra0);
  let amount1 = Number(extra1);
  if (id !== undefined) {
    const p = await positionOf(id);
    const sa = Math.sqrt(1.0001 ** p.tickLower);
    const sb = Math.sqrt(1.0001 ** p.tickUpper);
    const s = Math.min(Math.max(sp, sa), sb);
    amount0 += (Number(p.liquidity) * (sb - s)) / (s * sb);
    amount1 += Number(p.liquidity) * (s - sa);
  }
  return amount0 * sp * sp + amount1;
}

function readState(file: string): BotState {
  return JSON.parse(readFileSync(file, 'utf8')) as BotState;
}

/** As if the first "nonce used, transaction unknown" had been seen two minutes ago (the bot waits a minute). */
function backdateDropped(file: string): void {
  const state = readState(file);
  const pending = state.rebalance!.pendingTx!;
  assert.ok(pending.droppedSince, 'beim ersten Mal noch nicht neu senden');
  pending.droppedSince -= 120_000;
  writeFileSync(file, JSON.stringify(state, null, 2));
}

function env(extra: Record<string, string>): Record<string, string> {
  return {
    RPC_URL: RPC,
    TESTMODUS: 'nein',
    WARTEZEIT_MINUTEN: '0',
    PRUEF_INTERVALL_SEKUNDEN: '5',
    POSITION_MANAGER_ADRESSE: npmAddress,
    ROUTER_ADRESSE: routerAddress,
    QUOTER_ADRESSE: quoterAddress,
    ENV_DATEI: join(WORK, 'keine.env'),
    ...extra,
  };
}

function notifier(prefix: string, lines: string[]): Notifier {
  const push = (kind: string, message: string) => {
    lines.push(message);
    console.log(`  [${prefix}${kind}] ${message.replace(/\n/g, '\n    ')}`);
  };
  return { log: (m) => push('', m), warn: (m) => push(' WARNUNG', m), notify: async (m) => push(' MELDUNG', m) };
}

/** Provider that can refuse to broadcast (a crash between signing and sending) or let the user act right after. */
class CrashProvider extends JsonRpcProvider {
  blockBroadcast = false;
  /** Runs once, right after the next transaction reached the chain: something the user does by hand meanwhile. */
  afterBroadcast?: () => Promise<void>;
  override async broadcastTransaction(signedTx: string) {
    if (this.blockBroadcast) throw new Error('simulierter Absturz vor dem Senden');
    const response = await super.broadcastTransaction(signedTx);
    const hook = this.afterBroadcast;
    this.afterBroadcast = undefined;
    await hook?.();
    return response;
  }
}

/** State file that stops being written once `freezeWhen` matched: simulates the process dying there. */
class FreezingStore extends StateStore {
  private frozen = false;
  constructor(
    path: string,
    private readonly freezeWhen: (state: BotState) => boolean,
  ) {
    super(fileDocument(path));
  }
  override save(state: BotState): void {
    if (this.frozen) throw new Error('simulierter Absturz (Prozess beendet)');
    super.save(state);
    if (this.freezeWhen(state)) this.frozen = true;
  }
}

async function inProcessBot(
  prefix: string,
  key: string,
  extraEnv: Record<string, string>,
  lines: string[],
  options: { store?: StateStore; blockBroadcast?: boolean; afterBroadcast?: () => Promise<void> } = {},
): Promise<Rebalancer> {
  const cfg = readConfig(env({ PRIVATE_KEY: key, ...extraEnv }));
  const p = new CrashProvider(RPC, undefined, { staticNetwork: true, pollingInterval: 100, cacheTimeout: -1 });
  p.blockBroadcast = options.blockBroadcast ?? false;
  p.afterBroadcast = options.afterBroadcast;
  const wallet = new Wallet(key, p);
  const out = notifier(prefix, lines);
  const store = options.store ?? new StateStore(fileDocument(cfg.stateFile));
  const bot = new Rebalancer(cfg, new Chain(p, wallet, 8453n, out.log), store, out, wallet.address);
  await bot.init();
  return bot;
}

/** Runs the real start command (npm start / npm run status) as a separate process. */
async function runCli(prefix: string, args: string[], extraEnv: Record<string, string>, until?: () => boolean) {
  const child = spawn(join(BOT, 'node_modules', '.bin', 'tsx'), ['src/index.ts', ...args], {
    cwd: BOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env(extraEnv) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const onData = (chunk: Buffer) => {
    output += chunk.toString();
    for (const line of chunk.toString().split('\n')) if (line.trim()) console.log(`  [${prefix}] ${line}`);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  if (until) {
    const started = Date.now();
    while (!until() && child.exitCode === null) {
      if (Date.now() - started > 180_000) {
        child.kill('SIGKILL');
        throw new Error(`${prefix}: Zeitüberschreitung`);
      }
      await sleep(250);
    }
    child.kill('SIGINT');
  }
  return { code: await exited, output };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const results: string[] = [];
function ok(message: string): void {
  results.push(`✔ ${message}`);
  console.log(`✔ ${message}`);
}

// ------------------------------------------------------------------ market liquidity
{
  const start = await tick();
  const [lower, upper] = [Math.floor((start - 30_000) / 100) * 100, Math.floor((start + 30_000) / 100) * 100];
  await mintPosition(lp, lower, upper, amounts('2000', '6000000'));
}

// ================================================================== A: staked position, price rises
console.log('\n=== A: gestakte Position, Preis steigt über den Bereich (echtes Startkommando) ===');
{
  const base = Math.floor((await tick()) / 100) * 100;
  const id = await mintPosition(botA, base - 500, base + 500, amounts('1', '3000'));
  await (await (d.npm.connect(botA) as Contract).approve(gaugeAddress, id)).wait();
  await (await (gauge.connect(botA) as Contract).deposit(id)).wait();
  const foreign = await balances(botA.address);
  await mine(1, 3600); // AERO emissions accrue while in range
  await moveTo(base + 500 + 300);
  await mine(14); // staked for about 18 of the 30 minimum blocks: waiting for the rest pays off

  const stateFile = join(WORK, 'a.json');
  const lines: string[] = [];
  const extra = { ZUSTAND_DATEI: stateFile, POOL_ADRESSE: poolAddress };
  const first = await inProcessBot('A', KEYS[2]!, extra, lines);
  await first.tick();
  assert.equal(readState(stateFile).rebalance, undefined, 'muss die Mindest-Stakezeit abwarten');
  assert.ok(lines.some((line) => line.includes('Mindest-Stakezeit')));
  ok('A: findet die gestakte Position über POOL_ADRESSE und wartet die Mindest-Stakezeit ab');
  await mine(30);

  const aeroBefore: bigint = await d.aero.balanceOf(botA.address);
  const run = await runCli('A-start', [], { ...extra, PRIVATE_KEY: KEYS[2]! }, () => {
    const state = existsSync(stateFile) ? readState(stateFile) : undefined;
    return state?.history.length === 1 && !state.rebalance;
  });
  assert.equal(run.code, 0, 'Bot muss nach Strg+C sauber beenden');
  assert.ok(!run.output.includes('Quoter nicht verfügbar'));
  assert.ok(!existsSync(`${stateFile}.lock`), 'Lock-Datei muss weg sein');

  const state = readState(stateFile);
  const newId = BigInt(state.tokenId!);
  assert.equal((await positionOf(id)).liquidity, 0n, 'alte Position muss leer sein');
  assert.equal(getAddress(await d.npm.ownerOf(newId)), gaugeAddress, 'neue Position muss gestaked sein');
  assert.ok(await gauge.stakedContains(botA.address, newId));
  const p = await positionOf(newId);
  const now = await tick();
  assert.ok(p.tickLower <= now && now < p.tickUpper, 'neuer Bereich muss den Preis enthalten');
  assert.equal(p.tickUpper - p.tickLower, 1000, 'Breite bleibt gleich');
  assert.ok((await d.aero.balanceOf(botA.address)) > aeroBefore, 'AERO-Rewards beim Entstaken ausgezahlt');
  const after = await balances(botA.address);
  assert.equal(after[0] - foreign[0], BigInt(state.leftover0), 'Wallet-Änderung = Rest (token0)');
  assert.equal(after[1] - foreign[1], BigInt(state.leftover1), 'Wallet-Änderung = Rest (token1)');
  const rest = await value(undefined, BigInt(state.leftover0), BigInt(state.leftover1));
  const total = await value(newId, BigInt(state.leftover0), BigInt(state.leftover1));
  console.log(`  Positionswert ${(total / 10 ** dec1).toFixed(2)} USDC, davon Rest im Wallet ${(rest / 10 ** dec1).toFixed(4)} USDC`);
  assert.ok(rest / total < 0.01, 'Rest unter 1 %');
  ok(`A: entstaken, abziehen, tauschen, neu anlegen, staken: #${id} -> #${newId}, Rest unter 1 %`);
  ok('A: fremdes Guthaben unangetastet, AERO ausgezahlt, Lock-Datei entfernt, sauberes Beenden');
}

// ================================================================== B: unstaked, price falls, crashes
console.log('\n=== B: ungestakte Position, Preis fällt, zwei Abstürze mitten im Rebalance ===');
const stateB = join(WORK, 'b.json');
const base = Math.floor((await tick()) / 100) * 100;
const firstB = await mintPosition(botB, base - 300, base + 300, amounts('2', '6000'));
const foreignB = await balances(botB.address);
{
  // trading fees for the position: trades back and forth while it is in range
  for (let i = 0; i < 3; i++) {
    await moveTo(base + 250);
    await moveTo(base - 250);
  }
  await moveTo(base - 300 - 400);
  const extra = { ZUSTAND_DATEI: stateB, POSITION_ID: firstB.toString(), RANGE_BREITE_PROZENT: '10' };
  const lines: string[] = [];

  // 1) crash after signing the withdrawal, before it reached the node
  const run1 = await inProcessBot('B1', KEYS[4]!, extra, lines, {
    store: new FreezingStore(stateB, (s) => s.rebalance?.pendingTx?.kind === 'withdraw'),
    blockBroadcast: true,
  });
  await run1.tick();
  assert.equal(readState(stateB).rebalance?.pendingTx?.kind, 'withdraw');
  assert.ok((await positionOf(firstB)).liquidity > 0n);
  ok('B: Absturz zwischen Signieren und Senden: signierte Transaktion steht im Zustand');

  // 2) restart, this time the process dies right after the swap was sent
  const run2 = await inProcessBot('B2', KEYS[4]!, extra, lines, {
    store: new FreezingStore(stateB, (s) => s.rebalance?.pendingTx?.kind === 'swap'),
  });
  await run2.tick();
  let state = readState(stateB);
  assert.equal((await positionOf(firstB)).liquidity, 0n, 'Abzug muss nach dem Neustart erfolgt sein');
  assert.equal(state.rebalance?.pendingTx?.kind, 'swap');
  assert.equal((await provider.getTransactionReceipt(state.rebalance!.pendingTx!.hash))?.status, 1);
  ok('B: Neustart sendet die gespeicherte Transaktion; Absturz direkt nach dem Swap');

  // another wallet must not take over the open rebalance (app: key entered again after the vault was lost)
  await assert.rejects(inProcessBot('B-fremd', KEYS[5]!, extra, lines), /Rebalance offen, der zu Wallet 0x[0-9a-fA-F]{40} gehört/);
  assert.equal(readState(stateB).rebalance?.pendingTx?.kind, 'swap', 'Zustand unverändert');
  assert.equal(readState(stateB).account, botB.address);
  assert.equal(readState(stateB).chainId, '8453');
  ok('B: eine andere Wallet übernimmt den offenen Rebalance nicht');

  // 3) restart, must pick up the swap result and finish
  const run3 = await inProcessBot('B3', KEYS[4]!, extra, lines);
  await run3.tick();
  state = readState(stateB);
  assert.equal(state.rebalance, undefined);
  assert.equal(state.history.length, 1);
  const newId = BigInt(state.tokenId!);
  assert.equal(getAddress(await d.npm.ownerOf(newId)), botB.address);
  const p = await positionOf(newId);
  const now = await tick();
  assert.ok(p.tickLower <= now && now < p.tickUpper);
  // RANGE_BREITE_PROZENT=10: 10 % below to 10 % above the price at the rebalance (rounded to the tick spacing)
  const percent = symmetricPercent(p.tickLower, p.tickUpper);
  assert.ok(Math.abs(percent - 10) < 0.6, `±10 % aus RANGE_BREITE_PROZENT, ist ±${percent.toFixed(2)} %`);
  const after = await balances(botB.address);
  assert.equal(after[0] - foreignB[0], BigInt(state.leftover0));
  assert.equal(after[1] - foreignB[1], BigInt(state.leftover1));
  const rest = await value(undefined, BigInt(state.leftover0), BigInt(state.leftover1));
  assert.ok(rest / (await value(newId, BigInt(state.leftover0), BigInt(state.leftover1))) < 0.01);
  assert.ok(!lines.some((line) => line.includes('Quoter nicht verfügbar')));
  ok(`B: nach zwei Abstürzen korrekt fertig: #${firstB} -> #${newId} (±10 %), Buchhaltung stimmt`);
}

// ================================================================== C: lost transaction
console.log('\n=== C: signierte Transaktion geht verloren (Nonce anderweitig benutzt) ===');
{
  let state = readState(stateB);
  const id = BigInt(state.tokenId!);
  await moveTo((await positionOf(id)).tickUpper + 200);
  const extra = { ZUSTAND_DATEI: stateB, RANGE_BREITE_PROZENT: '10' };
  const lines: string[] = [];
  const run1 = await inProcessBot('C1', KEYS[4]!, extra, lines, {
    store: new FreezingStore(stateB, (s) => s.rebalance?.pendingTx?.kind === 'withdraw'),
    blockBroadcast: true,
  });
  await run1.tick();
  const lost = readState(stateB).rebalance!.pendingTx!;
  // something else is sent from the wallet with the same nonce
  await (await botB.sendTransaction({ to: botB.address, value: 0n, nonce: lost.nonce })).wait();
  const run2 = await inProcessBot('C2', KEYS[4]!, extra, lines);
  await run2.tick();
  // a lagging node looks the same for a moment: the step is sent again only when it still looks so a minute later
  assert.equal(readState(stateB).rebalance?.pendingTx?.hash, lost.hash, 'noch nicht neu gesendet');
  backdateDropped(stateB);
  const run3 = await inProcessBot('C3', KEYS[4]!, extra, lines);
  await run3.tick();
  state = readState(stateB);
  assert.equal(state.rebalance, undefined);
  assert.equal(state.history.length, 2);
  assert.ok(lines.some((line) => line.includes('nicht ausgeführt')));
  const p = await positionOf(BigInt(state.tokenId!));
  const now = await tick();
  assert.ok(p.tickLower <= now && now < p.tickUpper);
  const after = await balances(botB.address);
  assert.equal(after[0] - foreignB[0], BigInt(state.leftover0), 'Reste korrekt übernommen (token0)');
  assert.equal(after[1] - foreignB[1], BigInt(state.leftover1), 'Reste korrekt übernommen (token1)');
  ok(`C: verlorene Transaktion erst nach zweiter Prüfung neu gesendet: #${id} -> #${state.tokenId}, Reste mitverwendet`);
}

// ================================================================== D: status check
console.log('\n=== D: Statusabfrage (npm run status) ===');
{
  await moveTo((await positionOf(BigInt(readState(stateB).tokenId!))).tickLower - 200);
  const before = statSync(stateB).mtimeMs;
  const run = await runCli('D-status', ['--einmal'], { ZUSTAND_DATEI: stateB, PRIVATE_KEY: KEYS[4]! });
  assert.equal(run.code, 0);
  assert.ok(run.output.includes('TESTMODUS') && run.output.includes('Liquidität abziehen'));
  assert.equal(statSync(stateB).mtimeMs, before, 'Statusabfrage darf die Zustandsdatei nicht schreiben');
  ok('D: Statusabfrage zeigt den Plan, sendet nichts, Zustandsdatei unverändert');
}

// ================================================================== F: compound, unstaked position
console.log('\n=== F: Compound einer ungestakten Position (Gebühren wieder einzahlen) ===');
{
  const id = BigInt(readState(stateB).tokenId!);
  const before = await positionOf(id);
  const mid = Math.round((before.tickLower + before.tickUpper) / 2);
  // trading fees inside the range
  for (let i = 0; i < 3; i++) {
    await moveTo(mid + 400);
    await moveTo(mid - 400);
  }
  await moveTo(mid);
  const lines: string[] = [];
  const bot = await inProcessBot('F', KEYS[4]!, { ZUSTAND_DATEI: stateB, RANGE_BREITE_PROZENT: '10' }, lines);
  bot.requestCompound();
  await bot.tick();
  const state = readState(stateB);
  assert.equal(state.rebalance, undefined, 'Compound muss in einem Durchlauf fertig sein');
  assert.equal(state.tokenId, id.toString(), 'Compound behält die Position');
  assert.equal(state.history.at(-1)?.kind, 'compound');
  const after = await positionOf(id);
  assert.ok(after.liquidity > before.liquidity, 'Liquidität muss gestiegen sein');
  assert.equal(after.tickLower, before.tickLower, 'Range bleibt (unten)');
  assert.equal(after.tickUpper, before.tickUpper, 'Range bleibt (oben)');
  const wallet = await balances(botB.address);
  assert.equal(wallet[0] - foreignB[0], BigInt(state.leftover0), 'Reste stimmen (token0)');
  assert.equal(wallet[1] - foreignB[1], BigInt(state.leftover1), 'Reste stimmen (token1)');
  ok(`F: Gebühren eingesammelt, getauscht und in #${id} eingezahlt (Liquidität +${((Number(after.liquidity) / Number(before.liquidity) - 1) * 100).toFixed(3)} %)`);
  // out of range again for the next scenario
  await moveTo(after.tickLower - 200);
}

// ================================================================== E: position emptied by hand
console.log('\n=== E: Position wird während des Rebalance von Hand aufgelöst ===');
{
  const id = BigInt(readState(stateB).tokenId!);
  const extra = { ZUSTAND_DATEI: stateB, RANGE_BREITE_PROZENT: '10' };
  const lines: string[] = [];
  const run1 = await inProcessBot('E1', KEYS[4]!, extra, lines, {
    store: new FreezingStore(stateB, (s) => s.rebalance?.pendingTx?.kind === 'withdraw'),
    blockBroadcast: true,
  });
  await run1.tick();
  const nonce = readState(stateB).rebalance!.pendingTx!.nonce;
  // the user empties the position on the website (same wallet, so the nonce of the stored transaction)
  const npm = d.npm.connect(botB) as Contract;
  const calls = [
    npm.interface.encodeFunctionData('decreaseLiquidity', [
      { tokenId: id, liquidity: (await positionOf(id)).liquidity, amount0Min: 0n, amount1Min: 0n, deadline: 2n ** 40n },
    ]),
    npm.interface.encodeFunctionData('collect', [
      { tokenId: id, recipient: botB.address, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n },
    ]),
  ];
  await (await npm.multicall(calls, { nonce })).wait();
  const wallet = await balances(botB.address);
  const run2 = await inProcessBot('E2', KEYS[4]!, extra, lines);
  await run2.tick();
  backdateDropped(stateB);
  const run3 = await inProcessBot('E3', KEYS[4]!, extra, lines);
  await run3.tick();
  await run3.tick();
  const state = readState(stateB);
  assert.equal(state.rebalance, undefined, 'Rebalance muss abgebrochen sein');
  assert.equal(state.tokenId, id.toString());
  assert.deepEqual(await balances(botB.address), wallet, 'Bot darf die Tokens nicht anfassen');
  assert.ok(lines.some((line) => line.includes('von Hand aufgelöst')));
  ok('E: von Hand geleerte Position erkannt, Rebalance abgebrochen, Wallet nicht angefasst');
}

// ================================================================== G, H, I: position leaves the wallet midway
console.log('\n=== G/H/I: Position verlässt mitten im Vorgang das Wallet ===');
const botC = new TestWallet(KEYS[5]!, provider);
await (await d.weth.mint(botC.address, weth('10'))).wait();
await (await d.usdc.mint(botC.address, usdc('50000'))).wait();
const centerC = Math.floor((await tick()) / 100) * 100;
const positionG = await mintPosition(botC, centerC - 1000, centerC + 1000, amounts('1', '3000'));
const positionH = await mintPosition(botC, centerC - 1000, centerC + 1000, amounts('1', '3000'));
const positionI = await mintPosition(botC, centerC - 1000, centerC + 1000, amounts('1', '3000'));
// trading fees for G and H
for (let i = 0; i < 2; i++) {
  await moveTo(centerC + 400);
  await moveTo(centerC - 400);
}
await moveTo(centerC + 50);

/** Empties a position completely and closes it (burn), as one can do on the website. */
async function closeByHand(id: bigint): Promise<void> {
  const npm = d.npm.connect(botC) as Contract;
  const calls: string[] = [];
  const liquidity = (await positionOf(id)).liquidity;
  if (liquidity > 0n) {
    calls.push(
      npm.interface.encodeFunctionData('decreaseLiquidity', [
        { tokenId: id, liquidity, amount0Min: 0n, amount1Min: 0n, deadline: 2n ** 40n },
      ]),
    );
  }
  calls.push(
    npm.interface.encodeFunctionData('collect', [
      { tokenId: id, recipient: botC.address, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n },
    ]),
  );
  calls.push(npm.interface.encodeFunctionData('burn', [id]));
  await (await npm.multicall(calls)).wait();
}

{
  // G: sent to another wallet right after the bot collected the fees
  const stateG = join(WORK, 'g.json');
  const lines: string[] = [];
  const liquidity = (await positionOf(positionG)).liquidity;
  const foreign = await balances(botC.address);
  const bot = await inProcessBot('G', KEYS[5]!, { ZUSTAND_DATEI: stateG, POSITION_ID: positionG.toString() }, lines, {
    afterBroadcast: async () => {
      assert.equal(readState(stateG).rebalance?.pendingTx?.kind, 'collect');
      await (await (d.npm.connect(botC) as Contract).transferFrom(botC.address, trader.address, positionG)).wait();
    },
  });
  bot.requestCompound();
  await bot.tick();
  const state = readState(stateG);
  assert.equal(state.rebalance, undefined, 'Compound muss abgebrochen sein');
  assert.ok(lines.some((line) => line.includes(`sie gehört jetzt ${trader.address}`)));
  assert.equal((await positionOf(positionG)).liquidity, liquidity, 'nichts in die fremde Position eingezahlt');
  const after = await balances(botC.address);
  assert.equal(after[0] - foreign[0], BigInt(state.leftover0), 'eingesammelte Gebühren bleiben als Rest (token0)');
  assert.equal(after[1] - foreign[1], BigInt(state.leftover1), 'eingesammelte Gebühren bleiben als Rest (token1)');
  assert.ok(BigInt(state.leftover0) + BigInt(state.leftover1) > 0n);
  await bot.tick();
  assert.ok(lines.some((line) => line.includes('gehört nicht mehr zur Wallet')));
  assert.equal(readState(stateG).rebalance, undefined);
  // the other wallet stakes it: in the gauge, but not for this wallet; even a manual rebalance must not start
  await (await (d.npm.connect(trader) as Contract).approve(gaugeAddress, positionG)).wait();
  await (await (gauge.connect(trader) as Contract).deposit(positionG)).wait();
  assert.ok(await gauge.stakedContains(trader.address, positionG));
  const before = lines.length;
  bot.requestRebalance();
  await bot.tick();
  assert.equal(readState(stateG).rebalance, undefined, 'kein Rebalance für eine fremd gestakte Position');
  assert.ok(!lines.slice(before).some((line) => line.includes('Starte')));
  ok('G: Position mitten im Compound weggeschickt: abgebrochen, nichts in die fremde Position eingezahlt');
  ok('G: danach (auch für die andere Wallet gestaked) fasst der Bot sie nicht mehr an');
}

{
  // H: emptied and closed on the website right after the bot collected the fees
  const stateH = join(WORK, 'h.json');
  const lines: string[] = [];
  const bot = await inProcessBot('H', KEYS[5]!, { ZUSTAND_DATEI: stateH, POSITION_ID: positionH.toString() }, lines, {
    afterBroadcast: async () => {
      assert.equal(readState(stateH).rebalance?.pendingTx?.kind, 'collect');
      await closeByHand(positionH);
    },
  });
  bot.requestCompound();
  await bot.tick();
  assert.equal(readState(stateH).rebalance, undefined, 'Compound muss abgebrochen sein');
  assert.ok(lines.some((line) => line.includes(`Position #${positionH} gibt es nicht mehr`)));
  await assert.rejects(bot.tick(), /gibt es im Aero-Position-Manager auf Base nicht \(mehr\)/);
  ok('H: Position mitten im Compound auf der Website aufgelöst: abgebrochen, danach klare Meldung');
}

{
  // I: the rebalance withdrew the old position, the process died, then the empty position was closed by hand
  const stateI = join(WORK, 'i.json');
  const lines: string[] = [];
  const extra = { ZUSTAND_DATEI: stateI, POSITION_ID: positionI.toString() };
  await moveTo(centerC + 1000 + 300);
  const run1 = await inProcessBot('I1', KEYS[5]!, extra, lines, {
    store: new FreezingStore(stateI, (s) => s.rebalance?.pendingTx?.kind === 'withdraw'),
  });
  await run1.tick();
  assert.equal(readState(stateI).rebalance?.pendingTx?.kind, 'withdraw');
  assert.equal((await positionOf(positionI)).liquidity, 0n, 'Abzug ist durch');
  await closeByHand(positionI);
  const run2 = await inProcessBot('I2', KEYS[5]!, extra, lines);
  await run2.tick();
  const state = readState(stateI);
  assert.equal(state.rebalance, undefined, 'Rebalance muss fertig sein');
  assert.equal(state.history.length, 1);
  const newId = BigInt(state.tokenId!);
  assert.notEqual(newId, positionI);
  assert.equal(getAddress(await d.npm.ownerOf(newId)), botC.address);
  const p = await positionOf(newId);
  const now = await tick();
  assert.ok(p.liquidity > 0n && p.tickLower <= now && now < p.tickUpper, 'neue Position im Bereich');
  assert.ok(lines.some((line) => line.includes(`Position #${positionI} gibt es nicht mehr`)));
  ok(`I: alte Position nach dem Abziehen von Hand geschlossen: Rebalance läuft trotzdem fertig (#${positionI} -> #${newId})`);
}

console.log(`\nAlle Szenarien bestanden:\n${results.join('\n')}`);
process.exit(0);
