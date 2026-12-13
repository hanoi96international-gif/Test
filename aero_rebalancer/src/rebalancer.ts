import {
  Contract,
  Interface,
  type TransactionReceipt,
  type TransactionRequest,
  ZeroAddress,
  formatUnits,
  getAddress,
  isError,
  parseUnits,
} from 'ethers';
import {
  ERC20_ABI,
  FACTORY_ABI,
  GAUGE_ABI,
  GAUGE_FACTORY_ABI,
  POOL_ABI,
  POSITION_MANAGER_ABI,
  QUOTER_ABI,
  ROUTER_ABI,
} from './abis.ts';
import { type Chain, PendingError, RevertedError, describeError, mintedTokenId, netTokenFlow } from './chain.ts';
import { type Config, ConfigError } from './config.ts';
import {
  amountsOutOfRange,
  applySlippage,
  computeRange,
  estimateSwap,
  humanPrice,
  isInRange,
  refineSwap,
  sqrtPriceAtTick,
  sqrtPriceX96ToNumber,
  toBigIntFloor,
  valueInToken1,
  widthTicksFromPercent,
} from './math.ts';
import type { Notifier } from './notify.ts';
import { type BotState, type RebalanceState, type StateStore, type Step, type TxKind, emptyState } from './state.ts';

const npmIface = new Interface(POSITION_MANAGER_ABI);
const gaugeIface = new Interface(GAUGE_ABI);
const routerIface = new Interface(ROUTER_ABI);
const erc20Iface = new Interface(ERC20_ABI);

const MAX_UINT128 = (1n << 128n) - 1n;
const DEADLINE_SECONDS = 600;
const MAX_FAILURES = 5;
const MAX_REPLANS = 3;
/** Pause after the price left the planned range several times in a row (avoids swapping back and forth). */
const REPLAN_PAUSE_MS = 15 * 60_000;
const STUCK_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const HEARTBEAT_MS = 10 * 60_000;
/** Swaps smaller than this share of the position value are skipped (the rest stays in the wallet). */
const DUST_FRACTION = 0.001;
/**
 * Pools with a gauge settle emissions once per block (on stake, unstake and swaps that cross a tick) and relay
 * a report to the gauge tape with a 200k gas cap. An estimate made in a block in which the pool has already
 * settled misses that path, so these transactions get extra gas. Unused gas is not charged.
 */
const GAUGE_SETTLE_GAS = 300_000n;
const SETTLING_KINDS: ReadonlySet<TxKind> = new Set(['unstake', 'swap', 'stake']);

const STEP_NAMES: Record<Step, string> = {
  unstake: 'aus dem Gauge holen',
  withdraw: 'Liquidität abziehen',
  swap: 'tauschen',
  mint: 'neue Position anlegen',
  stake: 'neue Position staken',
};

interface TokenInfo {
  address: string;
  symbol: string;
  decimals: number;
}

interface PoolMeta {
  address: string;
  token0: TokenInfo;
  token1: TokenInfo;
  tickSpacing: number;
}

interface PoolView {
  sqrtPriceX96: bigint;
  tick: number;
  fee: number;
}

interface PositionView {
  tokenId: bigint;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  pool: string;
  gauge: string;
  owner: string;
  staked: boolean;
}

interface SwapDecision {
  zeroForOne: boolean;
  amountIn: bigint;
  /** Quoted output; undefined if the quoter was not available. */
  amountOut?: bigint;
}

export class Rebalancer {
  private state: BotState = emptyState();
  private readonly npm: Contract;
  private readonly router: Contract;
  private readonly quoter: Contract;
  private factory?: Contract;
  private readonly tokens = new Map<string, TokenInfo>();
  private readonly pools = new Map<string, PoolMeta>();
  private failures = 0;
  private paused?: string;
  private previewShown = false;
  private limitNotified = false;
  private quoterWarned = false;
  private lastHeartbeat = 0;
  private lastThrottled = { message: '', at: 0 };

  constructor(
    private readonly cfg: Config,
    private readonly chain: Chain,
    private readonly store: StateStore,
    private readonly out: Notifier,
    private readonly account: string,
    /** Single status check: shows the plan at once instead of waiting WARTEZEIT_MINUTEN. */
    private readonly oneShot = false,
  ) {
    this.npm = new Contract(cfg.positionManager, POSITION_MANAGER_ABI, chain.provider);
    this.router = new Contract(cfg.swapRouter, ROUTER_ABI, chain.provider);
    this.quoter = new Contract(cfg.quoter, QUOTER_ABI, chain.provider);
  }

