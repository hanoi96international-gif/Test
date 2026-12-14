import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PostRpcProvider, fetchChainId } from '../src/app/platform.ts';
import { redact } from '../src/http.ts';
import { sendTelegram } from '../src/notify.ts';

const TOKEN = '123456789:AAHgeheimgeheimgeheimgeheim';
const RPC = 'https://base-mainnet.example.com/v2/geheimer-api-key';
/** A request that fails with the whole URL in the error text (as some HTTP stacks do). */
const failing = async (url: string): Promise<never> => {
  throw new Error(`unexpected end of stream on ${url}`);
};

test('redact removes the path of the URL, where keys and tokens are', () => {
  assert.equal(redact(`Fehler bei ${RPC}`, RPC), 'Fehler bei https://base-mainnet.example.com/…');
  assert.equal(redact('fetch failed', RPC), 'fetch failed');
  assert.equal(redact('Fehler bei https://rpc.example/', 'https://rpc.example/'), 'Fehler bei https://rpc.example/');
});

test('no Telegram token and no RPC key in error messages', async () => {
  const warnings: string[] = [];
  assert.equal(await sendTelegram(TOKEN, '42', 'Test', (message) => warnings.push(message), failing), false);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0]!.includes('geheim'), warnings[0]);

  await assert.rejects(fetchChainId(RPC, failing), (error: Error) => !error.message.includes('geheim'));
  const provider = new PostRpcProvider(RPC, failing, 8453n);
  await assert.rejects(provider.getBlockNumber(), (error: Error) => !error.message.includes('geheim'));
  provider.destroy();
});
