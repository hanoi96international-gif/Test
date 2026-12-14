// Test of the app in Chromium: the real page (dist/web) with a stand-in for the Android side (storage, key vault,
// HTTP, alarms), against a local anvil chain with the real Aero contracts. No real money.
// Preparation: e2e/vorbereiten.sh, then: npm run build:web && npm run test:app
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Contract, JsonRpcProvider, MaxUint256, type Signer, type Wallet, getAddress, parseUnits } from 'ethers';
import { KEYS, TestWallet, createPool, deployAero } from './deploy.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WEB = join(ROOT, 'dist', 'web');
const SHOTS = process.env.SCREENSHOTS ?? join(ROOT, 'dist', 'screenshots');
const ANVIL = process.env.ANVIL ?? 'anvil';
const PORT = Number(process.env.E2E_PORT ?? 8547);
const RPC = `http://127.0.0.1:${PORT}`;
const ORIGIN = 'https://appassets.androidplatform.net';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SEED = 'test test test test test test test test test test test junk';

if (!existsSync(join(WEB, 'app.js'))) {
  console.error('dist/web fehlt: zuerst npm run build:web');
  process.exit(1);
}
mkdirSync(SHOTS, { recursive: true });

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
// AERO/USDC pool, so the bot can swap rewards when it compounds
const aeroPool = await createPool(d, d.aero, d.usdc, 200, 1);
const npmAddress = await d.npm.getAddress();
const routerAddress = await d.router.getAddress();
const gaugeAddress = await gauge.getAddress();
const isWethToken0 = (await token0.symbol()) === 'WETH';

const lp = new TestWallet(KEYS[1]!, provider);
const bot = new TestWallet(KEYS[2]!, provider);
const trader = new TestWallet(KEYS[3]!, provider);
const weth = (value: string) => parseUnits(value, 18);
const usdc = (value: string) => parseUnits(value, 6);
const amounts = (wethAmount: string, usdcAmount: string): [bigint, bigint] =>
  isWethToken0 ? [weth(wethAmount), usdc(usdcAmount)] : [usdc(usdcAmount), weth(wethAmount)];
for (const wallet of [lp, bot, trader]) {
  const big = wallet !== bot;
  await (await d.weth.mint(wallet.address, weth(big ? '100000' : '10'))).wait();
  await (await d.usdc.mint(wallet.address, usdc(big ? '300000000' : '50000'))).wait();
}
await (await d.aero.mint(lp.address, weth('10000000'))).wait();

async function tick(): Promise<number> {
  return Number((await pool.slot0()).tick);
}

async function approveMax(token: Contract, signer: Signer, spender: string): Promise<void> {
  await (await (token.connect(signer) as Contract).approve(spender, MaxUint256)).wait();
}

