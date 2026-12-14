// Settings of the app: networks, notifications, limits and one entry per managed position (each on its chain).
import { CHAINS, chainInfo, chainName } from '../chains.ts';
import { AERO_METAQUOTER, AERO_POSITION_MANAGER, AERO_SWAP_ROUTER, type Config, type StakeMode } from '../config.ts';
import { parseDecimal } from '../numbers.ts';
import type { KeyValueStorage } from './platform.ts';

const SETTINGS_KEY = 'einstellungen';
/** Contract addresses for tests against a local chain (never set in the normal app). */
const CONTRACTS_KEY = 'vertraege';

export type SlotMode = 'aus' | 'beobachten' | 'automatisch';

/** "start": every rebalance keeps the width of the start position; "manuell": distances below and above the price. */
export type RangeSetting = { art: 'start' } | { art: 'manuell'; unten: number; oben: number };

export interface SlotSettings {
  id: string;
  /**
   * Chain of the position (chain ID in decimal). Missing only for positions of app version 1.0 whose RPC was an own
   * URL: the engine reads that chain once.
   */
  chainId?: string;
  /** Number of the position the user added. After rebalances the bot manages its successors. */
  positionId: string;
  mode: SlotMode;
  range: RangeSetting;
  stake: StakeMode;
  /** Fees and rewards go back into the position at least this often (hours); 0: off. */
  compoundHours: number;
  waitMinutes: number;
  slippagePercent: number;
  addedAt: number;
  /** Found by the app (opened in the browser): the user has not chosen how it is rebalanced yet. */
  neu?: boolean;
}

/** Own values for one chain; without them the defaults of the chain apply (chains.ts). */
export interface ChainSettings {
  /** Own RPC (Alchemy, QuickNode, …) instead of the public one. */
  rpcUrl?: string;
  /** Upper limit of the base fee for the bot's transactions in gwei; 0: no limit. */
  maxGasGwei?: number;
}

export interface AppSettings {
  version: 2;
  /** The bot runs in the background (Android: foreground service and alarms). */
  running: boolean;
  telegramToken?: string;
  telegramChatId?: string;
  intervalSeconds: number;
  maxRebalancesPerDay: number;
  /** Android: keep the processor awake while the bot runs (reacts at once even in deep sleep, uses more battery). */
  keepAwake: boolean;
  /** Own values per chain (key: chain ID in decimal). */
  chains: Record<string, ChainSettings>;
  /** Chain the browser for aero.xyz starts on (the one used there last). */
  browserChainId: string;
  /** Network of app version 1.0 with an own RPC URL whose chain is not known yet: the engine reads it once. */
  legacy?: { rpcUrl: string; maxGasGwei: number };
  slots: SlotSettings[];
}

/** Contract addresses and swap fee; the defaults are Aero's, a local test chain overrides them. */
export interface ContractSettings {
  positionManager: string;
  swapRouter: string;
  quoter: string;
  swapPriorityFeeGwei: number;
  /** Token the gauges pay out; known per chain, only needed for test chains. */
  rewardToken?: string;
  /** Local test chains in place of Aero's (chain ID → RPC); only tests set this. */
  testChains?: Record<string, string>;
}

export const DEFAULT_CONTRACTS: ContractSettings = {
  positionManager: AERO_POSITION_MANAGER,
  swapRouter: AERO_SWAP_ROUTER,
  quoter: AERO_METAQUOTER,
  swapPriorityFeeGwei: 0,
};

/** Aero's contracts, or the ones a test stored for its local chain. */
export function loadContracts(storage: KeyValueStorage): ContractSettings {
  const text = storage.get(CONTRACTS_KEY);
  if (!text) return { ...DEFAULT_CONTRACTS };
  return { ...DEFAULT_CONTRACTS, ...(JSON.parse(text) as Partial<ContractSettings>) };
}

export class ValidationError extends Error {}

/** Chains the app works with: Aero's, or the local chains of a test. */
export function supportedChains(contracts: ContractSettings): string[] {
  return contracts.testChains ? Object.keys(contracts.testChains) : CHAINS.map((chain) => chain.id);
}

export function isSupportedChain(chainId: string, contracts: ContractSettings): boolean {
  return supportedChains(contracts).includes(chainId);
}

