import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_TICK,
  MIN_TICK,
  amountsForLiquidity,
  applySlippage,
  estimateSwap,
  humanPrice,
  isInRange,
  rangeFromPercent,
  rangeWidthPercent,
  refineSwap,
  requiredRatio,
  sqrtPriceAtTick,
  symmetricPercent,
  toBigIntFloor,
} from '../src/math.ts';

test('rangeFromPercent puts the bounds at the given distances below and above the price', () => {
  // 5 % below: ln(0.95) / ln(1.0001) ≈ −513 ticks, 5 % above: ln(1.05) / ln(1.0001) ≈ +488 ticks
  assert.deepEqual(rangeFromPercent(0, 1, 5, 5), { tickLower: -513, tickUpper: 488 });
  assert.deepEqual(rangeFromPercent(1050, 100, 5, 5), { tickLower: 500, tickUpper: 1500 });
  // asymmetric: 10 % below (≈ −1054 ticks), 30 % above (≈ +2624 ticks), rounded to the spacing of 10
  assert.deepEqual(rangeFromPercent(0, 10, 10, 30), { tickLower: -1050, tickUpper: 2620 });
  // tiny distances still give one spacing around the price
  assert.deepEqual(rangeFromPercent(1050, 200, 0.01, 0.01), { tickLower: 1000, tickUpper: 1200 });
  assert.throws(() => rangeFromPercent(0, 10, 0, 5));
  assert.throws(() => rangeFromPercent(0, 10, 100, 5));
  assert.throws(() => rangeFromPercent(0, 10, 5, 0));
});

test('rangeFromPercent keeps the current tick inside and stays on the tick grid', () => {
  let seed = 7;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  const logBase = Math.log(1.0001);
  for (const tickSpacing of [1, 10, 50, 100, 200, 2000]) {
    for (let i = 0; i < 500; i++) {
      const tick = Math.round((random() - 0.5) * 1_600_000);
      const below = 0.01 + random() * 90;
      const above = 0.01 + random() * 400;
      const { tickLower, tickUpper } = rangeFromPercent(tick, tickSpacing, below, above);
      assert.ok(isInRange(tick, tickLower, tickUpper), `tick ${tick} in [${tickLower}, ${tickUpper})`);
      assert.equal(Math.abs(tickLower % tickSpacing), 0);
      assert.equal(Math.abs(tickUpper % tickSpacing), 0);
      assert.ok(tickLower >= MIN_TICK && tickUpper <= MAX_TICK);
      // away from the limits, each bound is the nearest grid tick to the exact one (or moved to keep the tick inside)
      const exactLower = tick + Math.log(1 - below / 100) / logBase;
      const exactUpper = tick + Math.log(1 + above / 100) / logBase;
      if (tickLower > MIN_TICK + tickSpacing && exactLower < tick - tickSpacing) {
        assert.ok(Math.abs(tickLower - exactLower) <= tickSpacing / 2 + 1e-6);
      }
      if (tickUpper < MAX_TICK - tickSpacing && exactUpper > tick + 2 * tickSpacing) {
        assert.ok(Math.abs(tickUpper - exactUpper) <= tickSpacing / 2 + 1e-6);
      }
    }
  }
});

test('symmetricPercent gives back the ± distance a range was made with', () => {
  for (const percent of [0.5, 1, 2.5, 5, 10, 25, 50, 90]) {
    for (const tick of [0, 12_345, -200_000]) {
      const { tickLower, tickUpper } = rangeFromPercent(tick, 1, percent, percent);
      // one tick of rounding per bound moves the price by 0.01 %
      assert.ok(Math.abs(symmetricPercent(tickLower, tickUpper) - percent) < 0.01 + percent * 1e-4, `${percent} % at ${tick}`);
    }
  }
  // a range from 2700 to 3300 around a price of 3000 is ±10 %
  const lower = Math.log(2700) / Math.log(1.0001);
  const upper = Math.log(3300) / Math.log(1.0001);
  assert.ok(Math.abs(symmetricPercent(lower, upper) - 10) < 1e-9);
  // only the width counts, so the token order does not matter
  assert.equal(symmetricPercent(-1500, 700), symmetricPercent(-700, 1500));
  assert.equal(symmetricPercent(MIN_TICK, MAX_TICK), 99.99);
});

