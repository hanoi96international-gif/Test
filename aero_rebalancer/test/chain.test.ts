import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type TransactionReceipt, zeroPadValue, toBeHex } from 'ethers';
import { TRANSFER_TOPIC, mintedTokenId, netTokenFlow } from '../src/chain.ts';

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