async function mint(
  signer: Wallet,
  tokens: [Contract, Contract],
  tickSpacing: number,
  tickLower: number,
  tickUpper: number,
  [amount0, amount1]: [bigint, bigint],
): Promise<bigint> {
  await approveMax(tokens[0], signer, npmAddress);
  await approveMax(tokens[1], signer, npmAddress);
  const receipt = await (
    await (d.npm.connect(signer) as Contract).mint({
      token0: await tokens[0].getAddress(),
      token1: await tokens[1].getAddress(),
      tickSpacing,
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
  const zeroForOne = target < (await tick());
  const [tokenIn, tokenOut] = zeroForOne ? [token0, token1] : [token1, token0];
  await approveMax(tokenIn, trader, routerAddress);
  await (
    await (d.router.connect(trader) as Contract).exactInputSingle({
      tokenIn: await tokenIn.getAddress(),
      tokenOut: await tokenOut.getAddress(),
      tickSpacing: 100,
      recipient: trader.address,
      deadline: 2n ** 40n,
      amountIn: (await tokenIn.symbol()) === 'WETH' ? weth('50000') : usdc('150000000'),
      amountOutMinimum: 0n,
      sqrtPriceLimitX96: sqrtAtTick(target),
    })
  ).wait();
}

async function mine(blocks: number, seconds = 2): Promise<void> {
  for (let i = 0; i < blocks; i++) {
    await provider.send('evm_increaseTime', [seconds]);
    await provider.send('evm_mine', []);
  }
}

async function positionOf(id: bigint): Promise<{ tickLower: number; tickUpper: number; liquidity: bigint }> {
  const p = await d.npm.positions(id);
  return { tickLower: Number(p.tickLower), tickUpper: Number(p.tickUpper), liquidity: p.liquidity as bigint };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Number of a German percentage like „1.234,5 %“; NaN for „–“. */
function percentOf(text: string): number {
  const digits = text.replace(/[^\d,−-]/g, '').replace(',', '.').replace('−', '-');
  return digits ? Number(digits) : NaN;
}

const results: string[] = [];
function ok(message: string): void {
  results.push(`✔ ${message}`);
  console.log(`✔ ${message}`);
}

// market liquidity in both pools (partly staked), and the bot's position (±3 %, not staked)
{
  const start = await tick();
  await mint(lp, [token0, token1], 100, Math.floor((start - 30_000) / 100) * 100, Math.floor((start + 30_000) / 100) * 100, amounts('2000', '6000000'));
  // part of the market liquidity is staked, like in the real pools (the AERO-APR depends on the staked share)
  const stakedId = await mint(lp, [token0, token1], 100, Math.floor((start - 2_000) / 100) * 100, Math.floor((start + 2_000) / 100) * 100, amounts('50', '150000'));
  await (await (d.npm.connect(lp) as Contract).approve(gaugeAddress, stakedId)).wait();
  await (await (gauge.connect(lp) as Contract).deposit(stakedId)).wait();
  const aeroIsToken0 = (await aeroPool.token0.symbol()) === 'AERO';
  const aeroTick = Number((await aeroPool.pool.slot0()).tick);
  await mint(
    lp,
    [aeroPool.token0, aeroPool.token1],
    200,
    Math.floor((aeroTick - 40_000) / 200) * 200,
    Math.floor((aeroTick + 40_000) / 200) * 200,
    aeroIsToken0 ? [weth('1000000'), usdc('1000000')] : [usdc('1000000'), weth('1000000')],
  );
}
const base = Math.floor((await tick()) / 100) * 100;
const firstId = await mint(bot, [token0, token1], 100, base - 300, base + 300, amounts('1', '3000'));
// trading fees for the position
for (let i = 0; i < 2; i++) {
  await moveTo(base + 200);
  await moveTo(base - 200);
}
await moveTo(base);
// history for the APR: the pool tape reports fees of about 0.06 $ per second; the gauge tape has recorded the
// settles of the trades above, and 15 minutes pass
{
  const [fee0, fee1] = amounts('0.00001', '0.03');
  await (await d.poolTape.setFeeRate(await pool.getAddress(), fee0, fee1)).wait();
}
await mine(5, 180);

// ------------------------------------------------------------------ the app in Chromium
const contracts = JSON.stringify({
  positionManager: npmAddress,
  swapRouter: routerAddress,
  quoter: await d.quoter.getAddress(),
  swapPriorityFeeGwei: 0,
  rewardToken: await d.aero.getAddress(),
});

/** Stand-in for the Java side (NativeBridge.java); runs in the page before the app. */
function fakeNative(contractsJson: string): void {
  const w = window as any;
  const store: Record<string, string> = JSON.parse(localStorage.getItem('__fake') ?? '{}');
  const save = () => localStorage.setItem('__fake', JSON.stringify(store));
  if (!store.vertraege) {
    store.vertraege = contractsJson;
    save();
  }
  w.__notifications = [];
  w.__cycles = { begin: 0, end: 0, summary: '' };
  w.__bot = { enabled: false, keepAwake: false };
  w.AeroNative = {
    storageGet: (key: string) => (key in store ? store[key] : null),
    storageSet: (key: string, value: string) => {
      store[key] = String(value);
      save();
      return true;
    },
    storageRemove: (key: string) => {
      delete store[key];
      save();
    },
    vaultLoad: () => {
      // like the Keystore right after a restart of the phone or after a broken update
      if (localStorage.getItem('__tresorKaputt')) throw new Error('Java exception was raised during method invocation');
      return store.__tresor ?? null;
    },
    vaultSave: (secret: string) => {
      store.__tresor = secret;
      save();
      return true;
    },
    vaultClear: () => {
      delete store.__tresor;
      save();
    },
    httpPost: (id: number, url: string, body: string) => {
      w.__nodePost(url, body).then(
        (response: { status: number; body: string }) => w.__aeroHttp(id, response.status, response.body, null),
        (error: Error) => w.__aeroHttp(id, 0, null, String(error?.message ?? error)),
      );
    },
    notify: (title: string, text: string) => w.__notifications.push(`${title}: ${text}`),
    backgroundStatus: () =>
      JSON.stringify({ notifications: true, batteryOptimizationOff: false, exactAlarms: true, serviceRunning: w.__bot.enabled, sdk: 35 }),
    requestNotifications: () => undefined,
    requestBatteryExemption: () => {
      w.__asked = 'akku';
    },
    requestExactAlarms: () => undefined,
    openAppSettings: () => undefined,
    setBotEnabled: (enabled: boolean, keepAwake: boolean) => {
      w.__bot = { enabled, keepAwake };
      if (!enabled) clearTimeout(w.__alarm);
    },
    cycleBegin: () => {
      w.__cycles.begin++;
    },
    cycleEnd: (seconds: number, summary: string) => {
      w.__cycles.end++;
      w.__cycles.summary = summary;
      clearTimeout(w.__alarm);
      // the test does not wait the real interval
      if (w.__bot.enabled) w.__alarm = setTimeout(() => w.aeroApp?.onAlarm(), Math.min(seconds, 2) * 1000);
    },
    setSecure: (secure: boolean) => {
      w.__secure = secure;
    },
    openUrl: (url: string) => {
      w.__opened = url;
    },
    copyText: (text: string) => {
      w.__copied = text;
    },
    appVersion: () => '1.0.0-test',
  };
}

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: 2,
  locale: 'de-DE',
  timezoneId: 'Europe/Berlin',
});
// like the Android app: only the page's own files, nothing from the internet
await context.route('**/*', (route: any) => route.abort());
await context.route(`${ORIGIN}/**`, (route: any) => {
  const path = new URL(route.request().url()).pathname;
  const file = join(WEB, path === '/' ? 'index.html' : path.slice(1));
  if (!existsSync(file) || path.includes('..')) return route.fulfill({ status: 404, body: '' });
  const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'text/javascript' : 'text/css';
  return route.fulfill({ status: 200, body: readFileSync(file), contentType: type });
});
await context.exposeFunction('__nodePost', async (url: string, body: string) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return { status: response.status, body: await response.text() };
});
// tsx keeps function names with a helper (__name) that the page does not have
await context.addInitScript('window.__name = (target) => target;');
await context.addInitScript(fakeNative, contracts);

const page = await context.newPage();
const pageErrors: string[] = [];
page.on('pageerror', (error: Error) => pageErrors.push(error.message));
page.on('console', (message: any) => {
  if (message.type() === 'error') pageErrors.push(message.text());
});
const shot = (name: string) => page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
const text = () => page.locator('main').innerText();
async function until(what: string, check: () => Promise<boolean>, seconds = 120): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > seconds * 1000) {
      await shot('fehler');
      throw new Error(`Zeitüberschreitung: ${what}\n${await text()}`);
    }
    await sleep(500);
  }
}
const storage = async (): Promise<Record<string, string>> => page.evaluate(() => JSON.parse(localStorage.getItem('__fake') ?? '{}'));

