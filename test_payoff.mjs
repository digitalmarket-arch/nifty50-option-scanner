import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { makePayoff } from './web/src/payoff.js';

const rows = [
  { strike: 950, ce_ltp: 75, pe_ltp: 8 },
  { strike: 1000, ce_ltp: 40, pe_ltp: 30 },
  { strike: 1050, ce_ltp: 15, pe_ltp: 60 },
];
const market = { rows, future: 1015, source: 'quoted' };
const qty = 130;

for (const [strategy, debit, breaks, gain] of [
  ['call', 40, [1040], Infinity],
  ['put', 30, [970], 970],
  ['straddle', 70, [930, 1070], Infinity],
  ['bullSpread', 25, [1025], 25],
  ['bearSpread', 22, [978], 28],
]) {
  test(strategy + ' payoff bounds and breakevens', () => {
    const model = makePayoff(market, strategy, 1000, qty);
    assert.equal(model.debit, debit * qty);
    assert.equal(model.loss, debit * qty);
    assert.equal(model.gain, gain * qty);
    assert.deepEqual(model.breaks, breaks);
    for (const price of breaks) assert.equal(model.pnl(price), 0);
    assert.equal(model.pnl(1000), -model.loss);
    if (Number.isFinite(gain)) assert.equal(Math.max(model.pnl(0), model.pnl(3000)), model.gain);
  });
}

test('futures use the contract entry and exit prices in both directions', () => {
  for (const [strategy, direction] of [['futureLong', 1], ['futureShort', -1]]) {
    const model = makePayoff(market, strategy, 1000, qty);
    assert.equal(model.pnl(1025), 10 * direction * qty);
    assert.deepEqual(model.breaks, [1015]);
    for (const source of ['synthetic', 'estimated', 'unknown']) {
      assert.ok(makePayoff({ ...market, source }, strategy, 1000, qty).error);
    }
  }
});

test('a missing leg, unavailable strike or inconsistent debit has no payoff', () => {
  const missing = [{ ...rows[1], pe_has_price: false, pe_ltp: 0.05 }];
  assert.ok(makePayoff({ rows: missing }, 'straddle', 1000, qty).error);
  assert.ok(makePayoff({ rows: missing }, 'call', 1000, qty).pnl);
  assert.ok(makePayoff(market, 'call', 900, qty).error);
  assert.ok(makePayoff(market, 'bullSpread', 1050, qty).error);
  assert.ok(makePayoff({ rows: [rows[1], { ...rows[2], ce_ltp: 41 }] }, 'bullSpread', 1000, qty).error);
});

test('both standalone pages embed the shared pricing implementation', () => {
  const source = readFileSync(new URL('./web/src/payoff.js', import.meta.url), 'utf8').replaceAll('export function ', 'function ');
  for (const file of ['docs/index.html', 'nifty50_option_scanner.html']) {
    assert.ok(readFileSync(new URL(file, import.meta.url), 'utf8').includes(source));
  }
});
