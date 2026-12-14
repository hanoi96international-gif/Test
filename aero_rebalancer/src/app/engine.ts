// Runs the rebalancer for every position of the app, one after the other (one wallet, so one nonce sequence).
// A cycle is one pass over all positions; the host (Android alarms or a timer) decides when the next one runs.
import { Contract, Wallet, formatEther, getAddress, parseEther } from 'ethers';
import { ERC20_ABI, FACTORY_ABI, POOL_ABI, POSITION_MANAGER_ABI } from '../abis.ts';
import { CHAIN_NAMES, Chain, describeError } from '../chain.ts';
import { type Config, ConfigError } from '../config.ts';
import { isInRange } from '../math.ts';
import { type Notifier, sendTelegram, timestamp } from '../notify.ts';
import { type PnlValue, sumProfitAndLoss } from '../pnl.ts';
import { type AprView, type BotStatus, Rebalancer } from '../rebalancer.ts';
import { StateStore } from '../state.ts';
import { type KeyValueStorage, type Platform, PostRpcProvider, fetchChainId, hostOf } from './platform.ts';
import {
  type AppSettings,
  type ContractSettings,
  type SlotSettings,
  ValidationError,
  applyGlobalPatch,
  applySlotPatch,
  newSlot,
  parsePositionId,
  saveSettings,
  slotConfig,
  stateKey,
} from './settings.ts';

export type LogLevel = 'info' | 'warnung' | 'meldung';

export interface LogEntry {
  id: number;
  at: number;
  level: LogLevel;
  /** Slot id, or undefined for messages about the app itself. */
  slot?: string;
  text: string;
}

const LOG_KEY = 'protokoll';
/** Below this the wallet may not pay the gas of a rebalance much longer. */
const LOW_GAS_BALANCE = parseEther('0.0005');

/** The last messages for the app's log view, kept across restarts. */
export class LogBuffer {
  private entries: LogEntry[] = [];
  private nextId = 1;
  private dirty = false;

  constructor(
    private readonly storage?: KeyValueStorage,
    private readonly max = 400,
  ) {
    let text: string | undefined;
    try {
      text = storage?.get(LOG_KEY);
    } catch {
      // the log is not important enough to stop the app
    }
    if (text) {
      try {
        this.entries = (JSON.parse(text) as LogEntry[]).slice(-max);
        this.nextId = (this.entries[this.entries.length - 1]?.id ?? 0) + 1;
      } catch {
        this.entries = [];
      }
    }
  }

  push(level: LogLevel, slot: string | undefined, text: string): void {
    this.entries.push({ id: this.nextId++, at: Date.now(), level, slot, text });
    if (this.entries.length > this.max) this.entries.splice(0, this.entries.length - this.max);
    this.dirty = true;
  }

  /** Id of the newest entry (0 if there is none yet). */
  lastId(): number {
    return this.nextId - 1;
  }

  since(id: number): LogEntry[] {
    return this.entries.filter((entry) => entry.id > id);
  }

  clear(): void {
    this.entries = [];
    this.dirty = true;
    this.flush();
  }

  /** Writes the log to the storage (after each cycle, not after each line). */
  flush(): void {
    if (!this.dirty || !this.storage) return;
    this.dirty = false;
    this.storage.set(LOG_KEY, JSON.stringify(this.entries));
  }
}

interface Slot {
  settings: SlotSettings;
  cfg: Config;
  bot?: Rebalancer;
  /** Problem that needs the user (wrong position, not the owner): the slot waits for "Fortsetzen". */
  error?: string;
  /** Last error of a check (network hiccups); reported once. */
  lastError?: string;
  busy: boolean;
}

export interface SlotStatus {
  id: string;
  label: string;
  settings: SlotSettings;
  busy: boolean;
  error?: string;
  lastError?: string;
  bot?: BotStatus;
}

