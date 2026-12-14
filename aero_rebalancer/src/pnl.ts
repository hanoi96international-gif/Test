// Profit and loss of a position over time intervals, from value samples taken by the bot.
import type { Stats } from './state.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MAX_SAMPLES = 1000;

export const INTERVALS = [
  { key: 'tag', label: '1 Tag', ms: DAY },
  { key: 'woche', label: '1 Woche', ms: 7 * DAY },
  { key: 'monat', label: '1 Monat', ms: 30 * DAY },
  { key: 'jahr', label: '1 Jahr', ms: 365 * DAY },
  { key: 'gesamt', label: 'Gesamt', ms: Number.POSITIVE_INFINITY },
] as const;

export type IntervalKey = (typeof INTERVALS)[number]['key'];

export interface PnlValue {
  key: IntervalKey;
  label: string;
  /** Change of value plus payouts minus gas, in the unit of the stats. */
  amount: number;
  /** Value at the start of the interval. */
  base: number;
  percent?: number;
  /** The position is younger than the interval: the value covers the time since the start only. */
  partial: boolean;
}

export function emptyStats(unit: string, now: number): Stats {
  return { unit, since: now, gas: 0, gasEth: 0, payout: 0, samples: [] };
}

/** Adds a sample at most once an hour; older samples are thinned out to one per day. */
export function addSample(stats: Stats, value: number, now: number): void {
  const last = stats.samples[stats.samples.length - 1];
  if (last && now - last.t < HOUR) return;
  stats.samples.push({ t: now, v: value, g: stats.gas, p: stats.payout });
  stats.samples = thin(stats.samples, now);
}

function thin(samples: Stats['samples'], now: number): Stats['samples'] {
  const recent = samples.filter((sample) => now - sample.t <= 2 * DAY);
  const older = samples.filter((sample) => now - sample.t > 2 * DAY);
  const perDay = new Map<number, Stats['samples'][number]>();
  for (const sample of older) perDay.set(Math.floor(sample.t / DAY), sample); // the last one of each day
  // the first sample stays: it is the base for "Gesamt"
  const first = samples[0];
  const kept = [...perDay.values()];
  if (first && now - first.t > 2 * DAY && kept[0] !== first) kept.unshift(first);
  const result = [...kept, ...recent];
  // capped, but never without the first sample
  return result.length > MAX_SAMPLES ? [result[0]!, ...result.slice(-(MAX_SAMPLES - 1))] : result;
}

/** Profit or loss for each interval, with `current` as the value now. */
export function profitAndLoss(stats: Stats, current: number, now: number): PnlValue[] {
  const first = stats.samples[0];
  if (!first) return [];
  return INTERVALS.map(({ key, label, ms }) => {
    const start = now - ms;
    let base = first;
    for (const sample of stats.samples) {
      if (sample.t <= start) base = sample;
      else break;
    }
    const amount = current - base.v + (stats.payout - base.p) - (stats.gas - base.g);
    return {
      key,
      label,
      amount,
      base: base.v,
      percent: base.v > 0 ? (amount / base.v) * 100 : undefined,
      partial: Number.isFinite(ms) && first.t > start,
    };
  });
}

/** Sum over several positions (same unit only). */
export function sumProfitAndLoss(lists: PnlValue[][]): PnlValue[] {
  const result: PnlValue[] = [];
  for (const { key, label } of INTERVALS) {
    const entries = lists.map((list) => list.find((entry) => entry.key === key)).filter((entry) => entry !== undefined);
    if (!entries.length) continue;
    const amount = entries.reduce((sum, entry) => sum + entry.amount, 0);
    const base = entries.reduce((sum, entry) => sum + entry.base, 0);
    result.push({
      key,
      label,
      amount,
      base,
      percent: base > 0 ? (amount / base) * 100 : undefined,
      partial: entries.some((entry) => entry.partial),
    });
  }
  return result;
}
