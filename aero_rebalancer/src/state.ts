export type Step = 'unstake' | 'withdraw' | 'collect' | 'swapReward' | 'swap' | 'mint' | 'increase' | 'stake';
export type TxKind = Step | 'approve';

/** A signed transaction whose outcome is not processed yet. Stored before it is broadcast. */
export interface PendingTx {
  kind: TxKind;
  hash: string;
  raw: string;
  nonce: number;
  sentAt: number;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  cancelSentAt?: number;
  /** Hash of that replacement, to book its gas. */
  cancelHash?: string;
  /** First time the nonce looked used by another transaction (confirmed only a while later). */
  droppedSince?: number;
}

/** A rebalance (new position in a new range) or a compound (fees and rewards back into the same position). */
export interface RebalanceState {
  /** Absent: rebalance. */
  kind?: 'compound';
  oldTokenId: string;
  startedAt: number;
  pool: string;
  gauge: string;
  stakeAfter: boolean;
  step: Step;
  /** Tokens the bot may use for the new position (raw units, as decimal strings). */
  budget0: string;
  budget1: string;
  tickLower?: number;
  tickUpper?: number;
  /** How often the range had to be planned again because the price moved between swap and mint. */
  replans?: number;
  /** No further step before this time (ms), set after too many replans in a row. */
  retryAt?: number;
  /** The swap did not get in with the minimal priority fee, use the node's suggestion. */
  normalSwapTip?: boolean;
  newTokenId?: string;
  pendingTx?: PendingTx;
  /** Started by hand (button in the app), not because the price left the range. */
  manual?: boolean;
  /** Reward token (AERO) paid out on unstake that is still to be swapped into the pool's tokens. */
  rewardToken?: string;
  rewardAmount?: string;
}

export interface HistoryEntry {
  kind?: 'compound';
  at: number;
  oldTokenId: string;
  newTokenId: string;
  tickLower: number;
  tickUpper: number;
  manual?: boolean;
}

/** The position the bot took over. Rebalances keep its ±percent unless a manual range is set. */
export interface StartRange {
  tokenId: string;
  tickLower: number;
  tickUpper: number;
  at: number;
  /** The range as ±percent around a price: bounds at price × (1 − p/100) and price × (1 + p/100). */
  percent?: number;
}

/** Value of the position over time, for profit and loss. */
export interface Stats {
  /** 'USD' or the symbol of token1 when there is no dollar price. */
  unit: string;
  since: number;
  /** Gas paid so far (in unit), only while a price for ETH was known. */
  gas: number;
  gasEth: number;
  /** Value paid out to the wallet and not reinvested (rewards without a swap route). */
  payout: number;
  /** v: value of position, open fees and rewards and leftovers; g, p: gas and payout up to then. */
  samples: { t: number; v: number; g: number; p: number }[];
}

export interface BotState {
  version: 1;
  /** Chain and wallet the state belongs to: an open rebalance must never continue on another one. */
  chainId?: string;
  account?: string;
  /** POSITION_ID from the .env at the time this state was created. */
  configuredPositionId?: string;
  /** Position currently managed (changes after every rebalance). */
  tokenId?: string;
  pool?: string;
  start?: StartRange;
  lastCompoundAt?: number;
  /** Reward token of the gauge (AERO), known after the first payout. */
  rewardToken?: string;
  stats?: Stats;
  /** Leftovers of earlier rebalances that are still in the wallet and belong to the position. */
  leftover0: string;
  leftover1: string;
  outOfRangeSince?: number;
  rebalance?: RebalanceState;
  history: HistoryEntry[];
}

export function emptyState(): BotState {
  return { version: 1, leftover0: '0', leftover1: '0', history: [] };
}

/** Where a JSON document is kept: a file (command line) or the storage of the app. */
export interface DocumentStore {
  read(): string | undefined;
  write(text: string): void;
}

export class StateStore {
  /** A read-only store never writes, so a status check cannot overwrite the file of a running bot. */
  constructor(
    private readonly doc: DocumentStore,
    private readonly readOnly = false,
  ) {}

  load(): BotState {
    const text = this.doc.read();
    if (text === undefined) return emptyState();
    const parsed = JSON.parse(text) as Partial<BotState>;
    if (parsed.version !== 1) throw new Error('Unbekanntes Format der Zustandsdaten.');
    return { ...emptyState(), ...parsed } as BotState;
  }

  save(state: BotState): void {
    if (this.readOnly) return;
    this.doc.write(`${JSON.stringify(state, null, 2)}\n`);
  }
}
