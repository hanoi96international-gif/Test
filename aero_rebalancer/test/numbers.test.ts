import assert from 'node:assert/strict';
import { test } from 'node:test';
import { numInput } from '../src/app/dom.ts';
import { parseDecimal } from '../src/numbers.ts';

test('parseDecimal reads German and English input', () => {
  const cases: [string, number][] = [
    ['0,5', 0.5],
    ['0.5', 0.5],
    [' 1,25 ', 1.25],
    ['1.000', 1000],
    ['12.500', 12500],
    ['1.000.000', 1_000_000],
    ['1.000,5', 1000.5],
    ['1,000.5', 1000.5],
    ['0.125', 0.125],
    ['1.5', 1.5],
    ['1 500', 1500],
    ['30', 30],
    ['.5', 0.5],
  ];
  for (const [text, expected] of cases) assert.equal(parseDecimal(text), expected, text);
});

test('parseDecimal: empty and invalid text is NaN, never 0', () => {
  for (const text of ['', '   ', 'abc', '1,000,000', '1e3', '0x10', '-', '1.2.3,4,5']) {
    assert.ok(Number.isNaN(parseDecimal(text)), text);
  }
});

test('numInput writes what parseDecimal reads back exactly', () => {
  for (const value of [0.5, 1.5, 3.5, 10, 1000, 1500, 0.0123, 2500.25]) {
    const text = numInput(value, 4);
    assert.ok(!/\./.test(text), `no thousands dot in ${text}`);
    assert.equal(parseDecimal(text), value, text);
  }
});
