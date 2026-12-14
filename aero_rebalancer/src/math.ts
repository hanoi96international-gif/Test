// Range and swap calculations for a concentrated-liquidity position.
// Prices are "raw": token1 units per token0 unit, without decimal adjustment.
// Floating point is precise enough here: on-chain simulations and slippage limits
// guard every transaction, and these numbers only decide how much to swap.

export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
const Q96 = 2 ** 96;

export function sqrtPriceAtTick(tick: number): number {
  return Math.pow(1.0001, tick / 2);
}

export function sqrtPriceX96ToNumber(sqrtPriceX96: bigint): number {
  return Number(sqrtPriceX96) / Q96;
}

export function isInRange(tick: number, tickLower: number, tickUpper: number): boolean {
  return tick >= tickLower && tick < tickUpper;
}

/**
 * Range set by distances from the current price: lower bound at price × (1 − below/100), upper bound at
 * price × (1 + above/100), both rounded to the tick spacing. The current tick is always inside the result.
 */
export function rangeFromPercent(
  currentTick: number,
  tickSpacing: number,
  belowPercent: number,
  abovePercent: number,
): { tickLower: number; tickUpper: number } {
  if (!Number.isInteger(tickSpacing) || tickSpacing <= 0) throw new Error(`Ungültiges Tick-Spacing ${tickSpacing}`);
  if (!(belowPercent > 0 && belowPercent < 100)) throw new Error('Der Abstand nach unten muss zwischen 0 und 100 % liegen.');
  if (!(abovePercent > 0)) throw new Error('Der Abstand nach oben muss größer als 0 % sein.');
  const logBase = Math.log(1.0001);
  const lowerExact = currentTick + Math.log(1 - belowPercent / 100) / logBase;
  const upperExact = currentTick + Math.log(1 + abovePercent / 100) / logBase;
  const minTick = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing;
  const maxTick = Math.floor(MAX_TICK / tickSpacing) * tickSpacing;
  const base = Math.floor(currentTick / tickSpacing) * tickSpacing;
  // `+ 0` turns -0 into 0
  let tickLower = Math.max(Math.min(Math.round(lowerExact / tickSpacing) * tickSpacing, base), minTick) + 0;
  let tickUpper = Math.min(Math.max(Math.round(upperExact / tickSpacing) * tickSpacing, base + tickSpacing), maxTick) + 0;
  if (tickUpper - tickLower < tickSpacing) tickLower = tickUpper - tickSpacing;
  return { tickLower, tickUpper };
}

/**
 * The ±percent of a range set around a price P as P × (1 − p) … P × (1 + p). Only the ratio of the bounds
 * matters, so the result is the same whichever token the price is quoted in.
 */
export function symmetricPercent(tickLower: number, tickUpper: number): number {
  const ratio = Math.pow(1.0001, tickUpper - tickLower);
  return Number.isFinite(ratio) ? Math.min(((ratio - 1) / (ratio + 1)) * 100, 99.99) : 99.99;
}

/** Price width of a range in percent: (upper price / lower price − 1) × 100. */
export function rangeWidthPercent(tickLower: number, tickUpper: number): number {
  return (Math.pow(1.0001, tickUpper - tickLower) - 1) * 100;
}

/**
 * Token1 needed per token0 (raw units) to add liquidity at sqrtP into [sqrtA, sqrtB].
 * 0 below the range (only token0 is needed), Infinity above it (only token1).
 */
export function requiredRatio(sqrtP: number, sqrtA: number, sqrtB: number): number {
  if (sqrtP <= sqrtA) return 0;
  if (sqrtP >= sqrtB) return Infinity;
  const perL0 = (sqrtB - sqrtP) / (sqrtP * sqrtB);
  const perL1 = sqrtP - sqrtA;
  return perL1 / perL0;
}

export interface SwapPlan {
  /** true: sell token0 for token1, false: sell token1 for token0 */
  zeroForOne: boolean;
  amountIn: number;
}