// ================================================================== setup
console.log('\n=== Einrichtung ===');
await page.goto(`${ORIGIN}/index.html`);
await page.getByText('Aero-Bot einrichten').waitFor();
assert.equal(await page.evaluate(() => (window as any).__secure), true, 'Einrichtung muss Screenshots sperren');
await page.locator('select').first().selectOption('');
await page.locator('input[type=url]').fill(RPC);
await page.locator('textarea').first().fill('0x1234');
await page.getByRole('button', { name: 'Speichern und weiter' }).click();
await page.getByText('falsche Format').waitFor();
ok('Einrichtung: falscher Schlüssel wird mit Erklärung abgelehnt');

await page.getByRole('button', { name: 'Seed-Phrase' }).click();
await page.locator('textarea').nth(1).fill(SEED);
await page.getByRole('button', { name: 'Konten anzeigen' }).click();
await page.getByText('Konto 5').waitFor();
await shot('1-einrichtung-seed');
const botShort = `${bot.address.slice(0, 6)}…${bot.address.slice(-4)}`;
const accountRow = page.locator('label.account', { hasText: 'Konto 3' });
assert.ok((await accountRow.innerText()).includes(botShort), 'Konto 3 = Adresse wie in MetaMask');
await accountRow.locator('input').check();
await page.getByRole('button', { name: 'Speichern und weiter' }).click();
await page.getByText('Bot im Hintergrund').waitFor();
let saved = await storage();
assert.equal(saved.__tresor, KEYS[2], 'nur der Schlüssel des gewählten Kontos im Tresor');
assert.ok(!JSON.stringify(saved).includes('junk'), 'Seed-Phrase darf nirgends gespeichert sein');
assert.equal(await page.evaluate(() => (window as any).__secure), false);
await until('Verbindung', async () => (await text()).includes('Base'), 30);
ok('Einrichtung über Seed-Phrase: Konto 3 gewählt, nur dessen Schlüssel gespeichert, Seed-Phrase nicht');