/** RPC of a chain: the own one from the settings, otherwise the public one. */
export function rpcUrlOf(settings: AppSettings, chainId: string, contracts: ContractSettings): string {
  const url = settings.chains[chainId]?.rpcUrl ?? contracts.testChains?.[chainId] ?? chainInfo(chainId)?.rpcUrl;
  if (!url) throw new ValidationError(`Für ${chainName(chainId)} ist keine RPC-URL bekannt.`);
  return url;
}

export function maxGasOf(settings: AppSettings, chainId: string): number {
  return settings.chains[chainId]?.maxGasGwei ?? chainInfo(chainId)?.maxGasGwei ?? 1;
}

export function defaultSettings(): AppSettings {
  return {
    version: 2,
    running: false,
    intervalSeconds: 60,
    maxRebalancesPerDay: 6,
    keepAwake: false,
    chains: {},
    browserChainId: CHAINS[0]!.id,
    slots: [],
  };
}

export function newSlot(positionId: string, chainId: string): SlotSettings {
  return {
    id: `pos-${chainId}-${positionId}`,
    chainId,
    positionId,
    mode: 'beobachten',
    range: { art: 'start' },
    stake: 'auto',
    compoundHours: 24,
    waitMinutes: 5,
    slippagePercent: 0.5,
    addedAt: Date.now(),
  };
}

export function loadSettings(storage: KeyValueStorage): AppSettings {
  const text = storage.get(SETTINGS_KEY);
  if (text === undefined) return defaultSettings();
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const settings = parsed.version === 1 ? fromVersion1(parsed) : parsed.version === 2 ? (parsed as unknown as AppSettings) : undefined;
  if (!settings) throw new Error('Unbekanntes Format der gespeicherten Einstellungen.');
  const loaded = { ...defaultSettings(), ...settings };
  loaded.chains = { ...loaded.chains };
  // positions saved by an older version lack newer fields
  loaded.slots = loaded.slots.map((slot) => ({ ...slotDefaults(slot.positionId), ...slot }));
  return loaded;
}

/**
 * App version 1.0 had one network for all positions. A public RPC of the list tells the chain; for an own URL the
 * engine asks the RPC once (`legacy`).
 */
function fromVersion1(old: Record<string, unknown>): AppSettings {
  const rpcUrl = typeof old.rpcUrl === 'string' ? old.rpcUrl : CHAINS[0]!.rpcUrl;
  const maxGasGwei = typeof old.maxGasGwei === 'number' ? old.maxGasGwei : 1;
  const chain = CHAINS.find((entry) => entry.rpcUrl === rpcUrl);
  const settings: AppSettings = {
    ...defaultSettings(),
    running: old.running === true,
    telegramToken: typeof old.telegramToken === 'string' ? old.telegramToken : undefined,
    telegramChatId: typeof old.telegramChatId === 'string' ? old.telegramChatId : undefined,
    intervalSeconds: typeof old.intervalSeconds === 'number' ? old.intervalSeconds : 60,
    maxRebalancesPerDay: typeof old.maxRebalancesPerDay === 'number' ? old.maxRebalancesPerDay : 6,
    keepAwake: old.keepAwake === true,
    slots: ((old.slots as SlotSettings[] | undefined) ?? []).map((slot) => ({ ...slot, chainId: chain?.id })),
  };
  if (chain) {
    settings.browserChainId = chain.id;
    if (maxGasGwei !== chain.maxGasGwei) settings.chains[chain.id] = { maxGasGwei };
  } else {
    settings.legacy = { rpcUrl, maxGasGwei };
  }
  return settings;
}

/**
 * The chain of the version 1.0 network is known now (the engine asked its RPC): its URL and gas limit become the
 * values of that chain, its positions belong to it.
 */
export function resolveLegacy(settings: AppSettings, chainId: string): void {
  const legacy = settings.legacy;
  if (!legacy) return;
  const own: ChainSettings = { ...settings.chains[chainId] };
  if (legacy.rpcUrl !== chainInfo(chainId)?.rpcUrl) own.rpcUrl = legacy.rpcUrl;
  if (legacy.maxGasGwei !== (chainInfo(chainId)?.maxGasGwei ?? 1)) own.maxGasGwei = legacy.maxGasGwei;
  if (own.rpcUrl !== undefined || own.maxGasGwei !== undefined) settings.chains[chainId] = own;
  for (const slot of settings.slots) slot.chainId ??= chainId;
  settings.browserChainId = chainId;
  settings.legacy = undefined;
}