export interface EngineStatus {
  address: string;
  chainId?: string;
  chainName?: string;
  ethBalance?: string;
  connected: boolean;
  networkError?: string;
  lastCycleAt?: number;
  slots: SlotStatus[];
  /** Profit and loss of all positions together (only positions valued in dollars). */
  total?: { unit: string; pnl: PnlValue[]; value: number; positions: number; skipped: number };
}

export interface FoundPosition {
  id: string;
  pair: string;
  inRange: boolean;
}

export interface EngineOptions {
  platform: Platform;
  settings: AppSettings;
  contracts: ContractSettings;
  log: LogBuffer;
  /** Seconds between receipt polls (a local test chain mines at once). */
  receiptPollMs?: number;
  /** Called when something should be checked soon (a button in the app); the host starts a cycle. */
  onWake?: () => void;
}

export class Engine {
  private provider?: PostRpcProvider;
  private chainId?: bigint;
  private readonly slots = new Map<string, Slot>();
  private reconnectRequested = false;
  private ethBalance?: bigint;
  private lowBalanceWarned = false;
  private networkError?: string;
  private lastNetworkError = '';
  private lastCycleAt?: number;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly signer: Wallet;

  constructor(
    privateKey: string,
    private readonly opts: EngineOptions,
  ) {
    this.signer = new Wallet(privateKey);
    for (const settings of opts.settings.slots) this.slots.set(settings.id, this.createSlot(settings));
  }

  get address(): string {
    return this.signer.address;
  }

  /** One pass over all positions. Returns the seconds until the next pass should start. */
  runCycle(): Promise<number> {
    return this.exclusive(() => this.cycle());
  }

  /** Reads all positions without acting on them (bot switched off, app open). */
  refreshAll(): Promise<void> {
    return this.exclusive(async () => {
      try {
        if (this.reconnectRequested || !this.provider) await this.connect();
        this.ethBalance = await this.provider!.getBalance(this.address);
        this.networkError = undefined;
        this.lastNetworkError = '';
        for (const slot of [...this.slots.values()]) {
          if (slot.error || !this.slots.has(slot.settings.id)) continue;
          await this.check(slot, true);
        }
      } catch (error) {
        this.reportNetworkError(error);
      }
      this.opts.log.flush();
    });
  }

  private async cycle(): Promise<number> {
    try {
      if (this.reconnectRequested || !this.provider) await this.connect();
      this.ethBalance = await this.provider!.getBalance(this.address);
      this.networkError = undefined;
      this.lastNetworkError = '';
      await this.checkGasBalance();
      for (const slot of [...this.slots.values()]) {
        if (this.reconnectRequested) break;
        if (!this.slots.has(slot.settings.id)) continue; // removed meanwhile
        await this.check(slot);
      }
    } catch (error) {
      this.reportNetworkError(error);
    }
    this.lastCycleAt = Date.now();
    this.opts.log.flush();
    return this.nextDelay();
  }

  private reportNetworkError(error: unknown): void {
    const message = describeError(error);
    this.networkError = message;
    if (message !== this.lastNetworkError) this.appLog('warnung', `Keine Verbindung zum Netzwerk: ${message}`);
    this.lastNetworkError = message;
  }

  /** Cycles, reads and new positions run one after the other: two bots for one position must never exist. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Short text for the notification of the background service. */
  summary(): string {
    const slots = [...this.slots.values()].filter((slot) => slot.settings.mode !== 'aus');
    if (this.networkError) return 'Keine Verbindung zum Netzwerk, neuer Versuch läuft';
    if (!slots.length) return 'Keine aktive Position';
    const out = slots.filter((slot) => slot.bot?.status().position?.inRange === false).length;
    const busy = slots.filter((slot) => slot.bot?.rebalanceOpen).length;
    const parts = [`${slots.length} ${slots.length === 1 ? 'Position' : 'Positionen'}`];
    if (busy) parts.push(`${busy} in Arbeit`);
    else parts.push(out ? `${out} außerhalb der Range` : 'alle im Bereich');
    // what the positions earn right now (value-weighted; out of range counts as 0 %), refreshed every check
    let value = 0;
    let perDay = 0;
    for (const slot of slots) {
      const current = slot.bot?.status().position?.apr?.current;
      if (current?.perDayUsd === undefined || !current.valueUsd) continue;
      value += current.valueUsd;
      perDay += current.perDayUsd;
    }
    if (value > 0) {
      const apr = ((perDay * 365) / value) * 100;
      parts.push(`APR ${apr.toLocaleString('de-DE', { maximumFractionDigits: apr < 10 ? 1 : 0 })} %`);
    }
    if (this.lastCycleAt) parts.push(`geprüft ${new Date(this.lastCycleAt).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}`);
    return parts.join(' · ');
  }

