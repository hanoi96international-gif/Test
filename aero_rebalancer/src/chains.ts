// The chains Aero runs on. The Aero contracts (position manager, router, quoter) have the same addresses on all
// of them (deployment-addresses/cl-*.json in github.com/dromos-labs/metadex-slipstream-public). Chain IDs, public
// RPCs, explorers and gas tokens: github.com/ethereum-lists/chains (_data/chains/eip155-<id>.json).

export interface ChainInfo {
  /** Chain ID in decimal. */
  id: string;
  name: string;
  /** Public RPC; rate-limited, an own one (Alchemy, QuickNode, …) is more reliable. */
  rpcUrl: string;
  /** Block explorer, without a slash at the end. */
  explorer: string;
  /** Token the chain charges gas in (its native token). */
  gasSymbol: string;
  /** Below this native balance (in wei) the wallet may not pay the gas of the next rebalances. */
  lowGasWei: bigint;
  /** Default upper limit of the base fee for the bot's transactions in gwei (0: no limit). */
  maxGasGwei: number;
}

const ETH = 10n ** 18n;

export const CHAINS: readonly ChainInfo[] = [
  {
    id: '8453',
    name: 'Base',
    rpcUrl: 'https://mainnet.base.org',
    explorer: 'https://basescan.org',
    gasSymbol: 'ETH',
    lowGasWei: ETH / 2000n,
    maxGasGwei: 1,
  },
  {
    id: '1',
    name: 'Ethereum',
    rpcUrl: 'https://ethereum-rpc.publicnode.com',
    explorer: 'https://etherscan.io',
    gasSymbol: 'ETH',
    // a rebalance on Ethereum costs far more gas than on the L2s
    lowGasWei: ETH / 100n,
    maxGasGwei: 5,
  },
  {
    id: '10',
    name: 'OP Mainnet',
    rpcUrl: 'https://mainnet.optimism.io',
    explorer: 'https://optimistic.etherscan.io',
    gasSymbol: 'ETH',
    lowGasWei: ETH / 2000n,
    maxGasGwei: 1,
  },
  {
    id: '42161',
    name: 'Arbitrum',
    rpcUrl: 'https://arb1.arbitrum.io/rpc',
    explorer: 'https://arbiscan.io',
    gasSymbol: 'ETH',
    lowGasWei: ETH / 2000n,
    maxGasGwei: 1,
  },
  {
    id: '57073',
    name: 'Ink',
    rpcUrl: 'https://rpc-gel.inkonchain.com',
    explorer: 'https://explorer.inkonchain.com',
    gasSymbol: 'ETH',
    lowGasWei: ETH / 2000n,
    maxGasGwei: 1,
  },
  {
    id: '4663',
    name: 'Robinhood Chain',
    rpcUrl: 'https://rpc.mainnet.chain.robinhood.com',
    explorer: 'https://robinhoodchain.blockscout.com',
    gasSymbol: 'ETH',
    lowGasWei: ETH / 2000n,
    maxGasGwei: 1,
  },
  {
    id: '5042',
    name: 'Arc',
    rpcUrl: 'https://rpc.mainnet.arc.io',
    explorer: 'https://explorer.arc.io',
    // Arc charges gas in USDC; the native balance has 18 decimals like ETH
    gasSymbol: 'USDC',
    lowGasWei: ETH,
    // the fee is kept stable in dollars there, a limit in gwei would only block
    maxGasGwei: 0,
  },
];

export function chainInfo(id: bigint | string): ChainInfo | undefined {
  const key = id.toString();
  return CHAINS.find((chain) => chain.id === key);
}

export function chainName(id: bigint | string): string {
  return chainInfo(id)?.name ?? `Chain ${id}`;
}

/** Link to a transaction in the chain's explorer, or the hash on chains without a known explorer. */
export function txLink(id: bigint | string, hash: string): string {
  const explorer = chainInfo(id)?.explorer;
  return explorer ? `${explorer}/tx/${hash}` : hash;
}

export function gasSymbol(id: bigint | string): string {
  return chainInfo(id)?.gasSymbol ?? 'ETH';
}
