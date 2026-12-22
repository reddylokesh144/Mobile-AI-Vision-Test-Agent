// iOS device driver. Simulator screenshots come from `xcrun simctl`. Taps, swipes and text go through
// Facebook's `idb` (idb_companion has to be running for the device). Works on simulators and attached devices.
// iOS coordinates are points, but the PNG is in pixels, so we divide by the screen scale (3 on most iPhones).
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { toPixels } from './coordinates.ts';
import { runCommand as exec, sleep } from './run-command.ts';
import { pngSize } from './image.ts';
import { parseIdbDescribeAll } from './ui-tree.ts';
import { DeviceError, type Device, type RawElement, type ReadDiagnostics, type Size } from './types.ts';

export interface IosOptions {
  udid?: string; // 'booted' (the default) picks the booted simulator. Otherwise pass a UDID.
  scale?: number; // pixels per point (3 for most iPhones, 2 for many iPads)
  xcrun?: string;
  idb?: string;
  timeoutMs?: number;
}

// Same as pngSize in image.ts, but throws for a screenshot that is not a PNG.
export function pngPixelSize(png: Buffer): Size {
  const size = pngSize(png);
  if (!size) throw new DeviceError('screenshot is not a PNG');
  return size;
}

export class IosDevice implements Device {
  private udid: string | null;
  private readonly scale: number;
  private readonly xcrun: string;
  private readonly idb: string;
  lastRead?: ReadDiagnostics; // what the last element read returned
  private readonly timeoutMs: number;
  private cachedSize: Size | null = null;

