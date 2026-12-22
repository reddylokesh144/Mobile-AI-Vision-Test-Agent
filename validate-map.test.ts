import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateBeforeAct } from '../src/run-loop.ts';
import type { Decision } from '../src/types.ts';

const base = { is_interruption: false, interruption_type: 'none' as const, reason: 'test', action: 'tap' as const, x: 480, y: 450 };
const GOAL = 'Build a route by tapping on two points on center of the map';

test('a labelled map tap passes the structural check; the judge checks it on screen', () => {
  const d: Decision = { ...base, step_text: 'Build a route by tapping on two points on center of the map', target_label: 'map' } as Decision;
  assert.equal(validateBeforeAct(d, GOAL), null);
});

test('a bare tap needs a control name, even in a map step', () => {
  const d: Decision = { ...base, step_text: 'Build a route by tapping on two points on center of the map' } as Decision;
  assert.match(validateBeforeAct(d, GOAL) ?? '', /name the control/);
});

test('a bare tap on a non-map step is still refused', () => {
  const d: Decision = { ...base, step_text: 'Save the route and it takes to route details page' } as Decision;
  assert.match(validateBeforeAct(d, GOAL) ?? '', /name the control/);
});

test('a labelled tap is not refused by the structural check', () => {
  const d: Decision = { ...base, step_text: 'Build a route by tapping on two points on center of the map', target_label: 'Edit' } as Decision;
  assert.equal(validateBeforeAct(d, GOAL), null);
});

test('a tap is named by the real screen: a label in the element list passes even when the model\'s description leaves it out', () => {
  const goal = 'In the trail details page, click the save button';
  const d = { ...base, action: 'tap' as const, target_label: 'Add to collection', step_text: 'In the trail details page, click the save button', screen: 'Trail details page', reason: 'save' };
  assert.match(validateBeforeAct(d, goal) ?? '', /not named/);
  assert.equal(validateBeforeAct(d, goal, ['Add to collection', 'Share']), null);
});
