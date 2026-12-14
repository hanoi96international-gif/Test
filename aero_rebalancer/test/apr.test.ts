import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type PoolRates, type Prices, aprOf, liquidityUnitValue } from '../src/apr.ts';
import { rangeFromPercent, sqrtPriceAtTick } from '../src/math.ts';

// WETH (18) / USDC (6) at 3000 USDC per WETH
const prices: Prices = { usd0: 3000, usd1: 1, decimals0: 18, decimals1: 6, rewardUsd: 0.5, rewardDecimals: 18 };
const tick = Math.round(Math.log(3000e6 / 1e18) / Math.log(1.0001));
const sqrtP = sqrtPriceAtTick(tick);

test('value of one unit of liquidity grows with the width of the range', () => {
  const narrow = rangeFromPercent(tick, 1, 0.5, 0.5);
  const wide = rangeFromPercent(tick, 1, 3.5, 3.5);
  const vNarrow = liquidityUnitValue(sqrtP, narrow.tickLower, narrow.tickUpper, prices);
  const vWide = liquidityUnitValue(sqrtP, wide.tickLower, wide.tickUpper, prices);
  assert.ok(vNarrow > 0 && vWide > vNarrow * 5);
  // below the range only token0 counts, above only token1
  const above = liquidityUnitValue(sqrtPriceAtTick(narrow.tickUpper + 100), narrow.tickLower, narrow.tickUpper, prices);
  const below = liquidityUnitValue(sqrtPriceAtTick(narrow.tickLower - 100), narrow.tickLower, narrow.tickUpper, prices);
  assert.ok(above > 0 && below > 0);
});

test('APR: emissions to staked, fees to unstaked liquidity, shared with the rest of the pool', () => {
  const rates: PoolRates = {
    liquidity: 2e18,
    stakedLiquidity: 1e18,
    unstakedFee: 0.1,
    // 1 AERO per second, 1000 USDC of fees per day
    emissionsPerSecond: 1e18,
    fees0PerSecond: 0,
    fees1PerSecond: (1000e6) / 86_400,
  };
  const value = 10_000;
  const liquidity = 1e18;
  const apr = aprOf(liquidity, value, true, rates.liquidity, rates.stakedLiquidity, rates, prices);
  // half of the staked liquidity: 0.5 AERO/s × 0.5 $ × year / 10 000 $
  assert.ok(Math.abs(apr.aero! - (0.5 * 0.5 * 365 * 86_400 * 100) / value) < 1e-6);
  // a third of the active liquidity, minus the unstaked fee: 1000/3 × 0.9 × 365 / 10 000
  assert.ok(Math.abs(apr.fees! - ((1000 / 3) * 0.9 * 365 * 100) / value) < 1e-6);
  // out of range: nothing
  assert.deepEqual(aprOf(liquidity, value, false, 0, 0, rates, prices), { aero: 0, fees: 0 });
  // without reward price or tape data: unknown, not zero
  assert.deepEqual(aprOf(liquidity, value, true, 0, 0, { liquidity: 1, stakedLiquidity: 0, unstakedFee: 0 }, prices), {});
  assert.equal(aprOf(liquidity, value, true, 0, 0, rates, { ...prices, rewardUsd: undefined }).aero, undefined);
});

test('narrow ranges show a higher APR than wide ones, like on aero.xyz', () => {
  const rates: PoolRates = { liquidity: 5e18, stakedLiquidity: 3e18, unstakedFee: 0.1, emissionsPerSecond: 1e17, fees0PerSecond: 1e12, fees1PerSecond: 1e6 };
  const aprFor = (percent: number) => {
    const { tickLower, tickUpper } = rangeFromPercent(tick, 50, percent, percent);
    const l = 1000 / liquidityUnitValue(sqrtP, tickLower, tickUpper, prices);
    return aprOf(l, 1000, true, rates.liquidity, rates.stakedLiquidity, rates, prices);
  };
  const a = aprFor(0.5);
  const b = aprFor(1.5);
  const c = aprFor(3.5);
  assert.ok(a.aero! > b.aero! && b.aero! > c.aero!);
  assert.ok(a.fees! > b.fees! && b.fees! > c.fees!);
});