  constructor(opts: IosOptions = {}) {
    this.udid = opts.udid && opts.udid !== 'booted' ? opts.udid : null;
    this.scale = opts.scale ?? 3;
    this.xcrun = opts.xcrun ?? 'xcrun';
    this.idb = opts.idb ?? 'idb';
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  // With no UDID, finds the booted simulator. Fails with a clear message if none is booted.
  async resolveUdid(): Promise<string> {
    if (this.udid) return this.udid;
    const out = (await exec(this.xcrun, ['simctl', 'list', 'devices', 'booted', '-j'], this.timeoutMs)).toString('utf8');
    let parsed: { devices?: Record<string, Array<{ udid: string; state: string }>> };
    try {
      parsed = JSON.parse(out);
    } catch {
      throw new DeviceError('could not read simulator list from simctl');
    }
    const booted = Object.values(parsed.devices ?? {}).flat().find((d) => d.state === 'Booted');
    if (!booted) throw new DeviceError('no booted iOS simulator; boot one or pass --udid');
    this.udid = booted.udid;
    return booted.udid;
  }

  async assertReady(): Promise<void> {
    await this.resolveUdid();
    await this.size();
  }

  async size(): Promise<Size> {
    if (this.cachedSize) return this.cachedSize;
    const px = pngPixelSize(await this.screenshot());
    this.cachedSize = { width: Math.round(px.width / this.scale), height: Math.round(px.height / this.scale) };
    return this.cachedSize;
  }

  async screenshot(): Promise<Buffer> {
    const udid = await this.resolveUdid();
    const path = join(tmpdir(), `ios-shot-${randomUUID()}.png`);
    try {
      await exec(this.xcrun, ['simctl', 'io', udid, 'screenshot', '--type=png', path], this.timeoutMs);
      return await readFile(path);
    } finally {
      await unlink(path).catch(() => {});
    }
  }

  async tap(x: number, y: number): Promise<void> {
    const udid = await this.resolveUdid();
    const p = toPixels(x, y, await this.size()); // x and y are points here, despite the name
    await exec(this.idb, ['ui', 'tap', '--udid', udid, String(p.x), String(p.y)], this.timeoutMs);
  }

  async swipe(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    const udid = await this.resolveUdid();
    const size = await this.size();
    const a = toPixels(x1, y1, size);
    const b = toPixels(x2, y2, size);
    await exec(this.idb, ['ui', 'swipe', '--udid', udid, String(a.x), String(a.y), String(b.x), String(b.y), '--duration', '0.3'], this.timeoutMs);
  }

  // A short press for map views, which ignore a plain idb tap. Same form as the manual command that works.
  async tapOnMap(x: number, y: number): Promise<void> {
    const udid = await this.resolveUdid();
    const p = toPixels(x, y, await this.size());
    await exec(this.idb, ['ui', 'tap', '--udid', udid, '--duration', '0.1', String(p.x), String(p.y)], this.timeoutMs);
  }

  // Accessibility press on the element with this label. A coordinate tap can miss a control on a
  // sheet's edge or still animating. A press goes to the element directly.
  async pressLabel(label: string): Promise<void> {
    const udid = await this.resolveUdid();
    await exec(this.idb, ['ui', 'tap', '--udid', udid, '--match-key', 'AXLabel', label], this.timeoutMs);
  }

  // Press and hold. idb's tap takes a duration in seconds.
  async longPress(x: number, y: number, ms: number): Promise<void> {
    const udid = await this.resolveUdid();
    const p = toPixels(x, y, await this.size());
    await exec(this.idb, ['ui', 'tap', '--udid', udid, '--duration', String(ms / 1000), String(p.x), String(p.y)], this.timeoutMs);
  }

  // Two quick taps at the same point. That's how a double tap registers with a map or photo view.
  async doubleTap(x: number, y: number): Promise<void> {
    await this.tap(x, y);
    await sleep(120);
    await this.tap(x, y);
  }

  // Zoom centred on x,y. An idb scale above 1 zooms in (fingers spread), below 1 zooms out (fingers pinch).
  async pinch(x: number, y: number, direction: 'in' | 'out'): Promise<void> {
    const udid = await this.resolveUdid();
    const p = toPixels(x, y, await this.size());
    const scale = direction === 'out' ? '2.0' : '0.5';
    await exec(this.idb, ['ui', 'pinch', '--udid', udid, '--duration', '1.0', String(p.x), String(p.y), scale], this.timeoutMs);
  }

  async type(text: string): Promise<void> {
    const udid = await this.resolveUdid();
    await exec(this.idb, ['ui', 'text', '--udid', udid, text], this.timeoutMs);
  }

  // iOS has no hardware back key. Most apps use a left edge swipe, so we do that.
  async back(): Promise<void> {
    await this.swipe(0, 500, 700, 500);
  }

  // Installs a .app bundle on the simulator. Physical devices need a signed .ipa and are not handled here.
  async installApp(appPath: string): Promise<void> {
    // Check the bundle was built for the simulator first. A device build fails to install with a vague error.
    const plist = (await exec('plutil', ['-convert', 'xml1', '-o', '-', join(appPath, 'Info.plist')], this.timeoutMs)).toString('utf8');
    if (!plist.includes('iPhoneSimulator')) {
      throw new DeviceError(`${appPath} is not a simulator build (Info.plist does not list iPhoneSimulator). Build it with -sdk iphonesimulator.`);
    }
    const udid = await this.resolveUdid();
    await exec(this.xcrun, ['simctl', 'install', udid, appPath], this.timeoutMs);
  }

  // Removes the app and its data. A missing app isn't an error, so a first run works too.
  async uninstallApp(bundleId: string): Promise<void> {
    const udid = await this.resolveUdid();
    await exec(this.xcrun, ['simctl', 'uninstall', udid, bundleId], this.timeoutMs).catch(() => {});
  }

  // Grants "Always" location access up front, so the location prompt never shows up mid-run.
  async grantLocationAlways(bundleId: string): Promise<void> {
    const udid = await this.resolveUdid();
    await exec(this.xcrun, ['simctl', 'privacy', udid, 'grant', 'location-always', bundleId], this.timeoutMs);
  }

  // Hides the on-screen keyboard by telling Simulator to keep the Mac keyboard connected.
  // That's the "Connect Hardware Keyboard" setting in Simulator, so it applies to every simulator.
  async disableSoftwareKeyboard(): Promise<void> {
    await exec('defaults', ['write', 'com.apple.iphonesimulator', 'ConnectHardwareKeyboard', '-bool', 'YES'], this.timeoutMs);
  }

  // Sets the simulator's GPS location (latitude and longitude in degrees).
  async setLocation(latitude: number, longitude: number): Promise<void> {
    const udid = await this.resolveUdid();
    await exec(this.xcrun, ['simctl', 'location', udid, 'set', `${latitude},${longitude}`], this.timeoutMs);
  }

  // Launches an app by bundle ID, like tapping its icon.
  async openUrl(url: string): Promise<void> {
    const udid = await this.resolveUdid();
    await exec(this.xcrun, ['simctl', 'openurl', udid, url], this.timeoutMs);
  }

  // Closes the app and opens it again as a fresh launch.
  async relaunchApp(bundleId: string): Promise<void> {
    const udid = await this.resolveUdid();
    await exec(this.xcrun, ['simctl', 'terminate', udid, bundleId], this.timeoutMs).catch(() => {});
    await exec(this.xcrun, ['simctl', 'launch', udid, bundleId], this.timeoutMs);
  }

  async launchApp(bundleId: string): Promise<void> {
    const udid = await this.resolveUdid();
    await exec(this.xcrun, ['simctl', 'launch', udid, bundleId], this.timeoutMs);
  }

  // Reads the accessibility tree through idb. Returns [] on failure, so the agent falls back to coordinates.
  async elements(): Promise<RawElement[]> {
    try {
      const udid = await this.resolveUdid();
      let raw: Buffer;
      try {
        raw = await exec(this.idb, ['ui', 'describe-all', '--udid', udid, '--json'], this.timeoutMs);
      } catch (err) {
        // The simulator's accessibility service sometimes misses its deadline. idb says to retry the read.
        if (!/did not answer|retry the read/i.test((err as Error).message)) throw err;
        raw = await exec(this.idb, ['ui', 'describe-all', '--udid', udid, '--json'], this.timeoutMs);
      }
      const json = raw.toString('utf8');
      const items = parseIdbDescribeAll(json);
      this.lastRead = { ok: true, items: items.length, bytes: raw.length, head: items.length === 0 ? json.slice(0, 300) : undefined };
      return items;
    } catch (err) {
      // An empty list isn't the same as a failed read. The error is kept so the audit can tell them apart.
      this.lastRead = { ok: false, items: 0, bytes: 0, error: (err as Error).message.slice(0, 300) };
      return [];
    }
  }
}
