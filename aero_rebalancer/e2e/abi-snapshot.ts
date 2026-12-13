// Writes test/aero-abi-snapshot.json from the compiled Aero contracts (run e2e/vorbereiten.sh first):
// for every function the bot calls, the full signature as compiled. test/abi.test.ts compares against it.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Interface } from 'ethers';
import * as abis from '../src/abis.ts';

const out = process.env.SLIPSTREAM_OUT ?? fileURLToPath(new URL('./metadex-slipstream-public/out', import.meta.url));
const target = fileURLToPath(new URL('../test/aero-abi-snapshot.json', import.meta.url));
const contracts: Record<string, string> = {
  POSITION_MANAGER_ABI: 'NonfungiblePositionManager',
  FACTORY_ABI: 'CLFactory',
  POOL_ABI: 'CLPool',
  GAUGE_ABI: 'CLGauge',
  GAUGE_FACTORY_ABI: 'CLGaugeFactory',
  ROUTER_ABI: 'SwapRouter',
  QUOTER_ABI: 'Metaquoter',
};
const snapshot: Record<string, Record<string, string>> = {};
for (const [name, contract] of Object.entries(contracts)) {
  const compiled = new Interface(JSON.parse(readFileSync(`${out}/${contract}.sol/${contract}.json`, 'utf8')).abi);
  const used = new Interface((abis as Record<string, readonly string[]>)[name]!);
  snapshot[contract] = {};
  used.forEachFunction((fn) => {
    const real = compiled.getFunction(fn.format('sighash'));
    if (!real) throw new Error(`${contract}: ${fn.format('sighash')} gibt es im kompilierten Vertrag nicht`);
    snapshot[contract]![fn.format('sighash')] = real.format('full');
  });
}
writeFileSync(target, `${JSON.stringify(snapshot, null, 2)}\n`);
console.log(`${target} geschrieben.`);