  async init(): Promise<void> {
    const provider = this.chain.provider;
    if ((await provider.getCode(this.cfg.positionManager)) === '0x') {
      throw new ConfigError(
        `Auf ${this.chain.chainName} gibt es unter ${this.cfg.positionManager} keinen Aero-Position-Manager. Stimmt die RPC_URL?`,
      );
    }
    const factoryAddress = getAddress(await this.npm.factory());
    if (getAddress(await this.router.factory()) !== factoryAddress) {
      throw new ConfigError('Router und Position-Manager gehören zu verschiedenen Factories. Prüfe ROUTER_ADRESSE.');
    }
    this.factory = new Contract(factoryAddress, FACTORY_ABI, provider);

    this.state = this.store.load();
    const configured = this.cfg.positionId?.toString();
    if (configured && configured !== this.state.configuredPositionId) {
      if (this.state.rebalance) {
        throw new ConfigError(
          `In ${this.cfg.stateFile} ist noch ein Rebalance von Position #${this.state.rebalance.oldTokenId} offen. ` +
            `Setze POSITION_ID wieder auf ${this.state.configuredPositionId ?? '(leer)'} und lass ihn fertig laufen.`,
        );
      }
      this.state = { ...emptyState(), configuredPositionId: configured, tokenId: configured };
    }
    if (!this.state.tokenId) {
      const found = await this.findPosition();
      this.state.tokenId = found.toString();
      this.out.log(`Position #${found} automatisch gefunden.`);
    }
    const position = await this.readPosition(BigInt(this.state.tokenId));
    if (!this.state.rebalance) await this.assertOwnership(position);
    if (this.state.pool && this.state.pool !== position.pool) {
      this.state.leftover0 = '0';
      this.state.leftover1 = '0';
    }
    this.state.pool = position.pool;
    this.save();

    const meta = await this.poolMeta(position.pool);
    const pool = await this.readPool(position.pool);
    const balance = await provider.getBalance(this.account);
    this.out.log(
      `Aero-Rebalancer auf ${this.chain.chainName} | Wallet ${this.account} | ` +
        (this.cfg.testMode ? 'TESTMODUS: es werden keine Transaktionen gesendet' : 'LIVE: der Bot handelt selbst'),
    );
    this.out.log(
      `Position #${position.tokenId}: ${meta.token0.symbol}/${meta.token1.symbol}, Tick-Spacing ${meta.tickSpacing}, ` +
        `${position.staked ? 'im Gauge gestaked' : 'nicht gestaked'}`,
    );
    this.out.log(this.describeRange(meta, pool, position.tickLower, position.tickUpper));
    this.out.log(`Guthaben für Gas: ${formatUnits(balance, 18)}`);
    if (this.state.rebalance) {
      this.out.log(`Ein unterbrochener Rebalance wird fortgesetzt (Schritt: ${STEP_NAMES[this.state.rebalance.step]}).`);
    }
  }

  /** One check. Called every PRUEF_INTERVALL_SEKUNDEN. */
  async tick(): Promise<void> {
    if (this.paused) {
      this.heartbeat(`Bot ist angehalten (${this.paused}). Nach dem Beheben der Ursache neu starten.`);
      return;
    }
    if (this.state.rebalance) {
      if (this.cfg.testMode) {
        this.heartbeat(
          `Ein Rebalance von Position #${this.state.rebalance.oldTokenId} ist offen (Schritt: ` +
            `${STEP_NAMES[this.state.rebalance.step]}). Im TESTMODUS wird er nicht fortgesetzt.`,
        );
        return;
      }
      await this.runRebalance();
      return;
    }

    const position = await this.readPosition(BigInt(this.state.tokenId!));
    const meta = await this.poolMeta(position.pool);
    const pool = await this.readPool(position.pool);
    if (position.liquidity === 0n) {
      this.heartbeat(`Position #${position.tokenId} hat keine Liquidität mehr. Trage eine andere POSITION_ID ein.`);
      return;
    }

    if (isInRange(pool.tick, position.tickLower, position.tickUpper)) {
      if (this.state.outOfRangeSince) {
        this.state.outOfRangeSince = undefined;
        this.previewShown = false;
        this.limitNotified = false;
        this.save();
        await this.out.notify(`Position #${position.tokenId} ist wieder im Bereich, kein Rebalance nötig.`);
      }
      this.heartbeat(`Im Bereich. ${this.describeRange(meta, pool, position.tickLower, position.tickUpper)}`);
      return;
    }

    const now = Date.now();
    if (!this.state.outOfRangeSince) {
      this.state.outOfRangeSince = now;
      this.save();
      await this.out.notify(
        `⚠️ Position #${position.tokenId} (${meta.token0.symbol}/${meta.token1.symbol}) ist aus dem Bereich. ` +
          this.describeRange(meta, pool, position.tickLower, position.tickUpper),
      );
    }
    const waitedMinutes = (now - this.state.outOfRangeSince) / 60_000;
    if (waitedMinutes < this.cfg.waitMinutes && !this.oneShot) {
      this.throttledLog(
        `Aus dem Bereich seit ${waitedMinutes.toFixed(1)} min. Rebalance nach ${this.cfg.waitMinutes} min, ` +
          'falls der Preis nicht zurückkommt.',
      );
      return;
    }

    const recent = this.state.history.filter((entry) => now - entry.at < DAY_MS).length;
    if (this.cfg.maxRebalancesPerDay > 0 && recent >= this.cfg.maxRebalancesPerDay) {
      const message = `Tageslimit erreicht: ${recent} Rebalances in 24 h (MAX_REBALANCES_PRO_TAG). Ich warte.`;
      if (!this.limitNotified) {
        this.limitNotified = true;
        await this.out.notify(message);
      } else {
        this.throttledLog(message);
      }
      return;
    }

    if (position.staked) {
      const window = await this.penaltyWindow(position);
      if (window && window.blocksLeft > 0n) {
        // Unstaking inside the window forfeits the AERO earned since staking. Waiting pays off only if the
        // rest of the window is shorter than the time the position has been staked (and earning) so far.
        if (window.blocksLeft <= window.blocksStaked) {
          this.throttledLog(
            `Mindest-Stakezeit des Gauges läuft bis Block ${window.endBlock}. Vorher würden die AERO-Rewards ` +
              'seit dem Staken verfallen, ich warte so lange.',
          );
          return;
        }
        this.throttledLog(
          `Die Mindest-Stakezeit des Gauges (bis Block ${window.endBlock}) ist länger als die bisherige Stakezeit. ` +
            'Warten lohnt nicht: die seit dem Staken verdienten AERO-Rewards verfallen beim Rebalance.',
        );
      }
    }

    const stakeAfter =
      position.gauge !== ZeroAddress && (this.cfg.stake === 'ja' || (this.cfg.stake === 'auto' && position.staked));

    if (this.cfg.testMode) {
      await this.preview(position, meta, pool, stakeAfter);
      return;
    }
    if (!(await this.gasAcceptable())) return;

    this.state.rebalance = {
      oldTokenId: position.tokenId.toString(),
      startedAt: now,
      pool: position.pool,
      gauge: position.gauge,
      stakeAfter,
      step: position.staked ? 'unstake' : 'withdraw',
      budget0: '0',
      budget1: '0',
    };
    this.failures = 0;
    this.save();
    await this.out.notify(`🔄 Starte Rebalance von Position #${position.tokenId} (${meta.token0.symbol}/${meta.token1.symbol}).`);
    await this.runRebalance();
  }

