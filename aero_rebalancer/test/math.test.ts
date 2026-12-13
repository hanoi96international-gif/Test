import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_TICK,
  MIN_TICK,
  amountsOutOfRange,
  applySlippage,
  computeRange,
  estimateSwap,
  humanPrice,
  isInRange,
  refineSwap,
  requiredRatio,
  sqrtPriceAtTick,
  toBigIntFloor,
  widthTicksFromPercent,
} from '../src/math.ts';

test('computeRange keeps the current tick inside, aligned and with the requested width', () => {
  let seed = 42;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed / 2 ** 31;
  };
  for (const tickSpacing of [1, 10, 50, 100, 200, 2000]) {
    for (let i = 0; i < 500; i++) {
      const tick = Math.round((random() - 0.5) * 400_000);
      const spacings = 1 + Math.floor(random() * 40);
      const { tickLower, tickUpper } = computeRange(tick, tickSpacing, spacings * tickSpacing);
      assert.ok(isInRange(tick, tickLower, tickUpper), `tick ${tick} in [${tickLower}, ${tickUpper})`);
      assert.equal(tickLower % tickSpacing === 0, true);
      assert.equal(tickUpper % tickSpacing === 0, true);
      assert.equal(tickUpper - tickLower, spacings * tickSpacing);
    }
  }
});

test('computeRange centres the range on the price', () => {
  assert.deepEqual(computeRange(1050, 100, 1000), { tickLower: 500, tickUpper: 1500 });
  assert.deepEqual(computeRange(-1050, 100, 1000), { tickLower: -1600, tickUpper: -600 });
  assert.deepEqual(computeRange(7, 1, 1), { tickLower: 7, tickUpper: 8 });
});

test('computeRange stays within the tick limits', () => {
  // lowest and highest tick a pool with spacing 200 can use
  const minUsable = Math.ceil(MIN_TICK / 200) * 200;
  const maxUsable = Math.floor(MAX_TICK / 200) * 200;
  const low = computeRange(minUsable + 5, 200, 4000);
  assert.deepEqual(low, { tickLower: minUsable, tickUpper: minUsable + 4000 });
  const high = computeRange(maxUsable - 5, 200, 4000);
  assert.deepEqual(high, { tickLower: maxUsable - 4000, tickUpper: maxUsable });
});

test('widthTicksFromPercent converts ±percent to whole tick spacings', () => {
  // ±5 % is ln(1.05) / ln(1.0001) ≈ 488 ticks per side
  assert.equal(widthTicksFromPercent(5, 100), 1000);
  assert.equal(widthTicksFromPercent(5, 1), 976);
  assert.equal(widthTicksFromPercent(0.01, 200), 200); // at least one spacing
  assert.throws(() => widthTicksFromPercent(0, 100));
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

test('amountsOutOfRange returns one token only', () => {
  const below = amountsOutOfRange(1e18, -100, 0, 1000);
  assert.ok(below.amount0 > 0 && below.amount1 === 0);
  const above = amountsOutOfRange(1e18, 1000, 0, 1000);
  assert.ok(above.amount0 === 0 && above.amount1 > 0);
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
