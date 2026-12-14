// Dollar prices from the pools of the Aero factory (spot prices, for display and cost estimates only).
import { Contract, type Provider, ZeroAddress, getAddress } from 'ethers';
import { ERC20_ABI, FACTORY_ABI, POOL_ABI } from './abis.ts';
import { isDefinite } from './apr.ts';

const STABLE_SYMBOLS = new Set(['USDC', 'USDBC', 'USDC.E', 'USDT', 'USDT0', 'DAI', 'USDS', 'LUSD', 'GHO', 'PYUSD', 'FRAX', 'CRVUSD']);
const WETH_SYMBOLS = new Set(['WETH']);
const PRICE_TTL_MS = 60_000;

/**
 * Wrapped ETH and dollar stablecoins per chain (the anvil test chain finds its tokens by symbol). All of these
 * chains pay gas in ETH; elsewhere (Arc pays gas in USDC) gas is not valued with the ETH price.
 */
const KNOWN: Record<string, { weth: string; stables: string[] }> = {
  '1': {
    weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    stables: [
      '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      '0x6B175474E89094C44Da98b954EedeAC495271d0F',
    ],
  },
  '10': {
    weth: '0x4200000000000000000000000000000000000006',
    stables: ['0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', '0x7F5c764cBc14f9669B88837ca1490cCa17c31607'],
  },
  '8453': {
    weth: '0x4200000000000000000000000000000000000006',
    stables: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA'],
  },
  '42161': {
    weth: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
    stables: ['0xaf88d065e77c8cC2239327C5EDb3A432268e5831', '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8'],
  },
  '57073': { weth: '0x4200000000000000000000000000000000000006', stables: [] },
};

interface Token {
  address: string;
  symbol: string;
  decimals: number;
}

export class PriceOracle {
  private readonly tokens = new Map<string, Token | null>();
  private readonly pools = new Map<string, string[]>();
  private readonly prices = new Map<string, { usd: number | undefined; at: number }>();
  private readonly stables = new Set<string>();
  private weth?: string;
  private readonly gasInEth: boolean;
  private spacings?: number[];

  constructor(
    private readonly provider: Provider,
    private readonly factory: Contract,
    chainId: bigint,
  ) {
    const known = KNOWN[chainId.toString()];
    this.gasInEth = known !== undefined;
    if (known) {
      this.weth = getAddress(known.weth);
      for (const address of known.stables) this.stables.add(getAddress(address));
    }
  }

  /** Tokens of the managed pools: stablecoins and WETH among them become price anchors (test chains). */
  learn(tokens: Token[]): void {
    for (const token of tokens) {
      this.tokens.set(token.address, token);
      const symbol = token.symbol.toUpperCase();
      if (STABLE_SYMBOLS.has(symbol)) this.stables.add(token.address);
      if (WETH_SYMBOLS.has(symbol) && !this.weth) this.weth = token.address;
    }
  }

  /** Address of wrapped ETH, to value gas; undefined on chains not known to pay gas in ETH. */
  get gasWethAddress(): string | undefined {
    return this.gasInEth ? this.weth : undefined;
  }

  isStable(address: string): boolean {
    return this.stables.has(getAddress(address));
  }

  /** Dollar price of one whole token, undefined if no pool leads to a stablecoin. */
  async usd(address: string): Promise<number | undefined> {
    const token = getAddress(address);
    if (this.stables.has(token)) return 1;
    const cached = this.prices.get(token);
    if (cached && Date.now() - cached.at < PRICE_TTL_MS) return cached.usd;
    let usd: number | undefined;
    for (const stable of this.stables) {
      const price = await this.bestPrice(token, stable);
      if (price !== undefined) {
        usd = price;
        break;
      }
    }
    if (usd === undefined && this.weth && token !== this.weth) {
      const inWeth = await this.bestPrice(token, this.weth);
      const wethUsd = inWeth === undefined ? undefined : await this.usd(this.weth);
      if (inWeth !== undefined && wethUsd !== undefined) usd = inWeth * wethUsd;
    }
    this.prices.set(token, { usd, at: Date.now() });
    return usd;
  }

  /** Price of `token` in units of `quote` from the pool of the pair with the most liquidity. */
  private async bestPrice(token: string, quote: string): Promise<number | undefined> {
    const [base, other] = await Promise.all([this.token(token), this.token(quote)]);
    if (!base || !other) return undefined;
    let best: { price: number; liquidity: bigint } | undefined;
    for (const address of await this.poolsOf(token, quote)) {
      const pool = new Contract(address, POOL_ABI, this.provider);
      const [slot0, liquidity, token0] = await Promise.all([pool.slot0(), pool.liquidity(), pool.token0()]);
      if (liquidity === 0n || (best && liquidity <= best.liquidity)) continue;
      const sqrt = Number(slot0.sqrtPriceX96) / 2 ** 96;
      const raw = sqrt * sqrt; // token1 per token0 in raw units
      const baseIs0 = getAddress(token0) === base.address;
      const price = baseIs0
        ? raw * 10 ** (base.decimals - other.decimals)
        : (1 / raw) * 10 ** (base.decimals - other.decimals);
      if (Number.isFinite(price) && price > 0) best = { price, liquidity };
    }
    return best?.price;
  }

  private async poolsOf(a: string, b: string): Promise<string[]> {
    const key = [a, b].sort().join('/');
    const cached = this.pools.get(key);
    if (cached) return cached;
    this.spacings ??= ((await this.factory.tickSpacings()) as bigint[]).map(Number);
    const found: string[] = [];
    for (const spacing of this.spacings) {
      const pool = getAddress(await this.factory.getPool(a, b, spacing));
      if (pool !== ZeroAddress) found.push(pool);
    }
    this.pools.set(key, found);
    return found;
  }

  private async token(address: string): Promise<Token | undefined> {
    if (this.tokens.has(address)) return this.tokens.get(address) ?? undefined;
    try {
      const erc20 = new Contract(address, ERC20_ABI, this.provider);
      const [symbol, decimals] = await Promise.all([erc20.symbol().catch(() => '?'), erc20.decimals()]);
      const token = { address, symbol: String(symbol), decimals: Number(decimals) };
      this.tokens.set(address, token);
      return token;
    } catch (error) {
      // remembered only if it is no token at all; after a network hiccup it is asked again (an error here)
      if (!isDefinite(error)) throw error;
      this.tokens.set(address, null);
      return undefined;
    }
  }
}

export function factoryContract(address: string, provider: Provider): Contract {
  return new Contract(address, FACTORY_ABI, provider);
}
