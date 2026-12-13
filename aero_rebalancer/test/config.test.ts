import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AERO_POSITION_MANAGER, ConfigError, readConfig } from '../src/config.ts';

const KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

test('defaults are safe: test mode on, 0.5 % slippage, 5 minutes waiting time', () => {
  const cfg = readConfig({ RPC_URL: 'https://mainnet.base.org', PRIVATE_KEY: KEY });
  assert.equal(cfg.testMode, true);
  assert.equal(cfg.slippagePercent, 0.5);
  assert.equal(cfg.waitMinutes, 5);
  assert.equal(cfg.stake, 'auto');
  assert.equal(cfg.range, undefined, 'without a setting every rebalance keeps the start width');
  assert.equal(cfg.positionManager, AERO_POSITION_MANAGER);
  assert.equal(cfg.privateKey, `0x${KEY}`);
});

test('accepts German number formats and position ids with #', () => {
  const cfg = readConfig({
    RPC_URL: 'https://mainnet.base.org',
    PRIVATE_KEY: `0x${KEY}`,
    POSITION_ID: '#12345',
    RANGE_BREITE_PROZENT: '2,5',
    TESTMODUS: 'nein',
    STAKEN: 'Nein',
  });
  assert.equal(cfg.positionId, 12345n);
  assert.deepEqual(cfg.range, { below: 2.5, above: 2.5 });
  assert.equal(cfg.testMode, false);
  assert.equal(cfg.stake, 'nein');
});

test('refuses live mode without key and broken values', () => {
  assert.throws(() => readConfig({}), ConfigError);
  assert.throws(
    () => readConfig({ RPC_URL: 'x', WALLET_ADRESSE: '0x0000000000000000000000000000000000000001', TESTMODUS: 'nein' }),
    /PRIVATE_KEY fehlt/,
  );
  assert.throws(() => readConfig({ RPC_URL: 'x', PRIVATE_KEY: '1234' }), /falsche Format/);
  assert.throws(() => readConfig({ RPC_URL: 'x', PRIVATE_KEY: KEY, SLIPPAGE_PROZENT: '20' }), /SLIPPAGE/);
  assert.throws(() => readConfig({ RPC_URL: 'x', PRIVATE_KEY: KEY, POSITION_ID: 'abc' }), /keine Zahl/);
  assert.throws(() => readConfig({ RPC_URL: 'x', PRIVATE_KEY: KEY, STAKEN: 'vielleicht' }), /STAKEN/);
  assert.throws(() => readConfig({ RPC_URL: 'x', PRIVATE_KEY: KEY, RANGE_BREITE_PROZENT: '100' }), /RANGE_BREITE_PROZENT/);
});

test('test mode works with a wallet address instead of a key', () => {
  const cfg = readConfig({ RPC_URL: 'x', WALLET_ADRESSE: '0x00000000000000000000000000000000000000aa' });
  assert.equal(cfg.privateKey, undefined);
  assert.equal(cfg.walletAddress, '0x00000000000000000000000000000000000000AA');
});
