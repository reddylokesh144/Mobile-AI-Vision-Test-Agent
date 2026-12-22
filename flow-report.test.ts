import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFlowReport } from '../src/flow-report.ts';

test('flow report puts a marker at the tapped point and a second marker at a swipe end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'flow-'));
  await writeFile(join(dir, 'audit.jsonl'), [
    JSON.stringify({ event: 'act', step: 1, capture: 1, action: 'tap', x: 500, y: 250, label: 'Continue', reason: 'go on' }),
    JSON.stringify({ event: 'act', step: 2, capture: 2, action: 'swipe', x: 100, y: 800, x2: 100, y2: 200, reason: 'scroll' }),
    JSON.stringify({ event: 'verdict', verdict: 'PASS', reason: 'done' }),
  ].join('\n') + '\n');
  const path = await writeFlowReport(dir);
  assert.ok(path);
  const html = await readFile(path!, 'utf8');
  assert.match(html, /left:50%;top:25%/);       // tap at (500, 250)
  assert.match(html, /left:10%;top:80%/);       // swipe start
  assert.match(html, /left:10%;top:20%/);       // swipe end
  assert.match(html, /capture_002\.png/);
});
