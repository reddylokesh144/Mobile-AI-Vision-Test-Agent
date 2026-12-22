import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatTimingTable, timingRows } from '../src/timing-report.ts';

test('timingRows groups timing events by step and adds repeated phases', () => {
  const lines = [
    JSON.stringify({ event: 'timing', step: 1, what: 'elements', ms: 40 }),
    JSON.stringify({ event: 'timing', step: 1, what: 'model_text', ms: 3000 }),
    JSON.stringify({ event: 'timing', step: 1, what: 'wait_stable', ms: 100 }),
    JSON.stringify({ event: 'timing', step: 1, what: 'wait_stable', ms: 50 }),
    JSON.stringify({ event: 'decision', step: 1 }),
    'not json',
    JSON.stringify({ event: 'timing', step: 2, what: 'act_tap', ms: 20 }),
  ];
  const rows = timingRows(lines);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].phases.wait_stable, 150);
  assert.equal(rows[0].total, 3190);
  assert.equal(rows[1].total, 20);
});

test('formatTimingTable prints one row per step with a sum line', () => {
  const rows = timingRows([
    JSON.stringify({ event: 'timing', step: 1, what: 'elements', ms: 40 }),
    JSON.stringify({ event: 'timing', step: 1, what: 'model_text', ms: 3000 }),
  ]);
  const out = formatTimingTable(rows);
  assert.match(out, /step\s+elements\s+model_text\s+total/);
  assert.match(out, /^\s*1\s+40\s+3000\s+3040/m);
  assert.match(out, /^sum\s+40\s+3000\s+3040|\bsum\b.*3040/m);
});

test('formatTimingTable says so when a run has no timing events', () => {
  assert.equal(formatTimingTable([]), 'No timing events in this run.');
});