// ================================================================== position, APR, range
console.log('\n=== Position hinzufügen, APR, Range ===');
await page.getByPlaceholder('Nummer, z. B. 12345').fill(firstId.toString());
await page.getByRole('button', { name: 'Hinzufügen' }).click();
await page.getByText('Position hinzugefügt').waitFor({ timeout: 60_000 });
const card = page.locator('section.position').first();
await until('Positionskarte', async () => (await card.innerText()).includes('Im Bereich'));
await until('APR', async () => /APR live/i.test(await card.innerText()));
assert.ok((await card.innerText()).includes('wie beim Start: ±'), 'Range wie beim Start');
const cells = await card.locator('.apr-cell strong').allInnerTexts();
assert.equal(cells.length, 2);
for (const cell of cells) assert.ok(percentOf(cell) > 0, `APR-Wert statt „${cell}“`);
assert.ok(!(await card.innerText()).includes('liefert'), 'keine Hinweise auf fehlende Tape-Daten');
await shot('2-position');
ok(`Position #${firstId} hinzugefügt: im Bereich, Modus „Nur beobachten“, APR live (${cells.join(' / ')}), Range wie beim Start`);

await page.getByPlaceholder('Nummer, z. B. 12345').fill('999999');
await page.getByRole('button', { name: 'Hinzufügen' }).click();
await page.getByText(/Position #999999 gibt es im Aero-Position-Manager auf Base nicht/).waitFor({ timeout: 60_000 });
assert.equal(await page.locator('section.position').count(), 1, 'keine Karte für eine falsche Nummer');
assert.equal(JSON.parse((await storage()).einstellungen!).slots.length, 1, 'nichts gespeichert');
ok('Falsche Positionsnummer: klare Meldung, nichts hinzugefügt');

await card.getByRole('button', { name: 'Range & APR' }).click();
const dialog = page.locator('.dialog');
await dialog.getByText('Gebühren-APR').waitFor({ timeout: 60_000 });
for (const label of ['±0,5 %', '±1,5 %', '±3,5 %']) assert.ok((await dialog.innerText()).includes(label), `Vorschlag ${label}`);
const aprRow = async (label: string) =>
  (await dialog.locator('.apr-row', { hasText: label }).first().locator(':scope > span').allInnerTexts()).slice(1).map(percentOf);
const [narrowAero, narrowFees] = await aprRow('±0,5 %');
const [wideAero, wideFees] = await aprRow('±3,5 %');
assert.ok(
  narrowAero! > wideAero! && narrowFees! > wideFees!,
  `enge Range: höhere APR (±0,5 %: ${narrowAero} / ${narrowFees}, ±3,5 %: ${wideAero} / ${wideFees})`,
);
await dialog.getByRole('button', { name: '±10 %' }).click();
await until('Eingabe-Zeile', async () => (await dialog.innerText()).includes('Eingabe'), 60);
await dialog.locator('.apr-row', { hasText: '±1,5 %' }).first().click();
await dialog.locator('select').selectOption('ja');
await shot('3-range-apr');
await dialog.getByRole('button', { name: 'Speichern' }).click();
await until('manuelle Range', async () => (await card.innerText()).includes('manuell: −1,5 % / +1,5 %'), 10);
ok(`Range-Dialog: APR je Vorschlag (±0,5 %: ${narrowAero} / ${narrowFees} %, ±3,5 %: ${wideAero} / ${wideFees} %), eigene Eingabe (±10 %) gelesen, ±1,5 % gewählt, Staken an`);

await card.getByRole('button', { name: 'Einstellungen' }).click();
await dialog.locator('input[type=number]').fill('0');
await dialog.getByRole('button', { name: 'Speichern' }).click();
await card.getByRole('button', { name: 'Automatisch' }).click();
await page.getByText('Automatisch handeln?').waitFor();
await page.getByRole('button', { name: 'Ja, automatisch' }).click();
await page.getByText('Schalte oben noch').waitFor();
ok('Einstellungen der Position gespeichert, Modus Automatisch erst nach Bestätigung');

// ================================================================== bot on, out of range, rebalance
console.log('\n=== Bot an, Preis verlässt die Range, Rebalance ===');
await page.locator('label.switch', { hasText: 'Bot im Hintergrund' }).click();
await until('erster Durchlauf', async () => (await page.evaluate(() => (window as any).__cycles.end)) > 0, 60);
assert.equal(await page.evaluate(() => (window as any).__bot.enabled), true);
assert.match(await page.evaluate(() => (window as any).__cycles.summary), /^1 Position · alle im Bereich · APR \d/, 'APR in der Benachrichtigung');
const old = await positionOf(firstId);
await moveTo(old.tickUpper + 300);
const stateKey = `position/pos-${firstId}`;
await until(
  'Rebalance fertig',
  async () => {
    const state = JSON.parse((await storage())[stateKey] ?? '{}');
    return state.history?.length === 1 && !state.rebalance;
  },
  180,
);
saved = await storage();
const state = JSON.parse(saved[stateKey]!);
const newId = BigInt(state.tokenId);
assert.equal((await positionOf(firstId)).liquidity, 0n, 'alte Position leer');
assert.equal(getAddress(await d.npm.ownerOf(newId)), gaugeAddress, 'neue Position gestaked (Erträge: AERO)');
const fresh = await positionOf(newId);
const now = await tick();
assert.ok(fresh.tickLower <= now && now < fresh.tickUpper, 'neue Range enthält den Preis');
assert.ok(fresh.tickUpper - fresh.tickLower >= 200 && fresh.tickUpper - fresh.tickLower <= 400, 'Breite ±1,5 % (≈ 300 Ticks)');
await until('Karte nach Rebalance', async () => (await card.innerText()).includes(`vorher #${firstId}`), 30);
await page.getByRole('button', { name: 'Verlauf' }).click().catch(() => undefined);
await page.locator('summary', { hasText: 'Verlauf' }).click();
await shot('4-nach-rebalance');
const notes: string[] = await page.evaluate(() => (window as any).__notifications);
assert.ok(notes.some((note) => note.includes('Rebalance')), 'Benachrichtigung zum Rebalance');
ok(`Automatischer Rebalance aus der App: #${firstId} -> #${newId}, ±1,5 %, gestaked, Benachrichtigung`);

// ================================================================== compound
console.log('\n=== Compound (gestaked: AERO -> Pool-Token) ===');
await mine(20, 180); // AERO rewards accrue, minimum stake time passes
const liquidityBefore = fresh.liquidity;
// the chain holds the transactions back for a moment: the compound stays open while the app is tried
await provider.send('evm_setAutomine', [false]);
await card.getByRole('button', { name: 'Jetzt compounden' }).click();
await until('Compound offen', async () => Boolean(JSON.parse((await storage())[stateKey] ?? '{}').rebalance?.pendingTx), 60);
await until('Compound in der Karte', async () => (await card.innerText()).includes('Compound läuft'), 30);
await page.locator('label.switch', { hasText: 'Bot im Hintergrund' }).click();
await page.getByText('Bot ausschalten?').waitFor();
await page.locator('.dialog').getByRole('button', { name: 'Abbrechen' }).click();
assert.equal(await page.locator('label.switch input').first().isChecked(), true, 'ohne Bestätigung bleibt der Bot an');
assert.equal(await page.evaluate(() => (window as any).__bot.enabled), true, 'Hintergrunddienst bleibt an');
await card.getByRole('button', { name: 'Nur beobachten' }).click();
await page.getByText('Auf „Nur beobachten“ stellen?').waitFor();
await page.locator('.dialog').getByRole('button', { name: 'Abbrechen' }).click();
assert.equal(JSON.parse((await storage()).einstellungen!).slots[0].mode, 'automatisch', 'ohne Bestätigung bleibt der Modus');
await provider.send('evm_setAutomine', [true]);
await provider.send('evm_mine', []);
ok('Während eines offenen Compound: Ausschalten und Wechsel des Modus nur nach Rückfrage');
await until(
  'Compound fertig',
  async () => {
    const s = JSON.parse((await storage())[stateKey] ?? '{}');
    return s.history?.length === 2 && !s.rebalance;
  },
  180,
);
const afterCompound = JSON.parse((await storage())[stateKey]!);
const compoundId = BigInt(afterCompound.tokenId);
assert.equal(afterCompound.history[1].kind, 'compound');
assert.equal(getAddress(await d.npm.ownerOf(compoundId)), gaugeAddress, 'nach dem Compound wieder gestaked');
assert.ok((await positionOf(compoundId)).liquidity > liquidityBefore, 'Liquidität gestiegen');
await until('Compound in der Karte', async () => (await card.innerText()).includes('letzter vor'), 30);
ok(`Compound: Rewards entstaked, in Pool-Token getauscht, eingezahlt, wieder gestaked (#${compoundId})`);

// ================================================================== restart of the app
console.log('\n=== Neustart der App (Prozess beendet, Alarm startet sie neu) ===');
await page.reload();
await page.getByText('Bot im Hintergrund').waitFor();
await until('Position nach Neustart', async () => /APR live/i.test(await page.locator('section.position').first().innerText()), 60);
assert.equal(await page.locator('label.switch input').first().isChecked(), true, 'Bot läuft nach dem Neustart weiter');
await shot('5-nach-neustart');
ok('Nach dem Neustart: Schlüssel aus dem Tresor, Position und Einstellungen da, Bot läuft weiter');

// ================================================================== key vault not readable at the start
console.log('\n=== Tresor beim Start nicht lesbar (Keystore noch nicht bereit) ===');
await page.evaluate(() => localStorage.setItem('__tresorKaputt', '1'));
await page.reload();
await page.getByText(/Schlüssel ist gerade nicht lesbar/).waitFor();
saved = await storage();
assert.equal(JSON.parse(saved.einstellungen!).running, true, 'der Bot bleibt eingeschaltet');
assert.ok(saved.__tresor, 'der Schlüssel bleibt im Tresor');
assert.ok(saved[stateKey], 'die Positionsdaten bleiben');
assert.equal(await page.evaluate(() => (window as any).__bot.enabled), true, 'der Hintergrunddienst bleibt an');
await page.evaluate(() => localStorage.removeItem('__tresorKaputt'));
await page.evaluate(() => (window as any).aeroApp.onAlarm());
await page.getByText('Bot im Hintergrund').waitFor();
await until('Position nach Erholung', async () => /APR live/i.test(await page.locator('section.position').first().innerText()), 60);
ok('Tresor beim Start nicht lesbar: Bot bleibt an, der nächste Weckruf lädt den Schlüssel und macht weiter');

// ================================================================== remove the wallet
console.log('\n=== Wallet entfernen ===');
await page.getByRole('button', { name: 'Einstellungen' }).last().click();
await page.getByRole('button', { name: 'Wallet entfernen' }).click();
await page.getByText('Wallet aus der App entfernen?').waitFor();
await page.locator('.dialog').getByRole('button', { name: 'Entfernen' }).click();
await page.getByText('Aero-Bot einrichten').waitFor();
saved = await storage();
assert.equal(saved.__tresor, undefined, 'Schlüssel gelöscht');
assert.equal(saved[stateKey], undefined, 'Positionsdaten gelöscht');
assert.equal(await page.evaluate(() => (window as any).__bot.enabled), false, 'Hintergrunddienst aus');
ok('Wallet entfernt: Schlüssel und Positionsdaten gelöscht, Hintergrunddienst aus');

assert.deepEqual(pageErrors, [], `Fehler in der Seite: ${pageErrors.join('; ')}`);
await browser.close();
console.log(`\nAlle App-Szenarien bestanden (Screenshots: ${SHOTS}):\n${results.join('\n')}`);
process.exit(0);
