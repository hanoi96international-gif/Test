// APR of a range as aero.xyz shows it: AERO emissions for staked liquidity, trading fees for unstaked liquidity.
// Read on-chain from the "tapes" of the Aero contracts: the gauge tape records the emissions of every gauge, the
// pool tape the swap fees of every pool. Values are instantaneous estimates (current liquidity, current prices,
// emission and fee rate of the last 24 hours) and assume the price stays inside the range.
import { Contract, type Provider, ZeroAddress, getAddress, isError } from 'ethers';
import { sqrtPriceAtTick } from './math.ts';

const YEAR_SECONDS = 365 * 24 * 3600;
/** Look-back windows tried in this order (seconds). */
const WINDOWS = [86_400, 21_600, 3_600];

const GAUGE_TAPE_ABI = [
  'function observe(address gauge, uint48[] secondsAgo) view returns (tuple(uint112 cumulativeEffective, uint112 cumulativeCredited, uint32 blockTimestamp)[])',
];
const POOL_TAPE_ABI = [
  'function observe(address pool, uint48[] secondsAgo) view returns (tuple(uint160 secondsPerStakedLiquidityCumulativeX128, uint40 blockTimestamp, uint32 swapCount, int24 closeTick, uint160 secondsPerLiquidityCumulativeX128, uint48 volatilityCorrob, uint120 cumulativeVolume0, uint120 cumulativeVolume1, uint120 cumulativeFee0, uint120 cumulativeFee1, uint120 cumulativeMevVolume0, uint120 cumulativeMevVolume1, uint120 cumulativeMevFee0, uint120 cumulativeMevFee1)[])',
];
const TAPE_OWNER_ABI = ['function clGaugeTape() view returns (address)', 'function clPoolTape() view returns (address)'];
const APR_POOL_ABI = [
  'function liquidity() view returns (uint128)',
  'function stakedLiquidity() view returns (uint128)',
  'function unstakedFee() view returns (uint24)',
];
const APR_GAUGE_ABI = ['function gaugeFactory() view returns (address)'];

/**
 * Token the gauges pay out, per chain: on Base (root chain) the AERO token itself, on the other chains the
 * receipt token that is redeemed for AERO (deployment-addresses of github.com/dromos-labs/metadex-public).
 */
export const REWARD_TOKENS: Record<string, string> = {
  '8453': '0x3f5bF3EdAc59d650D8fDf9657a71F2f904A3a4Ee',
  '10': '0xbdEaeA5205d16f34Cb40038052d91235D87B4C54',
  '42161': '0x436a085B2751cB87db270FFa66f8d698F87bEC82',
  '1': '0x9e148C5716b5aAdCFD3B71cEAE9EE7a9e22C29E2',
  '57073': '0x9e148C5716b5aAdCFD3B71cEAE9EE7a9e22C29E2',
};

/** Emission and fee rates of a pool, raw token units per second. */
export interface PoolRates {
  liquidity: number;
  stakedLiquidity: number;
  /** Share of the fees of unstaked liquidity that goes to the voters (0 … 1). */
  unstakedFee: number;
  /** Reward token (smallest unit) per second the gauge emits; undefined without gauge or gauge tape. */
  emissionsPerSecond?: number;
  emissionWindow?: number;
  fees0PerSecond?: number;
  fees1PerSecond?: number;
  feeWindow?: number;
}

export interface Prices {
  usd0: number;
  usd1: number;
  decimals0: number;
  decimals1: number;
  /** Dollar price of the reward token; undefined if unknown. */
  rewardUsd?: number;
  rewardDecimals: number;
}

export interface Apr {
  /** AERO emissions in % per year for staked liquidity; undefined if not computable. */
  aero?: number;
  /** Trading fees in % per year for unstaked liquidity. */
  fees?: number;
}

