import {
  Contract,
  Interface,
  type TransactionReceipt,
  type TransactionRequest,
  ZeroAddress,
  formatEther,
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
import {
  type Chain,
  PendingError,
  RevertedError,
  describeError,
  incomingTransfers,
  isNoAnswer,
  mintedTokenId,
  netTokenFlow,
} from './chain.ts';
import { type Apr, AprReader, type Prices, REWARD_TOKENS, aprOf, isDefinite, liquidityUnitValue } from './apr.ts';
import { type Config, ConfigError } from './config.ts';
import {
  amountsForLiquidity,
  applySlippage,
  estimateSwap,
  humanPrice,
  isInRange,
  rangeFromPercent,
  rangeWidthPercent,
  refineSwap,
  sqrtPriceAtTick,
  sqrtPriceX96ToNumber,
  symmetricPercent,
  toBigIntFloor,
  valueInToken1,
} from './math.ts';
import type { Notifier } from './notify.ts';
import { type PnlValue, addSample, emptyStats, profitAndLoss } from './pnl.ts';
import { PriceOracle } from './prices.ts';
import { type BotState, type RebalanceState, type StateStore, type Step, type TxKind, emptyState } from './state.ts';

const npmIface = new Interface(POSITION_MANAGER_ABI);
const gaugeIface = new Interface(GAUGE_ABI);
const routerIface = new Interface(ROUTER_ABI);
const erc20Iface = new Interface(ERC20_ABI);

const MAX_UINT128 = (1n << 128n) - 1n;
const DEADLINE_SECONDS = 600;
const MAX_FAILURES = 5;
/** After so many tries in a row without an answer from the network the user hears that an operation hangs. */
const NO_ANSWER_NOTIFY = 15;
const MAX_REPLANS = 3;
/** Pause after the price left the planned range several times in a row (avoids swapping back and forth). */
const REPLAN_PAUSE_MS = 15 * 60_000;
const STUCK_MS = 15 * 60_000;
/**
 * A transaction counts as replaced only if it still looks so this long after the first time: a node behind a
 * load balancer that lags a few blocks can show the nonce as used but not yet know the receipt. Sending the
 * step again in that moment would run it twice (a second swap).
 */
const DROPPED_CONFIRM_MS = 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const HEARTBEAT_MS = 10 * 60_000;
/** Swaps smaller than this share of the position value are skipped (the rest stays in the wallet). */
const DUST_FRACTION = 0.001;
/** Rough gas of a compound, to see whether the fees or rewards are worth it. */
const COMPOUND_GAS_UNSTAKED = 900_000n;
const COMPOUND_GAS_STAKED = 2_200_000n;
/**
 * Pools with a gauge settle emissions once per block (on stake, unstake and swaps that cross a tick) and relay
 * a report to the gauge tape with a 200k gas cap. An estimate made in a block in which the pool has already
 * settled misses that path, so these transactions get extra gas. Unused gas is not charged.
 */
const GAUGE_SETTLE_GAS = 300_000n;
const SETTLING_KINDS: ReadonlySet<TxKind> = new Set(['unstake', 'swap', 'swapReward', 'stake']);
/** Position NFTs looked at when searching the wallet for the position (newest first). */
const DISCOVERY_LIMIT = 200;

export const STEP_NAMES: Record<Step, string> = {
  unstake: 'aus dem Gauge holen',
  withdraw: 'Liquidität abziehen',
  collect: 'Gebühren einsammeln',
  swapReward: 'AERO-Rewards tauschen',
  swap: 'tauschen',
  mint: 'neue Position anlegen',
  increase: 'in die Position einzahlen',
  stake: 'Position staken',
};

/** Wording of hints that tell the user where to change something. */
const HINTS = {
  cli: {
    observeMode: 'TESTMODUS',
    otherPosition: 'Trage eine andere POSITION_ID ein.',
    newPosition: 'Trage eine neue POSITION_ID ein, wenn der Bot weitermachen soll.',
    goLive: 'Mit TESTMODUS=nein in der .env führt der Bot das wirklich aus.',
    paused: 'Nach dem Beheben der Ursache neu starten.',
    resume: 'Behebe die Ursache und starte den Bot neu, er macht an derselben Stelle weiter.',
    widerRange: 'wähle eine größere RANGE_BREITE_PROZENT',
    openInObserveMode: 'Im TESTMODUS wird er nicht fortgesetzt.',
  },
  app: {
    observeMode: 'Nur beobachten',
    otherPosition: 'Füge in der App eine andere Position hinzu.',
    newPosition: 'Füge die neue Position in der App hinzu, wenn der Bot weitermachen soll.',
    goLive: 'Im Modus „Automatisch“ führt der Bot das wirklich aus.',
    paused: 'Nach dem Beheben der Ursache in der App auf „Fortsetzen“ tippen.',
    resume: 'Behebe die Ursache und tippe in der App auf „Fortsetzen“, der Bot macht an derselben Stelle weiter.',
    widerRange: 'stelle eine breitere Range ein',
    openInObserveMode: 'Er läuft nur im Modus „Automatisch“ weiter.',
  },
} as const;

export interface RebalancerOptions {
  /** Single status check: shows the plan at once instead of waiting WARTEZEIT_MINUTEN. */
  oneShot?: boolean;
  /** Where the user changes settings (command line or app); only changes the wording of hints. */
  ui?: 'cli' | 'app';
}

/** A range with its bounds as human prices (token1 per token0). */
export interface RangeView {
  tickLower: number;
  tickUpper: number;
  priceLower: number;
  priceUpper: number;
  /** (upper price / lower price − 1) × 100 */
  widthPercent: number;
}

/** Range presets the app shows with their APR (like aero.xyz). */
export const APR_PRESETS = [0.5, 1.5, 3.5];

export interface AprRange extends RangeView {
  below: number;
  above: number;
  aero?: number;
  fees?: number;
  /** Where the range comes from: preset, the start position, the manual setting or a value typed in the app. */
  source: 'vorschlag' | 'start' | 'manuell' | 'eingabe';
}

/** APR of the position and of possible ranges for the next rebalance. */
export interface AprView {
  updatedAt: number;
  rewardSymbol: string;
  /** What the position earns now: AERO if staked, fees if not, nothing out of range. */
  current: Apr & { earning: 'aero' | 'gebuehren' | 'nichts'; perDayUsd?: number; valueUsd?: number };
  ranges: AprRange[];
  /** Value the range figures are computed for (the position, or 1000 $ for an empty one). */
  referenceUsd?: number;
  /** Length of the measuring window of emissions and fees in hours. */
  windowHours?: number;
  notes: string[];
}

/** What the app shows about a position. Amounts and prices in human units. */
export interface PositionView {
  tokenId: string;
  pool: string;
  token0: string;
  token1: string;
  tickSpacing: number;
  price: number;
  range: RangeView;
  inRange: boolean;
  empty: boolean;
  staked: boolean;
  hasGauge: boolean;
  amount0: number;
  amount1: number;
  /** Trading fees not collected yet (unstaked positions). */
  fees0: number;
  fees1: number;
  /** Value of position and open fees in token1. */
  value: number;
  /** Rewards the gauge would pay out now (staked positions only). */
  rewards?: number;
  /** Fees or rewards could not be read this time (RPC hiccup): unknown, not zero. */
  earningsUnknown?: boolean;
  rewardSymbol?: string;
  start?: RangeView & { percent: number };
  /** Range the next rebalance would use at the current price. */
  next: RangeView & { manual: boolean; below: number; above: number };
  /** End of the minimum stake time; unstaking earlier forfeits the rewards. */
  penaltyEndBlock?: string;
  /** Value of position, open fees, rewards and leftovers in the unit of the profit and loss. */
  totalValue?: number;
  unit?: string;
  pnl?: PnlValue[];
  apr?: AprView;
  updatedAt: number;
}

export interface BotStatus {
  tokenId?: string;
  position?: PositionView;
  outOfRangeSince?: number;
  rebalance?: {
    kind: 'rebalance' | 'compound';
    step: Step;
    stepName: string;
    startedAt: number;
    manual: boolean;
    pendingTx?: string;
    retryAt?: number;
  };
  paused?: string;
  manualRequested: boolean;
  compound: { hours: number; last?: number; next?: number; requested: boolean };
  leftover0?: number;
  leftover1?: number;
  gasEth?: number;
  history: {
    kind: 'rebalance' | 'compound';
    at: number;
    oldTokenId: string;
    newTokenId: string;
    priceLower?: number;
    priceUpper?: number;
    manual: boolean;
  }[];
}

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

interface PositionData {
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
  /** In this wallet, or staked in the gauge for this wallet (not for another one it was sent to). */
  mine: boolean;
}

/** The position manager does not know the position (any more): never minted here, or burned on aero.xyz. */
class PositionGoneError extends ConfigError {}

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
  private oracle?: PriceOracle;
  private aprReader?: AprReader;
  private spacings?: number[];
  private readonly tokens = new Map<string, TokenInfo>();
  private readonly pools = new Map<string, PoolMeta>();
  private failures = 0;
  /** Tries in a row that failed for lack of an answer from the network (they never stop the bot). */
  private noAnswer = 0;
  private paused?: string;
  private previewShown = false;
  private compoundPreviewShown = false;
  private limitNotified = false;
  private quoterWarned = false;
  private lastHeartbeat = 0;
  /** When a repeated message was last logged, by key (messages with changing numbers keep one key). */
  private throttled = new Map<string, number>();
  private manualRequested = false;
  private compoundRequested = false;
  private view?: PositionView;
  private readonly gasRecorded = new Set<string>();
  private readonly oneShot: boolean;
  private readonly hints: (typeof HINTS)['cli' | 'app'];

  constructor(
    private readonly cfg: Config,
    private readonly chain: Chain,
    private readonly store: StateStore,
    private readonly out: Notifier,
    private readonly account: string,
    options: RebalancerOptions = {},
  ) {
    this.oneShot = options.oneShot ?? false;
    this.hints = HINTS[options.ui ?? 'cli'];
    this.npm = new Contract(cfg.positionManager, POSITION_MANAGER_ABI, chain.provider);
    this.router = new Contract(cfg.swapRouter, ROUTER_ABI, chain.provider);
    this.quoter = new Contract(cfg.quoter, QUOTER_ABI, chain.provider);
  }

  async init(): Promise<void> {
    const provider = this.chain.provider;
    if ((await provider.getCode(this.cfg.positionManager)) === '0x') {
      throw new ConfigError(
        `Auf ${this.chain.chainName} gibt es unter ${this.cfg.positionManager} keinen Aero-Position-Manager. Stimmt die RPC-URL?`,
      );
    }
    const factoryAddress = getAddress(await this.npm.factory());
    if (getAddress(await this.router.factory()) !== factoryAddress) {
      throw new ConfigError('Router und Position-Manager gehören zu verschiedenen Factories. Prüfe ROUTER_ADRESSE.');
    }
    this.factory = new Contract(factoryAddress, FACTORY_ABI, provider);
    this.oracle = new PriceOracle(provider, this.factory, this.chain.chainId);
    this.aprReader = new AprReader(provider, factoryAddress);

    this.state = this.store.load();
    const chainId = this.chain.chainId.toString();
    const account = getAddress(this.account);
    const otherChain = this.state.chainId !== undefined && this.state.chainId !== chainId;
    const otherWallet = this.state.account !== undefined && this.state.account !== account;
    if (otherChain || otherWallet) {
      if (this.state.rebalance) {
        throw new ConfigError(
          `Hier ist noch ein Rebalance offen, der zu ${otherChain ? `Chain ${this.state.chainId}` : `Wallet ${this.state.account}`} gehört. ` +
            `Er kann nur dort fertig laufen: wechsle zurück zu ${otherChain ? 'diesem Netzwerk' : 'dieser Wallet'}.`,
        );
      }
      // another wallet or chain: nothing of the old state applies (position, leftovers, profit and loss)
      this.state = emptyState();
    }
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
    this.state.chainId = chainId;
    this.state.account = account;
    if (!this.state.tokenId) {
      const found = await this.findPosition();
      this.state.tokenId = found.toString();
      this.out.log(`Position #${found} automatisch gefunden.`);
    }
    let position: PositionData;
    try {
      position = await this.readPosition(BigInt(this.state.tokenId));
    } catch (error) {
      position = this.withoutOldPosition(error);
    }
    if (!this.state.rebalance) await this.assertOwnership(position);
    if (this.state.pool && this.state.pool !== position.pool) {
      this.state.leftover0 = '0';
      this.state.leftover1 = '0';
    }
    this.state.pool = position.pool;
    // during an open rebalance this is still the old position, whose range is intact
    this.state.start ??= {
      tokenId: position.tokenId.toString(),
      tickLower: position.tickLower,
      tickUpper: position.tickUpper,
      at: Date.now(),
    };
    this.state.start.percent ??= symmetricPercent(this.state.start.tickLower, this.state.start.tickUpper);
    this.state.lastCompoundAt ??= Date.now();

    const meta = await this.poolMeta(position.pool);
    const pool = await this.readPool(position.pool);
    this.oracle.learn([meta.token0, meta.token1]);
    if (!this.state.stats) {
      const dollars = (await this.oracle.usd(meta.token1.address)) !== undefined;
      this.state.stats = emptyStats(dollars ? 'USD' : meta.token1.symbol, Date.now());
    }
    this.save();

    const balance = await provider.getBalance(this.account);
    this.out.log(
      `Aero-Rebalancer auf ${this.chain.chainName} | Wallet ${this.account} | ` +
        (this.cfg.testMode ? `${this.hints.observeMode}: es werden keine Transaktionen gesendet` : 'LIVE: der Bot handelt selbst'),
    );
    this.out.log(
      `Position #${position.tokenId}: ${meta.token0.symbol}/${meta.token1.symbol}, Tick-Spacing ${meta.tickSpacing}, ` +
        `${position.staked ? 'im Gauge gestaked' : 'nicht gestaked'}`,
    );
    this.out.log(this.describeRange(meta, pool, position.tickLower, position.tickUpper));
    this.out.log(`Range beim Rebalance: ${this.describeRangeSetting()}`);
    this.out.log(
      this.cfg.compoundHours > 0
        ? `Auto-Compound: spätestens alle ${formatNumber(this.cfg.compoundHours)} h`
        : 'Auto-Compound: aus',
    );
    this.out.log(`Guthaben für Gas: ${formatUnits(balance, 18)}`);
    await this.buildView(position, meta, pool);
    const apr = this.view?.apr;
    if (apr && (apr.current.aero !== undefined || apr.current.fees !== undefined)) {
      this.out.log(
        `APR jetzt: AERO-Rewards (gestaked) ${formatApr(apr.current.aero)}, Handelsgebühren (ungestaked) ${formatApr(apr.current.fees)}`,
      );
    }
    if (this.state.rebalance) {
      this.out.log(
        `Ein unterbrochener ${this.operationName(this.state.rebalance)} wird fortgesetzt ` +
          `(Schritt: ${STEP_NAMES[this.state.rebalance.step]}).`,
      );
    }
  }

  /** One check. Called every PRUEF_INTERVALL_SEKUNDEN. */
  async tick(): Promise<void> {
    if (this.paused) {
      this.heartbeat(`Bot ist angehalten (${this.paused}). ${this.hints.paused}`);
      return;
    }
    if (this.state.rebalance) {
      if (this.cfg.testMode) {
        this.heartbeat(
          `Ein ${this.operationName(this.state.rebalance)} von Position #${this.state.rebalance.oldTokenId} ist offen ` +
            `(Schritt: ${STEP_NAMES[this.state.rebalance.step]}). ${this.hints.openInObserveMode}`,
        );
        return;
      }
      await this.runRebalance();
      return;
    }

    const { position, meta, pool } = await this.observe();
    const manual = this.manualRequested;
    if (!position.mine) {
      // sent to another wallet (and maybe staked there): nothing here is the bot's to move any more
      this.manualRequested = false;
      this.compoundRequested = false;
      this.throttledLog(
        `Position #${position.tokenId} gehört nicht mehr zur Wallet ${this.account}. ${this.hints.otherPosition}`,
        'not-in-wallet',
      );
      return;
    }
    if (position.liquidity === 0n) {
      this.manualRequested = false;
      this.compoundRequested = false;
      this.heartbeat(`Position #${position.tokenId} hat keine Liquidität mehr. ${this.hints.otherPosition}`);
      return;
    }

    const inRange = isInRange(pool.tick, position.tickLower, position.tickUpper);
    if (inRange && this.state.outOfRangeSince) {
      this.state.outOfRangeSince = undefined;
      this.previewShown = false;
      this.limitNotified = false;
      this.save();
      await this.out.notify(`Position #${position.tokenId} ist wieder im Bereich, kein Rebalance nötig.`);
    }
    if (inRange && !manual) {
      if (await this.compoundDue(position, meta)) {
        await this.compound(position, meta, pool);
        if (this.state.rebalance) return;
      }
      this.heartbeat(`Im Bereich. ${this.describeRange(meta, pool, position.tickLower, position.tickUpper)}`);
      return;
    }

    const now = Date.now();
    if (!inRange && !this.state.outOfRangeSince) {
      this.state.outOfRangeSince = now;
      this.save();
      await this.out.notify(
        `⚠️ Position #${position.tokenId} (${meta.token0.symbol}/${meta.token1.symbol}) ist aus dem Bereich. ` +
          this.describeRange(meta, pool, position.tickLower, position.tickUpper),
      );
    }

    if (manual) {
      // started by hand: no waiting time, no daily limit, the user decided
      if (position.staked) {
        const window = await this.penaltyWindow(position);
        if (window && window.blocksLeft > 0n) {
          this.out.warn(
            `Die Mindest-Stakezeit des Gauges läuft noch bis Block ${window.endBlock}: die seit dem Staken ` +
              'verdienten AERO-Rewards verfallen bei diesem Rebalance.',
          );
        }
      }
    } else {
      const waitedMinutes = (now - this.state.outOfRangeSince!) / 60_000;
      if (waitedMinutes < this.cfg.waitMinutes && !this.oneShot) {
        this.throttledLog(
          `Aus dem Bereich seit ${waitedMinutes.toFixed(1)} min. Rebalance nach ${this.cfg.waitMinutes} min, ` +
            'falls der Preis nicht zurückkommt.',
          'out-of-range-wait',
        );
        return;
      }

      const recent = this.state.history.filter((entry) => !entry.kind && now - entry.at < DAY_MS).length;
      if (this.cfg.maxRebalancesPerDay > 0 && recent >= this.cfg.maxRebalancesPerDay) {
        const message = `Tageslimit erreicht: ${recent} Rebalances in 24 h. Ich warte.`;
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
    }

    const stakeAfter =
      position.gauge !== ZeroAddress && (this.cfg.stake === 'ja' || (this.cfg.stake === 'auto' && position.staked));

    if (this.cfg.testMode) {
      this.manualRequested = false;
      await this.preview(position, meta, pool, stakeAfter, manual);
      return;
    }
    if (!(await this.gasAcceptable())) return; // a manual request stays queued
    this.manualRequested = false;
    this.compoundRequested = false;

    this.state.rebalance = {
      oldTokenId: position.tokenId.toString(),
      startedAt: now,
      pool: position.pool,
      gauge: position.gauge,
      stakeAfter,
      step: position.staked ? 'unstake' : 'withdraw',
      budget0: '0',
      budget1: '0',
      manual: manual || undefined,
    };
    this.failures = 0;
    this.noAnswer = 0;
    this.save();
    await this.out.notify(
      `🔄 Starte ${manual ? 'manuellen ' : ''}Rebalance von Position #${position.tokenId} ` +
        `(${meta.token0.symbol}/${meta.token1.symbol}). Neue Range: ${this.describeRangeSetting()}.`,
    );
    await this.runRebalance();
  }

  /** Reads position and price for the status only, acts on nothing (positions switched off in the app). */
  async refresh(): Promise<void> {
    if (!this.state.tokenId) return;
    try {
      await this.observe();
    } catch (error) {
      // the old position of an open rebalance may be gone already (see withoutOldPosition): the rebalance goes on
      if (!(error instanceof PositionGoneError) || !this.state.rebalance) throw error;
    }
  }

  /** Rebalance at the next check even if the position is in range. In test mode it shows the plan instead. */
  requestRebalance(): void {
    if (this.state.rebalance) throw new Error(`Für diese Position läuft schon ein ${this.operationName(this.state.rebalance)}.`);
    this.manualRequested = true;
  }

  /** Compound at the next check, without waiting for the interval. */
  requestCompound(): void {
    if (this.state.rebalance) throw new Error(`Für diese Position läuft schon ein ${this.operationName(this.state.rebalance)}.`);
    this.compoundRequested = true;
  }

  /** Continues after a stop caused by repeated errors or after the pause for a jumpy price. */
  resume(): void {
    this.paused = undefined;
    this.failures = 0;
    this.lastHeartbeat = 0;
    this.throttled.clear();
    if (this.state.rebalance?.retryAt) {
      this.state.rebalance.retryAt = undefined;
      this.save();
    }
  }

  get rebalanceOpen(): boolean {
    return this.state.rebalance !== undefined;
  }

  get currentTokenId(): string | undefined {
    return this.state.tokenId;
  }

  status(): BotStatus {
    const rb = this.state.rebalance;
    const meta = this.state.pool ? this.pools.get(this.state.pool) : undefined;
    const human = (amount: string, token: TokenInfo) => Number(formatUnits(BigInt(amount), token.decimals));
    const price = (tick: number) =>
      meta ? humanPrice(sqrtPriceAtTick(tick), meta.token0.decimals, meta.token1.decimals) : undefined;
    const hours = this.cfg.compoundHours;
    const last = this.state.lastCompoundAt;
    return {
      tokenId: this.state.tokenId,
      position: this.view,
      outOfRangeSince: this.state.outOfRangeSince,
      rebalance: rb && {
        kind: rb.kind ?? 'rebalance',
        step: rb.step,
        stepName: STEP_NAMES[rb.step],
        startedAt: rb.startedAt,
        manual: rb.manual ?? false,
        pendingTx: rb.pendingTx && this.chain.txLink(rb.pendingTx.hash),
        retryAt: rb.retryAt,
      },
      paused: this.paused,
      manualRequested: this.manualRequested,
      compound: {
        hours,
        last,
        next: hours > 0 && last !== undefined ? last + hours * HOUR_MS : undefined,
        requested: this.compoundRequested,
      },
      leftover0: meta && human(this.state.leftover0, meta.token0),
      leftover1: meta && human(this.state.leftover1, meta.token1),
      gasEth: this.state.stats?.gasEth,
      history: this.state.history
        .slice(-30)
        .reverse()
        .map((entry) => ({
          kind: entry.kind ?? 'rebalance',
          at: entry.at,
          oldTokenId: entry.oldTokenId,
          newTokenId: entry.newTokenId,
          priceLower: price(entry.tickLower),
          priceUpper: price(entry.tickUpper),
          manual: entry.manual ?? false,
        })),
    };
  }

  /** Reads the APR again (button and timer in the app), also for ranges typed in the app. */
  async refreshApr(extra: { below: number; above: number }[] = []): Promise<AprView | undefined> {
    if (!this.state.tokenId || !this.aprReader) return undefined;
    const position = await this.readPosition(BigInt(this.state.tokenId));
    const meta = await this.poolMeta(position.pool);
    const pool = await this.readPool(position.pool);
    const apr = await this.aprView(position, meta, pool, extra);
    if (this.view && this.view.tokenId === position.tokenId.toString()) this.view.apr = apr;
    return apr;
  }

  // ---------------------------------------------------------------- compound

  /** True if fees or rewards should go back into the position now. */
  private async compoundDue(position: PositionData, meta: PoolMeta): Promise<boolean> {
    const manual = this.compoundRequested;
    const now = Date.now();
    if (!manual) {
      if (this.cfg.compoundHours <= 0) return false;
      if (now - (this.state.lastCompoundAt ?? 0) < this.cfg.compoundHours * HOUR_MS) return false;
    }
    const view = this.view!;
    if (view.earningsUnknown) {
      this.throttledLog('Compound: Gebühren bzw. Rewards ließen sich gerade nicht lesen, ich versuche es beim nächsten Durchlauf.');
      return false;
    }
    const nothing = position.staked ? !(view.rewards && view.rewards > 0) : !(view.fees0 > 0 || view.fees1 > 0);
    if (nothing) {
      this.compoundRequested = false;
      this.state.lastCompoundAt = now;
      this.save();
      this.out.log(
        `Compound: ${position.staked ? 'keine AERO-Rewards' : 'keine Gebühren'} zum Einzahlen, nächster Versuch in ` +
          `${formatNumber(this.cfg.compoundHours)} h.`,
      );
      return false;
    }
    if (position.staked) {
      const window = await this.penaltyWindow(position);
      if (window && window.blocksLeft > 0n) {
        if (manual) {
          this.compoundRequested = false;
          this.out.warn(`Compound erst nach der Mindest-Stakezeit (Block ${window.endBlock}), sonst verfallen die Rewards.`);
        } else {
          this.throttledLog(`Compound wartet auf das Ende der Mindest-Stakezeit (Block ${window.endBlock}).`);
        }
        return false;
      }
    }
    if (!manual) {
      const worth = await this.compoundWorth(position, meta);
      if (!worth) this.out.log('Compound: Dollarwert von Erträgen oder Gas unbekannt, ich compounde trotzdem nach Plan.');
      if (worth && worth.value < 2 * worth.gas) {
        this.throttledLog(
          `Compound lohnt sich noch nicht: Erträge ca. ${formatUsd(worth.value)}, Gas ca. ${formatUsd(worth.gas)}. ` +
            'Ich warte, bis mehr zusammengekommen ist.',
          'compound-not-worth',
        );
        return false;
      }
    }
    return true;
  }

  /** Dollar value of the open fees or rewards and of the gas a compound needs; undefined without prices. */
  private async compoundWorth(position: PositionData, meta: PoolMeta): Promise<{ value: number; gas: number } | undefined> {
    const oracle = this.oracle!;
    const view = this.view!;
    const weth = oracle.gasWethAddress;
    const ethUsd = weth ? await oracle.usd(weth).catch(() => undefined) : undefined;
    if (ethUsd === undefined) return undefined;
    let value: number | undefined;
    if (position.staked) {
      const reward = this.rewardTokenAddress();
      const usd = reward ? await oracle.usd(getAddress(reward)).catch(() => undefined) : undefined;
      if (usd !== undefined) value = (view.rewards ?? 0) * usd;
    } else {
      const [usd0, usd1] = await Promise.all([
        oracle.usd(meta.token0.address).catch(() => undefined),
        oracle.usd(meta.token1.address).catch(() => undefined),
      ]);
      if (usd0 !== undefined && usd1 !== undefined) value = view.fees0 * usd0 + view.fees1 * usd1;
    }
    if (value === undefined) return undefined;
    const baseFee = await this.chain.baseFee();
    const units = position.staked ? COMPOUND_GAS_STAKED : COMPOUND_GAS_UNSTAKED;
    const gas = Number(formatEther(units * (baseFee * 2n + parseUnits('0.01', 'gwei')))) * ethUsd;
    return { value, gas };
  }

  private async compound(position: PositionData, meta: PoolMeta, pool: PoolView): Promise<void> {
    const manual = this.compoundRequested;
    const view = this.view!;
    const what = position.staked
      ? `${formatTokens(view.rewards ?? 0)} ${view.rewardSymbol ?? 'AERO'}-Rewards`
      : `Gebühren ${formatTokens(view.fees0)} ${meta.token0.symbol} und ${formatTokens(view.fees1)} ${meta.token1.symbol}`;
    if (this.cfg.testMode) {
      this.compoundRequested = false;
      if (this.compoundPreviewShown && !manual) return;
      this.compoundPreviewShown = true;
      await this.out.notify(
        `${this.hints.observeMode}: Compound für Position #${position.tokenId} wäre fällig (${what}). ` +
          `Ein echter Lauf würde sie wieder in die Position einzahlen. ${this.hints.goLive}`,
      );
      return;
    }
    if (!(await this.gasAcceptable())) return;
    const [balance0, balance1] = await this.balances(meta);
    this.compoundRequested = false;
    this.compoundPreviewShown = false;
    this.state.rebalance = {
      kind: 'compound',
      oldTokenId: position.tokenId.toString(),
      newTokenId: position.tokenId.toString(),
      startedAt: Date.now(),
      pool: position.pool,
      gauge: position.gauge,
      // the stake setting applies from the next compound on
      stakeAfter:
        position.gauge !== ZeroAddress && (this.cfg.stake === 'ja' || (this.cfg.stake === 'auto' && position.staked)),
      step: position.staked ? 'unstake' : 'collect',
      // leftovers of earlier rebalances go into the position as well
      budget0: min(BigInt(this.state.leftover0), balance0).toString(),
      budget1: min(BigInt(this.state.leftover1), balance1).toString(),
      tickLower: position.tickLower,
      tickUpper: position.tickUpper,
      manual: manual || undefined,
    };
    this.state.leftover0 = '0';
    this.state.leftover1 = '0';
    this.failures = 0;
    this.noAnswer = 0;
    this.save();
    await this.out.notify(
      `🔁 Compound von Position #${position.tokenId}: ${what} werden wieder eingezahlt ` +
        `(${this.describeRange(meta, pool, position.tickLower, position.tickUpper)}).`,
    );
    await this.runRebalance();
  }

  // ---------------------------------------------------------------- rebalance steps

  private async runRebalance(): Promise<void> {
    for (let round = 0; round < 14; round++) {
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
          case 'collect':
            await this.stepCollect(rb);
            break;
          case 'swapReward':
            await this.stepSwapReward(rb);
            break;
          case 'swap':
            await this.stepSwap(rb);
            break;
          case 'mint':
            await this.stepMint(rb);
            break;
          case 'increase':
            await this.stepIncrease(rb);
            break;
          case 'stake':
            await this.stepStake(rb);
            break;
        }
        this.failures = 0;
        this.noAnswer = 0;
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
    const holder = await this.holderOf(tokenId);
    if (holder === rb.gauge && !(await this.stakedForMe(rb.gauge, tokenId))) {
      // unstaked by hand, sent away and staked there: the gauge would refuse to give it to this wallet
      await this.abortIfGone(rb, tokenId, holder, true);
      return;
    }
    if (holder !== rb.gauge) {
      // unstaked by hand: carry on with the next step, unless the position left the wallet too
      if (await this.abortIfGone(rb, tokenId, holder)) return;
      rb.step = rb.kind === 'compound' ? (rb.rewardAmount ? 'swapReward' : 'swap') : 'withdraw';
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
    if (await this.abortIfGone(rb, tokenId, await this.holderOf(tokenId))) return;
    const position = await this.npm.positions(tokenId);
    const liquidity: bigint = position.liquidity;
    if (liquidity === 0n && position.tokensOwed0 === 0n && position.tokensOwed1 === 0n) {
      // emptied outside the bot (e.g. by hand on aero.xyz): its tokens are no longer the bot's to move
      this.state.rebalance = undefined;
      this.state.outOfRangeSince = undefined;
      this.save();
      await this.out.notify(
        `Position #${tokenId} ist leer, sie wurde wohl von Hand aufgelöst. Ich breche den Rebalance ab und ` +
          `rühre die Tokens im Wallet nicht an. ${this.hints.newPosition}`,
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

  private async stepCollect(rb: RebalanceState): Promise<void> {
    if (await this.abortIfGone(rb, BigInt(rb.oldTokenId), await this.holderOf(BigInt(rb.oldTokenId)))) return;
    const receipt = await this.send(rb, 'collect', 'Gebühren einsammeln', {
      to: this.cfg.positionManager,
      data: npmIface.encodeFunctionData('collect', [
        { tokenId: BigInt(rb.oldTokenId), recipient: this.account, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 },
      ]),
    });
    await this.complete(rb, 'collect', receipt);
  }

  /** Swaps the AERO paid out on unstake into one of the pool's tokens (best direct pool), so it is reinvested. */
  private async stepSwapReward(rb: RebalanceState): Promise<void> {
    const meta = await this.poolMeta(rb.pool);
    const reward = await this.tokenInfo(getAddress(rb.rewardToken!));
    const balance: bigint = await new Contract(reward.address, ERC20_ABI, this.chain.provider).balanceOf(this.account);
    const amount = min(BigInt(rb.rewardAmount ?? '0'), balance);
    const route = amount > 0n ? await this.rewardRoute(reward, amount, meta) : undefined;
    if (!route) {
      if (amount > 0n) {
        await this.recordPayout(reward, amount);
        this.out.warn(
          `Für ${this.fmt(amount, reward)} gibt es keinen Pool zu ${meta.token0.symbol} oder ${meta.token1.symbol}. ` +
            'Die Rewards bleiben in deinem Wallet.',
        );
      }
      rb.rewardAmount = undefined;
      rb.step = 'swap';
      this.save();
      return;
    }
    await this.ensureAllowance(rb, reward, this.cfg.swapRouter, amount, 'Router');
    const params = {
      tokenIn: reward.address,
      tokenOut: route.tokenOut.address,
      tickSpacing: route.tickSpacing,
      recipient: this.account,
      deadline: await this.deadline(),
      amountIn: amount,
      amountOutMinimum: applySlippage(route.amountOut, this.cfg.slippagePercent),
      sqrtPriceLimitX96: 0n,
    };
    const label = `Tausche ${this.fmt(amount, reward)} gegen mindestens ${this.fmt(params.amountOutMinimum, route.tokenOut)}`;
    const request = { to: this.cfg.swapRouter, data: routerIface.encodeFunctionData('exactInputSingle', [params]) };
    const receipt = await this.sendSwap(rb, 'swapReward', label, request);
    await this.complete(rb, 'swapReward', receipt);
  }

  private async stepSwap(rb: RebalanceState): Promise<void> {
    const meta = await this.poolMeta(rb.pool);
    const pool = await this.readPool(rb.pool);
    let range: { tickLower: number; tickUpper: number };
    if (rb.kind === 'compound') {
      range = { tickLower: rb.tickLower!, tickUpper: rb.tickUpper! };
    } else {
      // the old position only counts without a start or manual range; this rebalance emptied it, and it may even
      // be gone by now (burned by hand on aero.xyz)
      let old = { tickLower: 0, tickUpper: 0 };
      if (!this.cfg.range && this.state.start?.percent === undefined) {
        const position = await this.npm.positions(BigInt(rb.oldTokenId));
        old = { tickLower: Number(position.tickLower), tickUpper: Number(position.tickUpper) };
      }
      range = this.targetRange(pool.tick, meta, old.tickLower, old.tickUpper);
      rb.tickLower = range.tickLower;
      rb.tickUpper = range.tickUpper;
      this.save();
    }
    const next: Step = rb.kind === 'compound' ? 'increase' : 'mint';
    if (BigInt(rb.budget0) === 0n && BigInt(rb.budget1) === 0n) {
      rb.step = next;
      this.save();
      return;
    }
    if (rb.kind === 'compound' && !isInRange(pool.tick, range.tickLower, range.tickUpper)) {
      // the price left the range during the compound: a swap now would be undone by the coming rebalance,
      // the increase takes what fits and keeps the rest as leftovers for that rebalance
      this.out.log('Der Preis ist gerade außerhalb der Range: Compound ohne Tausch, der nächste Rebalance verteilt den Rest.');
      rb.step = next;
      this.save();
      return;
    }

    const swap = await this.planSwap(meta, pool, range.tickLower, range.tickUpper, BigInt(rb.budget0), BigInt(rb.budget1));
    if (!swap) {
      this.out.log('Kein Swap nötig, das Verhältnis passt schon.');
      rb.step = next;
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
    const receipt = await this.sendSwap(rb, 'swap', label, request);
    await this.complete(rb, 'swap', receipt);
  }

  /** Swaps go out with the minimal priority fee first (MEV tax); a node that refuses gets the usual fee. */
  private async sendSwap(rb: RebalanceState, kind: TxKind, label: string, request: TransactionRequest) {
    try {
      return await this.send(rb, kind, label, request, rb.normalSwapTip ? undefined : this.swapPriorityFee());
    } catch (error) {
      if (rb.pendingTx || rb.normalSwapTip || !/underpriced|tip too low|fee too low|priority fee/i.test(describeError(error))) {
        throw error;
      }
      this.out.warn('Die Node nimmt den Swap mit minimaler Priority-Fee nicht an. Ich sende ihn mit der üblichen Fee.');
      rb.normalSwapTip = true;
      return await this.send(rb, kind, label, request);
    }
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
            `(die Tokens liegen so lange im Wallet). Passiert das oft, ${this.hints.widerRange}.`,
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

  /** Compound: pays the budget into the existing position. */
  private async stepIncrease(rb: RebalanceState): Promise<void> {
    const meta = await this.poolMeta(rb.pool);
    const tokenId = BigInt(rb.oldTokenId);
    // increaseLiquidity of the position manager does not check the owner: never pay into a position that
    // left the wallet meanwhile
    if (await this.abortIfGone(rb, tokenId, await this.holderOf(tokenId))) return;
    const [balance0, balance1] = await this.balances(meta);
    const amount0 = min(BigInt(rb.budget0), balance0);
    const amount1 = min(BigInt(rb.budget1), balance1);
    const params = {
      tokenId,
      amount0Desired: amount0,
      amount1Desired: amount1,
      amount0Min: 0n,
      amount1Min: 0n,
      deadline: await this.deadline(),
    };
    let expected: { amount0: bigint; amount1: bigint } | undefined;
    if (amount0 > 0n || amount1 > 0n) {
      await this.ensureAllowance(rb, meta.token0, this.cfg.positionManager, amount0, 'Position-Manager');
      await this.ensureAllowance(rb, meta.token1, this.cfg.positionManager, amount1, 'Position-Manager');
      try {
        expected = await this.npm.increaseLiquidity.staticCall(params, { from: this.account });
      } catch (error) {
        const pool = await this.readPool(rb.pool);
        if (isInRange(pool.tick, rb.tickLower!, rb.tickUpper!)) throw error;
        // the price left the range meanwhile and the tokens do not fit: the rebalance will use them
        this.out.warn('Der Preis hat den Bereich verlassen, die Tokens bleiben für den Rebalance im Wallet.');
      }
    }
    if (!expected) {
      this.state.leftover0 = (BigInt(this.state.leftover0) + BigInt(rb.budget0)).toString();
      this.state.leftover1 = (BigInt(this.state.leftover1) + BigInt(rb.budget1)).toString();
      rb.budget0 = '0';
      rb.budget1 = '0';
      if (rb.stakeAfter) {
        rb.step = 'stake';
        this.save();
        return;
      }
      await this.finish(rb, false);
      return;
    }
    params.amount0Min = applySlippage(expected.amount0, this.cfg.slippagePercent);
    params.amount1Min = applySlippage(expected.amount1, this.cfg.slippagePercent);
    const receipt = await this.send(
      rb,
      'increase',
      `In Position #${tokenId} einzahlen: ${this.fmt(expected.amount0, meta.token0)} und ${this.fmt(expected.amount1, meta.token1)}`,
      { to: this.cfg.positionManager, data: npmIface.encodeFunctionData('increaseLiquidity', [params]) },
    );
    await this.complete(rb, 'increase', receipt);
  }

  private async stepStake(rb: RebalanceState): Promise<void> {
    const tokenId = BigInt(rb.newTokenId!);
    if (getAddress(await this.npm.ownerOf(tokenId)) === rb.gauge) {
      await this.finish(rb, true);
      return;
    }
    if (getAddress(await this.npm.getApproved(tokenId)) !== rb.gauge) {
      const approval = await this.send(rb, 'approve', 'Position für das Gauge freigeben', {
        to: this.cfg.positionManager,
        data: npmIface.encodeFunctionData('approve', [rb.gauge, tokenId]),
      });
      await this.complete(rb, 'approve', approval);
    }
    const receipt = await this.send(rb, 'stake', 'Position im Gauge staken', {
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
    await this.recordGas(receipt);
    switch (kind) {
      case 'approve':
        rb.pendingTx = undefined;
        break;
      case 'unstake': {
        // fees still owed to the NFT are paid out on unstake, rewards come from elsewhere (minted by the voter)
        rb.pendingTx = undefined;
        rb.budget0 = (BigInt(rb.budget0) + netTokenFlow(receipt, token0, this.account, rb.pool)).toString();
        rb.budget1 = (BigInt(rb.budget1) + netTokenFlow(receipt, token1, this.account, rb.pool)).toString();
        for (const [token, amount] of incomingTransfers(receipt, this.account, [rb.pool])) {
          this.state.rewardToken = token;
          if (token === token0) rb.budget0 = (BigInt(rb.budget0) + amount).toString();
          else if (token === token1) rb.budget1 = (BigInt(rb.budget1) + amount).toString();
          else {
            rb.rewardToken = token;
            rb.rewardAmount = (BigInt(rb.rewardAmount ?? '0') + amount).toString();
            this.out.log(`AERO-Rewards erhalten: ${this.fmt(amount, await this.tokenInfo(token))}`);
          }
        }
        rb.step = rb.kind === 'compound' ? (rb.rewardAmount ? 'swapReward' : 'swap') : 'withdraw';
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
      case 'collect': {
        const got0 = netTokenFlow(receipt, token0, this.account, rb.pool);
        const got1 = netTokenFlow(receipt, token1, this.account, rb.pool);
        rb.pendingTx = undefined;
        rb.budget0 = (BigInt(rb.budget0) + got0).toString();
        rb.budget1 = (BigInt(rb.budget1) + got1).toString();
        rb.step = 'swap';
        this.out.log(`Gebühren eingesammelt: ${this.fmt(got0, meta.token0)} und ${this.fmt(got1, meta.token1)}`);
        break;
      }
      case 'swapReward': {
        const delta0 = netTokenFlow(receipt, token0, this.account);
        const delta1 = netTokenFlow(receipt, token1, this.account);
        rb.pendingTx = undefined;
        rb.budget0 = (BigInt(rb.budget0) + max0(delta0)).toString();
        rb.budget1 = (BigInt(rb.budget1) + max0(delta1)).toString();
        rb.rewardAmount = undefined;
        rb.step = 'swap';
        this.out.log(`AERO getauscht: ${this.fmtSigned(delta0, meta.token0)}, ${this.fmtSigned(delta1, meta.token1)}`);
        break;
      }
      case 'swap': {
        const delta0 = netTokenFlow(receipt, token0, this.account);
        const delta1 = netTokenFlow(receipt, token1, this.account);
        rb.pendingTx = undefined;
        rb.budget0 = max0(BigInt(rb.budget0) + delta0).toString();
        rb.budget1 = max0(BigInt(rb.budget1) + delta1).toString();
        rb.step = rb.kind === 'compound' ? 'increase' : 'mint';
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
      case 'increase': {
        const used0 = -netTokenFlow(receipt, token0, this.account);
        const used1 = -netTokenFlow(receipt, token1, this.account);
        rb.pendingTx = undefined;
        this.state.leftover0 = (BigInt(this.state.leftover0) + max0(BigInt(rb.budget0) - used0)).toString();
        this.state.leftover1 = (BigInt(this.state.leftover1) + max0(BigInt(rb.budget1) - used1)).toString();
        rb.budget0 = '0';
        rb.budget1 = '0';
        this.out.log(`Eingezahlt: ${this.fmt(used0, meta.token0)} und ${this.fmt(used1, meta.token1)}`);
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
    rb.step = rb.rewardAmount ? 'swapReward' : 'swap';
    this.save();
  }

  private async finish(rb: RebalanceState, staked: boolean): Promise<void> {
    const meta = await this.poolMeta(rb.pool);
    const newTokenId = rb.newTokenId!;
    const now = Date.now();
    this.state.history = [
      ...this.state.history,
      {
        kind: rb.kind,
        at: now,
        oldTokenId: rb.oldTokenId,
        newTokenId,
        tickLower: rb.tickLower!,
        tickUpper: rb.tickUpper!,
        manual: rb.manual,
      },
    ].slice(-100);
    this.state.tokenId = newTokenId;
    this.state.rebalance = undefined;
    // a rebalance reinvests fees and rewards as well
    this.state.lastCompoundAt = now;
    if (rb.kind !== 'compound') {
      this.state.outOfRangeSince = undefined;
      this.previewShown = false;
      this.limitNotified = false;
    }
    this.save();
    const rest = `${this.fmt(BigInt(this.state.leftover0), meta.token0)} und ${this.fmt(BigInt(this.state.leftover1), meta.token1)}`;
    if (rb.kind === 'compound') {
      await this.out.notify(
        `✅ Compound fertig: Position #${newTokenId}${staked ? ' (gestaked)' : ''} ist aufgestockt. ` +
          `Rest im Wallet: ${rest}.`,
      );
      return;
    }
    await this.out.notify(
      `✅ Rebalance fertig. Neue Position #${newTokenId}${staked ? ' (gestaked)' : ''}: ` +
        `${this.describeTicks(meta, rb.tickLower!, rb.tickUpper!)}. Rest im Wallet für den nächsten Rebalance: ${rest}.`,
    );
  }

  /**
   * The position in the state does not exist any more: burned on aero.xyz after it was emptied. An open rebalance
   * that already withdrew it (or sent the withdrawal) needs only the new position, so it goes on with an empty
   * stand-in for the old one. Any other open operation ends here, its tokens stay in the wallet; the error stands.
   */
  private withoutOldPosition(error: unknown): PositionData {
    const rb = this.state.rebalance;
    if (!(error instanceof PositionGoneError) || !rb) throw error;
    const withdrawn = rb.step !== 'unstake' && (rb.step !== 'withdraw' || rb.pendingTx?.kind === 'withdraw');
    if (rb.kind !== 'compound' && withdrawn) {
      this.out.log(`Position #${rb.oldTokenId} gibt es nicht mehr (auf aero.xyz aufgelöst). Der Rebalance braucht sie nicht mehr.`);
      return {
        tokenId: BigInt(rb.oldTokenId),
        tickLower: rb.tickLower ?? this.state.start?.tickLower ?? 0,
        tickUpper: rb.tickUpper ?? this.state.start?.tickUpper ?? 0,
        liquidity: 0n,
        tokensOwed0: 0n,
        tokensOwed1: 0n,
        pool: rb.pool,
        gauge: rb.gauge,
        owner: ZeroAddress,
        staked: false,
        mine: false,
      };
    }
    this.state.leftover0 = (BigInt(this.state.leftover0) + BigInt(rb.budget0)).toString();
    this.state.leftover1 = (BigInt(this.state.leftover1) + BigInt(rb.budget1)).toString();
    this.state.rebalance = undefined;
    this.state.outOfRangeSince = undefined;
    this.save();
    throw new PositionGoneError(
      `${error.message} Der offene ${this.operationName(rb)} ist abgebrochen, seine Tokens liegen in deinem Wallet.`,
    );
  }

  /** Who holds the position now; undefined if it no longer exists (emptied and burned by hand on aero.xyz). */
  private async holderOf(tokenId: bigint): Promise<string | undefined> {
    try {
      return getAddress(await this.npm.ownerOf(tokenId));
    } catch (error) {
      if (isError(error, 'CALL_EXCEPTION') && isInvalidTokenRevert(error.reason)) return undefined;
      throw error;
    }
  }

  /**
   * Ends the operation if the position left the wallet meanwhile: sent away, staked by hand on aero.xyz, or
   * emptied and burned there. The position manager would refuse to withdraw or collect (again and again), and
   * increaseLiquidity does not check the owner at all. Tokens the operation holds stay in the wallet as leftovers.
   */
  private async abortIfGone(
    rb: RebalanceState,
    tokenId: bigint,
    holder: string | undefined,
    stakedElsewhere = false,
  ): Promise<boolean> {
    if (holder === this.account) return false;
    this.state.leftover0 = (BigInt(this.state.leftover0) + BigInt(rb.budget0)).toString();
    this.state.leftover1 = (BigInt(this.state.leftover1) + BigInt(rb.budget1)).toString();
    this.state.rebalance = undefined;
    this.state.outOfRangeSince = undefined;
    this.save();
    const ownGauge = holder === rb.gauge && !stakedElsewhere;
    const where =
      holder === undefined
        ? `Position #${tokenId} gibt es nicht mehr (auf aero.xyz aufgelöst).`
        : stakedElsewhere
          ? `Position #${tokenId} ist für eine andere Wallet gestaked.`
          : ownGauge
            ? `Position #${tokenId} wurde inzwischen von Hand gestaked.`
            : `Position #${tokenId} ist nicht mehr im Wallet, sie gehört jetzt ${holder}.`;
    await this.out.notify(
      `${where} Ich breche den ${this.operationName(rb)} ab, die Tokens bleiben im Wallet.` +
        (ownGauge ? '' : ` ${this.hints.otherPosition}`),
    );
    return true;
  }

  private async handleFailure(rb: RebalanceState, error: unknown): Promise<void> {
    const message = describeError(error);
    if (isNoAnswer(error)) {
      // no answer from the network costs nothing and is no reason to stop: the step is simply tried again
      this.noAnswer++;
      if (this.noAnswer === NO_ANSWER_NOTIFY) {
        await this.out.notify(
          `⚠️ ${this.operationName(rb)} kommt seit ${this.noAnswer} Versuchen nicht weiter, das Netzwerk antwortet nicht ` +
            `(${message}). Ich versuche es weiter. Die Tokens liegen so lange im Wallet bzw. noch in der Position.`,
        );
      } else {
        this.throttledLog(
          `Schritt „${STEP_NAMES[rb.step]}“: keine Antwort vom Netzwerk (${message}). Neuer Versuch beim nächsten Durchlauf.`,
          'no-answer',
        );
      }
      return;
    }
    this.failures++;
    if (rb.step === 'stake' && this.failures >= 3) {
      await this.out.notify(
        `Staking der Position klappt nicht (${message}). Sie bleibt ungestaked und verdient Handelsgebühren; ` +
          'du kannst sie auf aero.xyz selbst staken.',
      );
      await this.finish(rb, false);
      return;
    }
    if (this.failures >= MAX_FAILURES) {
      this.paused = `${this.failures} Fehler beim Schritt „${STEP_NAMES[rb.step]}“`;
      await this.out.notify(
        `❌ ${this.operationName(rb)} angehalten: ${this.paused}. Letzter Fehler: ${message}. Die Tokens liegen in deinem ` +
          `Wallet bzw. noch in der Position. ${this.hints.resume}`,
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
        await this.recordGas(result.receipt);
        rb.pendingTx = undefined;
        this.save();
        throw new RevertedError(pending.hash, this.chain.txLink(pending.hash));
      case 'dropped': {
        // replaced by our cancel transaction: that is certain, and its gas is paid
        const cancel = pending.cancelHash
          ? await this.chain.provider.getTransactionReceipt(pending.cancelHash).catch(() => null)
          : null;
        if (cancel) {
          await this.recordGas(cancel);
        } else {
          pending.droppedSince ??= Date.now();
          if (Date.now() - pending.droppedSince < DROPPED_CONFIRM_MS) {
            this.save();
            this.throttledLog(
              `Die Nonce von ${this.chain.txLink(pending.hash)} ist schon benutzt, die Node kennt die Transaktion aber ` +
                'nicht. Ich prüfe in einer Minute noch einmal, bevor ich den Schritt neu sende.',
              `dropped-${pending.hash}`,
            );
            return false;
          }
        }
        rb.pendingTx = undefined;
        // a swap with the minimal priority fee that never got in (busy chain): next time with the normal fee
        if (pending.kind === 'swap' || pending.kind === 'swapReward') rb.normalSwapTip = true;
        this.save();
        this.out.warn(`Transaktion ${pending.hash} wurde nicht ausgeführt. Ich sende den Schritt neu.`);
        return true;
      }
      case 'unconfirmed':
        pending.droppedSince = undefined;
        this.throttledLog(`Transaktion ${this.chain.txLink(pending.hash)} ist im Block, die Node liefert den Beleg noch nicht.`);
        return false;
      case 'pending':
        pending.droppedSince = undefined;
        if (!pending.cancelSentAt && Date.now() - pending.sentAt > STUCK_MS) {
          const hash = await this.chain.cancel(pending);
          pending.cancelSentAt = Date.now();
          pending.cancelHash = hash;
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
        if (error.receipt) await this.recordGas(error.receipt);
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
      } catch (error) {
        // no answer from the network is no refusal of the token: asked again later, without an extra transaction
        if (isNoAnswer(error)) throw error;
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
    for (let round = 0; round < 6; round++) {
      if (isDust(amountIn)) return null;
      const quote = await this.quote(meta.address, plan.zeroForOne ? meta.token0.address : meta.token1.address, amountIn);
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
    if (quoted === undefined) {
      quoted = (await this.quote(meta.address, plan.zeroForOne ? meta.token0.address : meta.token1.address, amountIn))
        ?.amountOut;
    }
    return { zeroForOne: plan.zeroForOne, amountIn, amountOut: quoted };
  }

  /** Best direct pool from the reward token to token0 or token1, compared by value in token1. */
  private async rewardRoute(
    reward: TokenInfo,
    amount: bigint,
    meta: PoolMeta,
  ): Promise<{ tokenOut: TokenInfo; tickSpacing: number; amountOut: bigint } | undefined> {
    const pool = await this.readPool(meta.address);
    const sqrtP = sqrtPriceX96ToNumber(pool.sqrtPriceX96);
    let best: { tokenOut: TokenInfo; tickSpacing: number; amountOut: bigint; value: number } | undefined;
    for (const tokenOut of [meta.token0, meta.token1]) {
      for (const tickSpacing of await this.tickSpacings()) {
        const address = getAddress(await this.factory!.getPool(reward.address, tokenOut.address, tickSpacing));
        if (address === ZeroAddress) continue;
        const quote = await this.quote(address, reward.address, amount);
        if (!quote || quote.amountOut === 0n) continue;
        const value = tokenOut === meta.token1 ? Number(quote.amountOut) : Number(quote.amountOut) * sqrtP * sqrtP;
        if (!best || value > best.value) best = { tokenOut, tickSpacing, amountOut: quote.amountOut, value };
      }
    }
    return best;
  }

  private async tickSpacings(): Promise<number[]> {
    this.spacings ??= ((await this.factory!.tickSpacings()) as bigint[]).map(Number);
    return this.spacings;
  }

  private async quote(
    pool: string,
    tokenIn: string,
    amountIn: bigint,
  ): Promise<{ amountOut: bigint; sqrtPriceX96After: bigint } | undefined> {
    try {
      const result = await this.quoter.quoteExactInputSingleV3.staticCall(pool, tokenIn, amountIn, 0n, {
        from: this.account,
      });
      return { amountOut: result.amountOut, sqrtPriceX96After: result.sqrtPriceX96After };
    } catch (error) {
      // without an answer the step is tried again: "no quote" would skip the pool (AERO left unswapped)
      if (isNoAnswer(error)) throw error;
      if (!this.quoterWarned) {
        this.quoterWarned = true;
        this.out.warn(`Quoter nicht verfügbar (${describeError(error)}). Ich rechne ohne Preiswirkung des Swaps.`);
      }
      return undefined;
    }
  }

  // ---------------------------------------------------------------- test mode

  private async preview(
    position: PositionData,
    meta: PoolMeta,
    pool: PoolView,
    stakeAfter: boolean,
    manual: boolean,
  ): Promise<void> {
    if (this.previewShown && !manual) {
      this.throttledLog(`${this.hints.observeMode}: Ein Rebalance wäre jetzt fällig (Details siehe oben).`);
      return;
    }
    if (!manual) this.previewShown = true;
    const amounts = amountsForLiquidity(
      Number(position.liquidity),
      sqrtPriceX96ToNumber(pool.sqrtPriceX96),
      sqrtPriceAtTick(position.tickLower),
      sqrtPriceAtTick(position.tickUpper),
    );
    const limit = 1n << 255n;
    const budget0 = toBigIntFloor(amounts.amount0, limit) + position.tokensOwed0 + BigInt(this.state.leftover0);
    const budget1 = toBigIntFloor(amounts.amount1, limit) + position.tokensOwed1 + BigInt(this.state.leftover1);
    const range = this.targetRange(pool.tick, meta, position.tickLower, position.tickUpper);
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
      position.staked ? 'AERO-Rewards in die Pool-Tokens tauschen' : undefined,
      `tauschen: ${swapText}`,
      `neue Position anlegen: ${this.describeTicks(meta, range.tickLower, range.tickUpper)} ` +
        `(${this.describeRangeSetting()})`,
      stakeAfter ? 'neue Position im Gauge staken' : undefined,
    ].filter((step): step is string => step !== undefined);
    const headline = manual
      ? `${this.hints.observeMode}: Vorschau für Position #${position.tokenId}, es wird nichts gesendet.`
      : `${this.hints.observeMode}: Position #${position.tokenId} ist ` +
        `${this.oneShot ? '' : `seit über ${this.cfg.waitMinutes} min `}aus dem Bereich.`;
    await this.out.notify(
      [
        `${headline} Ein echter Lauf würde jetzt:`,
        ...steps.map((step, index) => `  ${index + 1}. ${step}`),
        this.hints.goLive,
      ].join('\n'),
    );
  }

  // ---------------------------------------------------------------- range

  /** Range for a new position at `tick`: the manual setting, otherwise the ±percent of the start position. */
  private targetRange(
    tick: number,
    meta: PoolMeta,
    fallbackLower: number,
    fallbackUpper: number,
  ): { tickLower: number; tickUpper: number } {
    const { below, above } = this.rangePercents(fallbackLower, fallbackUpper);
    return rangeFromPercent(tick, meta.tickSpacing, below, above);
  }

  private rangePercents(fallbackLower: number, fallbackUpper: number): { below: number; above: number } {
    const manual = this.cfg.range;
    if (manual) return manual;
    const percent = this.state.start?.percent ?? symmetricPercent(fallbackLower, fallbackUpper);
    return { below: percent, above: percent };
  }

  private describeRangeSetting(): string {
    const manual = this.cfg.range;
    if (manual) return `manuell, −${formatNumber(manual.below)} % / +${formatNumber(manual.above)} % um den Preis`;
    const percent = this.state.start?.percent;
    if (percent === undefined) return 'wie die alte Position';
    return `wie beim Start, ±${formatNumber(percent)} % um den Preis`;
  }

  // ---------------------------------------------------------------- status for the app

  private async observe(): Promise<{ position: PositionData; meta: PoolMeta; pool: PoolView }> {
    const position = await this.readPosition(BigInt(this.state.tokenId!));
    const meta = await this.poolMeta(position.pool);
    const pool = await this.readPool(position.pool);
    await this.buildView(position, meta, pool);
    return { position, meta, pool };
  }

  private async buildView(position: PositionData, meta: PoolMeta, pool: PoolView): Promise<void> {
    const sqrtP = sqrtPriceX96ToNumber(pool.sqrtPriceX96);
    const amounts = amountsForLiquidity(
      Number(position.liquidity),
      sqrtP,
      sqrtPriceAtTick(position.tickLower),
      sqrtPriceAtTick(position.tickUpper),
    );
    const dec0 = meta.token0.decimals;
    const dec1 = meta.token1.decimals;
    const amount0 = amounts.amount0 / 10 ** dec0;
    const amount1 = amounts.amount1 / 10 ** dec1;
    const price = humanPrice(sqrtP, dec0, dec1);
    const rangeView = (tickLower: number, tickUpper: number): RangeView => ({
      tickLower,
      tickUpper,
      priceLower: humanPrice(sqrtPriceAtTick(tickLower), dec0, dec1),
      priceUpper: humanPrice(sqrtPriceAtTick(tickUpper), dec0, dec1),
      widthPercent: rangeWidthPercent(tickLower, tickUpper),
    });

    let fees0 = 0;
    let fees1 = 0;
    let earningsUnknown = false;
    if (!position.staked && position.liquidity > 0n && position.owner === this.account) {
      try {
        const owed = await this.npm.collect.staticCall(
          { tokenId: position.tokenId, recipient: this.account, amount0Max: MAX_UINT128, amount1Max: MAX_UINT128 },
          { from: this.account },
        );
        fees0 = Number(formatUnits(owed.amount0, dec0));
        fees1 = Number(formatUnits(owed.amount1, dec1));
      } catch {
        earningsUnknown = true; // shown as 0, but the compound must not take it for "nothing to do"
      }
    }
    let rewards: number | undefined;
    let rewardSymbol: string | undefined;
    let penaltyEndBlock: string | undefined;
    const rewardAddress = this.rewardTokenAddress();
    const reward = rewardAddress ? await this.tokenInfo(getAddress(rewardAddress)).catch(() => undefined) : undefined;
    if (position.staked) {
      try {
        const gauge = new Contract(position.gauge, GAUGE_ABI, this.chain.provider);
        rewards = Number(formatUnits(await gauge.earned(this.account, [position.tokenId]), reward?.decimals ?? 18));
        rewardSymbol = reward?.symbol ?? 'AERO';
      } catch {
        earningsUnknown = true;
      }
      const window = await this.penaltyWindow(position, true);
      if (window && window.blocksLeft > 0n) penaltyEndBlock = window.endBlock.toString();
    }

    // value for profit and loss: position, open fees and rewards, leftovers in the wallet
    const now = Date.now();
    const stats = this.state.stats;
    const left0 = Number(formatUnits(BigInt(this.state.leftover0), dec0));
    const left1 = Number(formatUnits(BigInt(this.state.leftover1), dec1));
    const total0 = amount0 + fees0 + left0;
    const total1 = amount1 + fees1 + left1;
    let totalValue: number | undefined;
    let pnl: PnlValue[] | undefined;
    if (stats) {
      if (stats.unit === 'USD') {
        // a price that cannot be read now only skips this sample: it must never stop the check of the range
        const usd = (address: string) => this.oracle!.usd(address).catch(() => undefined);
        const [usd0, usd1] = await Promise.all([usd(meta.token0.address), usd(meta.token1.address)]);
        if (usd0 !== undefined && usd1 !== undefined) {
          totalValue = total0 * usd0 + total1 * usd1;
          const rewardUsd = rewards && reward ? await usd(reward.address) : undefined;
          if (rewards && rewardUsd !== undefined) totalValue += rewards * rewardUsd;
        }
      } else {
        totalValue = total0 * price + total1;
      }
      const busy = this.state.rebalance !== undefined || position.liquidity === 0n;
      if (totalValue !== undefined && !busy) {
        // a value without the fees or rewards that could not be read is too low: shown, but not recorded
        if (!earningsUnknown) {
          const count = stats.samples.length;
          addSample(stats, totalValue, now);
          if (stats.samples.length !== count || stats.samples[stats.samples.length - 1]?.t === now) this.save();
        }
        pnl = profitAndLoss(stats, totalValue, now);
      }
    }

    let apr: AprView | undefined;
    try {
      apr = await this.aprView(position, meta, pool);
    } catch (error) {
      apr = this.view?.apr;
      this.throttledLog(`APR konnte nicht gelesen werden: ${describeError(error)}`, 'apr-failed');
    }
    const start = this.state.start;
    const percents = this.rangePercents(position.tickLower, position.tickUpper);
    const next = rangeFromPercent(pool.tick, meta.tickSpacing, percents.below, percents.above);
    this.view = {
      tokenId: position.tokenId.toString(),
      pool: position.pool,
      token0: meta.token0.symbol,
      token1: meta.token1.symbol,
      tickSpacing: meta.tickSpacing,
      price,
      range: rangeView(position.tickLower, position.tickUpper),
      inRange: isInRange(pool.tick, position.tickLower, position.tickUpper),
      empty: position.liquidity === 0n,
      staked: position.staked,
      hasGauge: position.gauge !== ZeroAddress,
      amount0,
      amount1,
      fees0,
      fees1,
      value: (amount0 + fees0) * price + amount1 + fees1,
      rewards,
      earningsUnknown,
      rewardSymbol,
      start: start && {
        ...rangeView(start.tickLower, start.tickUpper),
        percent: start.percent ?? symmetricPercent(start.tickLower, start.tickUpper),
      },
      next: { ...rangeView(next.tickLower, next.tickUpper), manual: this.cfg.range !== undefined, ...percents },
      penaltyEndBlock,
      totalValue,
      unit: stats?.unit,
      pnl,
      apr,
      updatedAt: now,
    };
  }

  private rewardTokenAddress(): string | undefined {
    return this.cfg.rewardToken ?? this.state.rewardToken ?? REWARD_TOKENS[this.chain.chainId.toString()];
  }

  private async aprView(
    position: PositionData,
    meta: PoolMeta,
    pool: PoolView,
    extra: { below: number; above: number }[] = [],
  ): Promise<AprView> {
    const oracle = this.oracle!;
    const notes: string[] = [];
    const rewardAddress = this.rewardTokenAddress();
    const reward = rewardAddress ? await this.tokenInfo(getAddress(rewardAddress)).catch(() => undefined) : undefined;
    const [rates, usd0, usd1, rewardUsd] = await Promise.all([
      this.aprReader!.rates(position.pool, position.gauge),
      oracle.usd(meta.token0.address),
      oracle.usd(meta.token1.address),
      reward ? oracle.usd(reward.address).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    const view: AprView = {
      updatedAt: Date.now(),
      rewardSymbol: reward?.symbol ?? 'AERO',
      current: { earning: 'nichts' },
      ranges: [],
      notes,
    };
    if (position.gauge === ZeroAddress) notes.push('Der Pool hat kein Gauge: keine AERO-Rewards, nur Handelsgebühren.');
    else if (rates.emissionsPerSecond === undefined) notes.push('AERO-APR: das Gauge-Tape liefert für diesen Pool noch keine Daten.');
    else if (rewardUsd === undefined) notes.push(`AERO-APR: kein Dollarpreis für ${view.rewardSymbol} auf dieser Chain.`);
    if (rates.fees0PerSecond === undefined) notes.push('Gebühren-APR: das Pool-Tape liefert für diesen Pool keine Daten.');
    if (usd0 === undefined || usd1 === undefined) {
      notes.push(`Kein Dollarpreis für ${meta.token0.symbol}/${meta.token1.symbol}: APR nicht berechenbar.`);
      return view;
    }
    const windows = [rates.emissionWindow, rates.feeWindow].filter((w): w is number => w !== undefined);
    if (windows.length) view.windowHours = Math.round(Math.min(...windows) / 360) / 10;
    const prices: Prices = {
      usd0,
      usd1,
      decimals0: meta.token0.decimals,
      decimals1: meta.token1.decimals,
      rewardUsd,
      rewardDecimals: reward?.decimals ?? 18,
    };
    const sqrtP = sqrtPriceX96ToNumber(pool.sqrtPriceX96);
    const liquidity = Number(position.liquidity);
    const inRange = isInRange(pool.tick, position.tickLower, position.tickUpper);
    const ownValue = liquidity * liquidityUnitValue(sqrtP, position.tickLower, position.tickUpper, prices);
    // the pool's liquidity at the current tick without this position (a new range replaces it)
    const otherActive = rates.liquidity - (inRange ? liquidity : 0);
    const otherStaked = rates.stakedLiquidity - (inRange && position.staked ? liquidity : 0);
    const current = aprOf(liquidity, ownValue, inRange, otherActive, otherStaked, rates, prices);
    const earning = liquidity === 0 || !inRange ? 'nichts' : position.staked ? 'aero' : 'gebuehren';
    const earnedApr = earning === 'aero' ? current.aero : earning === 'gebuehren' ? current.fees : 0;
    view.current = {
      ...current,
      earning,
      valueUsd: ownValue,
      perDayUsd: earnedApr === undefined ? undefined : (earnedApr / 100 / 365) * ownValue,
    };

    const reference = ownValue > 1 ? ownValue : 1000;
    view.referenceUsd = reference;
    const wanted: { below: number; above: number; source: AprRange['source'] }[] = APR_PRESETS.map((p) => ({
      below: p,
      above: p,
      source: 'vorschlag' as const,
    }));
    const startPercent = this.state.start?.percent;
    if (startPercent !== undefined) wanted.push({ below: startPercent, above: startPercent, source: 'start' });
    if (this.cfg.range) wanted.push({ ...this.cfg.range, source: 'manuell' });
    for (const range of extra) wanted.push({ ...range, source: 'eingabe' });
    const seen = new Set<string>();
    for (const range of wanted) {
      if (!(range.below > 0 && range.below < 100 && range.above > 0)) continue;
      const key = `${range.below.toFixed(4)}/${range.above.toFixed(4)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ticks = rangeFromPercent(pool.tick, meta.tickSpacing, range.below, range.above);
      const unit = liquidityUnitValue(sqrtP, ticks.tickLower, ticks.tickUpper, prices);
      const hypothetical = unit > 0 ? reference / unit : 0;
      const apr = aprOf(hypothetical, reference, true, otherActive, otherStaked, rates, prices);
      view.ranges.push({
        ...this.rangeView(meta, ticks.tickLower, ticks.tickUpper),
        below: range.below,
        above: range.above,
        source: range.source,
        ...apr,
      });
    }
    return view;
  }

  private rangeView(meta: PoolMeta, tickLower: number, tickUpper: number): RangeView {
    return {
      tickLower,
      tickUpper,
      priceLower: humanPrice(sqrtPriceAtTick(tickLower), meta.token0.decimals, meta.token1.decimals),
      priceUpper: humanPrice(sqrtPriceAtTick(tickUpper), meta.token0.decimals, meta.token1.decimals),
      widthPercent: rangeWidthPercent(tickLower, tickUpper),
    };
  }

  /** Gas of a confirmed transaction (plus the L1 data fee on OP-stack chains) for profit and loss. */
  private async recordGas(receipt: TransactionReceipt): Promise<void> {
    const stats = this.state.stats;
    // a step that failed after its transaction was confirmed processes the same receipt again
    if (!stats || this.gasRecorded.has(receipt.hash)) return;
    this.gasRecorded.add(receipt.hash);
    if (this.gasRecorded.size > 50) this.gasRecorded.delete(this.gasRecorded.values().next().value!);
    let wei = receipt.gasUsed * receipt.gasPrice;
    try {
      const raw = (await this.chain.provider.send('eth_getTransactionReceipt', [receipt.hash])) as { l1Fee?: string } | null;
      if (raw?.l1Fee) wei += BigInt(raw.l1Fee);
    } catch {
      // the L1 fee is small; without it the gas is a little too low
    }
    const eth = Number(formatEther(wei));
    stats.gasEth += eth;
    const ethInUnit = await this.ethInUnit();
    if (ethInUnit !== undefined) stats.gas += eth * ethInUnit;
  }

  /** Rewards that stay in the wallet count as paid out (they leave the position). */
  private async recordPayout(token: TokenInfo, amount: bigint): Promise<void> {
    const stats = this.state.stats;
    if (!stats || stats.unit !== 'USD') return;
    const usd = await this.oracle!.usd(token.address).catch(() => undefined);
    if (usd !== undefined) stats.payout += Number(formatUnits(amount, token.decimals)) * usd;
  }

  private async ethInUnit(): Promise<number | undefined> {
    const oracle = this.oracle!;
    const weth = oracle.gasWethAddress;
    if (!weth || !this.state.stats) return undefined;
    if (this.state.stats.unit === 'USD') return oracle.usd(weth).catch(() => undefined);
    const meta = this.state.pool ? this.pools.get(this.state.pool) : undefined;
    return meta?.token1.address === weth ? 1 : undefined;
  }

  // ---------------------------------------------------------------- reading

  private async findPosition(): Promise<bigint> {
    const candidates: bigint[] = [];
    const count = Number(await this.npm.balanceOf(this.account));
    // every rebalance leaves an empty NFT behind: look at the newest first (they are appended at the end)
    for (let index = count - 1; index >= Math.max(0, count - DISCOVERY_LIMIT); index--) {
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

  private async readPosition(tokenId: bigint): Promise<PositionData> {
    let position;
    try {
      position = await this.npm.positions(tokenId);
    } catch (error) {
      // Only the position manager's own answer means "no such position" (revert "ID" = invalid token ID). A call
      // that failed without that reason (rate limit, timeout, node out of sync) is an ordinary error: retried.
      if (!isError(error, 'CALL_EXCEPTION') || !isInvalidTokenRevert(error.reason)) throw error;
      throw new PositionGoneError(
        `Position #${tokenId} gibt es im Aero-Position-Manager auf ${this.chain.chainName} nicht (mehr): falsche ` +
          'Nummer, auf aero.xyz aufgelöst, oder eine alte Aerodrome-/Velodrome-Position, die du zuerst auf aero.xyz ' +
          'migrieren musst.',
      );
    }
    const pool = getAddress(await this.factory!.getPool(position.token0, position.token1, position.tickSpacing));
    const gauge = getAddress(await new Contract(pool, POOL_ABI, this.chain.provider).gauge());
    const owner = getAddress(await this.npm.ownerOf(tokenId));
    const staked = gauge !== ZeroAddress && owner === gauge;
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
      staked,
      mine: owner === this.account || (staked && (await this.stakedForMe(gauge, tokenId))),
    };
  }

  private async stakedForMe(gauge: string, tokenId: bigint): Promise<boolean> {
    return new Contract(gauge, GAUGE_ABI, this.chain.provider).stakedContains(this.account, tokenId);
  }

  private async assertOwnership(position: PositionData): Promise<void> {
    if (!position.mine) throw new ConfigError(`Position #${position.tokenId} gehört nicht zur Wallet ${this.account}.`);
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
    } catch (error) {
      // only the token's own answer gets the short address (no symbol, or bytes32 instead of a string): after a
      // network error the next check asks again, the cache would keep the address for good
      if (!isDefinite(error)) throw error;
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
    position: PositionData,
    quiet = false,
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
      // a network error is no "no minimum stake time": unstaking now could forfeit the rewards, so try again later
      if (!quiet && !isDefinite(error)) throw error;
      if (!quiet) this.throttledLog(`Mindest-Stakezeit konnte nicht geprüft werden: ${describeError(error)}`, 'penalty-unknown');
      return undefined;
    }
  }

  private async gasAcceptable(): Promise<boolean> {
    if (this.cfg.maxGasGwei <= 0) return true;
    const baseFee = await this.chain.baseFee();
    if (baseFee <= parseUnits(this.cfg.maxGasGwei.toFixed(9), 'gwei')) return true;
    this.throttledLog(
      `Gas gerade zu teuer (${formatUnits(baseFee, 'gwei')} gwei, Grenze ${this.cfg.maxGasGwei} gwei). Ich warte.`,
      'gas-too-high',
    );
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

  private operationName(rb: RebalanceState): string {
    return rb.kind === 'compound' ? 'Compound' : 'Rebalance';
  }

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

  /** Logs a repeated message at most every 5 minutes; key groups messages that differ only in numbers. */
  private throttledLog(message: string, key = message): void {
    const now = Date.now();
    const last = this.throttled.get(key);
    if (last !== undefined && now - last < 5 * 60_000) return;
    if (this.throttled.size > 50) this.throttled.clear();
    this.throttled.set(key, now);
    this.out.log(message);
  }

  private save(): void {
    this.store.save(this.state);
  }
}

function formatPrice(value: number): string {
  return value.toLocaleString('de-DE', { maximumSignificantDigits: 6 });
}

function formatNumber(value: number): string {
  return value.toLocaleString('de-DE', { maximumFractionDigits: 2 });
}

function formatApr(value: number | undefined): string {
  return value === undefined ? 'unbekannt' : `${value.toLocaleString('de-DE', { maximumFractionDigits: value < 10 ? 2 : 0 })} %`;
}

function formatUsd(value: number): string {
  return `${value.toLocaleString('de-DE', { maximumFractionDigits: 2, minimumFractionDigits: 2 })} $`;
}

function formatAmount(amount: bigint, decimals: number): string {
  return formatTokens(Number(formatUnits(amount, decimals)));
}

/** A token amount in whole tokens: 6 significant digits, so 0.00075 WETH does not show as 0. */
function formatTokens(value: number): string {
  if (value !== 0 && Math.abs(value) < 0.000001) return 'unter 0,000001';
  return value.toLocaleString('de-DE', { maximumSignificantDigits: 6 });
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function max0(value: bigint): bigint {
  return value > 0n ? value : 0n;
}

/**
 * Revert reason of the position manager for a token ID it does not know: "ID" from positions() (Uniswap-style
 * "Invalid token ID"), "ERC721: owner query for nonexistent token" from ownerOf().
 */
export function isInvalidTokenRevert(reason: string | null | undefined): boolean {
  return reason === 'ID' || /invalid token|nonexistent token/i.test(reason ?? '');
}