  status(): EngineStatus {
    const slots = [...this.slots.values()].map((slot) => ({
      id: slot.settings.id,
      label: this.label(slot),
      settings: slot.settings,
      busy: slot.busy,
      error: slot.error,
      lastError: slot.lastError,
      bot: slot.bot?.status(),
    }));
    return {
      address: this.address,
      chainId: this.chainId?.toString(),
      chainName: this.chainId === undefined ? undefined : chainName(this.chainId),
      ethBalance: this.ethBalance === undefined ? undefined : formatEther(this.ethBalance),
      connected: this.provider !== undefined && !this.networkError,
      networkError: this.networkError,
      lastCycleAt: this.lastCycleAt,
      slots,
      total: total(slots),
    };
  }

  /** True if any position is in the middle of a rebalance or compound (tokens may be in the wallet). */
  rebalanceOpen(): boolean {
    return [...this.slots.values()].some((slot) => this.slotRebalanceOpen(slot));
  }

  stop(): void {
    this.provider?.destroy();
    this.provider = undefined;
    for (const slot of this.slots.values()) slot.bot = undefined;
    this.opts.log.flush();
  }

  // ---------------------------------------------------------------- actions from the app

  addPosition(input: unknown): Promise<SlotStatus> {
    const positionId = parsePositionId(input);
    return this.exclusive(() => this.add(positionId));
  }

  private async add(positionId: string): Promise<SlotStatus> {
    for (const slot of this.slots.values()) {
      if (this.slotTokenIds(slot).includes(positionId)) {
        throw new ValidationError(`Position #${positionId} wird schon verwaltet.`);
      }
    }
    if (!this.provider || !this.chainId) {
      await this.connect().catch((error) => {
        throw new ValidationError(`Keine Verbindung zum Netzwerk (${describeError(error)}). Prüfe die RPC-URL.`);
      });
    }
    const settings = newSlot(positionId);
    const storage = this.opts.platform.storage;
    storage.remove(stateKey(settings.id)); // left over from an earlier entry of the same position
    const slot = this.createSlot(settings);
    try {
      slot.bot = this.createBot(slot);
      await slot.bot.init();
    } catch (error) {
      storage.remove(stateKey(settings.id));
      if (error instanceof ConfigError) throw new ValidationError(error.message);
      throw new ValidationError(`Position konnte nicht geladen werden: ${describeError(error)}`);
    }
    this.slots.set(settings.id, slot);
    this.opts.settings.slots.push(settings);
    this.saveSettings();
    this.opts.log.flush();
    this.wake();
    return this.status().slots.find((entry) => entry.id === settings.id)!;
  }

  updatePosition(id: string, patch: Record<string, unknown>): void {
    const slot = this.slot(id);
    applySlotPatch(slot.settings, patch);
    Object.assign(slot.cfg, slotConfig(this.opts.settings, slot.settings, this.opts.contracts));
    this.saveSettings();
    if ('mode' in patch) this.slotLog(slot, 'info', `Modus: ${MODE_NAMES[slot.settings.mode]}.`);
    if ('range' in patch) {
      const range = slot.settings.range;
      this.slotLog(
        slot,
        'info',
        range.art === 'start'
          ? 'Range beim Rebalance: wie beim Start.'
          : `Range beim Rebalance: −${formatNumber(range.unten)} % / +${formatNumber(range.oben)} % um den Preis.`,
      );
    }
    if ('compoundHours' in patch) {
      const hours = slot.settings.compoundHours;
      this.slotLog(slot, 'info', hours > 0 ? `Auto-Compound spätestens alle ${hours} h.` : 'Auto-Compound aus.');
    }
    slot.error = undefined;
    this.opts.log.flush();
    this.wake();
  }