  // ---------------------------------------------------------------- rebalance steps

  private async runRebalance(): Promise<void> {
    for (let round = 0; round < 12; round++) {
      const rb = this.state.rebalance;
      if (!rb || this.paused) return;
      if (rb.retryAt) {
        if (Date.now() < rb.retryAt) {
          this.throttledLog(`Rebalance pausiert bis ${new Date(rb.retryAt).toLocaleTimeString('de-DE')} (Preis zu unruhig).`);
          return;
        }
        rb.retryAt = undefined;
        this.save();
      }
      try {
        if (rb.pendingTx) {
          if (!(await this.settlePending(rb))) return;
          continue;
        }
        if (!(await this.gasAcceptable())) return;
        switch (rb.step) {
          case 'unstake':
            await this.stepUnstake(rb);
            break;
          case 'withdraw':
            await this.stepWithdraw(rb);
            break;
          case 'swap':
            await this.stepSwap(rb);
            break;
          case 'mint':
            await this.stepMint(rb);
            break;
          case 'stake':
            await this.stepStake(rb);
            break;
        }
        this.failures = 0;
      } catch (error) {
        if (error instanceof PendingError) {
          this.out.log('Transaktion noch nicht bestätigt, ich prüfe beim nächsten Durchlauf weiter.');
          return;
        }
        await this.handleFailure(rb, error);
        return;
      }
    }
  }

  private async stepUnstake(rb: RebalanceState): Promise<void> {
    const tokenId = BigInt(rb.oldTokenId);
    if (getAddress(await this.npm.ownerOf(tokenId)) !== rb.gauge) {
      rb.step = 'withdraw';
      this.save();
      return;
    }
    const receipt = await this.send(rb, 'unstake', 'Position aus dem Gauge holen (AERO-Rewards gehen an dein Wallet)', {
      to: rb.gauge,
      data: gaugeIface.encodeFunctionData('withdraw', [tokenId]),
    });
    await this.complete(rb, 'unstake', receipt);
  }

  private async stepWithdraw(rb: RebalanceState): Promise<void> {
    const tokenId = BigInt(rb.oldTokenId);
    const position = await this.npm.positions(tokenId);
    const liquidity: bigint = position.liquidity;
    if (liquidity === 0n && position.tokensOwed0 === 0n && position.tokensOwed1 === 0n) {
      // emptied outside the bot (e.g. by hand on aero.xyz): its tokens are no longer the bot's to move
      this.state.rebalance = undefined;
      this.state.outOfRangeSince = undefined;
      this.save();
      await this.out.notify(
        `Position #${tokenId} ist leer, sie wurde wohl von Hand aufgelöst. Ich breche den Rebalance ab und ` +
          'rühre die Tokens im Wallet nicht an. Trage eine neue POSITION_ID ein, wenn der Bot weitermachen soll.',
      );
      return;
    }
    const deadline = await this.deadline();
    const calls: string[] = [];
    if (liquidity > 0n) {
      const expected = await this.npm.decreaseLiquidity.staticCall(
        { tokenId, liquidity, amount0Min: 0n, amount1Min: 0n, deadline },
        { from: this.account },
      );
      calls.push(
        npmIface.encodeFunctionData('decreaseLiquidity', [
          {
            tokenId,
            liquidity,
            amount0Min: applySlippage(expected.amount0, this.cfg.slippagePercent),
            amount1Min: applySlippage(expected.amount1, this.cfg.slippagePercent),
            deadline,
          },
        ]),
      );
    }
    calls.push(
      npmIface.encodeFunctionData('collect', [
        { tokenId, recipient: this.account, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 },
      ]),
    );
    const receipt = await this.send(rb, 'withdraw', 'Liquidität abziehen und Gebühren einsammeln', {
      to: this.cfg.positionManager,
      data: npmIface.encodeFunctionData('multicall', [calls]),
    });
    await this.complete(rb, 'withdraw', receipt);
  }

  private async stepSwap(rb: RebalanceState): Promise<void> {
    const meta = await this.poolMeta(rb.pool);
    const pool = await this.readPool(rb.pool);
    const old = await this.npm.positions(BigInt(rb.oldTokenId));
    const width = this.cfg.rangeWidthPercent
      ? widthTicksFromPercent(this.cfg.rangeWidthPercent, meta.tickSpacing)
      : Number(old.tickUpper) - Number(old.tickLower);
    const range = computeRange(pool.tick, meta.tickSpacing, width);
    rb.tickLower = range.tickLower;
    rb.tickUpper = range.tickUpper;
    this.save();

    const swap = await this.planSwap(meta, pool, range.tickLower, range.tickUpper, BigInt(rb.budget0), BigInt(rb.budget1));
    if (!swap) {
      this.out.log('Kein Swap nötig, das Verhältnis passt schon.');
      rb.step = 'mint';
      this.save();
      return;
    }
    const tokenIn = swap.zeroForOne ? meta.token0 : meta.token1;
    const tokenOut = swap.zeroForOne ? meta.token1 : meta.token0;
    await this.ensureAllowance(rb, tokenIn, this.cfg.swapRouter, swap.amountIn, 'Router');
    const params = {
      tokenIn: tokenIn.address,
      tokenOut: tokenOut.address,
      tickSpacing: meta.tickSpacing,
      recipient: this.account,
      deadline: await this.deadline(),
      amountIn: swap.amountIn,
      amountOutMinimum: 0n,
      sqrtPriceLimitX96: 0n,
    };
    const expectedOut: bigint =
      swap.amountOut ?? (await this.router.exactInputSingle.staticCall(params, { from: this.account }));
    params.amountOutMinimum = applySlippage(expectedOut, this.cfg.slippagePercent);
    const label = `Tausche ${this.fmt(swap.amountIn, tokenIn)} gegen mindestens ${this.fmt(params.amountOutMinimum, tokenOut)}`;
    const request = { to: this.cfg.swapRouter, data: routerIface.encodeFunctionData('exactInputSingle', [params]) };
    let receipt: TransactionReceipt;
    try {
      receipt = await this.send(rb, 'swap', label, request, rb.normalSwapTip ? undefined : this.swapPriorityFee());
    } catch (error) {
      if (rb.pendingTx || rb.normalSwapTip || !/underpriced|tip too low|fee too low|priority fee/i.test(describeError(error))) {
        throw error;
      }
      this.out.warn('Die Node nimmt den Swap mit minimaler Priority-Fee nicht an. Ich sende ihn mit der üblichen Fee.');
      rb.normalSwapTip = true;
      receipt = await this.send(rb, 'swap', label, request);
    }
    await this.complete(rb, 'swap', receipt);
  }

