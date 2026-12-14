import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AbiCoder, ZeroAddress, id } from 'ethers';
import { AprReader } from '../src/apr.ts';
import { PostRpcProvider } from '../src/app/platform.ts';

const POOL = '0x00000000000000000000000000000000000000a1';
const FACTORY = '0x00000000000000000000000000000000000000f1';
const coder = AbiCoder.defaultAbiCoder();
const selector = (signature: string) => id(signature).slice(0, 10);

/** A node that knows a pool without gauge and a factory without tapes; `stakedLiquidity()` answers with `staked`. */
function reader(staked: Record<string, unknown>): { reader: AprReader; provider: PostRpcProvider } {
  const provider = new PostRpcProvider(
    'https://rpc.example',
    async (_url, body) => {
      const { id: requestId, method, params } = JSON.parse(body) as { id: number; method: string; params: { data: string }[] };
      const answer = (part: Record<string, unknown>) => ({ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: requestId, ...part }) });
      if (method !== 'eth_call') return answer({ error: { code: -32601, message: `unexpected ${method}` } });
      const data = params[0]!.data.slice(0, 10);
      if (data === selector('liquidity()')) return answer({ result: coder.encode(['uint128'], [1000n]) });
      if (data === selector('stakedLiquidity()')) return answer(staked);
      if (data === selector('unstakedFee()')) return answer({ result: coder.encode(['uint24'], [100_000n]) });
      if (data === selector('clPoolTape()')) return answer({ result: coder.encode(['address'], [ZeroAddress]) });
      return answer({ error: { code: 3, message: 'execution reverted', data: '0x' } });
    },
    8453n,
  );
  return { reader: new AprReader(provider, FACTORY), provider };
}

test('APR rates: a pool without stakedLiquidity() counts as 0', async () => {
  const { reader: r, provider } = reader({ error: { code: 3, message: 'execution reverted', data: '0x' } });
  try {
    const rates = await r.rates(POOL, ZeroAddress);
    assert.equal(rates.liquidity, 1000);
    assert.equal(rates.stakedLiquidity, 0);
    assert.equal(rates.unstakedFee, 0.1);
    assert.equal(rates.emissionsPerSecond, undefined);
    assert.equal(rates.fees0PerSecond, undefined);
  } finally {
    provider.destroy();
  }
});

test('APR rates: a network error is passed on instead of 0 (the APR would look far too high)', async () => {
  const { reader: r, provider } = reader({ error: { code: -32005, message: 'rate limit exceeded' } });
  try {
    await assert.rejects(r.rates(POOL, ZeroAddress));
  } finally {
    provider.destroy();
  }
});