  /** True if a rebalance or compound of this position is not finished (also when its bot is not loaded). */
  positionRebalanceOpen(id: string): boolean {
    return this.slotRebalanceOpen(this.slot(id));
  }

  /** `force`: also during an open rebalance (the user confirmed that its tokens stay in the wallet unmanaged). */
  removePosition(id: string, force = false): void {
    const slot = this.slot(id);
    if (slot.busy) throw new ValidationError('Der Bot prüft diese Position gerade. Versuch es in ein paar Sekunden noch mal.');
    if (!force && this.slotRebalanceOpen(slot)) {
      throw new ValidationError('Während eines Rebalance oder Compound kann die Position nicht entfernt werden. Lass ihn erst fertig laufen.');
    }
    this.slots.delete(id);
    this.opts.settings.slots = this.opts.settings.slots.filter((entry) => entry.id !== id);
    this.saveSettings();
    this.opts.platform.storage.remove(stateKey(id));
    this.appLog('info', `${this.label(slot)} wird nicht mehr verwaltet.`);
    this.opts.log.flush();
  }

  requestRebalance(id: string): string {
    const slot = this.activeSlot(id);
    try {
      slot.bot!.requestRebalance();
    } catch (error) {
      throw new ValidationError((error as Error).message);
    }
    this.wake();
    return slot.settings.mode === 'automatisch'
      ? 'Rebalance angefordert. Der Bot beginnt sofort (Fortschritt im Protokoll).'
      : 'Vorschau angefordert. Sie erscheint gleich im Protokoll, es wird nichts gesendet.';
  }

  requestCompound(id: string): string {
    const slot = this.activeSlot(id);
    try {
      slot.bot!.requestCompound();
    } catch (error) {
      throw new ValidationError((error as Error).message);
    }
    this.wake();
    return slot.settings.mode === 'automatisch'
      ? 'Compound angefordert. Der Bot beginnt sofort, falls die Position im Bereich ist.'
      : 'Vorschau angefordert. Sie erscheint gleich im Protokoll, es wird nichts gesendet.';
  }

  /** APR of the position and of ranges for the next rebalance, read again now (also for typed-in ranges). */
  async refreshApr(id: string, extra: { below: number; above: number }[] = []): Promise<AprView | undefined> {
    const slot = this.slot(id);
    if (!slot.bot && !slot.error) {
      await this.exclusive(async () => {
        if (!this.provider) await this.connect();
        if (!slot.bot) await this.check(slot, true);
      });
    }
    if (!slot.bot) return undefined;
    for (const range of extra) {
      if (!(range.below > 0 && range.below < 100 && range.above > 0 && range.above <= 1000)) {
        throw new ValidationError('Range: unten zwischen 0 und 100 %, oben zwischen 0 und 1000 %.');
      }
    }
    return slot.bot.refreshApr(extra);
  }

  resume(id: string): void {
    const slot = this.slot(id);
    slot.error = undefined;
    slot.lastError = undefined;
    slot.bot?.resume();
    this.slotLog(slot, 'info', 'Fortgesetzt.');
    this.wake();
  }

  updateSettings(patch: Record<string, unknown>): void {
    const oldUrl = this.opts.settings.rpcUrl;
    applyGlobalPatch(this.opts.settings, patch);
    for (const slot of this.slots.values()) {
      Object.assign(slot.cfg, slotConfig(this.opts.settings, slot.settings, this.opts.contracts));
    }
    this.saveSettings();
    if (this.opts.settings.rpcUrl !== oldUrl) {
      this.reconnectRequested = true;
      this.appLog('info', `Neue RPC-URL (${hostOf(this.opts.settings.rpcUrl)}), ich verbinde neu.`);
      this.wake();
    }
  }

