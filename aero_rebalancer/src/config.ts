import { getAddress, isAddress } from 'ethers';
import { parseDecimal } from './numbers.ts';

// Same addresses on every Aero chain (Base, OP Mainnet, Arbitrum, Ethereum, Ink, Robinhood Chain, Arc),
// see deployment-addresses/cl-*.json in github.com/dromos-labs/metadex-slipstream-public.
export const AERO_POSITION_MANAGER = '0x4857DB576eE0e45F10525eC59527BfD10beeC60b';
export const AERO_SWAP_ROUTER = '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418';
export const AERO_METAQUOTER = '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868';

export type StakeMode = 'auto' | 'ja' | 'nein';

/** Manual range: distance of the lower and upper bound from the price at the time of the rebalance, in percent. */
export interface ManualRange {
  below: number;
  above: number;
}

export interface Config {
  rpcUrl: string;
  privateKey?: string;
  walletAddress?: string;
  positionId?: bigint;
  poolAddress?: string;
  /** Unset: every rebalance keeps the ±percent of the start position (the one the bot took over). */
  range?: ManualRange;
  /** Fees and rewards go back into the position at least this often (hours); 0 switches it off. */
  compoundHours: number;
  slippagePercent: number;
  waitMinutes: number;
  intervalSeconds: number;
  maxRebalancesPerDay: number;
  maxGasGwei: number;
  stake: StakeMode;
  testMode: boolean;
  telegramToken?: string;
  telegramChatId?: string;
  stateFile: string;
  positionManager: string;
  swapRouter: string;
  quoter: string;
  swapPriorityFeeGwei: number;
  /** Token the gauges pay out; known per chain, only needed for test chains. */
  rewardToken?: string;
}

