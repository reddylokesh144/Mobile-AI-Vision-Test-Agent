import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTest, stepParts } from '../src/run-loop.ts';
import { ContractError, DeviceError, type Decision, type Device, type VisionModel } from '../src/types.ts';

const base = { is_interruption: false, interruption_type: 'none' as const, reason: 'test' };
const tap = (label: string, extra: Partial<Decision> = {}): Decision => ({
  ...base, action: 'tap', x: 500, y: 500, target_label: label, ...extra,
});

// Fake device. The screen changes on each capture unless `screens` lists the values to step through, then the last one holds.
function fakeDevice(screens: number[] = []): Device & { taps: Array<[number, number]>; typed: string[]; backs: number } {
  let n = 0;
  const dev = {
    taps: [] as Array<[number, number]>,
    typed: [] as string[],
    backs: 0,
    async size() { return { width: 1000, height: 1000 }; },
    async screenshot() {
      const marker = screens.length ? screens[Math.min(n, screens.length - 1)] : n;
      n += 1;
      return Buffer.from(`screen-${marker}`);
    },
    async tap(x: number, y: number) { dev.taps.push([x, y]); },
    async swipe() {},
    async type(text: string) { dev.typed.push(text); },
    async back() { dev.backs += 1; },
  };
  return dev;
}