  async testTelegram(): Promise<boolean> {
    const { telegramToken, telegramChatId } = this.opts.settings;
    if (!telegramToken || !telegramChatId) throw new ValidationError('Trage zuerst Telegram-Token und Chat-ID ein.');
    return sendTelegram(
      telegramToken,
      telegramChatId,
      'Aero-Bot: Testnachricht aus der App ✅',
      (message) => this.appLog('warnung', message),
      this.opts.platform.post,
    );
  }

  /** Positions of the wallet with liquidity that are not staked (staked ones belong to the gauge). */
  async findPositions(): Promise<FoundPosition[]> {
    // connecting replaces the provider of the bots: never in the middle of a cycle
    if (!this.provider) {
      await this.exclusive(async () => {
        if (!this.provider) await this.connect();
      });
    }
    const provider = this.provider!;
    const npm = new Contract(this.opts.contracts.positionManager, POSITION_MANAGER_ABI, provider);
    const factory = new Contract(getAddress(await npm.factory()), FACTORY_ABI, provider);
    const managed = new Set<string>();
    for (const slot of this.slots.values()) for (const tokenId of this.slotTokenIds(slot)) managed.add(tokenId);
    const symbols = new Map<string, string>();
    const symbol = async (address: string) => {
      if (!symbols.has(address)) {
        let text = `${address.slice(0, 6)}…`;
        try {
          text = await new Contract(address, ERC20_ABI, provider).symbol();
        } catch {
          // token without string symbol
        }
        symbols.set(address, text);
      }
      return symbols.get(address)!;
    };
    const found: FoundPosition[] = [];
    const count = Number(await npm.balanceOf(this.address));
    // every rebalance leaves an empty NFT behind: look at the newest first (they are appended at the end)
    for (let index = count - 1; index >= Math.max(0, count - 100); index--) {
      const tokenId: bigint = await npm.tokenOfOwnerByIndex(this.address, index);
      if (managed.has(tokenId.toString())) continue;
      const position = await npm.positions(tokenId);
      if (position.liquidity === 0n) continue;
      const pool = new Contract(
        getAddress(await factory.getPool(position.token0, position.token1, position.tickSpacing)),
        POOL_ABI,
        provider,
      );
      const slot0 = await pool.slot0();
      found.push({
        id: tokenId.toString(),
        pair: `${await symbol(getAddress(position.token0))}/${await symbol(getAddress(position.token1))}`,
        inRange: isInRange(Number(slot0.tick), Number(position.tickLower), Number(position.tickUpper)),
      });
    }
    return found;
  }

  // ---------------------------------------------------------------- cycle

  private nextDelay(): number {
    const interval = this.opts.settings.intervalSeconds;
    // an open rebalance waits for a transaction or a calmer price: look again soon
    const open = [...this.slots.values()].some((slot) => slot.bot?.rebalanceOpen && !slot.error);
    return open ? Math.min(interval, 20) : interval;
  }

  private async connect(): Promise<void> {
    this.reconnectRequested = false;
    this.provider?.destroy();
    this.provider = undefined;
    for (const slot of this.slots.values()) slot.bot = undefined;
    const url = this.opts.settings.rpcUrl;
    const chainId = await fetchChainId(url, this.opts.platform.post);
    this.provider = new PostRpcProvider(url, this.opts.platform.post, chainId);
    this.chainId = chainId;
    this.appLog('info', `Verbunden mit ${chainName(chainId)} über ${hostOf(url)}.`);
  }

  private async checkGasBalance(): Promise<void> {
    if (this.ethBalance === undefined) return;
    const active = [...this.slots.values()].some((slot) => slot.settings.mode === 'automatisch');
    if (!active || this.ethBalance >= LOW_GAS_BALANCE) {
      this.lowBalanceWarned = false;
      return;
    }
    if (this.lowBalanceWarned) return;
    this.lowBalanceWarned = true;
    const message =
      `Wenig ETH für Gas in der Wallet (${formatEther(this.ethBalance)} ETH). ` +
      'Schick etwas ETH an die Wallet, sonst kann der Bot bald nicht mehr rebalancen.';
    this.appLog('meldung', message);
    this.opts.platform.notify('Aero-Bot: wenig ETH für Gas', message);
  }

