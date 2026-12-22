import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IosDevice } from '../src/ios-device.ts';
import { DeviceError } from '../src/types.ts';

const plist = (platform: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.example.app</string>
  <key>CFBundleSupportedPlatforms</key><array><string>${platform}</string></array>
</dict></plist>`;

test('installApp refuses a device build before touching the simulator', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ios-install-'));
  try {
    const app = join(dir, 'Device.app');
    await mkdir(app);
    await writeFile(join(app, 'Info.plist'), plist('iPhoneOS'));
    const device = new IosDevice({ udid: 'FAKE-UDID' });
    await assert.rejects(device.installApp(app), (err: unknown) =>
      err instanceof DeviceError && /not a simulator build/.test((err as Error).message));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
