import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryStorage } from '../src/app/platform.ts';
import {
  ValidationError,
  applyGlobalPatch,
  applySlotPatch,
  defaultSettings,
  loadSettings,
  newSlot,
  parsePositionId,
  saveSettings,
  slotConfig,
} from '../src/app/settings.ts';

const CONTRACTS = {
  positionManager: '0x4857DB576eE0e45F10525eC59527BfD10beeC60b',
  swapRouter: '0x9Ee35Bf1bd69a03c6F0393582030fCe8Bb93D418',
  quoter: '0x1dDfeC5058180C207F55BB77D95AcDd0d8227868',
  swapPriorityFeeGwei: 0,
};

test('new positions start in observe mode, with the start range and daily compounding', () => {
  const slot = newSlot('123');
  assert.equal(slot.mode, 'beobachten');
  assert.deepEqual(slot.range, { art: 'start' });
  assert.equal(slot.compoundHours, 24);
  const cfg = slotConfig(defaultSettings(), slot, CONTRACTS);
  assert.equal(cfg.testMode, true);
  assert.equal(cfg.range, undefined);
  assert.equal(cfg.compoundHours, 24);
  assert.equal(cfg.positionId, 123n);
});

test('slot changes are checked and applied all or nothing', () => {
  const slot = newSlot('7');
  applySlotPatch(slot, { mode: 'automatisch', range: { art: 'manuell', unten: '0,5', oben: 0.5 }, compoundHours: 12 });
  assert.equal(slot.mode, 'automatisch');
  assert.deepEqual(slot.range, { art: 'manuell', unten: 0.5, oben: 0.5 });
  assert.equal(slot.compoundHours, 12);
  const cfg = slotConfig(defaultSettings(), slot, CONTRACTS);
  assert.deepEqual(cfg.range, { below: 0.5, above: 0.5 });
  assert.equal(cfg.testMode, false);

  const before = structuredClone(slot);
  assert.throws(() => applySlotPatch(slot, { mode: 'beobachten', range: { art: 'manuell', unten: 95, oben: 1 } }), ValidationError);
  assert.throws(() => applySlotPatch(slot, { compoundHours: 200 }), ValidationError);
  assert.throws(() => applySlotPatch(slot, { mode: 'turbo' }), ValidationError);
  assert.throws(() => applySlotPatch(slot, { geheim: 1 }), ValidationError);
  assert.deepEqual(slot, before);
  applySlotPatch(slot, { compoundHours: 0, range: { art: 'start' } });
  assert.equal(slot.compoundHours, 0);
  assert.deepEqual(slot.range, { art: 'start' });
});

test('global settings: RPC URL, Telegram and limits are validated', () => {
  const settings = defaultSettings();
  applyGlobalPatch(settings, { rpcUrl: ' https://mainnet.optimism.io ', intervalSeconds: '90', running: true });
  assert.equal(settings.rpcUrl, 'https://mainnet.optimism.io');
  assert.equal(settings.intervalSeconds, 90);
  assert.equal(settings.running, true);
  assert.throws(() => applyGlobalPatch(settings, { rpcUrl: 'javascript:alert(1)' }), ValidationError);
  // unencrypted only to an own node at home
  assert.throws(() => applyGlobalPatch(settings, { rpcUrl: 'http://mainnet.base.org' }), /Heimnetz/);
  assert.throws(() => applyGlobalPatch(settings, { rpcUrl: 'http://8.8.8.8:8545' }), /Heimnetz/);
  for (const local of ['http://127.0.0.1:8545', 'http://192.168.1.20:8545', 'http://node.local:8545', 'http://[::1]:8545']) {
    applyGlobalPatch(settings, { rpcUrl: local });
    assert.equal(settings.rpcUrl, local);
  }
  assert.throws(() => applyGlobalPatch(settings, { intervalSeconds: 5 }), ValidationError);
  assert.throws(() => applyGlobalPatch(settings, { telegramToken: 'abc' }), ValidationError);
  applyGlobalPatch(settings, { telegramToken: '123456:AAHabcdefghijklmnopqrstuv', telegramChatId: '-1001' });
  assert.equal(settings.telegramChatId, '-1001');
  applyGlobalPatch(settings, { telegramToken: '' });
  assert.equal(settings.telegramToken, undefined);
});

test('stored settings of an older version get the new fields', () => {
  const storage = memoryStorage();
  const settings = defaultSettings();
  settings.slots.push(newSlot('5'));
  saveSettings(storage, settings);
  const stored = JSON.parse(storage.get('einstellungen')!);
  delete stored.slots[0].compoundHours;
  delete stored.running;
  storage.set('einstellungen', JSON.stringify(stored));
  const loaded = loadSettings(storage);
  assert.equal(loaded.slots[0]!.compoundHours, 24);
  assert.equal(loaded.running, false);
  assert.deepEqual(loadSettings(memoryStorage()), defaultSettings());
});

test('position numbers', () => {
  assert.equal(parsePositionId(' #00123 '), '123');
  assert.throws(() => parsePositionId('12a'), ValidationError);
  assert.throws(() => parsePositionId(''), ValidationError);
});
