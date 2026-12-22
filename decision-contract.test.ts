import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDecision } from '../src/decision-contract.ts';
import { ContractError } from '../src/types.ts';

test('parseDecision accepts a valid tap and rejects contract violations', () => {
  const d = parseDecision({ action: 'tap', x: 10, y: 20, is_interruption: false, interruption_type: 'none', reason: 'open menu' });
  assert.equal(d.action, 'tap');
  assert.equal(d.x, 10);
  // An empty reason is kept as a marked placeholder instead of halting the run.
  assert.equal(parseDecision({ action: 'tap', x: 10, y: 20, is_interruption: false, reason: '' }).reason, '(no reason given by model)');
  assert.throws(() => parseDecision({ action: 'tap', x: 1200, y: 20, is_interruption: false, reason: 'x' }), ContractError);
  assert.throws(() => parseDecision({ action: 'type', is_interruption: false, reason: 'x' }), ContractError);
  assert.throws(() => parseDecision({ action: 'explode', is_interruption: false, reason: 'x' }), ContractError);
  assert.throws(() => parseDecision('not json'), ContractError);
});

test('gesture actions take x and y and are accepted by the contract', () => {
  for (const action of ['long_press', 'double_tap', 'pinch_in', 'pinch_out']) {
    const d = parseDecision({ action, x: 250, y: 600, reason: 'map' });
    assert.equal(d.action, action);
    assert.equal(d.x, 250);
    assert.equal(d.y, 600);
  }
  assert.throws(() => parseDecision({ action: 'pinch_out', reason: 'no point' }), /needs x/);
});

test('expect and expect_met are read when given, and ignored when not', () => {
  const d = parseDecision({ action: 'tap', x: 1, y: 2, reason: 'r', expect: 'Favorites is checked', expect_met: true });
  assert.equal(d.expect, 'Favorites is checked');
  assert.equal(d.expect_met, true);
  const plain = parseDecision({ action: 'tap', x: 1, y: 2, reason: 'r' });
  assert.equal(plain.expect, undefined);
  assert.equal(plain.expect_met, undefined);
});

test('a tap given as a box is sent to the centre of the box', async () => {
  const { parseDecision } = await import('../src/decision-contract.ts');
  const d = parseDecision({ action: 'tap', reason: 'icon', is_interruption: false, interruption_type: 'none', box: [400, 900, 500, 1000] } as never);
  assert.equal(d.x, 450);
  assert.equal(d.y, 950);
  assert.deepEqual(d.box, [400, 900, 500, 1000]);
});

test('a tap box that is inverted or out of range is refused', async () => {
  const { parseDecision } = await import('../src/decision-contract.ts');
  assert.throws(() => parseDecision({ action: 'tap', reason: 'x', is_interruption: false, interruption_type: 'none', box: [500, 500, 400, 600] } as never));
  assert.throws(() => parseDecision({ action: 'tap', reason: 'x', is_interruption: false, interruption_type: 'none', box: [0, 0, 1200, 10] } as never));
});

test('set_location reads latitude and longitude in degrees, not the 0..1000 screen scale', () => {
  const d = parseDecision({ reasoning: 'set location', action: 'set_location', latitude: 34.03249, longitude: -116.35026, step_text: 'Set the device location', reason: 'step gives it' });
  assert.equal(d.latitude, 34.03249);
  assert.equal(d.longitude, -116.35026);
});

test('an empty reason is taken from the reasoning, so the action is not held for a missing reason', () => {
  const d = parseDecision({ reasoning: 'Step 1 is not done. Tapping the Navigate tab in the tab bar.', action: 'tap', x: 500, y: 950, reason: '', step_text: 'Tap the Navigate tab button' });
  assert.equal(d.reason, 'Tapping the Navigate tab in the tab bar.');
});
