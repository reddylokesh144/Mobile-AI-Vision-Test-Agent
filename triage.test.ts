import { test } from 'node:test';
import assert from 'node:assert/strict';
import { triage, triageLine } from '../src/triage.ts';

test('triage counts actions, model calls, time and the first guard that fired', () => {
  const events = [
    { event: 'timing', step: 1, what: 'model_text', ms: 900 },
    { event: 'act', step: 1, action: 'tap', label: 'Map', reason: 'open map' },
    { event: 'timing', step: 2, what: 'model_vision', ms: 3000 },
    { event: 'timing', step: 2, what: 'screenshot', ms: 200 },
    { event: 'validation_rejected', step: 2, reason: 'control not named' },
    { event: 'act', step: 3, action: 'wait', reason: 'loading' },
  ];
  const t = triage(events, { verdict: 'FAIL', reason: 'stuck' });
  assert.equal(t.steps, 3);
  assert.equal(t.deviceActions, 2);
  assert.deepEqual(t.modelCalls, { text: 1, vision: 1 });
  assert.equal(t.modelMs.vision, 3000);
  assert.equal(t.timeMs.screenshot, 200);
  assert.deepEqual(t.guards, { validation_rejected: 1 });
  assert.equal(t.firstGuard?.event, 'validation_rejected');
  assert.equal(t.failure, 'stuck');
  assert.match(triageLine(t), /first guard: step 2 validation_rejected/);
});