function slotDefaults(positionId: string): Omit<SlotSettings, 'id' | 'chainId'> {
  const { id: _id, chainId: _chain, ...defaults } = newSlot(positionId, '0');
  return defaults;
}

export function saveSettings(storage: KeyValueStorage, settings: AppSettings): void {
  storage.set(SETTINGS_KEY, JSON.stringify(settings));
}

/** Bot configuration for one position, built from the app settings. */
export function slotConfig(app: AppSettings, slot: SlotSettings, contracts: ContractSettings): Config {
  const chainId = slot.chainId;
  return {
    rpcUrl: chainId === undefined ? (app.legacy?.rpcUrl ?? '') : rpcUrlOf(app, chainId, contracts),
    positionId: BigInt(slot.positionId),
    range: slot.range.art === 'manuell' ? { below: slot.range.unten, above: slot.range.oben } : undefined,
    compoundHours: slot.compoundHours,
    slippagePercent: slot.slippagePercent,
    waitMinutes: slot.waitMinutes,
    intervalSeconds: app.intervalSeconds,
    maxRebalancesPerDay: app.maxRebalancesPerDay,
    maxGasGwei: chainId === undefined ? (app.legacy?.maxGasGwei ?? 1) : maxGasOf(app, chainId),
    stake: slot.stake,
    testMode: slot.mode !== 'automatisch',
    stateFile: stateKey(slot.id),
    positionManager: contracts.positionManager,
    swapRouter: contracts.swapRouter,
    quoter: contracts.quoter,
    swapPriorityFeeGwei: contracts.swapPriorityFeeGwei,
    rewardToken: contracts.rewardToken,
  };
}

/** Storage key of the bot state of one position. */
export function stateKey(slotId: string): string {
  return `position/${slotId}`;
}

// ------------------------------------------------------------------ validation of input from the app

export function parsePositionId(value: unknown): string {
  const text = String(value ?? '').trim().replace(/^#/, '');
  if (!/^\d{1,30}$/.test(text)) throw new ValidationError('Die Positionsnummer besteht nur aus Ziffern (z. B. 12345).');
  return BigInt(text).toString();
}

export function parseRpcUrl(value: unknown): string {
  const text = String(value ?? '').trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new ValidationError('Die RPC-URL ist ungültig (Beispiel: https://mainnet.base.org).');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ValidationError('Die RPC-URL muss mit https:// beginnen.');
  }
  // unencrypted, anyone in the same WLAN could feed the bot false prices (and the swap limits made from them)
  if (url.protocol === 'http:' && !isLocalHost(url.hostname)) {
    throw new ValidationError(
      'Ohne Verschlüsselung (http://) nur für eine eigene Node im Heimnetz: sonst könnte jemand im WLAN dem Bot ' +
        'falsche Preise unterschieben. Nimm eine https://-Adresse.',
    );
  }
  return text;
}

/** This device or a private network (own node at home). */
function isLocalHost(hostname: string): boolean {
  const name = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (name === 'localhost' || name.endsWith('.local') || name === '::1') return true;
  const parts = name.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
  const [a, b] = parts.map(Number) as [number, number];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** Applies the changes the app sent for one position. Unknown or broken values are refused. */
export function applySlotPatch(slot: SlotSettings, patch: Record<string, unknown>): void {
  const next = copy(slot);
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'mode':
        if (value !== 'aus' && value !== 'beobachten' && value !== 'automatisch') {
          throw new ValidationError('Unbekannter Modus.');
        }
        next.mode = value;
        break;
      case 'range':
        next.range = parseRange(value);
        break;
      case 'stake':
        if (value !== 'auto' && value !== 'ja' && value !== 'nein') throw new ValidationError('Staken: auto, ja oder nein.');
        next.stake = value;
        break;
      case 'compoundHours':
        next.compoundHours = Math.round(
          numberIn(value, 0, 168, 'Auto-Compound: 0 (aus) oder 1 bis 168 Stunden.'),
        );
        break;
      case 'waitMinutes':
        next.waitMinutes = numberIn(value, 0, 1440, 'Die Wartezeit muss zwischen 0 und 1440 Minuten liegen.');
        break;
      case 'slippagePercent':
        next.slippagePercent = numberIn(value, 0.01, 5, 'Die Slippage muss zwischen 0,01 und 5 % liegen.');
        break;
      case 'neu':
        // only "set up now"; the app marks new positions itself
        if (value !== false) throw new ValidationError('Neu: nur false.');
        delete next.neu;
        break;
      default:
        throw new ValidationError(`Unbekannte Einstellung: ${key}`);
    }
  }
  Object.assign(slot, next);
  if (!('neu' in next)) delete slot.neu;
}