  private async stepMint(rb: RebalanceState): Promise<void> {
    const meta = await this.poolMeta(rb.pool);
    const pool = await this.readPool(rb.pool);
    if (rb.tickLower === undefined || rb.tickUpper === undefined || !isInRange(pool.tick, rb.tickLower, rb.tickUpper)) {
      rb.replans = (rb.replans ?? 0) + 1;
      rb.step = 'swap';
      if (rb.replans > MAX_REPLANS) {
        rb.replans = 0;
        rb.retryAt = Date.now() + REPLAN_PAUSE_MS;
        this.save();
        await this.out.notify(
          'Der Preis springt ständig aus dem neuen Bereich. Ich warte 15 Minuten und plane dann neu ' +
            '(die Tokens liegen so lange im Wallet). Passiert das oft, wähle eine größere RANGE_BREITE_PROZENT.',
        );
        return;
      }
      this.out.warn('Der Preis hat den geplanten Bereich schon wieder verlassen. Ich plane Bereich und Swap neu.');
      this.save();
      return;
    }
    const [balance0, balance1] = await this.balances(meta);
    const amount0 = min(BigInt(rb.budget0), balance0);
    const amount1 = min(BigInt(rb.budget1), balance1);
    if (amount0 === 0n && amount1 === 0n) throw new Error('Im Wallet liegen keine Tokens für die neue Position.');
    await this.ensureAllowance(rb, meta.token0, this.cfg.positionManager, amount0, 'Position-Manager');
    await this.ensureAllowance(rb, meta.token1, this.cfg.positionManager, amount1, 'Position-Manager');
    const params = {
      token0: meta.token0.address,
      token1: meta.token1.address,
      tickSpacing: meta.tickSpacing,
      tickLower: rb.tickLower,
      tickUpper: rb.tickUpper,
      amount0Desired: amount0,
      amount1Desired: amount1,
      amount0Min: 0n,
      amount1Min: 0n,
      recipient: this.account,
      deadline: await this.deadline(),
      sqrtPriceX96: 0n,
    };
    const expected = await this.npm.mint.staticCall(params, { from: this.account });
    params.amount0Min = applySlippage(expected.amount0, this.cfg.slippagePercent);
    params.amount1Min = applySlippage(expected.amount1, this.cfg.slippagePercent);
    const receipt = await this.send(
      rb,
      'mint',
      `Neue Position anlegen: ${this.describeTicks(meta, rb.tickLower, rb.tickUpper)}`,
      { to: this.cfg.positionManager, data: npmIface.encodeFunctionData('mint', [params]) },
    );
    await this.complete(rb, 'mint', receipt);
  }

  private async stepStake(rb: RebalanceState): Promise<void> {
    const tokenId = BigInt(rb.newTokenId!);
    if (getAddress(await this.npm.ownerOf(tokenId)) === rb.gauge) {
      await this.finish(rb, true);
      return;
    }
    if (getAddress(await this.npm.getApproved(tokenId)) !== rb.gauge) {
      const approval = await this.send(rb, 'approve', 'Neue Position für das Gauge freigeben', {
        to: this.cfg.positionManager,
        data: npmIface.encodeFunctionData('approve', [rb.gauge, tokenId]),
      });
      await this.complete(rb, 'approve', approval);
    }
    const receipt = await this.send(rb, 'stake', 'Neue Position im Gauge staken', {
      to: rb.gauge,
      data: gaugeIface.encodeFunctionData('deposit', [tokenId]),
    });
    await this.complete(rb, 'stake', receipt);
  }

