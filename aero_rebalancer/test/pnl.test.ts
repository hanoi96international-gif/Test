import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addSample, emptyStats, profitAndLoss, sumProfitAndLoss } from '../src/pnl.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test('samples are taken at most once an hour', () => {
  const stats = emptyStats('USD', 0);
  addSample(stats, 100, 0);
  addSample(stats, 101, HOUR - 1);
  addSample(stats, 102, HOUR);
  assert.deepEqual(
    stats.samples.map((sample) => sample.v),
    [100, 102],
  );
});

test('profit and loss: value change plus payouts minus gas since the start of each interval', () => {
  const stats = emptyStats('USD', 0);
  const start = 0;
  addSample(stats, 1000, start);
  // after 10 days: 2 $ gas paid, 5 $ rewards paid out
  stats.gas = 2;
  stats.payout = 5;
  addSample(stats, 1040, start + 9 * DAY);
  stats.gas = 3;
  const now = start + 10 * DAY;
  const pnl = Object.fromEntries(profitAndLoss(stats, 1050, now).map((entry) => [entry.key, entry]));
  // day: base is the sample of day 9 (1040, gas 2, payout 5)
  assert.equal(pnl.tag!.amount, 1050 - 1040 - 1);
  assert.equal(pnl.tag!.partial, false);
  // week: the latest sample at or before day 3 is the first one
  assert.equal(pnl.woche!.amount, 1050 - 1000 + 5 - 3);
  assert.equal(pnl.monat!.partial, true);
  assert.equal(pnl.gesamt!.amount, 52);
  assert.equal(pnl.gesamt!.base, 1000);
  assert.ok(Math.abs(pnl.gesamt!.percent! - 5.2) < 1e-9);
  assert.equal(pnl.gesamt!.partial, false);
});

test('old samples are thinned to one a day, the first one stays', () => {
  const stats = emptyStats('USD', 0);
  for (let hour = 0; hour <= 24 * 20; hour++) addSample(stats, 1000 + hour, hour * HOUR);
  const now = 20 * DAY;
  assert.equal(stats.samples[0]!.t, 0);
  const older = stats.samples.filter((sample) => now - sample.t > 2 * DAY);
  // one per day plus the first sample
  assert.ok(older.length <= 20, `${older.length} old samples`);
  const recent = stats.samples.filter((sample) => now - sample.t <= 2 * DAY);
  assert.equal(recent.length, 49);
  assert.equal(profitAndLoss(stats, 2000, now).find((entry) => entry.key === 'gesamt')!.amount, 1000);
});

test('after years of samples the cap still keeps the first one (base of "Gesamt")', () => {
  const stats = emptyStats('USD', 0);
  for (let day = 0; day <= 1100; day++) addSample(stats, 1000 + day, day * DAY);
  const now = 1100 * DAY;
  assert.ok(stats.samples.length <= 1000, `${stats.samples.length} samples`);
  assert.equal(stats.samples[0]!.t, 0);
  const gesamt = profitAndLoss(stats, 3000, now).find((entry) => entry.key === 'gesamt')!;
  assert.equal(gesamt.base, 1000);
  assert.equal(gesamt.amount, 2000);
});

test('sum over positions adds amounts and bases', () => {
  const a = emptyStats('USD', 0);
  addSample(a, 100, 0);
  const b = emptyStats('USD', 0);
  addSample(b, 300, 0);
  const now = 2 * DAY;
  const total = sumProfitAndLoss([profitAndLoss(a, 110, now), profitAndLoss(b, 290, now)]);
  const all = total.find((entry) => entry.key === 'gesamt')!;
  assert.equal(all.amount, 0);
  assert.equal(all.base, 400);
  assert.equal(total.find((entry) => entry.key === 'woche')!.partial, true);
  assert.deepEqual(profitAndLoss(emptyStats('USD', 0), 5, now), []);
});