test('rangeWidthPercent is the price ratio of the bounds', () => {
  assert.ok(Math.abs(rangeWidthPercent(0, 1000) - 10.5165) < 1e-3);
  assert.equal(rangeWidthPercent(500, 500), 0);
});

test('isInRange uses the pool convention tickLower <= tick < tickUpper', () => {
  assert.equal(isInRange(100, 100, 200), true);
  assert.equal(isInRange(199, 100, 200), true);
  assert.equal(isInRange(200, 100, 200), false);
  assert.equal(isInRange(99, 100, 200), false);
});

test('requiredRatio matches the liquidity formulas and the range edges', () => {
  const sqrtA = sqrtPriceAtTick(-1000);
  const sqrtB = sqrtPriceAtTick(1000);
  assert.equal(requiredRatio(sqrtA, sqrtA, sqrtB), 0);
  assert.equal(requiredRatio(sqrtB, sqrtA, sqrtB), Infinity);
  // symmetric range around price 1: both sides worth the same, so the ratio is close to 1
  assert.ok(Math.abs(requiredRatio(1, sqrtA, sqrtB) - 1) < 1e-9);
});

test('estimateSwap reaches the needed ratio at a fixed price, including the fee', () => {
  const price = 2500; // raw token1 per token0
  const sqrtP = Math.sqrt(price);
  const tick = Math.log(price) / Math.log(1.0001);
  const sqrtA = sqrtPriceAtTick(tick - 500);
  const sqrtB = sqrtPriceAtTick(tick + 700);
  const fee = 0.003;
  const ratio = requiredRatio(sqrtP, sqrtA, sqrtB);
  for (const [x0, x1] of [
    [10, 0],
    [0, 30_000],
    [3, 100],
    [0.5, 90_000],
  ] as const) {
    const plan = estimateSwap(x0, x1, sqrtP, sqrtA, sqrtB, fee);
    const after0 = plan.zeroForOne ? x0 - plan.amountIn : x0 + (plan.amountIn * (1 - fee)) / price;
    const after1 = plan.zeroForOne ? x1 + plan.amountIn * price * (1 - fee) : x1 - plan.amountIn;
    assert.ok(Math.abs(after1 / after0 / ratio - 1) < 1e-9, `${x0}/${x1}`);
    assert.ok(plan.amountIn >= 0 && plan.amountIn <= (plan.zeroForOne ? x0 : x1));
  }
});

test('estimateSwap sells everything when the range lies completely on one side', () => {
  const sqrtA = sqrtPriceAtTick(1000);
  const sqrtB = sqrtPriceAtTick(2000);
  assert.deepEqual(estimateSwap(5, 7, 1, sqrtA, sqrtB, 0.001), { zeroForOne: false, amountIn: 7 });
  assert.deepEqual(estimateSwap(5, 7, 2, sqrtA, sqrtB, 0.001), { zeroForOne: true, amountIn: 5 });
});

test('refineSwap accounts for the price impact of the swap itself', () => {
  // A pool with constant liquidity L around the price; fee 0.05 %.
  const L = 2e8;
  const fee = 0.0005;
  const sqrtP = Math.sqrt(1.2);
  const tick = Math.log(1.2) / Math.log(1.0001);
  const sqrtA = sqrtPriceAtTick(tick - 300);
  const sqrtB = sqrtPriceAtTick(tick + 300);
  const swap0for1 = (dx: number) => {
    const sqrtAfter = (L * sqrtP) / (L + dx * (1 - fee) * sqrtP);
    return { out: L * (sqrtP - sqrtAfter), sqrtAfter };
  };
  const x0 = 400_000;
  const x1 = 0;
  let plan = estimateSwap(x0, x1, sqrtP, sqrtA, sqrtB, fee);
  assert.equal(plan.zeroForOne, true);
  const errorAfter = (amountIn: number) => {
    const { out, sqrtAfter } = swap0for1(amountIn);
    return Math.abs((x1 + out) / (x0 - amountIn) / requiredRatio(sqrtAfter, sqrtA, sqrtB) - 1);
  };
  const before = errorAfter(plan.amountIn);
  for (let i = 0; i < 4; i++) {
    const { out, sqrtAfter } = swap0for1(plan.amountIn);
    plan = refineSwap(x0, x1, plan, out, sqrtAfter, sqrtA, sqrtB);
  }
  const after = errorAfter(plan.amountIn);
  assert.ok(before > 0.05, `the naive estimate is off by ${before}`);
  assert.ok(after < 1e-4, `refined estimate is off by ${after}`);
});