  /** Applies the result of a confirmed transaction. Nothing is changed before all of it is understood. */
  private async complete(rb: RebalanceState, kind: TxKind, receipt: TransactionReceipt): Promise<void> {
    const meta = await this.poolMeta(rb.pool);
    const token0 = meta.token0.address;
    const token1 = meta.token1.address;
    switch (kind) {
      case 'approve':
        rb.pendingTx = undefined;
        break;
      case 'unstake': {
        // fees still owed to the NFT are paid out on unstake; AERO rewards are not counted
        rb.pendingTx = undefined;
        rb.budget0 = (BigInt(rb.budget0) + netTokenFlow(receipt, token0, this.account, rb.pool)).toString();
        rb.budget1 = (BigInt(rb.budget1) + netTokenFlow(receipt, token1, this.account, rb.pool)).toString();
        rb.step = 'withdraw';
        break;
      }
      case 'withdraw': {
        const got0 = netTokenFlow(receipt, token0, this.account, rb.pool);
        const got1 = netTokenFlow(receipt, token1, this.account, rb.pool);
        const balances = await this.balances(meta);
        rb.pendingTx = undefined;
        this.addWithdrawn(rb, got0, got1, balances);
        this.out.log(`Abgezogen: ${this.fmt(got0, meta.token0)} und ${this.fmt(got1, meta.token1)}`);
        return;
      }
      case 'swap': {
        const delta0 = netTokenFlow(receipt, token0, this.account);
        const delta1 = netTokenFlow(receipt, token1, this.account);
        rb.pendingTx = undefined;
        rb.budget0 = max0(BigInt(rb.budget0) + delta0).toString();
        rb.budget1 = max0(BigInt(rb.budget1) + delta1).toString();
        rb.step = 'mint';
        this.out.log(`Getauscht: ${this.fmtSigned(delta0, meta.token0)}, ${this.fmtSigned(delta1, meta.token1)}`);
        break;
      }
      case 'mint': {
        const tokenId = mintedTokenId(receipt, this.cfg.positionManager, this.account);
        if (tokenId === undefined) throw new Error(`Neue Positions-ID nicht im Beleg ${receipt.hash} gefunden.`);
        const used0 = -netTokenFlow(receipt, token0, this.account);
        const used1 = -netTokenFlow(receipt, token1, this.account);
        rb.pendingTx = undefined;
        rb.newTokenId = tokenId.toString();
        this.state.leftover0 = max0(BigInt(rb.budget0) - used0).toString();
        this.state.leftover1 = max0(BigInt(rb.budget1) - used1).toString();
        rb.budget0 = '0';
        rb.budget1 = '0';
        this.out.log(`Neue Position #${tokenId}: ${this.fmt(used0, meta.token0)} und ${this.fmt(used1, meta.token1)} eingezahlt.`);
        if (!rb.stakeAfter) {
          await this.finish(rb, false);
          return;
        }
        rb.step = 'stake';
        break;
      }
      case 'stake':
        rb.pendingTx = undefined;
        await this.finish(rb, true);
        return;
    }
    this.save();
  }

  /** Adds withdrawn tokens and earlier leftovers to the budget of the new position. */
  private addWithdrawn(rb: RebalanceState, got0: bigint, got1: bigint, [balance0, balance1]: [bigint, bigint]): void {
    rb.budget0 = min(BigInt(rb.budget0) + got0 + BigInt(this.state.leftover0), balance0).toString();
    rb.budget1 = min(BigInt(rb.budget1) + got1 + BigInt(this.state.leftover1), balance1).toString();
    this.state.leftover0 = '0';
    this.state.leftover1 = '0';
    rb.step = 'swap';
    this.save();
  }

  private async finish(rb: RebalanceState, staked: boolean): Promise<void> {
    const meta = await this.poolMeta(rb.pool);
    const newTokenId = rb.newTokenId!;
    this.state.history = [
      ...this.state.history,
      { at: Date.now(), oldTokenId: rb.oldTokenId, newTokenId, tickLower: rb.tickLower!, tickUpper: rb.tickUpper! },
    ].slice(-50);
    this.state.tokenId = newTokenId;
    this.state.rebalance = undefined;
    this.state.outOfRangeSince = undefined;
    this.previewShown = false;
    this.limitNotified = false;
    this.save();
    const rest = `${this.fmt(BigInt(this.state.leftover0), meta.token0)} und ${this.fmt(BigInt(this.state.leftover1), meta.token1)}`;
    await this.out.notify(
      `✅ Rebalance fertig. Neue Position #${newTokenId}${staked ? ' (gestaked)' : ''}: ` +
        `${this.describeTicks(meta, rb.tickLower!, rb.tickUpper!)}. Rest im Wallet für den nächsten Rebalance: ${rest}.`,
    );
  }

  private async handleFailure(rb: RebalanceState, error: unknown): Promise<void> {
    this.failures++;
    const message = describeError(error);
    if (rb.step === 'stake' && this.failures >= 3) {
      await this.out.notify(
        `Staking der neuen Position klappt nicht (${message}). Sie bleibt ungestaked und verdient Handelsgebühren; ` +
          'du kannst sie auf aero.xyz selbst staken.',
      );
      await this.finish(rb, false);
      return;
    }
    if (this.failures >= MAX_FAILURES) {
      this.paused = `${this.failures} Fehler beim Schritt „${STEP_NAMES[rb.step]}“`;
      await this.out.notify(
        `❌ Rebalance angehalten: ${this.paused}. Letzter Fehler: ${message}. Die Tokens liegen in deinem Wallet ` +
          'bzw. noch in der Position. Behebe die Ursache und starte den Bot neu, er macht an derselben Stelle weiter.',
      );
      return;
    }
    this.out.warn(
      `Schritt „${STEP_NAMES[rb.step]}“ fehlgeschlagen (${this.failures}/${MAX_FAILURES}): ${message}. ` +
        'Neuer Versuch beim nächsten Durchlauf.',
    );
  }

  /** Looks up a transaction that was signed earlier (before a restart or a timeout). */
  private async settlePending(rb: RebalanceState): Promise<boolean> {
    const pending = rb.pendingTx!;
    const result = await this.chain.checkPending(pending);
    switch (result.status) {
      case 'success':
        await this.complete(rb, pending.kind, result.receipt);
        return true;
      case 'reverted':
        rb.pendingTx = undefined;
        this.save();
        throw new RevertedError(pending.hash, this.chain.txLink(pending.hash));
      case 'dropped':
        rb.pendingTx = undefined;
        // a swap with the minimal priority fee that never got in (busy chain): next time with the normal fee
        if (pending.kind === 'swap') rb.normalSwapTip = true;
        this.save();
        this.out.warn(`Transaktion ${pending.hash} wurde nicht ausgeführt. Ich sende den Schritt neu.`);
        return true;
      case 'unconfirmed':
        this.throttledLog(`Transaktion ${this.chain.txLink(pending.hash)} ist im Block, die Node liefert den Beleg noch nicht.`);
        return false;
      case 'pending':
        if (!pending.cancelSentAt && Date.now() - pending.sentAt > STUCK_MS) {
          const hash = await this.chain.cancel(pending);
          pending.cancelSentAt = Date.now();
          this.save();
          this.out.warn(`Transaktion hängt seit über 15 min. Ersatz-Transaktion zum Abbrechen: ${this.chain.txLink(hash)}`);
        } else {
          this.throttledLog(`Warte auf Bestätigung von ${this.chain.txLink(pending.hash)}`);
        }
        return false;
    }
  }

