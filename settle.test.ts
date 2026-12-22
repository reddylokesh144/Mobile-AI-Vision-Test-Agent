import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleScreen } from '../src/run-loop.ts';
import { normalizeElements } from '../src/ui-tree.ts';
import type { Device, RawElement } from '../src/types.ts';

const SCREEN = { width: 1000, height: 1000 };

// A raw element at pixel position (x, y), in a 1000x1000 screen so pixels equal normalized units.
const el = (label: string, x: number, y: number): RawElement => ({
  label, kind: 'Button', clickable: true, bounds: { x1: x, y1: y, x2: x + 100, y2: y + 40 },
});

// A fake device that returns the next element list on each read; the last list repeats forever.
function fakeDevice(reads: RawElement[][]): { device: Device; count: () => number } {
  let i = 0;
  const device = {
    elements: async () => reads[Math.min(i++, reads.length - 1)],
  } as unknown as Device;
  return { device, count: () => i };
}

const noSleep = async () => {};

test('settles once the labelled element exists and holds still', async () => {
  const { device } = fakeDevice([
    [el('Splash', 0, 0)],
    [el('Splash', 0, 0)],
    [el('Continue with Email', 100, 800)],
    [el('Continue with Email', 100, 800)],
  ]);
  const out = await settleScreen(device, { label: 'Continue with Email', capMs: 10000, sleep: noSleep, screen: SCREEN });
  assert.ok(out?.some((e) => e.label === 'Continue with Email'));
});

test('does not settle on a control that is still sliding in', async () => {
  const { device, count } = fakeDevice([
    [el('Continue with Email', 100, 900)],
    [el('Continue with Email', 100, 850)],
    [el('Continue with Email', 100, 800)],
    [el('Continue with Email', 100, 800)],
  ]);
  const out = await settleScreen(device, { label: 'Continue with Email', capMs: 10000, sleep: noSleep, screen: SCREEN });
  assert.ok(out, 'should settle once the control stops moving');
  assert.equal(count(), 4, 'should keep polling while the control moves');
});

test('returns null when the label never appears', async () => {
  const { device } = fakeDevice([[el('Explore', 0, 0)]]);
  const out = await settleScreen(device, { label: 'Continue with Email', capMs: 3000, sleep: noSleep, screen: SCREEN });
  assert.equal(out, null);
});

test('without a label, a static screen settles after two equal reads', async () => {
  const { device, count } = fakeDevice([[el('Explore', 0, 0)]]);
  const out = await settleScreen(device, { capMs: 10000, sleep: noSleep, screen: SCREEN });
  assert.ok(out);
  assert.equal(count(), 2);
});

test('polling backs off, so a slow screen is read fewer times', async () => {
  const delays: number[] = [];
  const { device } = fakeDevice([[el('A', 0, 0)], [el('A', 0, 1)], [el('A', 0, 2)], [el('A', 0, 2)]]);
  await settleScreen(device, { capMs: 10000, pollMs: 250, sleep: async (ms) => { delays.push(ms); }, screen: SCREEN });
  assert.ok(delays[1] > delays[0], 'second delay should be longer than the first');
});

test('after an action on an unchanged screen, one read is enough', async () => {
  const before = normalizeElements([el('Explore', 0, 0)], SCREEN);
  const { device, count } = fakeDevice([[el('Explore', 0, 0)]]);
  const out = await settleScreen(device, { capMs: 2000, pollMs: 300, before, sleep: noSleep, screen: SCREEN });
  assert.ok(out);
  assert.equal(count(), 1);
});

test('a wait with no label keeps polling a blank screen until content appears', async () => {
  const { device } = fakeDevice([[], [], [], [Object.assign({}, el('Explore', 0, 0))], [Object.assign({}, el('Explore', 0, 0))]]);
  const out = await settleScreen(device, { capMs: 10000, sleep: noSleep, screen: SCREEN, requireContent: true });
  assert.ok(out && out.length === 1);
});

test('a wait with no label on a blank screen that never fills times out', async () => {
  const { device } = fakeDevice([[]]);
  const out = await settleScreen(device, { capMs: 3000, sleep: noSleep, screen: SCREEN, requireContent: true });
  assert.equal(out, null);
});

test('the cap is wall-clock time, so slow device reads count toward it', async () => {
  const slowDevice = {
    elements: async () => { await new Promise((r) => setTimeout(r, 60)); return []; },
  } as unknown as Device;
  const started = Date.now();
  const out = await settleScreen(slowDevice, { capMs: 200, sleep: noSleep, screen: SCREEN, requireContent: true });
  assert.equal(out, null);
  assert.ok(Date.now() - started < 1000, 'gave up in about the cap, not after many more reads');
});

test('a screen that keeps changing is not given up on while it is still loading', async () => {
  const loading = Array.from({ length: 20 }, (_, i) => [el('Spinner', 0, i * 10)]);
  const { device, count } = fakeDevice(loading);
  const out = await settleScreen(device, { label: 'Map', capMs: 60000, idleMs: 1000, sleep: noSleep, screen: SCREEN });
  assert.equal(out, null);
  assert.ok(count() > 20, `kept watching while the screen changed (${count()} reads)`);
});

test('a static screen is given up on after the idle period, not the hard cap', async () => {
  const { device, count } = fakeDevice([[el('Explore', 0, 0)]]);
  const out = await settleScreen(device, { label: 'Map', capMs: 60000, idleMs: 2000, sleep: noSleep, screen: SCREEN });
  assert.equal(out, null);
  assert.ok(count() < 40, `gave up well before the hard cap (${count()} reads)`);
});

test('an element that is on screen but keeps moving is accepted after the present-settle time', async () => {
  // The search icon slides on every read and never holds still. It is on screen the whole time.
  const moving = Array.from({ length: 200 }, (_, i) => [el('Search', 100 + (i % 2) * 10, 800)]);
  const { device, count } = fakeDevice(moving);
  const out = await settleScreen(device, { label: 'Search', capMs: 60000, idleMs: 20000, presentSettleMs: 2000, sleep: noSleep, screen: SCREEN });
  assert.ok(out && out.length === 1, 'accepted while still moving');
  assert.ok(count() < 40, `did not wait for the animation to stop (${count()} reads)`);
});
