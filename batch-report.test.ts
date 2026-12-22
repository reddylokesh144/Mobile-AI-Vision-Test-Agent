import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatMs, totals, markdown, trendLine, passRates } from '../src/batch-report.ts';

test('the batch table has one row per test and the totals line', () => {
  const rows = [
    { test: 'a.txt', verdict: 'PASS', exitCode: 0, durationMs: 90_000, steps: 12, modelCalls: 'text 4, vision 2' },
    { test: 'b.txt', verdict: 'FAIL', exitCode: 1, durationMs: 250_000, steps: 9, firstGuard: 'step 5 order_rejected', reason: 'stuck | on Start' },
  ];
  assert.equal(formatMs(90_000), '1m 30s');
  assert.equal(totals(rows).PASS, 1);
  assert.equal(totals(rows).FAIL, 1);
  const md = markdown(rows);
  assert.match(md, /1 passed, 1 failed/);
  assert.match(md, /\| b\.txt \| FAIL \| 4m 10s \|/);
  assert.match(md, /stuck \/ on Start/);
});

test('the trend line keeps each test\'s verdict, steps and time for comparison across batches', () => {
  const line = JSON.parse(trendLine('2026-12-16T01-00-00-000Z', [{ test: 'a.txt', verdict: 'PASS', exitCode: 0, durationMs: 1000, steps: 4 }]));
  assert.equal(line.totals.PASS, 1);
  assert.deepEqual(line.tests[0], { test: 'a.txt', verdict: 'PASS', steps: 4, durationMs: 1000 });
});

test('repeats give a pass rate per test, with the step spread and median time', () => {
  const rows = [
    { test: 'a.txt', verdict: 'PASS', exitCode: 0, durationMs: 60_000, steps: 10 },
    { test: 'a.txt', verdict: 'FAIL', exitCode: 1, durationMs: 90_000, steps: 14 },
    { test: 'a.txt', verdict: 'PASS', exitCode: 0, durationMs: 120_000, steps: 12 },
  ];
  const [p] = passRates(rows);
  assert.equal(p.runs, 3);
  assert.equal(p.passes, 2);
  assert.equal(p.stepsMin, 10);
  assert.equal(p.stepsMax, 14);
  assert.equal(p.medianMs, 90_000);
  assert.match(markdown(rows), /\| a\.txt \| 2\/3 \| 67% \| 10-14 \| 1m 30s \|/);
});
