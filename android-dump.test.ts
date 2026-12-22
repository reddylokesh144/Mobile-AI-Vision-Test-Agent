import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AdbDevice } from '../src/android-device.ts';

// Stubs out the adb calls so the dump path can be tested without an emulator.
function deviceWith(shellOutputs: string[], xml = '<hierarchy></hierarchy>') {
  const dev = new AdbDevice({ serial: 'emulator-5554' } as never) as unknown as Record<string, unknown>;
  dev.helperDisabled = true; // skip the helper; test the adb fallback only
  let i = 0;
  dev.shell = async () => {
    const out = shellOutputs[Math.min(i, shellOutputs.length - 1)];
    i += 1;
    if (out.startsWith('THROW')) throw new Error(out.slice(5));
    return out;
  };
  dev.run = async () => Buffer.from(xml);
  return { dev: dev as unknown as AdbDevice, calls: () => i };
}

test('elements retries a failed dump once and then reads the tree', async () => {
  const { dev, calls } = deviceWith(['THROW collision', 'UI hierarchy dumped to: /sdcard/agent_ui.xml']);
  const before = console.warn;
  const warned: string[] = [];
  console.warn = (m: unknown) => { warned.push(String(m)); };
  try {
    const els = await dev.elements();
    assert.ok(Array.isArray(els));
    assert.equal(calls(), 2);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /attempt 1 of 2.*collision/);
  } finally {
    console.warn = before;
  }
});

test('elements returns an empty list and says why when both dumps fail', async () => {
  const { dev, calls } = deviceWith(['ERROR: could not get idle state', 'ERROR: could not get idle state']);
  const before = console.warn;
  const warned: string[] = [];
  console.warn = (m: unknown) => { warned.push(String(m)); };
  try {
    assert.deepEqual(await dev.elements(), []);
    assert.equal(calls(), 2);
    assert.equal(warned.length, 2);
    assert.match(warned[1], /attempt 2 of 2.*idle state/);
  } finally {
    console.warn = before;
  }
});