  /** One position: acts on it, or (readOnly, mode "aus") only reads it. */
  private async check(slot: Slot, readOnly = false): Promise<void> {
    if (slot.error) return;
    slot.busy = true;
    try {
      if (!slot.bot) {
        const bot = this.createBot(slot);
        await bot.init();
        slot.bot = bot;
      }
      if (readOnly || slot.settings.mode === 'aus') await slot.bot.refresh();
      else await slot.bot.tick();
      slot.lastError = undefined;
    } catch (error) {
      const message = describeError(error);
      if (error instanceof ConfigError) {
        slot.error = message;
        await this.notifier(slot).notify(`Position angehalten: ${message}`);
      } else {
        if (message !== slot.lastError) this.slotLog(slot, 'warnung', `Fehler beim Durchlauf: ${message}`);
        slot.lastError = message;
      }
    } finally {
      slot.busy = false;
    }
  }

  private wake(): void {
    this.opts.onWake?.();
  }

  // ---------------------------------------------------------------- helpers

  /** The bot state saved for a slot, also when its bot is not loaded (no network, error at start). */
  private storedState(id: string): { tokenId?: unknown; rebalance?: unknown } | undefined {
    const text = this.opts.platform.storage.get(stateKey(id));
    if (!text) return undefined;
    try {
      return JSON.parse(text) as { tokenId?: unknown; rebalance?: unknown };
    } catch {
      return undefined;
    }
  }

  private slotRebalanceOpen(slot: Slot): boolean {
    return slot.bot ? slot.bot.rebalanceOpen : Boolean(this.storedState(slot.settings.id)?.rebalance);
  }

  /** Position IDs a slot stands for: the one it was added with and the one it manages now. */
  private slotTokenIds(slot: Slot): string[] {
    const ids = [slot.settings.positionId];
    const current = slot.bot?.currentTokenId ?? this.storedState(slot.settings.id)?.tokenId;
    if (typeof current === 'string' && !ids.includes(current)) ids.push(current);
    return ids;
  }

  private createSlot(settings: SlotSettings): Slot {
    return { settings, cfg: slotConfig(this.opts.settings, settings, this.opts.contracts), busy: false };
  }

  private createBot(slot: Slot): Rebalancer {
    const provider = this.provider!;
    const out = this.notifier(slot);
    const chain = new Chain(provider, this.signer.connect(provider), this.chainId!, out.log, this.opts.receiptPollMs);
    const storage = this.opts.platform.storage;
    const key = stateKey(slot.settings.id);
    const store = new StateStore({ read: () => storage.get(key), write: (text) => storage.set(key, text) });
    return new Rebalancer(slot.cfg, chain, store, out, this.address, { ui: 'app' });
  }

  private notifier(slot: Slot): Notifier {
    return {
      log: (message) => this.slotLog(slot, 'info', message),
      warn: (message) => this.slotLog(slot, 'warnung', message),
      notify: async (message) => {
        this.slotLog(slot, 'meldung', message);
        this.opts.log.flush();
        const pair = slot.bot?.status().position;
        const title = `Aero-Bot ${this.label(slot)}${pair ? ` ${pair.token0}/${pair.token1}` : ''}`;
        this.opts.platform.notify(title, message);
        const { telegramToken, telegramChatId } = this.opts.settings;
        if (telegramToken && telegramChatId) {
          await sendTelegram(
            telegramToken,
            telegramChatId,
            `${title}: ${message}`,
            (warning) => this.slotLog(slot, 'warnung', warning),
            this.opts.platform.post,
          );
        }
      },
    };
  }

