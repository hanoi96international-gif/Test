import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Contract, makeError } from 'ethers';
import { ERC20_ABI } from '../src/abis.ts';
import { isDefinite } from '../src/apr.ts';
import { PostRpcProvider } from '../src/app/platform.ts';
import { RevertedError, isNoAnswer } from '../src/chain.ts';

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

/** A balance request (not a contract call) against a node that answers with `answer`. */
async function requestError(answer: Record<string, unknown> | Error, status = 200): Promise<unknown> {
  const provider = new PostRpcProvider('https://rpc.example', async (_url, body) => {
    if (answer instanceof Error) throw answer;
    const { id } = JSON.parse(body) as { id: number };
    return { status, body: JSON.stringify({ jsonrpc: '2.0', id, ...answer }) };
  }, 8453n);
  try {
    await provider.getBalance('0x0000000000000000000000000000000000001234');
  } catch (error) {
    return error;
  } finally {
    provider.destroy();
  }
  assert.fail('the request should fail');
}

test('no answer from the network: tried again without counting as a failure', async () => {
  assert.equal(isNoAnswer(await requestError(new Error('Zeitüberschreitung'))), true);
  assert.equal(isNoAnswer(await requestError({ result: '0x0' }, 429)), true);
  assert.equal(isNoAnswer(await requestError({ error: { code: -32005, message: 'rate limit exceeded' } })), true);
  assert.equal(isNoAnswer(await callError({ error: { code: -32005, message: 'Too Many Requests' } })), true);
  assert.equal(isNoAnswer(await callError({ error: { code: -32000, message: 'header not found' } })), true);
  assert.equal(isNoAnswer(makeError('missing response for request', 'BAD_DATA', { value: [], info: { payload: {} } })), true);
  // the command line bot gets the plain errors of Node.js
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED', syscall: 'connect' });
  assert.equal(isNoAnswer(refused), true);
});

test('answers of the chain still count as failures', async () => {
  assert.equal(isNoAnswer(await callError({ error: { code: 3, message: 'execution reverted', data: '0x' } })), false);
  // what geth says when the wallet has no ETH for gas
  assert.equal(isNoAnswer(await callError({ error: { code: -32000, message: 'gas required exceeds allowance (0)' } })), false);
  assert.equal(isNoAnswer(await requestError({ error: { code: -32000, message: 'invalid sender' } })), false);
  assert.equal(isNoAnswer(makeError('insufficient funds', 'INSUFFICIENT_FUNDS', { transaction: {} })), false);
  assert.equal(isNoAnswer(new RevertedError('0x12', 'https://basescan.org/tx/0x12')), false);
  assert.equal(isNoAnswer(new Error('Im Wallet liegen keine Tokens für die neue Position.')), false);
});
