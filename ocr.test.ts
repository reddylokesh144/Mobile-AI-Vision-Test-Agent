import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findTextTarget, type OcrLine } from '../src/ocr.ts';

const line = (text: string, x: number, y: number, confidence = 1): OcrLine => ({ text, x, y, w: 0.2, h: 0.04, confidence });

test('findTextTarget matches the label to the centre of its text box', () => {
  const lines = [line('Start', 0.4, 0.9), line('Close', 0.8, 0.1)];
  assert.deepEqual(findTextTarget(lines, 'Start'), { x: 500, y: 920 });
});

test('findTextTarget prefers the longest matching text and ignores low-confidence reads', () => {
  const lines = [line('Trail', 0.1, 0.1), line('Castro to Twin Peaks', 0.1, 0.5), line('Castro', 0.1, 0.8, 0.1)];
  assert.deepEqual(findTextTarget(lines, 'Castro to Twin Peaks'), { x: 200, y: 520 });
});

test('findTextTarget does not match a longer line that only contains the label (an upsell button, a toast)', () => {
  assert.equal(findTextTarget([line('Save 50% off', 0.1, 0.1)], 'Save'), null);
  assert.equal(findTextTarget([line('Saved to Favorites', 0.1, 0.1)], 'Save'), null);
  assert.deepEqual(findTextTarget([line('Save', 0.1, 0.1)], 'Save'), { x: 200, y: 120 });
});

test('findTextTarget returns null when nothing matches', () => {
  assert.equal(findTextTarget([line('Settings', 0.1, 0.1)], 'Navigate'), null);
});
