import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { twinEndIndex, twinView } from './web/src/twin-navigation.js';

const bars = times => times.map(timestamp => ({ date: '2026-12-08', timestamp }));

test('a historical window stays on its timestamp across a live append and a rolling buffer', () => {
  const end = '2026-12-08|09:25';
  const original = bars(['09:15', '09:20', '09:25', '09:30']);
  const rolled = bars(['09:20', '09:25', '09:30', '09:35']);
  for (const candles of [original, rolled]) {
    assert.equal(candles[twinEndIndex(candles, 2, end) - 1].timestamp, '09:25');
    assert.equal(twinEndIndex(candles, 2, null), candles.length);
  }
  assert.equal(twinEndIndex(rolled, 2, '2026-12-07|15:25'), 2);
});

test('call and put navigation and annotations are independent', () => {
  const ui = {};
  const call = twinView(ui, 'ce_atm');
  call.end = '2026-12-08|09:25';
  call.yScaleMult = 1.6;
  call.marks.push({ tool: 'level' });
  const put = twinView(ui, 'pe_atm');
  assert.equal(put.end, null);
  assert.equal(put.yScaleMult, 1);
  assert.deepEqual(put.marks, []);
  assert.equal(twinView(ui, 'ce_atm'), call);
});

test('standalone pages use the same chart gestures as the server frontend', () => {
  const source = readFileSync(new URL('./web/src/twin-navigation.js', import.meta.url), 'utf8')
    .replaceAll('export function ', 'function ');
  for (const page of ['docs/index.html', 'nifty50_option_scanner.html']) {
    assert.ok(readFileSync(new URL(page, import.meta.url), 'utf8').includes(source));
  }
});