  private label(slot: Slot): string {
    const current = slot.bot?.currentTokenId ?? slot.settings.positionId;
    return current === slot.settings.positionId ? `#${current}` : `#${current} (vorher #${slot.settings.positionId})`;
  }

  private slotLog(slot: Slot, level: LogLevel, text: string): void {
    this.opts.log.push(level, slot.settings.id, text);
    const line = `[${timestamp()}] [${this.label(slot)}] ${level === 'warnung' ? '⚠️  ' : ''}${text}`;
    if (level === 'warnung') console.warn(line);
    else console.log(line);
  }

  private appLog(level: LogLevel, text: string): void {
    this.opts.log.push(level, undefined, text);
    const line = `[${timestamp()}] ${level === 'warnung' ? '⚠️  ' : ''}${text}`;
    if (level === 'warnung') console.warn(line);
    else console.log(line);
  }

  private slot(id: string): Slot {
    const slot = this.slots.get(id);
    if (!slot) throw new ValidationError('Diese Position gibt es in der App nicht (mehr).');
    return slot;
  }

  private activeSlot(id: string): Slot {
    const slot = this.slot(id);
    if (slot.settings.mode === 'aus') throw new ValidationError('Die Position ist ausgeschaltet. Wähle erst einen Modus.');
    if (!slot.bot) throw new ValidationError('Die Position wird noch geladen. Versuch es gleich noch mal.');
    if (slot.error) throw new ValidationError(`Erst das Problem beheben: ${slot.error}`);
    return slot;
  }

  private saveSettings(): void {
    saveSettings(this.opts.platform.storage, this.opts.settings);
  }
}

/** Starts cycles one after the other: on a timer, or when the device wakes the app (Android alarm). */
export interface CycleHost {
  /** A cycle starts: keep the device awake until `end`. */
  begin(): void;
  /** A cycle ended: the next one should start in `seconds`. */
  end(seconds: number, summary: string): void;
}

export class CycleDriver {
  private running = false;
  private again = false;
  private stopped = false;
  private current?: Promise<void>;

  constructor(
    private readonly engine: Engine,
    private readonly host: CycleHost,
  ) {}

  /** Runs a cycle now, or right after the one that is running. */
  trigger(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.current = this.run();
  }

  get busy(): boolean {
    return this.running;
  }

  /** Stops after the running cycle. */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.current;
  }

  private async run(): Promise<void> {
    this.running = true;
    this.host.begin();
    let next = 60;
    try {
      do {
        this.again = false;
        next = await this.engine.runCycle();
      } while (this.again && !this.stopped);
    } catch (error) {
      console.error(error);
    } finally {
      this.running = false;
      this.host.end(next, this.engine.summary());
    }
  }
}

/** Host for a browser page without the Android side: plain timers. */
export class TimerHost implements CycleHost {
  private timer?: ReturnType<typeof setTimeout>;
  driver?: CycleDriver;

  begin(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  end(seconds: number): void {
    this.timer = setTimeout(() => this.driver?.trigger(), seconds * 1000);
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

function total(slots: SlotStatus[]): EngineStatus['total'] {
  const lists: PnlValue[][] = [];
  let value = 0;
  let skipped = 0;
  for (const slot of slots) {
    const position = slot.bot?.position;
    if (!position?.pnl?.length || position.unit !== 'USD' || position.totalValue === undefined) {
      if (slot.bot?.position) skipped++;
      continue;
    }
    lists.push(position.pnl);
    value += position.totalValue;
  }
  if (!lists.length) return undefined;
  return { unit: 'USD', pnl: sumProfitAndLoss(lists), value, positions: lists.length, skipped };
}

const MODE_NAMES = { aus: 'Aus', beobachten: 'Nur beobachten', automatisch: 'Automatisch' } as const;

function chainName(chainId: bigint): string {
  return CHAIN_NAMES[chainId.toString()] ?? `Chain ${chainId}`;
}

function formatNumber(value: number): string {
  return value.toLocaleString('de-DE', { maximumFractionDigits: 2 });
}