function parseRange(value: unknown): RangeSetting {
  const range = value as { art?: unknown; unten?: unknown; oben?: unknown } | null;
  if (range?.art === 'start') return { art: 'start' };
  if (range?.art === 'manuell') {
    return {
      art: 'manuell',
      unten: numberIn(range.unten, 0.01, 90, 'Der Abstand nach unten muss zwischen 0,01 und 90 % liegen.'),
      oben: numberIn(range.oben, 0.01, 1000, 'Der Abstand nach oben muss zwischen 0,01 und 1000 % liegen.'),
    };
  }
  throw new ValidationError('Range: „wie beim Start“ oder „manuell“.');
}

export function applyGlobalPatch(settings: AppSettings, patch: Record<string, unknown>): void {
  const next = copy(settings);
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case 'telegramToken': {
        // undefined keeps the stored token, '' deletes it
        const token = String(value ?? '').trim();
        if (token && !/^\d+:[\w-]{20,}$/.test(token)) {
          throw new ValidationError('Der Telegram-Token sieht anders aus (Beispiel: 123456789:AAH…).');
        }
        next.telegramToken = token || undefined;
        break;
      }
      case 'telegramChatId': {
        const chatId = String(value ?? '').trim();
        if (chatId && !/^-?\d{1,20}$/.test(chatId)) throw new ValidationError('Die Telegram-Chat-ID besteht aus Ziffern.');
        next.telegramChatId = chatId || undefined;
        break;
      }
      case 'running':
        if (typeof value !== 'boolean') throw new ValidationError('An oder aus?');
        next.running = value;
        break;
      case 'keepAwake':
        if (typeof value !== 'boolean') throw new ValidationError('Wach halten: an oder aus?');
        next.keepAwake = value;
        break;
      case 'intervalSeconds':
        next.intervalSeconds = numberIn(value, 30, 3600, 'Das Prüfintervall muss zwischen 30 und 3600 Sekunden liegen.');
        break;
      case 'maxRebalancesPerDay':
        next.maxRebalancesPerDay = Math.floor(
          numberIn(value, 0, 1000, 'Die Rebalances pro Tag müssen zwischen 0 und 1000 liegen.'),
        );
        break;
      default:
        throw new ValidationError(`Unbekannte Einstellung: ${key}`);
    }
  }
  Object.assign(settings, next);
}

/**
 * Own RPC and gas limit of one chain. An empty RPC (or the public one) means the public RPC, an empty gas limit
 * the default of the chain.
 */
export function applyChainPatch(
  settings: AppSettings,
  chainId: string,
  patch: { rpcUrl?: unknown; maxGasGwei?: unknown },
  contracts: ContractSettings,
): void {
  if (!isSupportedChain(chainId, contracts)) throw new ValidationError(`Unbekannte Chain ${chainId}.`);
  const own: ChainSettings = { ...settings.chains[chainId] };
  if ('rpcUrl' in patch) {
    const text = String(patch.rpcUrl ?? '').trim();
    const url = text ? parseRpcUrl(text) : undefined;
    own.rpcUrl = url === undefined || url === chainInfo(chainId)?.rpcUrl ? undefined : url;
  }
  if ('maxGasGwei' in patch) {
    const text = String(patch.maxGasGwei ?? '').trim();
    const value = text
      ? numberIn(text, 0, 10_000, 'Die höchste Base-Fee muss zwischen 0 und 10000 gwei liegen (0 = keine Grenze).')
      : undefined;
    own.maxGasGwei = value === undefined || value === chainInfo(chainId)?.maxGasGwei ? undefined : value;
  }
  const chains = { ...settings.chains };
  if (own.rpcUrl === undefined && own.maxGasGwei === undefined) delete chains[chainId];
  else chains[chainId] = JSON.parse(JSON.stringify(own)) as ChainSettings;
  settings.chains = chains;
}

/** Deep copy of plain settings data (structuredClone needs a newer WebView than the app supports). */
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function numberIn(value: unknown, min: number, max: number, message: string): number {
  // empty is not 0: for several settings 0 means "no limit"
  const parsed = typeof value === 'number' ? value : parseDecimal(String(value ?? ''));
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new ValidationError(message);
  return parsed;
}
