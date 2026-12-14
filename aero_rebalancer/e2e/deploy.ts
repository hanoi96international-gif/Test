// Deploys the real Aero CL contracts (compiled from github.com/dromos-labs/metadex-slipstream-public by
// vorbereiten.sh) plus small mocks for the parts that live in other repositories (factory registry, leaf
// voter, voting rewards). Used by lokaler-test.ts.
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  Contract,
  ContractFactory,
  HDNodeWallet,
  JsonRpcProvider,
  NonceManager,
  type TransactionRequest,
  Wallet,
  getCreateAddress,
  type Signer,
} from 'ethers';

const OUT = process.env.SLIPSTREAM_OUT ?? fileURLToPath(new URL('./metadex-slipstream-public/out', import.meta.url));

// The test accounts anvil creates from its well-known default mnemonic (only for the local test chain).
const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';
export const KEYS = [0, 1, 2, 3, 4, 5].map(
  (index) => HDNodeWallet.fromPhrase(ANVIL_MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`).privateKey,
);

/**
 * Test wallet with a fixed gas limit. ethers uses the bare estimate as limit, and the Aero pools can need more
 * when the transaction lands in a new block (oracle write, gauge settlement). The bot itself adds a buffer.
 */
export class TestWallet extends Wallet {
  override async sendTransaction(tx: TransactionRequest) {
    return super.sendTransaction({ ...tx, gasLimit: tx.gasLimit ?? 8_000_000n });
  }
}

interface Artifact {
  abi: unknown[];
  bytecode: string;
  linkReferences: Record<string, Record<string, { start: number; length: number }[]>>;
}

export function artifact(file: string, name = file): Artifact {
  if (!existsSync(OUT)) throw new Error(`${OUT} fehlt. Zuerst e2e/vorbereiten.sh ausführen.`);
  const json = JSON.parse(readFileSync(`${OUT}/${file}.sol/${name}.json`, 'utf8'));
  return { abi: json.abi, bytecode: json.bytecode.object, linkReferences: json.bytecode.linkReferences ?? {} };
}

function link(art: Artifact, libraries: Record<string, string>): string {
  let code = art.bytecode.replace(/^0x/, '');
  for (const names of Object.values(art.linkReferences)) {
    for (const [name, refs] of Object.entries(names)) {
      const address = libraries[name];
      if (!address) throw new Error(`library ${name} not deployed`);
      for (const { start, length } of refs) {
        code = code.slice(0, start * 2) + address.slice(2).toLowerCase() + code.slice((start + length) * 2);
      }
    }
  }
  return `0x${code}`;
}

export async function deploy(
  signer: Signer,
  file: string,
  args: unknown[] = [],
  libraries: Record<string, string> = {},
  name = file,
): Promise<Contract> {
  const art = artifact(file, name);
  const factory = new ContractFactory(art.abi as never, link(art, libraries), signer);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  return contract as unknown as Contract;
}

export interface Deployment {
  provider: JsonRpcProvider;
  deployer: NonceManager;
  weth: Contract;
  usdc: Contract;
  aero: Contract;
  registry: Contract;
  voter: Contract;
  factory: Contract;
  npm: Contract;
  router: Contract;
  quoter: Contract;
  gaugeFactory: Contract;
  gaugeTape: Contract;
  /** MockPoolTape: `setFeeRate(pool, fee0PerSecond, fee1PerSecond)` sets what the APR reader sees as fees. */
  poolTape: Contract;
}

export async function deployAero(rpcUrl: string): Promise<Deployment> {
  const provider = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true, pollingInterval: 200, cacheTimeout: -1 });
  const deployerWallet = new TestWallet(KEYS[0]!, provider);
  const deployer = new NonceManager(deployerWallet);
  const me = deployerWallet.address;

  const weth = await deploy(deployer, 'Mocks', ['Wrapped Ether', 'WETH', 18], {}, 'TestToken');
  const usdc = await deploy(deployer, 'Mocks', ['USD Coin', 'USDC', 6], {}, 'TestToken');
  const aero = await deploy(deployer, 'Mocks', ['Aero', 'AERO', 18], {}, 'TestToken');
  const registry = await deploy(deployer, 'Mocks', [], {}, 'MockFactoryRegistry');
  // 0.01 AERO per second for the gauge
  const voter = await deploy(deployer, 'Mocks', [await aero.getAddress(), 10n ** 16n], {}, 'MockLeafVoter');
  const votingRewards = await deploy(deployer, 'Mocks', [], {}, 'MockVotingRewardsFactory');

  const lib = await deploy(deployer, 'CLPoolNonSwapPath');
  const poolImpl = await deploy(deployer, 'CLPool', [], { CLPoolNonSwapPath: await lib.getAddress() });

  // CLFactory needs the position manager address and the position manager needs the factory
  const nonce = await provider.getTransactionCount(me, 'pending');
  const predictedNpm = getCreateAddress({ from: me, nonce: nonce + 1 });
  const factory = await deploy(deployer, 'CLFactory', [
    {
      owner: me,
      swapFeeManager: me,
      unstakedFeeManager: me,
      voter: await voter.getAddress(),
      poolImplementation: await poolImpl.getAddress(),
      positionManager: predictedNpm,
      factoryRegistry: await registry.getAddress(),
      defaultSwapHook: '0x0000000000000000000000000000000000000000',
      discountRegistryManager: me,
      clPoolTapeManager: me,
      initialFeeTiers: [
        { tickSpacing: 1, fee: 100 },
        { tickSpacing: 50, fee: 500 },
        { tickSpacing: 100, fee: 500 },
        { tickSpacing: 200, fee: 3000 },
        { tickSpacing: 2000, fee: 10000 },
      ],
    },
  ]);
  const npm = await deploy(deployer, 'NonfungiblePositionManager', [
    me,
    await factory.getAddress(),
    await weth.getAddress(),
    me,
    'Slipstream V3 Deposit',
    'AERO-CL',
  ]);
  if ((await npm.getAddress()) !== predictedNpm) throw new Error('position manager address prediction failed');
  const router = await deploy(deployer, 'SwapRouter', [await factory.getAddress(), await weth.getAddress()]);
  const quoter = await deploy(deployer, 'Metaquoter', [await registry.getAddress()]);
  const gaugeFactory = await deploy(deployer, 'CLGaugeFactory', [
    await voter.getAddress(),
    me,
    await votingRewards.getAddress(),
    await npm.getAddress(),
    {
      capAdmin: me,
      referralAdmin: me,
      penaltyAdmin: me,
      capOperator: me,
      clGaugeTapeManagerAdmin: me,
      clGaugeTapeManager: me,
      emergencyWithdrawAdmin: me,
      emergencyWithdrawManager: me,
    },
    { defaultCap: 10n ** 30n, operatorMinCap: 1n, operatorMaxCap: 10n ** 30n, maxMinStakeBlocks: 90_000n },
  ]);
  await (await registry.registerFactories(await gaugeFactory.getAddress(), await factory.getAddress())).wait();

  // Tapes the APR is read from: Aero's gauge tape, and a stand-in for the pool tape (its source is not public).
  // Like on the real chains, every gauge settle then also writes to the gauge tape.
  const gaugeTape = await deploy(deployer, 'CLGaugeTape', [me, [await gaugeFactory.getAddress()]]);
  await (await gaugeFactory.setClGaugeTape(await gaugeTape.getAddress(), 300_000)).wait();
  const poolTape = await deploy(deployer, 'Mocks', [], {}, 'MockPoolTape');
  await (await factory.setClPoolTape(await poolTape.getAddress())).wait();

  return { provider, deployer, weth, usdc, aero, registry, voter, factory, npm, router, quoter, gaugeFactory, gaugeTape, poolTape };
}

/** Creates a pool with a gauge. Price is token1 per token0 in human units. */
export async function createPool(
  d: Deployment,
  tokenA: Contract,
  tokenB: Contract,
  tickSpacing: number,
  humanPriceBperA: number,
): Promise<{ pool: Contract; gauge: Contract; token0: Contract; token1: Contract }> {
  const [a, b] = [await tokenA.getAddress(), await tokenB.getAddress()];
  const aIsToken0 = BigInt(a) < BigInt(b);
  const token0 = aIsToken0 ? tokenA : tokenB;
  const token1 = aIsToken0 ? tokenB : tokenA;
  const dec0 = Number(await token0.decimals());
  const dec1 = Number(await token1.decimals());
  const human1per0 = aIsToken0 ? humanPriceBperA : 1 / humanPriceBperA;
  const raw = human1per0 * 10 ** (dec1 - dec0);
  const sqrtPriceX96 = BigInt(Math.floor(Math.sqrt(raw) * 2 ** 48)) * 2n ** 48n;
  await (
    await d.factory['createPool(address,address,int24,uint160)'](
      await token0.getAddress(),
      await token1.getAddress(),
      tickSpacing,
      sqrtPriceX96,
    )
  ).wait();
  const poolAddress: string = await d.factory['getPool(address,address,int24)'](
    await token0.getAddress(),
    await token1.getAddress(),
    tickSpacing,
  );
  await (await d.gaugeFactory.createGauge(poolAddress, '0x')).wait();
  const pool = new Contract(poolAddress, artifact('CLPool').abi as never, d.deployer);
  const gaugeAddress: string = await pool.gauge();
  await (await d.registry.setGauge(poolAddress, gaugeAddress)).wait();
  const gauge = new Contract(gaugeAddress, artifact('CLGauge').abi as never, d.deployer);
  return { pool, gauge, token0, token1 };
}
