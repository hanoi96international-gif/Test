import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WalletInputError, accountFromPrivateKey, accountFromSeed, parseSeedPhrase, previewAccounts } from '../src/wallet.ts';

// the well-known test phrase of Hardhat and Foundry (never use it for real funds)
const PHRASE = 'test test test test test test test test test test test junk';
const ADDRESSES = [
  '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
  '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
];
const KEY0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

test('seed phrase gives the MetaMask accounts in order (Account 1 = index 0)', () => {
  const mnemonic = parseSeedPhrase(PHRASE);
  assert.deepEqual(
    previewAccounts(mnemonic, 6).map((account) => account.address),
    ADDRESSES,
  );
  assert.deepEqual(previewAccounts(mnemonic, 2, 4), [
    { index: 4, address: ADDRESSES[4] },
    { index: 5, address: ADDRESSES[5] },
  ]);
  const account = accountFromSeed(mnemonic, 0);
  assert.deepEqual(account, { address: ADDRESSES[0], privateKey: KEY0 });
  assert.deepEqual(Object.keys(accountFromSeed(mnemonic, 3)).sort(), ['address', 'privateKey']);
  assert.throws(() => accountFromSeed(mnemonic, -1), WalletInputError);
});

test('seed phrase input is forgiving about case, spaces and commas', () => {
  const messy = `  ${PHRASE.toUpperCase().replaceAll(' ', ' ,  ')}\n`;
  assert.equal(parseSeedPhrase(messy).phrase, PHRASE);
});

test('seed phrase errors name the position of a wrong word but never the word', () => {
  assert.throws(() => parseSeedPhrase('test test test'), /12, 15, 18, 21 oder 24 Wörter \(MetaMask: 12\), eingegeben wurden 3/);
  const misspelled = PHRASE.replace('junk', 'junkk');
  assert.throws(
    () => parseSeedPhrase(misspelled),
    (error: Error) => error instanceof WalletInputError && /Wort Nr\. 12/.test(error.message) && !error.message.includes('junkk'),
  );
  // valid words, wrong checksum
  assert.throws(() => parseSeedPhrase(PHRASE.replace('junk', 'test')), /Prüfsumme/);
});

test('private key with or without 0x; seed phrases and wrong formats are refused', () => {
  assert.equal(accountFromPrivateKey(KEY0).address, ADDRESSES[0]);
  assert.equal(accountFromPrivateKey(` ${KEY0.slice(2).toUpperCase()} `).address, ADDRESSES[0]);
  assert.equal(accountFromPrivateKey(KEY0).privateKey, KEY0);
  assert.throws(() => accountFromPrivateKey(PHRASE), /Seed-Phrase/);
  assert.throws(() => accountFromPrivateKey('0x1234'), /falsche Format/);
  assert.throws(() => accountFromPrivateKey(`0x${'0'.repeat(64)}`), /ungültig/);
});
