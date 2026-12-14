import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Contract, makeError } from 'ethers';
import { ERC20_ABI } from '../src/abis.ts';
import { isDefinite } from '../src/apr.ts';
import { PostRpcProvider } from '../src/app/platform.ts';

/** A contract call against a node that answers every eth_call with `answer` (the JSON-RPC result or error part). */
async function callError(answer: Record<string, unknown>): Promise<unknown> {
  const provider = new PostRpcProvider('https://rpc.example', async (_url, body) => {
    const { id } = JSON.parse(body) as { id: number };
    return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, ...answer }) };
  }, 8453n);
  try {
    await new Contract('0x0000000000000000000000000000000000001234', ERC20_ABI, provider).decimals();
  } catch (error) {
    return error;
  } finally {
    provider.destroy();
  }
  assert.fail('the call should fail');
}

test('a revert or a result that does not fit the ABI is final', async () => {
  assert.equal(isDefinite(await callError({ error: { code: 3, message: 'execution reverted', data: '0x' } })), true);
  // geth without revert data
  assert.equal(isDefinite(await callError({ error: { code: -32000, message: 'execution reverted' } })), true);
  // no contract at the address: empty result
  assert.equal(isDefinite(await callError({ result: '0x' })), true);
});

test('problems of the node or the network are not final', async () => {
  assert.equal(isDefinite(await callError({ error: { code: -32005, message: 'rate limit exceeded' } })), false);
  assert.equal(isDefinite(await callError({ error: { code: -32000, message: 'header not found' } })), false);
  assert.equal(isDefinite(makeError('missing response for request', 'BAD_DATA', { value: [], info: { payload: {} } })), false);
  assert.equal(isDefinite(makeError('RPC nicht erreichbar', 'NETWORK_ERROR', { event: 'request' })), false);
  assert.equal(isDefinite(new Error('Zeitüberschreitung')), false);
});
