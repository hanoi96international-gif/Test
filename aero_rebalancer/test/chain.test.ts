import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type TransactionReceipt, zeroPadValue, toBeHex } from 'ethers';
import { PostRpcProvider } from '../src/app/platform.ts';
import { TRANSFER_TOPIC, isDefiniteRejection, mintedTokenId, netTokenFlow } from '../src/chain.ts';

const WALLET = '0x1111111111111111111111111111111111111111';
const POOL = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x3333333333333333333333333333333333333333';
const NPM = '0x4444444444444444444444444444444444444444';
const OTHER = '0x5555555555555555555555555555555555555555';

const topic = (address: string) => zeroPadValue(address, 32);

function erc20Transfer(token: string, from: string, to: string, value: bigint) {
  return { address: token, topics: [TRANSFER_TOPIC, topic(from), topic(to)], data: zeroPadValue(toBeHex(value), 32) };
}

function receipt(logs: object[]): TransactionReceipt {
  return { logs } as unknown as TransactionReceipt;
}

test('netTokenFlow adds incoming and subtracts outgoing transfers of one token', () => {
  const r = receipt([
    erc20Transfer(TOKEN, POOL, WALLET, 500n),
    erc20Transfer(TOKEN, WALLET, POOL, 200n),
    erc20Transfer(OTHER, POOL, WALLET, 999n),
  ]);
  assert.equal(netTokenFlow(r, TOKEN, WALLET), 300n);
  assert.equal(netTokenFlow(r, OTHER, WALLET), 999n);
});

test('netTokenFlow can count only transfers from the pool (rewards are not part of the budget)', () => {
  const r = receipt([erc20Transfer(TOKEN, POOL, WALLET, 500n), erc20Transfer(TOKEN, OTHER, WALLET, 70n)]);
  assert.equal(netTokenFlow(r, TOKEN, WALLET, POOL), 500n);
  assert.equal(netTokenFlow(r, TOKEN, WALLET), 570n);
});

test('mintedTokenId finds the ERC-721 mint and ignores ERC-20 transfers', () => {
  const zero = '0x0000000000000000000000000000000000000000';
  const r = receipt([
    erc20Transfer(TOKEN, WALLET, POOL, 5n),
    { address: NPM, topics: [TRANSFER_TOPIC, topic(zero), topic(WALLET), zeroPadValue(toBeHex(77n), 32)], data: '0x' },
  ]);
  assert.equal(mintedTokenId(r, NPM, WALLET), 77n);
  assert.equal(mintedTokenId(receipt([]), NPM, WALLET), undefined);
});

/** The error ethers raises for eth_sendRawTransaction when the RPC answers like `answer`. */
async function sendRawError(answer: (id: number) => { status: number; body: string } | Error): Promise<unknown> {
  const provider = new PostRpcProvider(
    'https://rpc.test',
    async (_url, body) => {
      const result = answer(JSON.parse(body).id);
      if (result instanceof Error) throw result;
      return result;
    },
    8453n,
  );
  try {
    await provider.send('eth_sendRawTransaction', ['0x02']);
  } catch (error) {
    return error;
  } finally {
    provider.destroy();
  }
  throw new Error('kein Fehler');
}

const nodeSays = (message: string) => (id: number) => ({
  status: 200,
  body: JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message } }),
});

test('isDefiniteRejection: refusals of the node allow signing again', async () => {
  for (const message of [
    'max fee per gas less than block base fee: address 0x1, maxFeePerGas: 1, baseFee: 2',
    'nonce too low: next nonce 5, tx nonce 4',
    'insufficient funds for gas * price + value',
    'replacement transaction underpriced',
    'intrinsic gas too low',
  ]) {
    assert.equal(isDefiniteRejection(await sendRawError(nodeSays(message))), true, message);
  }
});

test('isDefiniteRejection: without a clear refusal the transaction may have arrived', async () => {
  for (const message of ['request timed out', 'upstream connect error or disconnect', 'already known', 'internal error']) {
    assert.equal(isDefiniteRejection(await sendRawError(nodeSays(message))), false, message);
  }
  assert.equal(isDefiniteRejection(await sendRawError(() => ({ status: 502, body: 'Bad Gateway' }))), false, 'HTTP 502');
  assert.equal(isDefiniteRejection(await sendRawError(() => new Error('Zeitüberschreitung'))), false, 'Netzwerk weg');
  assert.equal(isDefiniteRejection(await sendRawError(() => ({ status: 200, body: '<html>' }))), false, 'kein JSON');
});
