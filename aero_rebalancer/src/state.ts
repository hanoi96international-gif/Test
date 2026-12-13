import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

export type Step = 'unstake' | 'withdraw' | 'swap' | 'mint' | 'stake';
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
}

export interface RebalanceState {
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
}

export interface HistoryEntry {
  at: number;
  oldTokenId: string;
  newTokenId: string;
  tickLower: number;
  tickUpper: number;
}

export interface BotState {
  version: 1;
  /** POSITION_ID from the .env at the time this state was created. */
  configuredPositionId?: string;
  /** Position currently managed (changes after every rebalance). */
  tokenId?: string;
  pool?: string;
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

export class StateStore {
  /** A read-only store never writes, so a status check cannot overwrite the file of a running bot. */
  constructor(
    private readonly path: string,
    private readonly readOnly = false,
  ) {}

  load(): BotState {
    if (!existsSync(this.path)) return emptyState();
    const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<BotState>;
    if (parsed.version !== 1) throw new Error(`Unbekanntes Format der Zustandsdatei ${this.path}`);
    return { ...emptyState(), ...parsed } as BotState;
  }

  save(state: BotState): void {
    if (this.readOnly) return;
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(tmp, this.path);
  }
}