/** Dollar value of one unit of liquidity in [tickLower, tickUpper) at the price sqrtP (raw, token1 per token0). */
export function liquidityUnitValue(sqrtP: number, tickLower: number, tickUpper: number, prices: Prices): number {
  const sqrtA = sqrtPriceAtTick(tickLower);
  const sqrtB = sqrtPriceAtTick(tickUpper);
  const s = Math.min(Math.max(sqrtP, sqrtA), sqrtB);
  const amount0 = (sqrtB - s) / (s * sqrtB);
  const amount1 = s - sqrtA;
  return (amount0 / 10 ** prices.decimals0) * prices.usd0 + (amount1 / 10 ** prices.decimals1) * prices.usd1;
}

/**
 * APR of a position with `liquidity` worth `valueUsd`. `otherActive` and `otherStaked` are the pool's active and
 * staked liquidity at the current tick without this position.
 */
export function aprOf(
  liquidity: number,
  valueUsd: number,
  inRange: boolean,
  otherActive: number,
  otherStaked: number,
  rates: PoolRates,
  prices: Prices,
): Apr {
  const result: Apr = {};
  const valid = valueUsd > 0 && liquidity > 0;
  if (rates.emissionsPerSecond !== undefined && prices.rewardUsd !== undefined) {
    const yearly = (rates.emissionsPerSecond / 10 ** prices.rewardDecimals) * prices.rewardUsd * YEAR_SECONDS;
    result.aero = valid && inRange ? ((yearly * liquidity) / (Math.max(otherStaked, 0) + liquidity) / valueUsd) * 100 : 0;
  }
  if (rates.fees0PerSecond !== undefined && rates.fees1PerSecond !== undefined) {
    const yearly =
      ((rates.fees0PerSecond / 10 ** prices.decimals0) * prices.usd0 +
        (rates.fees1PerSecond / 10 ** prices.decimals1) * prices.usd1) *
      YEAR_SECONDS *
      (1 - rates.unstakedFee);
    result.fees = valid && inRange ? ((yearly * liquidity) / (Math.max(otherActive, 0) + liquidity) / valueUsd) * 100 : 0;
  }
  return result;
}

/** Reads the rates from the pool, the gauge and the tapes of the Aero contracts. */
export class AprReader {
  private poolTape?: Contract | null;
  private readonly gaugeTapes = new Map<string, Contract | null>();

  constructor(
    private readonly provider: Provider,
    private readonly clFactory: string,
  ) {}

  async rates(poolAddress: string, gaugeAddress: string): Promise<PoolRates> {
    const pool = new Contract(poolAddress, APR_POOL_ABI, this.provider);
    const [liquidity, stakedLiquidity, unstakedFee] = await Promise.all([
      pool.liquidity() as Promise<bigint>,
      (pool.stakedLiquidity() as Promise<bigint>).catch(zeroIfMissing),
      (pool.unstakedFee() as Promise<bigint>).catch(zeroIfMissing),
    ]);
    const rates: PoolRates = {
      liquidity: Number(liquidity),
      stakedLiquidity: Number(stakedLiquidity),
      unstakedFee: Number(unstakedFee) / 1_000_000,
    };
    const [emissions, fees] = await Promise.all([this.emissions(gaugeAddress), this.fees(poolAddress)]);
    if (emissions) {
      rates.emissionsPerSecond = emissions.perSecond;
      rates.emissionWindow = emissions.window;
    }
    if (fees) {
      rates.fees0PerSecond = fees.fee0;
      rates.fees1PerSecond = fees.fee1;
      rates.feeWindow = fees.window;
    }
    return rates;
  }

  private async emissions(gaugeAddress: string): Promise<{ perSecond: number; window: number } | undefined> {
    if (gaugeAddress === ZeroAddress) return undefined;
    const tape = await this.gaugeTape(gaugeAddress);
    if (!tape) return undefined;
    for (const window of WINDOWS) {
      try {
        const [now, then] = (await tape.observe(gaugeAddress, [0, window])) as {
          cumulativeEffective: bigint;
          blockTimestamp: bigint;
        }[];
        const seconds = Number(now!.blockTimestamp) - Number(then!.blockTimestamp);
        if (Number(then!.blockTimestamp) === 0 || seconds < 600) continue;
        const delta = now!.cumulativeEffective - then!.cumulativeEffective;
        return { perSecond: delta > 0n ? Number(delta) / seconds : 0, window: seconds };
      } catch (error) {
        // the tape refused this window: try a shorter one; a network error keeps the last APR (caller)
        if (!isDefinite(error)) throw error;
      }
    }
    return undefined;
  }