  private async send(
    rb: RebalanceState,
    kind: TxKind,
    label: string,
    request: TransactionRequest,
    priorityFeeWei?: bigint,
  ): Promise<TransactionReceipt> {
    try {
      return await this.chain.send(request, {
        label,
        priorityFeeWei,
        extraGas: SETTLING_KINDS.has(kind) ? GAUGE_SETTLE_GAS : 0n,
        onSigned: (tx) => {
          rb.pendingTx = { kind, ...tx, sentAt: Date.now() };
          this.save();
        },
        onBroadcastFailed: () => {
          rb.pendingTx = undefined;
          this.save();
        },
      });
    } catch (error) {
      if (error instanceof RevertedError) {
        rb.pendingTx = undefined;
        this.save();
      }
      throw error;
    }
  }

  private async ensureAllowance(
    rb: RebalanceState,
    token: TokenInfo,
    spender: string,
    amount: bigint,
    spenderName: string,
  ): Promise<void> {
    if (amount === 0n) return;
    const erc20 = new Contract(token.address, ERC20_ABI, this.chain.provider);
    const current: bigint = await erc20.allowance(this.account, spender);
    if (current >= amount) return;
    const approve = (value: bigint) => ({ to: token.address, data: erc20Iface.encodeFunctionData('approve', [spender, value]) });
    if (current > 0n) {
      try {
        await this.chain.provider.estimateGas({ ...approve(amount), from: this.account });
      } catch {
        // tokens like USDT only accept a new allowance after it was set to 0
        const reset = await this.send(rb, 'approve', `${token.symbol}-Freigabe zurücksetzen`, approve(0n));
        await this.complete(rb, 'approve', reset);
      }
    }
    const receipt = await this.send(rb, 'approve', `${token.symbol} für den ${spenderName} freigeben`, approve(amount));
    await this.complete(rb, 'approve', receipt);
  }

  // ---------------------------------------------------------------- swap planning

  /** Decides direction and size of the swap so the budget matches the new range. Null if no swap is needed. */
  private async planSwap(
    meta: PoolMeta,
    pool: PoolView,
    tickLower: number,
    tickUpper: number,
    budget0: bigint,
    budget1: bigint,
  ): Promise<SwapDecision | null> {
    const sqrtP = sqrtPriceX96ToNumber(pool.sqrtPriceX96);
    const sqrtA = sqrtPriceAtTick(tickLower);
    const sqrtB = sqrtPriceAtTick(tickUpper);
    const x0 = Number(budget0);
    const x1 = Number(budget1);
    const total = valueInToken1(x0, x1, sqrtP);
    if (!(total > 0)) throw new Error('Kein Guthaben für die neue Position.');

    const plan = estimateSwap(x0, x1, sqrtP, sqrtA, sqrtB, pool.fee / 1_000_000);
    const available = plan.zeroForOne ? budget0 : budget1;
    const isDust = (amount: bigint) =>
      amount === 0n || (plan.zeroForOne ? Number(amount) * sqrtP * sqrtP : Number(amount)) < total * DUST_FRACTION;

    let amountIn = toBigIntFloor(plan.amountIn, available);
    let quoted: bigint | undefined;
    for (let round = 0; round < 4; round++) {
      if (isDust(amountIn)) return null;
      const quote = await this.quote(meta, plan.zeroForOne, amountIn);
      if (!quote) return { zeroForOne: plan.zeroForOne, amountIn };
      quoted = quote.amountOut;
      const next = refineSwap(
        x0,
        x1,
        { zeroForOne: plan.zeroForOne, amountIn: Number(amountIn) },
        Number(quote.amountOut),
        sqrtPriceX96ToNumber(quote.sqrtPriceX96After),
        sqrtA,
        sqrtB,
      );
      const nextAmount = toBigIntFloor(next.amountIn, available);
      const diff = nextAmount > amountIn ? nextAmount - amountIn : amountIn - nextAmount;
      if (diff * 2000n <= amountIn) break; // less than 0.05 % change
      amountIn = nextAmount;
      quoted = undefined;
    }
    if (isDust(amountIn)) return null;
    if (quoted === undefined) quoted = (await this.quote(meta, plan.zeroForOne, amountIn))?.amountOut;
    return { zeroForOne: plan.zeroForOne, amountIn, amountOut: quoted };
  }

  private async quote(
    meta: PoolMeta,
    zeroForOne: boolean,
    amountIn: bigint,
  ): Promise<{ amountOut: bigint; sqrtPriceX96After: bigint } | undefined> {
    const tokenIn = zeroForOne ? meta.token0.address : meta.token1.address;
    try {
      const result = await this.quoter.quoteExactInputSingleV3.staticCall(meta.address, tokenIn, amountIn, 0n, {
        from: this.account,
      });
      return { amountOut: result.amountOut, sqrtPriceX96After: result.sqrtPriceX96After };
    } catch (error) {
      if (!this.quoterWarned) {
        this.quoterWarned = true;
        this.out.warn(`Quoter nicht verfügbar (${describeError(error)}). Ich rechne ohne Preiswirkung des Swaps.`);
      }
      return undefined;
    }
  }

  // ---------------------------------------------------------------- test mode