/** First estimate of the swap that brings (x0, x1) to the ratio the new range needs, at the current price. */
export function estimateSwap(
  x0: number,
  x1: number,
  sqrtP: number,
  sqrtA: number,
  sqrtB: number,
  feeFraction: number,
): SwapPlan {
  const price = sqrtP * sqrtP;
  const ratio = requiredRatio(sqrtP, sqrtA, sqrtB);
  const keep = 1 - feeFraction;
  if (ratio === Infinity) return { zeroForOne: true, amountIn: x0 };
  if (ratio === 0) return { zeroForOne: false, amountIn: x1 };
  if (x1 < ratio * x0) {
    const d = (ratio * x0 - x1) / (ratio + price * keep);
    return { zeroForOne: true, amountIn: clamp(d, 0, x0) };
  }
  const d = (x1 - ratio * x0) / (1 + (ratio * keep) / price);
  return { zeroForOne: false, amountIn: clamp(d, 0, x1) };
}

/**
 * Improves a swap estimate with a quote: `amountOut` is what `amountIn` really yields and
 * `sqrtAfter` is the pool price after the swap, where the new position will be minted.
 */
export function refineSwap(
  x0: number,
  x1: number,
  plan: SwapPlan,
  amountOut: number,
  sqrtAfter: number,
  sqrtA: number,
  sqrtB: number,
): SwapPlan {
  if (!(plan.amountIn > 0) || !(amountOut > 0)) return plan;
  // The quoted swap pushes the price past the far end of the new range (narrow range, thin pool): it is too big,
  // and the formula below has no answer there (ratio 0 or ∞). Try half as much; the caller quotes again.
  if (plan.zeroForOne ? sqrtAfter <= sqrtA : sqrtAfter >= sqrtB) {
    return { zeroForOne: plan.zeroForOne, amountIn: plan.amountIn / 2 };
  }
  const rate = amountOut / plan.amountIn; // tokenOut per tokenIn
  const ratio = requiredRatio(sqrtAfter, sqrtA, sqrtB);
  let d: number;
  if (plan.zeroForOne) {
    d = ratio === Infinity ? x0 : (ratio * x0 - x1) / (ratio + rate);
    return { zeroForOne: true, amountIn: clamp(d, 0, x0) };
  }
  d = ratio === 0 ? x1 : (x1 - ratio * x0) / (1 + ratio * rate);
  return { zeroForOne: false, amountIn: clamp(d, 0, x1) };
}

/** Value of (amount0, amount1) expressed in raw token1 units. */
export function valueInToken1(amount0: number, amount1: number, sqrtP: number): number {
  return amount0 * sqrtP * sqrtP + amount1;
}

/** Token amounts (raw units) behind `liquidity` in [sqrtA, sqrtB] at the sqrt price sqrtP. */
export function amountsForLiquidity(
  liquidity: number,
  sqrtP: number,
  sqrtA: number,
  sqrtB: number,
): { amount0: number; amount1: number } {
  if (sqrtP <= sqrtA) return { amount0: (liquidity * (sqrtB - sqrtA)) / (sqrtA * sqrtB), amount1: 0 };
  if (sqrtP >= sqrtB) return { amount0: 0, amount1: liquidity * (sqrtB - sqrtA) };
  return { amount0: (liquidity * (sqrtB - sqrtP)) / (sqrtP * sqrtB), amount1: liquidity * (sqrtP - sqrtA) };
}

/** Human price of token0 in token1 for a raw sqrt price. */
export function humanPrice(sqrtP: number, decimals0: number, decimals1: number): number {
  return sqrtP * sqrtP * Math.pow(10, decimals0 - decimals1);
}

export function applySlippage(amount: bigint, slippagePercent: number): bigint {
  const bps = BigInt(Math.round(slippagePercent * 100));
  return (amount * (10_000n - bps)) / 10_000n;
}

/** Converts a non-negative float to bigint, rounding down, never above `max`. */
export function toBigIntFloor(value: number, max: bigint): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  const result = BigInt(Math.floor(value));
  return result > max ? max : result;
}

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(Math.max(value, min), max);
}