  private async fees(poolAddress: string): Promise<{ fee0: number; fee1: number; window: number } | undefined> {
    const tape = await this.getPoolTape();
    if (!tape) return undefined;
    for (const window of WINDOWS) {
      try {
        const [now, then] = (await tape.observe(poolAddress, [0, window])) as {
          blockTimestamp: bigint;
          cumulativeFee0: bigint;
          cumulativeFee1: bigint;
        }[];
        // zeroed observations: the tape has no history for the pool (yet) or not that far back
        if (Number(now!.blockTimestamp) === 0) return undefined;
        if (Number(then!.blockTimestamp) === 0) continue;
        const seconds = Number(now!.blockTimestamp) - Number(then!.blockTimestamp);
        if (seconds < 600) continue;
        const fee0 = now!.cumulativeFee0 - then!.cumulativeFee0;
        const fee1 = now!.cumulativeFee1 - then!.cumulativeFee1;
        return { fee0: Number(fee0 > 0n ? fee0 : 0n) / seconds, fee1: Number(fee1 > 0n ? fee1 : 0n) / seconds, window: seconds };
      } catch (error) {
        // pool younger than the window: try a shorter one; a network error keeps the last APR (caller)
        if (!isDefinite(error)) throw error;
      }
    }
    return undefined;
  }

  private async gaugeTape(gaugeAddress: string): Promise<Contract | null> {
    let factory: string;
    try {
      factory = getAddress(await new Contract(gaugeAddress, APR_GAUGE_ABI, this.provider).gaugeFactory());
    } catch (error) {
      if (!isDefinite(error)) throw error;
      return null;
    }
    if (!this.gaugeTapes.has(factory)) {
      let tape: Contract | null = null;
      try {
        const address = getAddress(await new Contract(factory, TAPE_OWNER_ABI, this.provider).clGaugeTape());
        if (address !== ZeroAddress) tape = new Contract(address, GAUGE_TAPE_ABI, this.provider);
      } catch (error) {
        // only a factory without tape is remembered; a network hiccup is asked again next time
        if (!isDefinite(error)) throw error;
      }
      this.gaugeTapes.set(factory, tape);
    }
    return this.gaugeTapes.get(factory)!;
  }

  private async getPoolTape(): Promise<Contract | null> {
    if (this.poolTape === undefined) {
      let tape: Contract | null = null;
      try {
        const address = getAddress(await new Contract(this.clFactory, TAPE_OWNER_ABI, this.provider).clPoolTape());
        if (address !== ZeroAddress) tape = new Contract(address, POOL_TAPE_ABI, this.provider);
      } catch (error) {
        if (!isDefinite(error)) throw error;
      }
      this.poolTape = tape;
    }
    return this.poolTape;
  }
}

/**
 * A pool without the function counts as 0. A network error is passed on: with 0 staked liquidity in its place, the
 * whole emission of the gauge would look like it went to this one position (an APR far too high).
 */
function zeroIfMissing(error: unknown): bigint {
  if (isDefinite(error)) return 0n;
  throw error;
}

/**
 * The contract itself answered (revert, no such function): unlike a network error, asking again changes nothing.
 * ethers turns every error answer to an eth_call into CALL_EXCEPTION, also "rate limit" or "header not found" of
 * the node: a real revert carries revert data or says "revert". BAD_DATA also stands for a broken RPC answer
 * ("missing response"); only a call result that does not fit the ABI is final.
 */
export function isDefinite(error: unknown): boolean {
  if (isError(error, 'CALL_EXCEPTION')) {
    if (typeof error.data === 'string') return true;
    const answer = (error.info as { error?: { message?: unknown } } | undefined)?.error?.message;
    return typeof answer === 'string' && /revert/i.test(answer);
  }
  return isError(error, 'BAD_DATA') && typeof (error.info as { method?: unknown } | undefined)?.method === 'string';
}