export class ConfigError extends Error {}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const rpcUrl = text(env.RPC_URL);
  if (!rpcUrl) throw new ConfigError('RPC_URL fehlt. Trage z. B. RPC_URL=https://mainnet.base.org in die .env ein.');

  const privateKey = parsePrivateKey(text(env.PRIVATE_KEY));
  const walletAddress = optionalAddress(env.WALLET_ADRESSE, 'WALLET_ADRESSE');
  const testMode = yesNo(env.TESTMODUS, true, 'TESTMODUS');
  if (!privateKey && !testMode) {
    throw new ConfigError('PRIVATE_KEY fehlt. Ohne Schlüssel kann der Bot nur im TESTMODUS=ja laufen.');
  }
  if (!privateKey && !walletAddress) {
    throw new ConfigError('Setze PRIVATE_KEY oder (nur für den Testmodus) WALLET_ADRESSE.');
  }

  const positionIdText = text(env.POSITION_ID)?.replace(/^#/, '');
  let positionId: bigint | undefined;
  if (positionIdText) {
    if (!/^\d+$/.test(positionIdText)) throw new ConfigError(`POSITION_ID "${positionIdText}" ist keine Zahl.`);
    positionId = BigInt(positionIdText);
  }

  const rangePercent = optionalNumber(env.RANGE_BREITE_PROZENT, 'RANGE_BREITE_PROZENT');
  if (rangePercent !== undefined && !(rangePercent > 0 && rangePercent < 100)) {
    throw new ConfigError('RANGE_BREITE_PROZENT muss zwischen 0 und 100 liegen (z. B. 5 für 5 % unter bis 5 % über dem Preis).');
  }

  const compoundHours = nonNegative(env.AUTO_COMPOUND_STUNDEN, 24, 'AUTO_COMPOUND_STUNDEN');
  if (compoundHours > 24 * 30) throw new ConfigError('AUTO_COMPOUND_STUNDEN darf höchstens 720 sein (0 schaltet es aus).');

  const slippagePercent = number(env.SLIPPAGE_PROZENT, 0.5, 'SLIPPAGE_PROZENT');
  if (!(slippagePercent > 0 && slippagePercent <= 5)) {
    throw new ConfigError('SLIPPAGE_PROZENT muss zwischen 0 und 5 liegen.');
  }

  const stakeText = (text(env.STAKEN) ?? 'auto').toLowerCase();
  if (stakeText !== 'auto' && stakeText !== 'ja' && stakeText !== 'nein') {
    throw new ConfigError('STAKEN muss auto, ja oder nein sein.');
  }

  return {
    rpcUrl,
    privateKey,
    walletAddress,
    positionId,
    poolAddress: optionalAddress(env.POOL_ADRESSE, 'POOL_ADRESSE'),
    range: rangePercent === undefined ? undefined : { below: rangePercent, above: rangePercent },
    compoundHours,
    slippagePercent,
    waitMinutes: nonNegative(env.WARTEZEIT_MINUTEN, 5, 'WARTEZEIT_MINUTEN'),
    intervalSeconds: Math.max(5, nonNegative(env.PRUEF_INTERVALL_SEKUNDEN, 30, 'PRUEF_INTERVALL_SEKUNDEN')),
    maxRebalancesPerDay: Math.floor(nonNegative(env.MAX_REBALANCES_PRO_TAG, 6, 'MAX_REBALANCES_PRO_TAG')),
    maxGasGwei: nonNegative(env.MAX_GASPREIS_GWEI, 1, 'MAX_GASPREIS_GWEI'),
    stake: stakeText,
    testMode,
    telegramToken: text(env.TELEGRAM_BOT_TOKEN),
    telegramChatId: text(env.TELEGRAM_CHAT_ID),
    stateFile: text(env.ZUSTAND_DATEI) ?? 'zustand.json',
    positionManager: optionalAddress(env.POSITION_MANAGER_ADRESSE, 'POSITION_MANAGER_ADRESSE') ?? AERO_POSITION_MANAGER,
    swapRouter: optionalAddress(env.ROUTER_ADRESSE, 'ROUTER_ADRESSE') ?? AERO_SWAP_ROUTER,
    quoter: optionalAddress(env.QUOTER_ADRESSE, 'QUOTER_ADRESSE') ?? AERO_METAQUOTER,
    swapPriorityFeeGwei: nonNegative(env.SWAP_PRIORITY_FEE_GWEI, 0, 'SWAP_PRIORITY_FEE_GWEI'),
    rewardToken: optionalAddress(env.AERO_TOKEN_ADRESSE, 'AERO_TOKEN_ADRESSE'),
  };
}

function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parsePrivateKey(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const key = value.startsWith('0x') ? value : `0x${value}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new ConfigError('PRIVATE_KEY hat das falsche Format (erwartet: 64 Hex-Zeichen, wie MetaMask ihn anzeigt).');
  }
  return key;
}

function optionalAddress(value: string | undefined, name: string): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  if (!isAddress(raw)) throw new ConfigError(`${name} ist keine gültige Adresse: ${raw}`);
  return getAddress(raw);
}

function optionalNumber(value: string | undefined, name: string): number | undefined {
  const raw = text(value);
  if (raw === undefined) return undefined;
  const parsed = raw.startsWith('-') ? -parseDecimal(raw.slice(1)) : parseDecimal(raw);
  if (!Number.isFinite(parsed)) throw new ConfigError(`${name} ist keine Zahl: ${raw}`);
  return parsed;
}

function number(value: string | undefined, fallback: number, name: string): number {
  return optionalNumber(value, name) ?? fallback;
}

function nonNegative(value: string | undefined, fallback: number, name: string): number {
  const parsed = number(value, fallback, name);
  if (parsed < 0) throw new ConfigError(`${name} darf nicht negativ sein.`);
  return parsed;
}

function yesNo(value: string | undefined, fallback: boolean, name: string): boolean {
  const raw = text(value)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (['ja', 'yes', 'true', '1', 'an'].includes(raw)) return true;
  if (['nein', 'no', 'false', '0', 'aus'].includes(raw)) return false;
  throw new ConfigError(`${name} muss ja oder nein sein.`);
}