test('refineSwap halves a swap whose quote pushes the price past the far end of the range', () => {
  const sqrtA = sqrtPriceAtTick(-50);
  const sqrtB = sqrtPriceAtTick(50);
  // selling token1 drives the price up: after the quote it is above the range
  assert.deepEqual(refineSwap(1e18, 1e18, { zeroForOne: false, amountIn: 5e17 }, 4e17, sqrtPriceAtTick(80), sqrtA, sqrtB), {
    zeroForOne: false,
    amountIn: 2.5e17,
  });
  // selling token0 drives it down: after the quote it is below the range
  assert.deepEqual(refineSwap(1e18, 0, { zeroForOne: true, amountIn: 6e17 }, 5e17, sqrtPriceAtTick(-90), sqrtA, sqrtB), {
    zeroForOne: true,
    amountIn: 3e17,
  });
  // still on the near side: everything has to be swapped, as before
  assert.equal(refineSwap(0, 1e18, { zeroForOne: false, amountIn: 1e18 }, 9e17, sqrtPriceAtTick(-60), sqrtA, sqrtB).amountIn, 1e18);
});

test('amountsForLiquidity: one token outside the range, both inside, continuous at the edges', () => {
  const sqrtA = sqrtPriceAtTick(0);
  const sqrtB = sqrtPriceAtTick(1000);
  const below = amountsForLiquidity(1e18, sqrtPriceAtTick(-100), sqrtA, sqrtB);
  assert.ok(below.amount0 > 0 && below.amount1 === 0);
  const above = amountsForLiquidity(1e18, sqrtPriceAtTick(1100), sqrtA, sqrtB);
  assert.ok(above.amount0 === 0 && above.amount1 > 0);
  const inside = amountsForLiquidity(1e18, sqrtPriceAtTick(500), sqrtA, sqrtB);
  assert.ok(inside.amount0 > 0 && inside.amount1 > 0);
  const atLower = amountsForLiquidity(1e18, sqrtA * (1 + 1e-12), sqrtA, sqrtB);
  assert.ok(Math.abs(atLower.amount0 / below.amount0 - 1) < 1e-9);
  const atUpper = amountsForLiquidity(1e18, sqrtB * (1 - 1e-12), sqrtA, sqrtB);
  assert.ok(Math.abs(atUpper.amount1 / above.amount1 - 1) < 1e-9);
});

test('humanPrice applies the token decimals', () => {
  // WETH (18) / USDC (6): 3000 USDC per WETH is 3000e6 / 1e18 raw
  const sqrtP = Math.sqrt(3000e6 / 1e18);
  assert.ok(Math.abs(humanPrice(sqrtP, 18, 6) - 3000) < 1e-6);
});

test('applySlippage and toBigIntFloor', () => {
  assert.equal(applySlippage(1000n, 0.5), 995n);
  assert.equal(applySlippage(10n ** 24n, 1), 99n * 10n ** 22n);
  assert.equal(toBigIntFloor(1e21, 10n ** 30n), 10n ** 21n);
  assert.equal(toBigIntFloor(12.9, 100n), 12n);
  assert.equal(toBigIntFloor(500, 100n), 100n);
  assert.equal(toBigIntFloor(Number.NaN, 100n), 0n);
  assert.equal(toBigIntFloor(-3, 100n), 0n);
});