  private async preview(position: PositionView, meta: PoolMeta, pool: PoolView, stakeAfter: boolean): Promise<void> {
    if (this.previewShown) {
      this.throttledLog('TESTMODUS: Ein Rebalance wäre jetzt fällig (Details siehe oben).');
      return;
    }
    this.previewShown = true;
    const amounts = amountsOutOfRange(Number(position.liquidity), pool.tick, position.tickLower, position.tickUpper);
    const limit = 1n << 255n;
    const budget0 = toBigIntFloor(amounts.amount0, limit) + position.tokensOwed0 + BigInt(this.state.leftover0);
    const budget1 = toBigIntFloor(amounts.amount1, limit) + position.tokensOwed1 + BigInt(this.state.leftover1);
    const width = this.cfg.rangeWidthPercent
      ? widthTicksFromPercent(this.cfg.rangeWidthPercent, meta.tickSpacing)
      : position.tickUpper - position.tickLower;
    const range = computeRange(pool.tick, meta.tickSpacing, width);
    let swapText = 'kein Swap nötig';
    try {
      const swap = await this.planSwap(meta, pool, range.tickLower, range.tickUpper, budget0, budget1);
      if (swap) {
        const tokenIn = swap.zeroForOne ? meta.token0 : meta.token1;
        const tokenOut = swap.zeroForOne ? meta.token1 : meta.token0;
        const out = swap.amountOut === undefined ? '?' : this.fmt(swap.amountOut, tokenOut);
        swapText = `${this.fmt(swap.amountIn, tokenIn)} gegen ca. ${out}`;
      }
    } catch (error) {
      swapText = `Berechnung fehlgeschlagen: ${describeError(error)}`;
    }
    const steps = [
      position.staked ? 'Position aus dem Gauge holen (AERO-Rewards gehen an dein Wallet)' : undefined,
      `Liquidität abziehen: ca. ${this.fmt(budget0, meta.token0)} und ${this.fmt(budget1, meta.token1)}`,
      `tauschen: ${swapText}`,
      `neue Position anlegen: ${this.describeTicks(meta, range.tickLower, range.tickUpper)}`,
      stakeAfter ? 'neue Position im Gauge staken' : undefined,
    ].filter((step): step is string => step !== undefined);
    await this.out.notify(
      [
        `TESTMODUS: Position #${position.tokenId} ist ${this.oneShot ? '' : `seit über ${this.cfg.waitMinutes} min `}` +
          'aus dem Bereich. Ein echter Lauf würde jetzt:',
        ...steps.map((step, index) => `  ${index + 1}. ${step}`),
        'Mit TESTMODUS=nein in der .env führt der Bot das wirklich aus.',
      ].join('\n'),
    );
  }

  // ---------------------------------------------------------------- reading

  private async findPosition(): Promise<bigint> {
    const candidates: bigint[] = [];
    const count = Number(await this.npm.balanceOf(this.account));
    for (let index = 0; index < Math.min(count, 100); index++) {
      const tokenId: bigint = await this.npm.tokenOfOwnerByIndex(this.account, index);
      const position = await this.npm.positions(tokenId);
      if (position.liquidity === 0n) continue;
      if (this.cfg.poolAddress) {
        const pool = getAddress(await this.factory!.getPool(position.token0, position.token1, position.tickSpacing));
        if (pool !== this.cfg.poolAddress) continue;
      }
      candidates.push(tokenId);
    }
    if (this.cfg.poolAddress) {
      const gauge = getAddress(await new Contract(this.cfg.poolAddress, POOL_ABI, this.chain.provider).gauge());
      if (gauge !== ZeroAddress) {
        const staked: bigint[] = await new Contract(gauge, GAUGE_ABI, this.chain.provider).stakedValues(this.account);
        candidates.push(...staked);
      }
    }
    if (candidates.length === 1) return candidates[0]!;
    if (candidates.length === 0) {
      throw new ConfigError(
        'Keine Position gefunden. Trage POSITION_ID ein (die Nummer der Position auf aero.xyz). ' +
          'Gestakte Positionen findet der Bot nur mit POSITION_ID oder POOL_ADRESSE.',
      );
    }
    throw new ConfigError(
      `Mehrere Positionen gefunden: ${candidates.map((id) => `#${id}`).join(', ')}. Trage die gewünschte als POSITION_ID ein.`,
    );
  }

  private async readPosition(tokenId: bigint): Promise<PositionView> {
    let position;
    try {
      position = await this.npm.positions(tokenId);
    } catch (error) {
      if (!isError(error, 'CALL_EXCEPTION')) throw error;
      throw new ConfigError(
        `Position #${tokenId} gibt es im Aero-Position-Manager auf ${this.chain.chainName} nicht. ` +
          'Alte Aerodrome-/Velodrome-Positionen musst du zuerst auf aero.xyz migrieren.',
      );
    }
    const pool = getAddress(await this.factory!.getPool(position.token0, position.token1, position.tickSpacing));
    const gauge = getAddress(await new Contract(pool, POOL_ABI, this.chain.provider).gauge());
    const owner = getAddress(await this.npm.ownerOf(tokenId));
    return {
      tokenId,
      tickLower: Number(position.tickLower),
      tickUpper: Number(position.tickUpper),
      liquidity: position.liquidity,
      tokensOwed0: position.tokensOwed0,
      tokensOwed1: position.tokensOwed1,
      pool,
      gauge,
      owner,
      staked: gauge !== ZeroAddress && owner === gauge,
    };
  }

  private async assertOwnership(position: PositionView): Promise<void> {
    if (position.owner === this.account) return;
    if (position.staked) {
      const gauge = new Contract(position.gauge, GAUGE_ABI, this.chain.provider);
      if (await gauge.stakedContains(this.account, position.tokenId)) return;
    }
    throw new ConfigError(`Position #${position.tokenId} gehört nicht zur Wallet ${this.account}.`);
  }

  private async readPool(address: string): Promise<PoolView> {
    const pool = new Contract(address, POOL_ABI, this.chain.provider);
    const [slot0, fee] = await Promise.all([pool.slot0(), pool.fee()]);
    return { sqrtPriceX96: slot0.sqrtPriceX96, tick: Number(slot0.tick), fee: Number(fee) };
  }

