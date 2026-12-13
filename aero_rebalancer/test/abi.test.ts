import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Interface } from 'ethers';
import * as abis from '../src/abis.ts';

// aero-abi-snapshot.json holds the signatures of the compiled Aero contracts
// (github.com/dromos-labs/metadex-slipstream-public, version 1.1.0, solc 0.7.6).
const snapshot: Record<string, Record<string, string>> = JSON.parse(
  readFileSync(new URL('./aero-abi-snapshot.json', import.meta.url), 'utf8'),
);

const contracts: Record<string, readonly string[]> = {
  NonfungiblePositionManager: abis.POSITION_MANAGER_ABI,
  CLFactory: abis.FACTORY_ABI,
  CLPool: abis.POOL_ABI,
  CLGauge: abis.GAUGE_ABI,
  CLGaugeFactory: abis.GAUGE_FACTORY_ABI,
  SwapRouter: abis.ROUTER_ABI,
  Metaquoter: abis.QUOTER_ABI,
};

for (const [contract, abi] of Object.entries(contracts)) {
  test(`${contract}: inputs, outputs and mutability match the compiled contract`, () => {
    new Interface(abi).forEachFunction((mine) => {
      const real = snapshot[contract]?.[mine.format('sighash')];
      assert.ok(real, `${contract}.${mine.format('sighash')} fehlt im Snapshot`);
      const compiled = new Interface([real]).getFunction(mine.name)!;
      assert.equal(mine.selector, compiled.selector);
      assert.equal(mine.stateMutability, compiled.stateMutability, `${mine.name}: mutability`);
      assert.deepEqual(
        mine.outputs.map((output) => output.format('sighash')),
        compiled.outputs.map((output) => output.format('sighash')),
        `${mine.name}: outputs`,
      );
    });
  });
}