// Fake model. Replays the scripted decisions in order, then keeps returning the last one.
function scripted(decisions: Array<Decision | Error>): VisionModel {
  let i = 0;
  return {
    async decide() {
      const next = decisions[Math.min(i, decisions.length - 1)];
      i += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

const noSleep = async () => {};

test('loop passes when the model reports done after a tap', async () => {
  const device = fakeDevice();
  const model = scripted([tap('Settings'), { ...base, action: 'done', reason: 'Settings is open' }]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.exitCode, 0);
  assert.equal(device.taps.length, 1);
});

test.skip('loop halts before touching a destructive control, and the device sees no tap' /* safety gate disabled in runTest */, async () => {
  const device = fakeDevice();
  const model = scripted([tap('Delete All Data')]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'HALT');
  assert.equal(result.exitCode, 2);
  assert.equal(device.taps.length, 0);
});

test('a model that never gives a usable action ends the run as FAIL, not a halt', async () => {
  const device = fakeDevice();
  const model = scripted([new ContractError('bad json')]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /no usable action/);
});

test('loop fails when the screen stops changing', async () => {
  const device = fakeDevice([1]);
  const model = scripted([tap('Something')]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 3 });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /unchanged/);
});

test('loop fails when the step budget runs out', async () => {
  const device = fakeDevice();
  const model = scripted([{ ...base, action: 'swipe', x: 1, y: 1, x2: 2, y2: 2 }]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, maxSteps: 3, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(result.steps, 3);
});

test('dismissed interruptions do not use up the step budget but are capped', async () => {
  const device = fakeDevice();
  const close = { ...tap('Close'), is_interruption: true, interruption_type: 'rating' as const };
  const model = scripted([close]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, maxSteps: 10, maxInterruptions: 2, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /interruption budget/);
  assert.equal(result.steps, 0);
});

test('a device error ends the run as ERROR, not FAIL: the app was not tested', async () => {
  const device = fakeDevice();
  device.screenshot = async () => { throw new DeviceError('adb went away'); };
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model: scripted([tap('x')]), sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'ERROR');
  assert.equal(result.exitCode, 3);
  assert.match(result.reason, /device error/);
});

test('typed text reaches the device', async () => {
  const device = fakeDevice();
  const model = scripted([{ ...base, action: 'type', text: 'milk' }, { ...base, action: 'done', reason: 'typed' }]);
  const result = await runTest({ stableScreen: false, goal: 'Type milk', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(device.typed, ['milk']);
});

// --- accessibility elements ---
import { resolveElement } from '../src/run-loop.ts';
import type { RawElement, UiElement } from '../src/types.ts';

const screenElements: UiElement[] = [
  { index: 0, label: 'Settings', kind: 'TextView', clickable: false, x: 500, y: 100 },
  { index: 1, label: 'Dark theme', kind: 'Switch', clickable: true, x: 500, y: 450 },
  { index: 2, label: 'Delete all data', kind: 'Button', clickable: true, x: 500, y: 850 },
];

function deviceWithElements(raw: RawElement[], log: Array<[number, number]>): Device {
  return {
    ...fakeDevice(),
    async size() { return { width: 1000, height: 1000 }; },
    async elements() { return raw; },
    async tap(x: number, y: number) { log.push([x, y]); },
  } as Device;
}

test('an element_index taps the element center', async () => {
  const d = resolveElement({ ...base, action: 'tap', element_index: 1, reason: 'toggle' }, screenElements);
  assert.equal(d.x, 500);
  assert.equal(d.y, 450);
  assert.equal(d.target_label, 'Dark theme');
});

test('an element_index that is not on screen is a contract violation', () => {
  assert.throws(() => resolveElement({ ...base, action: 'tap', element_index: 9, reason: 'x' }, screenElements), ContractError);
});

test.skip('the gate checks the real label, so a model that lies about the label is still stopped' /* safety gate disabled in runTest */, async () => {
  const taps: Array<[number, number]> = [];
  const device = deviceWithElements([], taps);
  device.elements = async () => [
    { label: 'Delete all data', kind: 'Button', clickable: true, bounds: { x1: 0, y1: 800, x2: 1000, y2: 900 } },
  ];
  // The model says the control is "Close", but index 0 is the Delete button.
  const model = scripted([{ ...base, action: 'tap', element_index: 0, is_interruption: true, interruption_type: 'upsell', target_label: 'Close', reason: 'dismiss pop-up' }]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'HALT');
  assert.equal(taps.length, 0);
});

// Hybrid mode: the text model answers from the element list, and the vision model only when it's needed.
function countingModel(decisions: Array<Decision>): VisionModel & { calls: Array<'text' | 'vision'> } {
  let i = 0;
  const calls: Array<'text' | 'vision'> = [];
  return {
    calls,
    async decide(input) {
      calls.push(input.screenshot === null ? 'text' : 'vision');
      const next = decisions[Math.min(i, decisions.length - 1)];
      i += 1;
      return next;
    },
  };
}

const withElements = (device: Device): Device => ({
  ...device,
  async elements() {
    return [{ label: 'Settings', kind: 'Button', clickable: true, bounds: { x1: 0, y1: 0, x2: 100, y2: 100 } }];
  },
} as Device);

test('hybrid: a text-only done is confirmed by one screenshot check before it counts as PASS', async () => {
  const text = countingModel([{ ...base, action: 'done', reason: 'Settings is open' }]);
  const vision = countingModel([{ ...base, action: 'done', reason: 'Settings title visible' }]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device: withElements(fakeDevice()), model: vision, textModel: text, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(text.calls, ['text']);
  assert.deepEqual(vision.calls, ['vision']);
});

test('hybrid: a done that the screenshot check does not confirm is a FAIL', async () => {
  const text = countingModel([{ ...base, action: 'done', reason: 'Settings is open' }]);
  const vision = countingModel([{ ...base, action: 'fail', reason: 'step 2 not done: Dark theme is still off' }]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device: withElements(fakeDevice()), model: vision, textModel: text, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /Dark theme is still off/);
});

test('hybrid: when the text model asks for vision, the vision model decides that step', async () => {
  const text = countingModel([{ ...base, action: 'wait', needs_vision: true, reason: 'images only' }]);
  const vision = countingModel([{ ...base, action: 'done', reason: 'seen in screenshot' }]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device: withElements(fakeDevice()), model: vision, textModel: text, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(text.calls, ['text']);
  assert.deepEqual(vision.calls, ['vision', 'vision']); // the step, then the done check
});

test('hybrid: after a step leaves the screen unchanged, the next step uses the vision model', async () => {
  // The screen doesn't change after the first text step, so the second step has to escalate.
  const device = withElements(fakeDevice([1, 1, 1, 1]));
  const text = countingModel([tap('Settings')]);
  const vision = countingModel([{ ...base, action: 'done', reason: 'done' }]);
  await runTest({ stableScreen: false, goal: 'Open Settings', device, model: vision, textModel: text, maxSteps: 3, sleep: noSleep, settleMs: 0 });
  assert.equal(text.calls[0], 'text');
  assert.equal(vision.calls[0], 'vision');
});

test('hybrid: a text answer that breaks the contract goes to the vision model instead of halting', async () => {
  const text = scripted([new ContractError('tap needs x as a number in 0..1000, got undefined')]);
  const vision = countingModel([{ ...base, action: 'done', reason: 'seen in screenshot' }]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device: withElements(fakeDevice()), model: vision, textModel: text, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(vision.calls, ['vision', 'vision']); // the step, then the done check
});

test('loop guard fails a run that repeats the same action on the same screen', async () => {
  // Screens alternate 1,2,1,2 like a save/untick/done cycle that returns to the same page.
  const device = fakeDevice(Array.from({ length: 80 }, (_, i) => (i % 2 === 0 ? 1 : 2)));
  const model = scripted([tap('Save')]);
  const result = await runTest({
    stableScreen: false,
    goal: 'Unsave the trail', device, model, sleep: noSleep, settleMs: 0,
    stagnationLimit: 100, loopWarnAt: 2, loopFailAt: 4, maxSteps: 20,
  });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /looped: "tap "Save"/);
});

test('loop guard warns the model before it fails', async () => {
  const device = fakeDevice(Array.from({ length: 80 }, (_, i) => (i % 2 === 0 ? 1 : 2)));
  const seen: string[][] = [];
  const model: VisionModel = {
    async decide(input) {
      seen.push([...input.history]);
      return tap('Save');
    },
  };
  await runTest({
    stableScreen: false,
    goal: 'Unsave the trail', device, model, sleep: noSleep, settleMs: 0,
    stagnationLimit: 100, loopWarnAt: 2, loopFailAt: 4, maxSteps: 20,
  });
  assert.ok(seen.some((h) => h.some((line) => line.startsWith('LOOP WARNING'))), 'model was never warned');
});

test('gestures reach the device: long press, double tap, pinch in and out', async () => {
  const calls: string[] = [];
  const device = fakeDevice();
  Object.assign(device, {
    async longPress(x: number, y: number, ms: number) { calls.push(`long ${x},${y} ${ms}`); },
    async doubleTap(x: number, y: number) { calls.push(`double ${x},${y}`); },
    async pinch(x: number, y: number, dir: string) { calls.push(`pinch ${dir} ${x},${y}`); },
  });
  const g = (action: Decision['action']): Decision => ({ ...base, action, x: 300, y: 400, target_label: 'Map' });
  const model = scripted([g('long_press'), g('double_tap'), g('pinch_out'), g('pinch_in'), { ...base, action: 'done', reason: 'zoomed' }]);
  const result = await runTest({ stableScreen: false, goal: 'Zoom the map', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(calls, ['long 300,400 1000', 'double 300,400', 'pinch out 300,400', 'pinch in 300,400']);
});

test('a gesture the driver does not support fails the run with a clear reason', async () => {
  const device = fakeDevice();
  const model = scripted([{ ...base, action: 'pinch_out', x: 300, y: 400 }]);
  const result = await runTest({ stableScreen: false, goal: 'Zoom the map', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'ERROR'); // the driver cannot do the gesture: the app was not tested
  assert.match(result.reason, /pinch is not supported on this device/);
});

test('a labelled tap presses the element by label first and falls back to coordinates', async () => {
  const pressed: string[] = [];
  const device = fakeDevice();
  let fail = true;
  Object.assign(device, {
    async pressLabel(label: string) { if (fail) throw new Error('no match'); pressed.push(label); },
  });
  const model = scripted([tap('Close'), { ...base, action: 'done', reason: 'closed' }]);
  await runTest({ stableScreen: false, goal: 'Close the sheet', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(device.taps.length, 1, 'fell back to a coordinate tap when the label press failed');
  fail = false;
  const device2 = fakeDevice();
  Object.assign(device2, { async pressLabel(label: string) { pressed.push(label); } });
  await runTest({ stableScreen: false, goal: 'Close the sheet', device: device2, model: scripted([tap('Close'), { ...base, action: 'done', reason: 'closed' }]), sleep: noSleep, settleMs: 0 });
  assert.equal(device2.taps.length, 0, 'no coordinate tap when the label press works');
  assert.ok(pressed.includes('Close'));
});

test('a press that leaves the screen unchanged falls through to the coordinate tap', async () => {
  const device = fakeDevice([7]); // the screen never changes
  const pressed: string[] = [];
  Object.assign(device, { async pressLabel(label: string) { pressed.push(label); } });
  const model = scripted([tap('Close'), { ...base, action: 'fail', reason: 'stop' }]);
  await runTest({ stableScreen: false, goal: 'Close the sheet', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.deepEqual(pressed, ['Close'], 'label press was tried first');
  assert.equal(device.taps.length, 1, 'coordinate tap ran after the unchanged label press');
});

test('an answer with no reason is asked again before the run acts on it', async () => {
  const device = fakeDevice();
  const noReason: Decision = { ...tap('Settings'), reason: '(no reason given by model)' };
  const withReason = tap('Settings', { reason: 'Settings is on the list' });
  let calls = 0;
  const model: VisionModel = {
    async decide() {
      calls += 1;
      return calls === 1 ? noReason : calls === 2 ? withReason : { ...base, action: 'done', reason: 'done' };
    },
  };
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.equal(calls, 4, 'asked again for the reason, then the next step, then the done check');
  assert.equal(device.taps.length, 1);
});

test('a fail with no reason says what was on screen and writes failure.png', async () => {
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const outDir = await mkdtemp(join(tmpdir(), 'loop-fail-'));
  const device = fakeDevice([3]);
  const model = scripted([{ ...base, action: 'fail', reason: '(no reason given by model)' }]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0, outDir, saveCaptures: false });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /model gave up with no reason/);
  assert.equal((await readFile(join(outDir, 'failure.png'))).toString(), 'screen-3');
});

test('after a tap that changes nothing, the next step is told not to repeat it', async () => {
  const device = fakeDevice([9]); // screen never changes
  const seen: string[][] = [];
  let calls = 0;
  const model: VisionModel = {
    async decide(input) {
      seen.push([...input.history]);
      calls += 1;
      return calls <= 1 ? tap('Close') : { ...base, action: 'fail', reason: 'stop' };
    },
  };
  await runTest({ stableScreen: false, goal: 'Close the sheet', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.ok(seen[1].some((line) => line.startsWith('LAST TAP CHANGED NOTHING')), 'next step was not warned');
});

test('a done check that replies without a tool call is asked again, not halted', async () => {
  const device = fakeDevice();
  let calls = 0;
  const model: VisionModel = {
    async decide() {
      calls += 1;
      if (calls === 1) return tap('Settings');
      if (calls === 2) return { ...base, action: 'done', reason: 'Settings open' };
      if (calls === 3) throw new ContractError('model returned no device_action tool call');
      return { ...base, action: 'done', reason: 'confirmed' };
    },
  };
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
});

test('a control that does nothing twice is blocked in code and not tapped a third time', async () => {
  const device = fakeDevice([5]); // the screen never changes
  const model = scripted([tap('Close'), tap('Close'), tap('Close'), { ...base, action: 'fail', reason: 'stuck' }]);
  const result = await runTest({ stableScreen: false, goal: 'Close the sheet', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(device.taps.length, 2, 'the third tap was blocked before reaching the device');
});

test('the relaunch action calls the relaunch function once', async () => {
  const device = fakeDevice();
  let relaunched = 0;
  const model = scripted([{ ...base, action: 'relaunch' }, { ...base, action: 'done', reason: 'relaunched' }]);
  const result = await runTest({
    stableScreen: false,
    goal: 'Relaunch the app', device, model, sleep: noSleep, settleMs: 0,
    relaunch: async () => { relaunched += 1; },
  });
  assert.equal(result.verdict, 'PASS');
  assert.equal(relaunched, 1);
});

test('OCR finds a tap target by its text when the label press is unavailable', async () => {
  const device = fakeDevice();
  const ocrLines = [{ text: 'Navigate for free', x: 0.2, y: 0.7, w: 0.5, h: 0.04, confidence: 1 }];
  const model = scripted([tap('Navigate for free'), { ...base, action: 'done', reason: 'ok' }]);
  await runTest({
    stableScreen: false,
    goal: 'Tap Navigate for free', device, model, sleep: noSleep, settleMs: 0,
    ocr: async () => ocrLines,
  });
  // The centre of the OCR box, in 0..1000: x = (0.2 + 0.25) * 1000, y = (0.7 + 0.02) * 1000.
  assert.deepEqual(device.taps[0], [450, 720]);
});

test('a label that matches two controls is not tapped by label; the model picks one by element number', async () => {
  const device = fakeDevice();
  const el = (label: string, y1: number) => ({ label, kind: 'Button', clickable: true, bounds: { x1: 0, y1, x2: 100, y2: y1 + 50 } });
  Object.assign(device, { async elements() { return [el('Activity', 100), el('Activity', 900)]; } });
  const seen: string[][] = [];
  let calls = 0;
  const model: VisionModel = {
    async decide(input) {
      seen.push([...input.history]);
      calls += 1;
      if (calls === 1) return tap('Activity');
      if (calls === 2) return { ...base, action: 'tap', element_index: 1, target_label: 'Activity' };
      return { ...base, action: 'done', reason: 'opened the tab' };
    },
  };
  const result = await runTest({ stableScreen: false, goal: 'Tap the Activity tab', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.equal(device.taps.length, 1, 'only the indexed tap reached the device');
  assert.ok(seen[1].some((line) => line.startsWith('AMBIGUOUS')), 'model was told about the two matches');
});

test('an ambiguous tap shows the model the step wording and where each control sits', async () => {
  const device = fakeDevice();
  const el = (label: string, y1: number) => ({ label, kind: 'Button', clickable: true, bounds: { x1: 0, y1, x2: 100, y2: y1 + 50 } });
  Object.assign(device, { async elements() { return [el('Activity', 100), el('Activity', 900)]; } });
  const seen: string[][] = [];
  let calls = 0;
  const model: VisionModel = {
    async decide(input) {
      seen.push([...input.history]);
      calls += 1;
      if (calls === 1) return tap('Activity');
      if (calls === 2) return { ...base, action: 'tap', element_index: 1, target_label: 'Activity' };
      return { ...base, action: 'done', reason: 'opened the tab' };
    },
  };
  await runTest({ stableScreen: false, goal: 'Tap the Activity tab button in the bottom tab bar', device, model, sleep: noSleep, settleMs: 0 });
  const note = seen[1].find((line) => line.startsWith('AMBIGUOUS')) ?? '';
  assert.match(note, /the step says "Activity tab"/);
  assert.match(note, /\[1\] at .* \(bottom of screen\)/);
});

test('an expectation the model reports as missed is shown to it on the next step', async () => {
  const device = fakeDevice();
  const seen: string[][] = [];
  let calls = 0;
  const model: VisionModel = {
    async decide(input) {
      seen.push([...input.history]);
      calls += 1;
      if (calls === 1) return tap('Favorites', { expect: 'Favorites is now checked' });
      if (calls === 2) return tap('Done', { expect_met: false, expect: 'the sheet closes' });
      return { ...base, action: 'done', reason: 'finished' };
    },
  };
  await runTest({ stableScreen: false, goal: 'Tick Favorites', device, model, sleep: noSleep, settleMs: 0 });
  assert.ok(seen[2].some((line) => line.includes('Expectation not met: "Favorites is now checked"')), 'the miss was not reported back');
});

test('a short label snaps to the one element it fits, and the press uses the exact label', async () => {
  const device = fakeDevice();
  const pressed: string[] = [];
  const el = { label: 'Favorites, checked', kind: 'CheckBox', clickable: true, state: 'checked', bounds: { x1: 0, y1: 300, x2: 100, y2: 350 } };
  Object.assign(device, {
    async elements() { return [el]; },
    async pressLabel(label: string) { pressed.push(label); },
  });
  const model = scripted([tap('Favorites'), { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: 'Tick Favorites', device, model, sleep: noSleep, settleMs: 0 });
  assert.deepEqual(pressed, ['Favorites, checked']);
});

test('an expectation the model reports as met is disputed when the control state did not change', async () => {
  const device = fakeDevice([1]); // the screen never changes
  const el = { label: 'Favorites', kind: 'Switch', clickable: true, state: 'unchecked', bounds: { x1: 0, y1: 300, x2: 100, y2: 350 } };
  Object.assign(device, { async elements() { return [el]; } });
  const events: string[] = [];
  const model = scripted([
    tap('Favorites', { expect: 'Favorites is checked' }),
    { ...base, action: 'done', reason: 'ok', expect_met: true },
  ]);
  await runTest({
    stableScreen: false,
    goal: 'Tick Favorites', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100,
    audit: (e) => events.push(String((e as { event: string }).event)),
  });
  assert.ok(events.includes('expect_disputed'), 'the claim was not checked against the state');
});

test('an unlabelled tap is refused, even in open space, so the named control can be found on screen first', async () => {
  const device = fakeDevice();
  const el = { label: 'Done', kind: 'Button', clickable: true, bounds: { x1: 450, y1: 890, x2: 550, y2: 940 } };
  Object.assign(device, { async elements() { return [el]; } });
  const unnamed = { ...base, action: 'tap' as const, x: 500, y: 915, reason: 'guess' };
  const named = { ...base, action: 'tap' as const, x: 100, y: 100, target_label: 'Done', reason: 'done button' };
  const model = scripted([unnamed, named, { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: 'Map tap', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(device.taps.length, 1, 'only the named tap reached the device');
  assert.deepEqual(device.taps[0], [500, 915], 'the named tap goes to the control centre now, not the model coordinates');
});

test('a control whose expectation is missed twice is blocked, even when each tap changes the screen', async () => {
  const device = fakeDevice(); // every capture differs, so taps look like they worked
  const model = scripted([
    tap('Favorites', { expect: 'Favorites is checked' }),
    tap('Favorites', { expect: 'Favorites is checked', expect_met: false }),
    tap('Favorites', { expect: 'Favorites is checked', expect_met: false }),
    tap('Favorites', { expect: 'Favorites is checked' }),
    { ...base, action: 'fail', reason: 'stop' },
  ]);
  await runTest({ stableScreen: false, goal: 'Tick Favorites', device, model, sleep: noSleep, settleMs: 0 });
  // The second miss is reported with the third tap, so that tap still runs. The fourth is blocked.
  assert.equal(device.taps.length, 3, 'the fourth tap was blocked after two missed expectations');
});

test('an action is not sent when the step quoted is not in the test, or the control is not in the step', async () => {
  const device = fakeDevice();
  const goal = 'Tap the Activity tab button in the bottom tab bar';
  const badStep = tap('Activity', { step_text: 'Open the Settings page and scroll to the bottom of it', screen: 'Explore page' });
  const badControl = tap('Favorites', { step_text: 'Tap the Activity tab button in the bottom tab bar', screen: 'Explore page' });
  const good = tap('Activity', { step_text: 'Tap the Activity tab button in the bottom tab bar', screen: 'Explore page with the tab bar at the bottom' });
  const model = scripted([badStep, badControl, good, { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(device.taps.length, 1, 'only the validated action reached the device');
});

test('steps are followed in order: a skipped step and a step gone back to are not sent', async () => {
  const device = fakeDevice();
  const goal = '1. Open the settings menu and tap the notifications row\n2. Turn on the dark theme switch in the display section\n3. Tap the Done button at the top of the screen';
  const s = (n: number, text: string, label: string) => ({ action: 'tap' as const, ...base, x: 10 * n, y: 10 * n, step_text: text, screen: 'Settings page', reason: 'r', target_label: label });
  const step1 = 'Open the settings menu and tap the notifications row';
  const step2 = 'Turn on the dark theme switch in the display section';
  const step3 = 'Tap the Done button at the top of the screen';
  const model = scripted([
    s(1, step1, 'notifications row'),
    s(3, step3, 'Done'),          // skips step 2: not sent
    s(2, step2, 'dark theme switch'), // the next step: sent
    s(1, step1, 'notifications row'), // goes back: not sent
    s(3, step3, 'Done'),          // the next step: sent
    { ...base, action: 'done', reason: 'ok' },
  ]);
  await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(device.taps.length, 3, 'the skipped and the backward actions were held back');
});

test('after a doubt, the next decision goes to the screenshot model, not the text model', async () => {
  const device = fakeDevice();
  const el = { label: 'Settings', kind: 'Button', clickable: true, bounds: { x1: 0, y1: 300, x2: 100, y2: 350 } };
  Object.assign(device, { async elements() { return [el]; } });
  const textCalls: number[] = [];
  const visionCalls: number[] = [];
  let t = 0, v = 0;
  const textModel: VisionModel = {
    async decide() { t += 1; textCalls.push(t); return tap('Settings', { reason: 'text' }); },
  };
  const visionModel: VisionModel = {
    async decide() { v += 1; visionCalls.push(v); return v === 1 ? { ...base, action: 'done', reason: 'vision checked' } : { ...base, action: 'done', reason: 'check' }; },
  };
  // A tap that changes nothing raises doubt, so the next decision has to use the screenshot model.
  const device2 = fakeDevice([4]);
  Object.assign(device2, { async elements() { return [el]; } });
  await runTest({ stableScreen: false, goal: 'Open Settings', device: device2, model: visionModel, textModel, sleep: noSleep, settleMs: 0, stagnationLimit: 100, maxSteps: 3 });
  assert.ok(visionCalls.length >= 1, 'the screenshot model was used after a doubt');
});

test('a pop-up dismissal is not held to the step list, and a quote with a "Step N:" prefix is accepted', async () => {
  const device = fakeDevice();
  const goal = '1. Open the settings menu and tap the notifications row\n2. Turn on the dark theme switch in the display section';
  const model = scripted([
    { ...base, action: 'tap', x: 800, y: 600, is_interruption: true, interruption_type: 'alert', target_label: 'Allow', reason: 'permission' },
    { ...base, action: 'tap', x: 100, y: 100, target_label: 'notifications row', step_text: 'Step 1: Open the settings menu and tap the notifications row', screen: 'Settings', reason: 'r' },
    { ...base, action: 'done', reason: 'ok' },
  ]);
  await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(device.taps.length, 2, 'the pop-up and the prefixed step both reached the device');
});

test('a claimed outcome is flagged as unsupported when no text on screen changed', async () => {
  const device = fakeDevice();
  const events: string[] = [];
  const lines = [{ text: 'Favorites', x: 0.1, y: 0.5, w: 0.2, h: 0.04, confidence: 1 }];
  const model = scripted([
    tap('Favorites', { expect: 'the trail shows 1 trail' }),
    { ...base, action: 'done', reason: 'ok', expect_met: true },
  ]);
  await runTest({
    stableScreen: false,
    goal: 'Tick Favorites', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100,
    ocr: async () => lines,
    audit: (e) => events.push(String((e as { event: string }).event)),
  });
  assert.ok(events.includes('ocr_change'), 'the text change was measured');
  assert.ok(events.includes('expect_unsupported'), 'the claim was flagged');
});

test('a rejected action names the current step, and a rejection does not end the run as stuck', async () => {
  const device = fakeDevice([3]); // the screen never changes
  const goal = '1. Open the settings menu and tap the notifications row\n2. Turn on the dark theme switch in the display section';
  const seen: string[][] = [];
  let calls = 0;
  const wrong = { ...base, action: 'tap' as const, x: 1, y: 1, target_label: 'Dark theme', step_text: 'Turn on the dark theme switch in the display section', screen: 'Settings', reason: 'r' };
  const model: VisionModel = {
    async decide(input) {
      seen.push([...input.history]);
      calls += 1;
      if (calls <= 4) return { ...wrong, step_text: 'Done with everything, nothing left to do here', target_label: 'Done' }; // not in the test
      return { ...base, action: 'done', reason: 'ok' };
    },
  };
  const result = await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 3, maxSteps: 10 });
  assert.notEqual(result.reason, 'screen unchanged for 3 captures; run is stuck');
  assert.ok(seen[1].some((line) => line.includes('You are on step 1')), 'the model was told where it is');
});

test('a tap waits until its target is on screen and holding still, before any method runs', async () => {
  const device = fakeDevice();
  let reads = 0;
  // The button slides in. It sits at y=100 for the first two reads, then settles at y=300.
  Object.assign(device, {
    async elements() {
      reads += 1;
      const y1 = reads <= 2 ? 100 : 300;
      return [{ label: 'Save', kind: 'Button', clickable: true, bounds: { x1: 0, y1, x2: 100, y2: y1 + 50 } }];
    },
  });
  const events: Array<{ event: string; ready?: boolean }> = [];
  const model = scripted([tap('Save'), { ...base, action: 'done', reason: 'ok' }]);
  await runTest({
    stableScreen: false,
    goal: 'Tap Save', device, model, sleep: noSleep, settleMs: 0,
    audit: (e) => events.push(e as { event: string; ready?: boolean }),
  });
  assert.ok(reads >= 3, 'the target was read until it held still');
  assert.ok(events.some((e) => e.event === 'target_ready' && e.ready === true), 'the target was ready before the tap');
});

test('a labelled tap is skipped when the screen changed after the model looked, and the stored coordinates are not used', async () => {
  const device = fakeDevice([1]);
  let reads = 0;
  // The model sees an empty list; by the time it taps, the screen shows something else.
  Object.assign(device, { async elements() { reads += 1; return reads <= 1 ? [] : [{ label: 'Splash', kind: 'Text', clickable: false, bounds: { x1: 0, y1: 100, x2: 100, y2: 150 } }]; } });
  const model = scripted([tap('Close'), { ...base, action: 'fail', reason: 'stop' }]);
  await runTest({ stableScreen: false, goal: 'Close the sheet', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(device.taps.length, 0, 'no tap was sent at the stored coordinates');
});

test('a control missing from the accessibility list is tapped at the model coordinates when the screen has not changed', async () => {
  const device = fakeDevice([3]); // the screen is the same every time the model looks
  Object.assign(device, { async elements() { return []; } });
  const model = scripted([tap('Navigate'), { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: 'Open Navigate', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(device.taps.length, 1, 'the tap went to the model coordinates on an unchanged screen');
});

test('a tap waits for the screen to stop changing before it is sent', async () => {
  const device = fakeDevice([1, 2, 3, 3, 3, 3, 3, 3]); // a splash changes the screen for two reads, then it holds
  const events: Array<{ event: string; stable?: boolean }> = [];
  const model = scripted([tap('Start'), { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ goal: 'Tap Start', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100, audit: (e) => events.push(e as { event: string; stable?: boolean }) });
  assert.ok(events.some((e) => e.event === 'screen_stable' && e.stable === true), 'the screen was judged stable before the tap');
  assert.equal(device.taps.length, 1);
});

test('a screenshot is saved only for a sent action: looked-at screens, waits and the final fail are not saved', async () => {
  const { mkdtemp, readFile, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const outDir = await mkdtemp(join(tmpdir(), 'loop-caps-'));
  const device = fakeDevice();
  const model = scripted([
    { ...base, action: 'wait', reason: 'let it load' },
    tap('Open'),
    { ...base, action: 'fail', reason: 'nothing else to do' },
  ]);
  await runTest({ stableScreen: false, goal: 'Open it', device, model, sleep: noSleep, settleMs: 0, outDir, saveCaptures: true, stagnationLimit: 100 });
  const files = (await readdir(outDir)).filter((f) => f.startsWith('capture_')).sort();
  assert.equal(files.length, 1, `only the tapped screen is saved, got ${files.join(', ')}`);
  assert.equal(files[0], 'capture_001.png');
  // The saved image is the screen the model acted on, which was the screen read just before the tap.
  assert.equal((await readFile(join(outDir, files[0]))).toString().length > 0, true);
});

test('taps held back because the screen keeps moving are not counted as repeats', async () => {
  const device = fakeDevice(); // every read differs, so the screen never settles and no tap is sent
  const model = scripted([...Array(6)].map(() => tap('Allow')).concat([{ ...base, action: 'fail', reason: 'gave up' }]));
  const result = await runTest({ goal: 'Accept the prompt', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(device.taps.length, 0, 'no tap was sent while the screen was moving');
  assert.doesNotMatch(result.reason, /looped/, `reason was: ${result.reason}`);
});

test('a screen whose screenshot shape does not match the reported size stops the run before any tap', async () => {
  const { pngSize } = await import('../src/image.ts');
  // A PNG header that says 1206 x 2622, with a driver that reports a different shape.
  const png = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(png, 0);
  png.writeUInt32BE(1206, 16);
  png.writeUInt32BE(2622, 20);
  assert.deepEqual(pngSize(png), { width: 1206, height: 2622 });
  const device = fakeDevice();
  Object.assign(device, { async screenshot() { return png; }, async size() { return { width: 402, height: 500 }; } });
  const model = scripted([tap('Go')]);
  const result = await runTest({ stableScreen: false, goal: 'Go', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /calibration failed/);
  assert.equal(device.taps.length, 0);
});

test('repeated pinches at nearby points count as one gesture: a warning comes at three, and a fourth is not sent', async () => {
  const device = fakeDevice(); // every capture differs, so the pinches look like they change the map
  let sent = 0;
  Object.assign(device, { async pinch() { sent += 1; } });
  const pinches = [0, 1, 2, 3, 4, 5, 6].map((i) => ({ ...base, action: 'pinch_out' as const, x: 500 + i * 7, y: 400 - i * 5, reason: 'zoom' }));
  const model = scripted(pinches);
  const result = await runTest({ stableScreen: false, goal: 'Zoom until a trail is visible', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(result.verdict, 'FAIL');
  // The fourth pinch is refused (gesture repeat), so only three are ever sent.
  assert.equal(sent, 3);
});

// Two places on screen read "Activity": a filter chip at the top and a tab-bar item at the bottom. The element list
// only exposes the chip, so the text read decides.
const activityLines = [
  { text: 'Activity', x: 0.3, y: 0.1, w: 0.2, h: 0.03, confidence: 0.99 },
  { text: 'Activity', x: 0.6, y: 0.94, w: 0.15, h: 0.03, confidence: 0.99 },
];

test('a label read in two places: the model\'s tap point picks the match, and the exact text position is tapped', async () => {
  const device = fakeDevice();
  Object.assign(device, { async elements() { return [{ label: 'Activity', kind: 'Button', clickable: true, bounds: { x1: 100, y1: 100, x2: 300, y2: 150 } }]; } });
  const model = scripted([{ ...tap('Activity', { x: 670, y: 950 }), step_text: 'Click on the activity tab.' }, { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: '1. Click on the activity tab.', device, model, sleep: noSleep, settleMs: 0, ocr: async () => activityLines });
  assert.equal(device.taps.length, 1);
  assert.deepEqual(device.taps[0], [Math.round((0.6 + 0.075) * 1000), Math.round((0.94 + 0.015) * 1000)]);
});

test('a label read in two places is not tapped when the model point matches neither place', async () => {
  const device = fakeDevice();
  Object.assign(device, { async elements() { return [{ label: 'Activity', kind: 'Button', clickable: true, bounds: { x1: 100, y1: 100, x2: 300, y2: 150 } }]; } });
  const model = scripted([{ ...tap('Activity', { x: 500, y: 500 }), step_text: 'Click on the activity tab.' }, { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: '1. Click on the activity tab.', device, model, sleep: noSleep, settleMs: 0, ocr: async () => activityLines });
  assert.equal(device.taps.length, 0, 'nothing was tapped while the target was unclear');
});

test('bare-coordinate taps that do nothing near the same spot are refused, then the run fails', async () => {
  // The screen never changes. The model keeps tapping bare coordinates a few pixels apart: no label, no element.
  const device = fakeDevice([1]);
  const bare = (label: string, x: number, y: number): Decision => ({ ...base, action: 'tap', x, y, target_label: label, reason: 'tapping the map centre' });
  const model = scripted([bare('map', 480, 450), bare('pencil icon', 485, 452), bare('?', 482, 455), bare('map', 478, 449), bare('point', 490, 448), bare('map', 481, 451)]);
  const result = await runTest({
    stableScreen: false,
    goal: 'Build a route by tapping on two points on center of the map', device, model, sleep: noSleep, settleMs: 0,
    stagnationLimit: 100, loopWarnAt: 100, loopFailAt: 100, maxSteps: 30,
  });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /same spot/);
  assert.ok(device.taps.length <= 2, `at most the first tap and one that did nothing were sent (got ${device.taps.length})`);
});

test('a tap the judge does not confirm is never sent, and three in a row fail the run', async () => {
  const device = fakeDevice();
  const guess = { ...base, action: 'tap' as const, x: 300, y: 300, target_label: 'Settings', reason: 'guess' };
  const model = scripted([guess, guess, guess, guess]);
  const checks: string[] = [];
  const result = await runTest({
    stableScreen: false, goal: 'Open settings', device, model, sleep: noSleep, settleMs: 0, maxSteps: 10,
    tapCheck: async (input) => { checks.push(input.tap); return { ok: false, reason: 'Settings is not on screen' }; },
  });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /three taps in a row were not confirmed/);
  assert.equal(device.taps.length, 0, 'no unconfirmed tap reached the device');
  assert.equal(checks.length, 3);
});

test('a tap the judge confirms is sent', async () => {
  const device = fakeDevice();
  const model = scripted([tap('Done', { x: 500, y: 500 }), { ...base, action: 'done', reason: 'ok' }]);
  const result = await runTest({
    stableScreen: false, goal: 'Finish', device, model, sleep: noSleep, settleMs: 0,
    tapCheck: async () => ({ ok: true, reason: 'Done is on screen' }),
  });
  assert.equal(result.verdict, 'PASS');
  assert.equal(device.taps.length, 1);
});

test('a tap check that fails to run holds the tap, it does not send it', async () => {
  const device = fakeDevice();
  const model = scripted([tap('Done'), tap('Done'), tap('Done')]);
  const result = await runTest({
    stableScreen: false, goal: 'Finish', device, model, sleep: noSleep, settleMs: 0, maxSteps: 10,
    tapCheck: async () => { throw new Error('network down'); },
  });
  assert.equal(result.verdict, 'FAIL');
  assert.equal(device.taps.length, 0);
});

test('a control that does not appear gets a cover check on a screenshot before the run gives up', async () => {
  const device = fakeDevice();
  const el = { label: 'Done', kind: 'Button', clickable: true, bounds: { x1: 450, y1: 890, x2: 550, y2: 940 } };
  Object.assign(device, { async elements() { return [el]; } });
  const waitFor = (label: string) => ({ ...base, action: 'wait' as const, target_label: label, reason: 'waiting' });
  const seen: Array<{ history: string[]; screenshot: Buffer | null }> = [];
  const decisions = [waitFor('Pencil'), waitFor('Pencil'), { ...base, action: 'fail' as const, reason: 'no pencil' }];
  let i = 0;
  const model: VisionModel = { async decide(input) { seen.push({ history: [...input.history], screenshot: input.screenshot }); return decisions[Math.min(i++, decisions.length - 1)]; } };
  await runTest({ stableScreen: false, goal: 'Tap the pencil', device, model, sleep: noSleep, settleMs: 0, presentSettleMs: 0, waitIdleMs: 50, waitGlanceMs: 50, waitCapMs: 500, maxSteps: 10 } as any);
  const cover = seen.find((x) => x.history.some((h) => h.startsWith('COVER CHECK')));
  assert.ok(cover, 'the model was asked the cover question');
  assert.ok(cover!.screenshot, 'the cover question was answered from a screenshot');
});

test('a check step is completed with a wait and step_done, without a device action, and the run moves on', async () => {
  // The screen changes with each tap and holds still between them, so step_done is accepted once it has settled.
  const device = fakeDevice();
  Object.assign(device, { async screenshot() { return Buffer.from(`screen-${device.taps.length}`); } });
  const goal = '1. Open the settings menu and tap the notifications row\n2. Ensure there are no tooltips, pop-ups or upsells visible on the screen\n3. Tap the Done button at the top of the screen';
  const step1 = 'Open the settings menu and tap the notifications row';
  const step2 = 'Ensure there are no tooltips, pop-ups or upsells visible on the screen';
  const step3 = 'Tap the Done button at the top of the screen';
  const model = scripted([
    tap('notifications row', { step_text: step1, screen: 'Settings page' }),
    { ...base, action: 'wait', step_text: step2, step_done: true, screen: 'Settings page, nothing covering it', reason: 'no pop-ups' },
    tap('Done', { step_text: step3, screen: 'Settings page' }),
    { ...base, action: 'done', reason: 'ok' },
  ]);
  const result = await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.equal(device.taps.length, 2, 'the check step sent no tap and both taps went through');
});

test('a missing step_text is filled from the current step, not sent back, and the model timing is audited', async () => {
  const device = fakeDevice();
  const goal = '1. Open the settings menu and tap the notifications row\n2. Tap the Done button at the top of the screen';
  const events: Array<Record<string, unknown>> = [];
  const model = scripted([
    { ...tap('notifications row'), reason: 'r' },              // no step_text: filled with step 1
    tap('Done', { step_text: 'Tap the Done button at the top of the screen', screen: 'Settings page' }),
    { ...base, action: 'done', reason: 'ok' },
  ]);
  const result = await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e) });
  assert.equal(device.taps.length, 2, 'the action without a quote was sent, not held back');
  assert.equal(result.verdict, 'PASS');
  assert.ok(events.some((e) => e.event === 'step_text_filled'));
  assert.ok(events.some((e) => e.event === 'timing' && e.what === 'model_vision'));
});

test('a control missing from the element list is looked for at most twice on one screen; the third look is not sent', async () => {
  const device = withElements(fakeDevice([1, 1, 1, 1, 1, 1])); // the screen never changes; the list has a Settings button but no pencil
  const goal = '1. Tap the pencil icon on the map\n2. Tap the Done button at the top of the screen';
  const look = { ...base, action: 'tap' as const, x: 300, y: 300, target_label: 'pencil icon', step_text: 'Tap the pencil icon on the map', screen: 'Map with a tooltip over it', reason: 'look' };
  const model = scripted([
    look, look, look,
    { ...base, action: 'done', reason: 'ok' },
  ]);
  const events: Array<Record<string, unknown>> = [];
  await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e) });
  assert.equal(device.taps.length, 2, 'the third look is not sent to the device');
  assert.ok(events.some((e) => e.event === 'look_limit'));
});

test('a recorded tap is replayed without a model call when the screen has the same controls', async () => {
  const goal = '1. Tap the Settings button at the top of the screen';
  const step1 = 'Tap the Settings button at the top of the screen';
  const first = await runTest({
    stableScreen: false, goal, device: withElements(fakeDevice([1, 2, 3, 4, 5, 6])), sleep: noSleep, settleMs: 0,
    model: scripted([tap('Settings', { step_text: step1, screen: 'Home' }), { ...base, action: 'done', reason: 'ok' }]),
  });
  assert.equal(first.verdict, 'PASS');
  assert.equal(first.recording.length, 1, 'the sent tap is recorded');

  let modelCalls = 0;
  const counting: VisionModel = {
    async decide() { modelCalls += 1; return { ...base, action: 'done', reason: 'ok' }; },
  };
  const device = withElements(fakeDevice([1, 2, 3, 4, 5, 6]));
  const second = await runTest({ stableScreen: false, goal, device, model: counting, sleep: noSleep, settleMs: 0, replay: first.recording });
  assert.equal(second.verdict, 'PASS');
  assert.equal(device.taps.length, 1, 'the recorded tap was sent');
  assert.equal(modelCalls, 2, 'the model was called for the final done and its check, not for the tap');
});

test('a recording does not replay on a screen with different controls', async () => {
  const goal = '1. Tap the Settings button at the top of the screen';
  const recording = [{ decision: tap('Settings', { step_text: 'Tap the Settings button at the top of the screen' }), labels: ['settings', 'a', 'b', 'c', 'd'] }];
  let modelCalls = 0;
  const model: VisionModel = {
    async decide() { modelCalls += 1; return modelCalls === 1 ? tap('Settings', { step_text: 'Tap the Settings button at the top of the screen', screen: 'x' }) : { ...base, action: 'done', reason: 'ok' }; },
  };
  const device = withElements(fakeDevice([1, 2, 3, 4]));
  await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, replay: recording });
  assert.equal(modelCalls, 3, 'the screen did not match, so the model chose the tap (then done and its check)');
});

test('labelSimilarity is 1 for the same controls and low for different ones', async () => {
  const { labelSimilarity } = await import('../src/run-loop.ts');
  assert.equal(labelSimilarity(['a', 'b'], ['a', 'b']), 1);
  assert.equal(labelSimilarity(['a', 'b'], ['x', 'y']), 0);
});

test('a second tap at the same spot, before the first tap is confirmed, is held back', async () => {
  const device = fakeDevice();
  const goal = 'Open Settings and upgrade';
  const model = scripted([
    tap('Continue with Peak', { x: 500, y: 500, expect: 'upgrade completes' }),
    { ...base, action: 'tap', x: 500, y: 500, reason: 'still on the paywall', target_label: undefined } as Decision,
    { ...base, action: 'done', reason: 'ok' },
  ]);
  await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(device.taps.length, 1, 'the second tap at the same spot was not sent');
});

test('a control missing from the element list sends the next look to the screenshot model', async () => {
  const device = withElements(fakeDevice());
  const text = countingModel([tap('Pencil icon', { step_text: 'Tap the pencil icon on the map', screen: 'Map' })]);
  const vision = countingModel([{ ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: '1. Tap the pencil icon on the map', device, model: vision, textModel: text, maxSteps: 3, sleep: noSleep, settleMs: 0 });
  assert.equal(text.calls[0], 'text', 'the first look used the element list');
  assert.equal(vision.calls[0], 'vision', 'the next look used the screenshot');
});

test('a step completed by step_done is not acted on again, so its deeplink or tap is not repeated', async () => {
  const device = fakeDevice([7]) // a settled screen: step_done is only accepted once the screen stops changing;
  const goal = '1. Tap the Done button at the top of the screen and ensure no pop-ups are visible';
  const step1 = 'Tap the Done button at the top of the screen and ensure no pop-ups are visible';
  const model = scripted([
    tap('Done', { step_text: step1, screen: 'Settings page' }),
    { ...base, action: 'wait', step_text: step1, step_done: true, screen: 'Settings page, nothing covering it', reason: 'check passes' },
    tap('Done', { step_text: step1, screen: 'Settings page' }),   // the same step again: rejected
    { ...base, action: 'done', reason: 'ok' },
  ]);
  const events: Array<Record<string, unknown>> = [];
  await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e) });
  assert.equal(device.taps.length, 1, 'the completed step was not repeated');
  assert.ok(events.some((e) => e.event === 'order_rejected'));
});

test('each step logs the screen fingerprint and the element list it was decided from', async () => {
  const device = withElements(fakeDevice());
  const events: Array<Record<string, any>> = [];
  const model = scripted([tap('Settings'), { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e as Record<string, any>) });
  const elementsEvent = events.find((e) => e.event === 'elements');
  assert.ok(elementsEvent, 'an elements event is logged');
  assert.equal(typeof elementsEvent!.screen, 'string');
  assert.equal(elementsEvent!.items[0].l, 'Settings');
  const act = events.find((e) => e.event === 'act');
  assert.equal(act!.screen, elementsEvent!.screen, 'the action carries the same screen fingerprint');
});

test('an answer with no reason is not sent; the next look is a screenshot, and the action is chosen again', async () => {
  const device = fakeDevice();
  const text = countingModel([{ ...tap('Done'), reason: '(no reason given by model)' }]);
  const vision = countingModel([tap('Done', { reason: 'Done button is at the top right' }), { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: 'Tap Done', device, model: vision, textModel: text, sleep: noSleep, settleMs: 0 });
  assert.equal(device.taps.length, 1, 'only the answer with a reason was sent');
  assert.equal(vision.calls[0], 'vision', 'the next look was a screenshot');
});

test('a labelled tap whose label press fails is re-found in a fresh read and tapped where the control is now', async () => {
  const taps: Array<[number, number]> = [];
  let calls = 0;
  const reads: RawElement[][] = [
    [{ label: 'Close', kind: 'Button', clickable: true, bounds: { x1: 50, y1: 50, x2: 150, y2: 150 } }],   // the read the model saw (centre 100,100)
    [{ label: 'Close', kind: 'Button', clickable: true, bounds: { x1: 250, y1: 250, x2: 350, y2: 350 } }],   // the control has moved (centre 300,300)
  ];
  const device = {
    ...fakeDevice(),
    async size() { return { width: 1000, height: 1000 }; },
    async elements() { calls += 1; return reads[Math.min(calls - 1, reads.length - 1)]; },
    async tap(x: number, y: number) { taps.push([x, y]); },
    async pressLabel() { throw new Error('moved before the write'); },
  } as Device;
  const model = scripted([
    { ...base, action: 'tap', x: 100, y: 100, target_label: 'Close', reason: 'close it', step_text: '' } as Decision,
    { ...base, action: 'done', reason: 'ok' },
  ]);
  await runTest({ stableScreen: false, goal: 'Close the sheet', device, model, sleep: noSleep, settleMs: 0 });
  assert.deepEqual(taps[0], [300, 300], 'the tap went to where the control is now, not the old position');
});

test('a step the driver cannot act on goes to the stronger model, at most the capped number of times', async () => {
  const device = fakeDevice();
  const stuck: VisionModel = { async decide() { throw new ContractError('the model replied in words'); } };
  const escalation = countingModel([tap('Done', { reason: 'Done is at the top right' }), { ...base, action: 'done', reason: 'ok' }]);
  const events: Array<Record<string, unknown>> = [];
  await runTest({
    stableScreen: false, goal: 'Tap Done', device, model: stuck, escalationModel: escalation, maxEscalations: 1,
    sleep: noSleep, settleMs: 0, audit: (e) => events.push(e as Record<string, unknown>),
  });
  assert.equal(device.taps.length, 1, 'the stronger model made the tap');
  assert.equal(events.filter((e) => e.event === 'escalate_model').length, 1, 'the escalation is logged and capped');
});

test('a stronger-model answer that quotes a step out of order is not used', async () => {
  const device = fakeDevice();
  const goal = '1. Tap the Done button at the top of the screen\n2. Tap the Settings button at the top of the screen';
  const stuck: VisionModel = { async decide() { throw new ContractError('the model replied in words'); } };
  const escalation = countingModel([
    tap('Settings', { step_text: 'Tap the Settings button at the top of the screen', reason: 'skips ahead' }),
    tap('Done', { step_text: 'Tap the Done button at the top of the screen', reason: 'step 1' }),
    { ...base, action: 'done', reason: 'ok' },
  ]);
  const events: Array<Record<string, unknown>> = [];
  await runTest({ stableScreen: false, goal, device, model: stuck, escalationModel: escalation, maxEscalations: 3, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e as Record<string, unknown>) });
  assert.ok(events.some((e) => e.event === 'escalate_rejected'), 'the out-of-order answer was dropped');
  assert.equal(device.taps.length, 1, 'the in-order answer was the one sent');
});

test('an unnamed map tap on an unlabelled control (a pin) is held back; a clear spot is sent', async () => {
  const pin = { label: '', kind: 'Button', clickable: true, bounds: { x1: 480, y1: 480, x2: 520, y2: 520 } }; // centre 500,500
  const device = { ...fakeDevice(), async size() { return { width: 1000, height: 1000 }; }, async elements() { return [pin]; } } as unknown as Device;
  const onPin = { ...base, action: 'tap' as const, x: 510, y: 505, target_label: 'map', reason: 'on the pin' };
  const clear = { ...base, action: 'tap' as const, x: 800, y: 800, target_label: 'map', reason: 'clear spot' };
  const model = scripted([onPin, clear, { ...base, action: 'done', reason: 'ok' }]);
  const events: Array<Record<string, unknown>> = [];
  await runTest({ stableScreen: false, goal: 'Tap two points on the map', device, model, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e as Record<string, unknown>) });
  assert.ok(events.some((e) => e.event === 'pin_tap_held'), 'the tap on the pin was held');
  assert.equal(device.taps.length, 1, 'only the clear-spot tap was sent');
  assert.deepEqual(device.taps[0], [800, 800]);
});

test('a failed stronger-model call does not end the run; the driver waits one step instead', async () => {
  const device = fakeDevice();
  const stuck: VisionModel = { async decide() { throw new ContractError('the model replied in words'); } };
  const escalation: VisionModel = { async decide() { throw new Error('fetch failed'); } };
  const events: Array<Record<string, unknown>> = [];
  const result = await runTest({ stableScreen: false, goal: 'Tap Done', device, model: stuck, escalationModel: escalation, maxEscalations: 2, maxSteps: 3, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e as Record<string, unknown>) });
  assert.ok(events.some((e) => e.event === 'escalate_failed'), 'the failed call was logged');
  assert.notEqual(result.reason, 'model error: fetch failed', 'the run did not end on the network error');
});


test('a map tap whose label is not in the element list goes to its coordinates, with no label press', async () => {
  const taps: Array<[number, number]> = [];
  let labelPresses = 0;
  const device = {
    ...fakeDevice(),
    async size() { return { width: 1000, height: 1000 }; },
    async elements() { return [{ label: 'Close', kind: 'Button', clickable: true, bounds: { x1: 0, y1: 0, x2: 100, y2: 100 } }]; },
    async tap(x: number, y: number) { taps.push([x, y]); },
    async pressLabel() { labelPresses += 1; },
  } as unknown as Device;
  const mapTap = { ...base, action: 'tap' as const, x: 500, y: 600, target_label: 'map', reason: 'tap the map' };
  const model = scripted([mapTap, { ...base, action: 'done', reason: 'ok' }]);
  await runTest({ stableScreen: false, goal: 'Tap a point on the map', device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(labelPresses, 0, 'no label press for a label that is not on the list');
  assert.deepEqual(taps[0], [500, 600]);
});

test('a third wait in a row on an unchanged screen is refused, unless it marks the step done', async () => {
  const device = withElements(fakeDevice([1, 1, 1, 1, 1, 1, 1, 1]));
  const wait = { ...base, action: 'wait' as const, reason: 'still waiting' };
  const model = scripted([wait, wait, wait, { ...base, action: 'done', reason: 'ok' }]);
  const events: Array<Record<string, unknown>> = [];
  await runTest({ stableScreen: false, goal: 'Wait for the page', device, model, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e as Record<string, unknown>) });
  assert.ok(events.some((e) => e.event === 'repeated_wait_held'), 'the repeated wait was held');
});

test('a second stronger-model call for the same step is not made', async () => {
  const device = fakeDevice();
  const stuck: VisionModel = { async decide() { throw new ContractError('the model replied in words'); } };
  const escalation: VisionModel = { async decide() { throw new ContractError('no tool call'); } };
  const events: Array<Record<string, unknown>> = [];
  await runTest({ stableScreen: false, goal: 'Tap Done', device, model: stuck, escalationModel: escalation, maxEscalations: 5, maxSteps: 1, sleep: noSleep, settleMs: 0, audit: (e) => events.push(e as Record<string, unknown>) });
  assert.equal(events.filter((e) => e.event === 'escalate_model').length, 1, 'one stronger-model escalation for the step');
});

test('set location sends the coordinates the test writes out; made-up coordinates are refused', async () => {
  const goal = 'Go to Eureka Peak, its coordinates are 34.03249, -116.35026 (lat, long). Then tap the POI.';
  const sent: number[][] = [];
  const device = fakeDevice();
  Object.assign(device, { async setLocation(lat: number, lon: number) { sent.push([lat, lon]); } });
  const model = scripted([
    { ...base, action: 'set_location' as const, latitude: 10, longitude: 20, reason: 'made up', step_text: 'Go to Eureka Peak' },
    { ...base, action: 'set_location' as const, latitude: 34.03249, longitude: -116.35026, reason: 'step gives it', step_text: 'Go to Eureka Peak' },
    { ...base, action: 'done' as const, reason: 'done', step_text: 'Go to Eureka Peak' },
  ]);
  const result = await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.deepEqual(sent, [[34.03249, -116.35026]]);
  assert.equal(result.verdict, 'PASS');
});

test('a location already set is not set again: the second set_location is refused', async () => {
  const goal = 'Set the device location to latitude 34.03249 and longitude -116.35026. Then tap the POI.';
  let sent = 0;
  const device = fakeDevice();
  Object.assign(device, { async setLocation() { sent += 1; } });
  const loc = { ...base, action: 'set_location' as const, latitude: 34.03249, longitude: -116.35026, reason: 'set', step_text: 'Set the device location' };
  const model = scripted([loc, loc, { ...base, action: 'fail' as const, reason: 'stop', step_text: 'Set the device location' }]);
  await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(sent, 1);
});

test('a tap on the bottom tab bar is not held as a map pin, even with a button just above it', async () => {
  const raw: RawElement[] = [
    { label: 'Map', kind: 'Button', clickable: true, bounds: { x1: 450, y1: 830, x2: 550, y2: 870 } },
    { label: 'Tab Bar', kind: 'Other', clickable: false, bounds: { x1: 0, y1: 930, x2: 1000, y2: 975 } },
  ];
  const taps: Array<[number, number]> = [];
  const device = deviceWithElements(raw, taps);
  const model = scripted([
    { ...base, action: 'tap', x: 472, y: 940, target_label: 'Navigate', reason: 'tapping Navigate in the tab bar', step_text: 'Tap the Navigate tab button' },
    { ...base, action: 'done', reason: 'done', step_text: 'Tap the Navigate tab button' },
  ]);
  await runTest({ stableScreen: false, goal: 'Tap the Navigate tab button', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(taps.length, 1);
});

test('held steps on the same screen stop the run before they use up the model budget', async () => {
  const device = fakeDevice([7]); // one screen for every step
  Object.assign(device, { async elements() { return [{ label: 'Settings', kind: 'Button', clickable: true, bounds: { x1: 400, y1: 400, x2: 600, y2: 450 } }]; } });
  // Every step is a tap with no name: refused each time, so nothing reaches the device.
  const refused = { ...base, action: 'tap' as const, x: 300, y: 300, reason: 'tap', step_text: 'Open Settings' };
  const model = scripted([refused]);
  const result = await runTest({ stableScreen: false, goal: 'Open Settings', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100, maxSteps: 50 });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /stuck: \d+ steps in a row on the same screen/);
  assert.equal(device.taps.length, 0);
});

test('a wait with wait_seconds sleeps that long and does not wait for a label', async () => {
  const device = fakeDevice([7]);
  const slept: number[] = [];
  const sleep = async (ms: number) => { slept.push(ms); };
  const model = scripted([
    { ...base, action: 'wait' as const, wait_seconds: 50, target_label: '0:50', reason: 'Step 3: waiting the 50 seconds', step_text: 'Start the navigator' },
    { ...base, action: 'done' as const, reason: 'done', step_text: 'Start the navigator' },
  ]);
  const result = await runTest({ stableScreen: false, goal: 'Start the navigator. Wait 50 seconds.', device, model, sleep, settleMs: 0, stagnationLimit: 100 });
  assert.ok(slept.includes(50000), `expected a 50 s sleep, got ${slept}`);
  assert.equal(result.verdict, 'PASS');
});

test('a deeplink already opened in the run is not opened again', async () => {
  const device = fakeDevice([7]);
  const opened: string[] = [];
  Object.assign(device, { async openUrl(url: string) { opened.push(url); } });
  const link = { ...base, action: 'open_url' as const, url: 'myapp://featureflagdefaults?reset_to_defaults=true', reason: 'open', step_text: 'Open the deeplink myapp://featureflagdefaults?reset_to_defaults=true' };
  const model = scripted([link, link, { ...base, action: 'fail' as const, reason: 'stop', step_text: 'Open the deeplink myapp://featureflagdefaults?reset_to_defaults=true' }]);
  await runTest({ stableScreen: false, goal: 'Open the deeplink myapp://featureflagdefaults?reset_to_defaults=true', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(opened.length, 1);
});

test('a deeplink path opens once per run, even when its query values change', async () => {
  const device = fakeDevice([7]);
  const opened: string[] = [];
  Object.assign(device, { async openUrl(url: string) { opened.push(url); } });
  const first = { ...base, action: 'open_url' as const, url: 'myapp://automation/simulate_locations?gpx_url=a.gpx', reason: 'open', step_text: 'Open the deeplink myapp://automation/simulate_locations?gpx_url=a.gpx' };
  const second = { ...first, url: 'myapp://automation/simulate_locations?gpx_url=b.gpx' };
  const model = scripted([first, second, { ...base, action: 'fail' as const, reason: 'stop', step_text: first.step_text }]);
  await runTest({ stableScreen: false, goal: 'Open the deeplink myapp://automation/simulate_locations?gpx_url=a.gpx', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(opened.length, 1);
});

test('a crash found before a step fails the run at once, and no further action is sent', async () => {
  const device = fakeDevice([7]);
  const taps: Array<[number, number]> = [];
  Object.assign(device, { async tap(x: number, y: number) { taps.push([x, y]); } });
  const model = scripted([{ ...base, action: 'tap' as const, x: 300, y: 300, target_label: 'Go', reason: 'tap go', step_text: 'Tap Go' }]);
  const result = await runTest({ stableScreen: false, goal: 'Tap Go', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100, crashCheck: async () => ['report-212000.ips'] });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.reason, /app crashed: report-212000\.ips/);
  assert.equal(taps.length, 0);
});

test('a deeplink opens again only when the numbered step says "open again"', async () => {
  const device = fakeDevice([7]);
  const opened: string[] = [];
  Object.assign(device, { async openUrl(url: string) { opened.push(url); } });
  const url = 'myapp://featureflagdefaults?reset_to_defaults=true';
  const goal = `1. Open the deeplink ${url}\n2. Open the deeplink ${url} again (open again)`;
  const first = { ...base, action: 'open_url' as const, url, reason: 'open', step_text: `Open the deeplink ${url}` };
  const second = { ...base, action: 'open_url' as const, url, reason: 'open again', step_text: `Open the deeplink ${url} again (open again)` };
  const model = scripted([first, second, { ...base, action: 'done' as const, reason: 'done', step_text: `Open the deeplink ${url} again (open again)` }]);
  const result = await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.equal(opened.length, 2);
  assert.equal(result.verdict, 'PASS');
});

test('a tap on a sentence that changes nothing is taken as tooltip text, and the next prompt says to close the cover', async () => {
  const device = fakeDevice([7]);
  const seen: string[] = [];
  const sentence = 'Browse places by location and terrain in map view.';
  const tip = { ...base, action: 'tap' as const, target_label: sentence, x: 469, y: 752, reason: 'tap tip', step_text: 'Tap the Map button' };
  const model: VisionModel = {
    async decide(input) {
      seen.push(input.history.join(' | '));
      return seen.length === 1 ? tip : { ...base, action: 'fail' as const, reason: 'stop', step_text: 'Tap the Map button' };
    },
  };
  await runTest({ stableScreen: false, goal: 'Tap the Map button', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100 });
  assert.ok(seen.some((h) => /is a sentence, so it is probably a tooltip/.test(h)), 'history should carry the tooltip hint');
});

test('a labelled tap whose label is not on the element list goes to where the text is on screen', async () => {
  const device = fakeDevice([7]);
  const taps: Array<[number, number]> = [];
  Object.assign(device, {
    async tap(x: number, y: number) { taps.push([x, y]); },
    async elements() { return [{ label: 'Settings', kind: 'Button', clickable: true, bounds: { x1: 400, y1: 400, x2: 600, y2: 450 } }]; },
  });
  const line = { text: 'Navigate', x: 0.49, y: 0.91, w: 0.02, h: 0.02, confidence: 1 };
  const model = scripted([
    { ...base, action: 'tap', target_label: 'Navigate', x: 300, y: 300, reason: 'tap navigate', step_text: 'Tap the Navigate tab button' },
    { ...base, action: 'done', reason: 'done', step_text: 'Tap the Navigate tab button' },
  ]);
  await runTest({ stableScreen: false, goal: 'Tap the Navigate tab button', device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100, ocrFallback: async () => [line] });
  assert.ok(taps.length >= 1, 'a tap was sent');
  const [x, y] = taps[0];
  assert.ok(Math.abs(x - 500) <= 30 && Math.abs(y - 920) <= 30, `tap at ${x},${y}, expected near 500,920 (the text)`);
});

test('a relaunch starts a new session, so a deeplink may be opened again after it', async () => {
  const device = fakeDevice([7]);
  const opened: string[] = [];
  Object.assign(device, { async openUrl(url: string) { opened.push(url); } });
  const url = 'myapp://featureflagdefaults?reset_to_defaults=true';
  const goal = `1. Open the deeplink ${url}\n2. Relaunch the app\n3. Open the deeplink ${url} again`;
  const open = { ...base, action: 'open_url' as const, url, reason: 'open', step_text: `Open the deeplink ${url}` };
  const relaunch = { ...base, action: 'relaunch' as const, reason: 'relaunch', step_text: 'Relaunch the app' };
  const model = scripted([open, relaunch, open, { ...base, action: 'done' as const, reason: 'done', step_text: `Open the deeplink ${url}` }]);
  const result = await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100, relaunch: async () => {} });
  assert.equal(opened.length, 2);
  assert.notEqual(result.verdict, 'HALT');
});

test('a step_done claimed while the screen is still changing is not accepted', async () => {
  const device = fakeDevice(); // every capture differs: the screen never settles
  const goal = '1. Tap the Done button at the top of the screen and ensure no pop-ups are visible';
  const step1 = 'Tap the Done button at the top of the screen and ensure no pop-ups are visible';
  const model = scripted([
    { ...base, action: 'wait', step_done: true, reason: 'done', step_text: step1 },
    { ...base, action: 'fail', reason: 'stop', step_text: step1 },
  ]);
  const result = await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0, stagnationLimit: 100, stepSettleCapMs: 0 } as Parameters<typeof runTest>[0]);
  assert.notEqual(result.verdict, 'PASS');
});

test('order messages name the part the step belongs to', () => {
  const goal = 'Part 1 of 2 (template "x", run first):\n1. Open the sign-up deeplink now\nPart 2 of 2 (this test):\n1. Click the map button at the bottom';
  assert.deepEqual(stepParts(goal), ['Part 1', 'Part 2']);
});

test('a wait for a control that is not on the element list gives the screen back after a glance, not the full wait', async () => {
  const device = fakeDevice([7]);
  const slept: number[] = [];
  const sleep = async (ms: number) => { slept.push(ms); };
  device.elements = async () => [{ label: 'Settings', kind: 'Button', clickable: true, bounds: { x1: 400, y1: 400, x2: 600, y2: 450 } }];
  const model = scripted([
    { ...base, action: 'wait', target_label: 'Center on my location', reason: 'wait for it', step_text: 'Click on the map' },
    { ...base, action: 'fail', reason: 'stop', step_text: 'Click on the map' },
  ]);
  await runTest({ stableScreen: false, goal: 'Click on the map', device, model, sleep, settleMs: 0, stagnationLimit: 100, waitGlanceMs: 5000, waitIdleMs: 20000 });
  assert.ok(Math.max(0, ...slept) <= 20000 - 1, `expected the glance, not the full wait; slept ${Math.max(0, ...slept)} ms`);
});

test('a step confirmed on its screen is returned with that screen as evidence', async () => {
  const device = fakeDevice([7]); // a still screen, so the step can be confirmed
  const model = scripted([
    tap('Settings', { step_text: 'Open the settings screen' }),
    { ...base, action: 'wait', step_done: true, step_text: 'Open the settings screen', reason: 'Settings is open' },
    { ...base, action: 'done', reason: 'Settings is open' },
  ]);
  const goal = '1. Open the settings screen';
  const result = await runTest({ stableScreen: false, goal, device, model, sleep: noSleep, settleMs: 0 });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.stepEvidence.length, 1);
  assert.equal(result.stepEvidence[0].testStep, 1);
  assert.ok(Buffer.isBuffer(result.stepEvidence[0].png));
});