  private async poolMeta(address: string): Promise<PoolMeta> {
    const cached = this.pools.get(address);
    if (cached) return cached;
    const pool = new Contract(address, POOL_ABI, this.chain.provider);
    const [token0, token1, tickSpacing] = await Promise.all([pool.token0(), pool.token1(), pool.tickSpacing()]);
    const meta: PoolMeta = {
      address,
      token0: await this.tokenInfo(getAddress(token0)),
      token1: await this.tokenInfo(getAddress(token1)),
      tickSpacing: Number(tickSpacing),
    };
    this.pools.set(address, meta);
    return meta;
  }

  private async tokenInfo(address: string): Promise<TokenInfo> {
    const cached = this.tokens.get(address);
    if (cached) return cached;
    const token = new Contract(address, ERC20_ABI, this.chain.provider);
    let symbol = `${address.slice(0, 6)}…`;
    try {
      symbol = await token.symbol();
    } catch {
      // some tokens return bytes32 instead of a string
    }
    const info = { address, symbol, decimals: Number(await token.decimals()) };
    this.tokens.set(address, info);
    return info;
  }

  private async balances(meta: PoolMeta): Promise<[bigint, bigint]> {
    const read = (token: TokenInfo) =>
      new Contract(token.address, ERC20_ABI, this.chain.provider).balanceOf(this.account) as Promise<bigint>;
    return Promise.all([read(meta.token0), read(meta.token1)]);
  }

  /** Minimum stake time of the gauge (unstaking earlier forfeits the AERO earned since staking). */
  private async penaltyWindow(
    position: PositionView,
  ): Promise<{ blocksLeft: bigint; blocksStaked: bigint; endBlock: bigint } | undefined> {
    try {
      const provider = this.chain.provider;
      const gauge = new Contract(position.gauge, GAUGE_ABI, provider);
      const [factoryAddress, depositBlock, blockNumber] = await Promise.all([
        gauge.gaugeFactory(),
        gauge.depositBlock(position.tokenId),
        provider.getBlockNumber(),
      ]);
      const config = await new Contract(factoryAddress, GAUGE_FACTORY_ABI, provider).effectivePenaltyConfig(position.gauge);
      if (config.penaltyRate === 0n || config.minStakeBlocks === 0n) return undefined;
      const endBlock = BigInt(depositBlock) + BigInt(config.minStakeBlocks);
      const now = BigInt(blockNumber);
      return { blocksLeft: now < endBlock ? endBlock - now : 0n, blocksStaked: now - BigInt(depositBlock), endBlock };
    } catch (error) {
      this.out.warn(`Mindest-Stakezeit konnte nicht geprüft werden: ${describeError(error)}`);
      return undefined;
    }
  }

  private async gasAcceptable(): Promise<boolean> {
    if (this.cfg.maxGasGwei <= 0) return true;
    const baseFee = await this.chain.baseFee();
    if (baseFee <= parseUnits(this.cfg.maxGasGwei.toFixed(9), 'gwei')) return true;
    this.throttledLog(`Gas gerade zu teuer (${formatUnits(baseFee, 'gwei')} gwei > MAX_GASPREIS_GWEI). Ich warte.`);
    return false;
  }

  private async deadline(): Promise<bigint> {
    const block = await this.chain.provider.getBlock('latest');
    const now = block?.timestamp ?? Math.floor(Date.now() / 1000);
    return BigInt(now + DEADLINE_SECONDS);
  }

  /**
   * Swaps go out with a priority fee of 1 wei (or SWAP_PRIORITY_FEE_GWEI): Aero charges an "MEV tax"
   * on swaps that pay more priority fee than ordinary users.
   */
  private swapPriorityFee(): bigint {
    const configured = parseUnits(this.cfg.swapPriorityFeeGwei.toFixed(9), 'gwei');
    return configured > 0n ? configured : 1n;
  }

  // ---------------------------------------------------------------- output

  private describeRange(meta: PoolMeta, pool: PoolView, tickLower: number, tickUpper: number): string {
    const price = humanPrice(sqrtPriceX96ToNumber(pool.sqrtPriceX96), meta.token0.decimals, meta.token1.decimals);
    return `Preis ${formatPrice(price)} ${meta.token1.symbol} je ${meta.token0.symbol}, Bereich ${this.describeTicks(meta, tickLower, tickUpper)}`;
  }

  private describeTicks(meta: PoolMeta, tickLower: number, tickUpper: number): string {
    const low = humanPrice(sqrtPriceAtTick(tickLower), meta.token0.decimals, meta.token1.decimals);
    const high = humanPrice(sqrtPriceAtTick(tickUpper), meta.token0.decimals, meta.token1.decimals);
    return `${formatPrice(low)} bis ${formatPrice(high)} ${meta.token1.symbol} je ${meta.token0.symbol}`;
  }

  private fmt(amount: bigint, token: TokenInfo): string {
    return `${formatAmount(amount, token.decimals)} ${token.symbol}`;
  }

  private fmtSigned(amount: bigint, token: TokenInfo): string {
    return `${amount > 0n ? '+' : amount < 0n ? '−' : ''}${this.fmt(amount < 0n ? -amount : amount, token)}`;
  }

  private heartbeat(message: string): void {
    if (Date.now() - this.lastHeartbeat < HEARTBEAT_MS) return;
    this.lastHeartbeat = Date.now();
    this.out.log(message);
  }

  private throttledLog(message: string): void {
    const now = Date.now();
    if (message === this.lastThrottled.message && now - this.lastThrottled.at < 5 * 60_000) return;
    this.lastThrottled = { message, at: now };
    this.out.log(message);
  }

  private save(): void {
    this.store.save(this.state);
  }
}

function formatPrice(value: number): string {
  return value.toLocaleString('de-DE', { maximumSignificantDigits: 6 });
}

function formatAmount(amount: bigint, decimals: number): string {
  const value = Number(formatUnits(amount, decimals));
  if (value !== 0 && Math.abs(value) < 0.000001) return 'unter 0,000001';
  return value.toLocaleString('de-DE', { maximumSignificantDigits: 6 });
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function max0(value: bigint): bigint {
  return value > 0n ? value : 0n;
}
