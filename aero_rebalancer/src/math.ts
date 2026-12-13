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

/** Range width in ticks for "±percent around the price", rounded to whole tick spacings (at least one). */
export function widthTicksFromPercent(percent: number, tickSpacing: number): number {
  if (!(percent > 0)) throw new Error('Die Range-Breite muss größer als 0 sein.');
  const halfWidth = Math.log(1 + percent / 100) / Math.log(1.0001);
  const spacings = Math.max(1, Math.round((2 * halfWidth) / tickSpacing));
  return spacings * tickSpacing;
}

/**
 * New range of `widthTicks` (rounded to tick spacings) centred on the current tick.
 * The current tick is always inside the result: tickLower <= tick < tickUpper.
 */
export function computeRange(
  currentTick: number,
  tickSpacing: number,
  widthTicks: number,
): { tickLower: number; tickUpper: number } {
  if (!Number.isInteger(tickSpacing) || tickSpacing <= 0) throw new Error(`Ungültiges Tick-Spacing ${tickSpacing}`);
  const spacings = Math.max(1, Math.round(widthTicks / tickSpacing));
  const minTick = Math.ceil(MIN_TICK / tickSpacing) * tickSpacing;
  const maxTick = Math.floor(MAX_TICK / tickSpacing) * tickSpacing;
  const base = Math.floor(currentTick / tickSpacing) * tickSpacing;
  const below = Math.floor(spacings / 2);
  let tickLower = base - below * tickSpacing;
  let tickUpper = base + (spacings - below) * tickSpacing;
  if (tickLower < minTick) {
    tickUpper += minTick - tickLower;
    tickLower = minTick;
  }
  if (tickUpper > maxTick) {
    tickLower -= tickUpper - maxTick;
    tickUpper = maxTick;
  }
  tickLower = Math.max(tickLower, minTick);
  return { tickLower, tickUpper };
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

/** Amounts held by a position that is completely outside its range (plus nothing inside). */
export function amountsOutOfRange(
  liquidity: number,
  tick: number,
  tickLower: number,
  tickUpper: number,
): { amount0: number; amount1: number } {
  const sqrtA = sqrtPriceAtTick(tickLower);
  const sqrtB = sqrtPriceAtTick(tickUpper);
  if (tick < tickLower) return { amount0: (liquidity * (sqrtB - sqrtA)) / (sqrtA * sqrtB), amount1: 0 };
  if (tick >= tickUpper) return { amount0: 0, amount1: liquidity * (sqrtB - sqrtA) };
  const sqrtP = sqrtPriceAtTick(tick);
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
  if (!Number.isFinite(value)) return max;
  return Math.min(Math.max(value, min), max);
}
