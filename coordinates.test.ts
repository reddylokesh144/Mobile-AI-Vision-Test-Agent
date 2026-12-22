import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeAdbText, toPixels } from '../src/coordinates.ts';

test('toPixels maps 0..1000 onto the screen and clamps to the edges', () => {
  assert.deepEqual(toPixels(500, 500, { width: 1080, height: 2400 }), { x: 540, y: 1200 });
  assert.deepEqual(toPixels(0, 0, { width: 1080, height: 2400 }), { x: 0, y: 0 });
  assert.deepEqual(toPixels(1000, 1000, { width: 1080, height: 2400 }), { x: 1079, y: 2399 });
  assert.deepEqual(toPixels(-5, 2000, { width: 100, height: 100 }), { x: 0, y: 99 });
});

test('escapeAdbText keeps spaces and shell metacharacters intact for input text', () => {
  assert.equal(escapeAdbText('milk tea'), 'milk%stea');
  assert.equal(escapeAdbText('a&b'), 'a\\&b');
  assert.equal(escapeAdbText('100%'), '100\\%');
  assert.equal(escapeAdbText('x\ny'), 'x%sy');
});

test('iOS point mapping: 0..1000 on a 393x852-point screen lands on the right point', () => {
  // 1179x2556 px at 3x is 393x852 points.
  assert.deepEqual(toPixels(500, 500, { width: 393, height: 852 }), { x: 197, y: 426 });
});

test('escapeAdbText drops non-ASCII characters instead of breaking the adb command', async () => {
  const { escapeAdbText } = await import('../src/coordinates.ts');
  assert.equal(escapeAdbText('testuserа17@gmail.com'), 'testuser17@gmail.com');
  assert.equal(escapeAdbText('a b'), 'a%sb');
});

test('keyFor maps letters, digits, and the symbols an email needs to key codes', async () => {
  const { keyFor } = await import('../src/coordinates.ts');
  assert.deepEqual(keyFor('a'), { code: 29, shift: false });
  assert.deepEqual(keyFor('A'), { code: 29, shift: true });
  assert.deepEqual(keyFor('0'), { code: 7, shift: false });
  assert.deepEqual(keyFor('@'), { code: 77, shift: false });
  assert.deepEqual(keyFor('.'), { code: 56, shift: false });
  assert.equal(keyFor('#'), null);
});
