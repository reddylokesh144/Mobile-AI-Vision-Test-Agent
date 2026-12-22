// ADB device driver. Talks to a device or emulator that's already running and unlocked.
import type { Device, RawElement, Size } from './types.ts';
import { DeviceError } from './types.ts';
import { escapeAdbText, keyFor, toPixels } from './coordinates.ts';
import { parseUiautomatorXml } from './ui-tree.ts';
import { runCommand as exec, sleep } from './run-command.ts';
import { dirname, join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// The uiautomator2 helper (android-helper.py) handles text entry and the screen tree. Set AGENT_NO_HELPER=1 to
// use the adb-only path instead.
const HELPER = join(dirname(fileURLToPath(import.meta.url)), 'android-helper.py');

interface HelperReply {
  ok: boolean;
  xml?: string;
  error?: string;
  text?: string;
  password?: boolean;
}

export interface AdbOptions {
  adb?: string;
  serial?: string;
  timeoutMs?: number;
}

export class AdbDevice implements Device {
  private readonly adb: string;
  private readonly serial: string[];
  private readonly serialId: string | undefined;
  private readonly timeoutMs: number;
  private cachedSize: Size | null = null;

  constructor(opts: AdbOptions = {}) {
    this.adb = opts.adb ?? process.env.ADB ?? 'adb';
    this.serial = opts.serial ? ['-s', opts.serial] : [];
    this.serialId = opts.serial;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
  }

  // One long-lived uiautomator2 helper per run (see android-helper.py). Requests go in as JSON lines on stdin, and
  // each reply is matched to its request by id. It connects once, not on every call.
  private helperChild: ChildProcess | null = null;
  private helperReady: Promise<void> | null = null;
  private helperPending = new Map<number, { resolve: (r: HelperReply) => void; reject: (e: Error) => void }>();
  private helperNextId = 1;
  private helperDisabled = false;
  private readonly warned = new Set<string>();

  private get helperEnabled(): boolean {
    return !process.env.AGENT_NO_HELPER && !this.helperDisabled;
  }

  // Printed once per kind of fallback, so a broken helper shows up without flooding the output.
  private warnFallback(what: string, err: unknown): void {
    if (this.warned.has(what)) return;
    this.warned.add(what);
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`warning: Android helper failed for ${what}, using adb instead (${msg.split('\n')[0]})`);
  }

  private startHelper(): Promise<void> {
    if (this.helperReady) return this.helperReady;
    const python = process.env.PYTHON ?? 'python3';
    const child = spawn(python, [HELPER, 'serve', this.serialId ?? ''], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.helperChild = child;
    createInterface({ input: child.stdout! }).on('line', (line) => this.onHelperLine(line));
    child.stderr?.resume(); // drain the library's logs so the pipe doesn't fill up
    child.on('exit', () => this.failHelper(new DeviceError('helper process exited')));
    child.on('error', (err) => this.failHelper(new DeviceError(`helper failed to start: ${err.message}`)));
    this.helperReady = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new DeviceError('helper did not connect in time')), 60_000);
      this.helperPending.set(0, {
        resolve: (r) => { clearTimeout(timer); if (r.ok) resolve(); else reject(new DeviceError(r.error ?? 'connect failed')); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    }).catch((err: Error) => {
      // If the helper can't connect, it isn't retried for the rest of the run.
      this.helperDisabled = true;
      this.helperReady = null;
      throw err;
    });
    return this.helperReady;
  }

  private onHelperLine(line: string): void {
    let reply: HelperReply & { id: number };
    try {
      reply = JSON.parse(line);
    } catch {
      return; // not a reply line
    }
    const pending = this.helperPending.get(reply.id);
    if (!pending) return;
    this.helperPending.delete(reply.id);
    if (reply.ok) pending.resolve(reply);
    else pending.reject(new DeviceError(reply.error ?? 'helper request failed'));
  }

  // Helper died or hung: fail everything still waiting and start a new one on the next call.
  private failHelper(err: Error): void {
    for (const pending of this.helperPending.values()) pending.reject(err);
    this.helperPending.clear();
    this.helperChild = null;
    this.helperReady = null;
  }

  private async helperCall(req: { cmd: string; text?: string; label?: string; x?: number; y?: number; near?: number; far?: number; direction?: string }): Promise<HelperReply> {
    await this.startHelper();
    const child = this.helperChild;
    if (!child?.stdin) throw new DeviceError('helper is not running');
    const id = this.helperNextId++;
    return new Promise<HelperReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.helperPending.delete(id);
        reject(new DeviceError(`helper timed out on ${req.cmd}`));
        this.failHelper(new DeviceError('helper timed out')); // the next call restarts a hung helper
        child.kill();
      }, this.timeoutMs);
      this.helperPending.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin!.write(JSON.stringify({ id, ...req }) + '\n');
    });
  }

  // Stops the helper at the end of a run. Closing stdin makes it exit.
  close(): void {
    this.helperChild?.stdin?.end();
    this.helperChild = null;
    this.helperReady = null;
  }

  private run(args: string[]): Promise<Buffer> {
    return exec(this.adb, [...this.serial, ...args], this.timeoutMs);
  }

  private async shell(command: string): Promise<string> {
    return (await this.run(['shell', command])).toString('utf8').trim();
  }

  // Fails fast when no device is attached, so a bad setup doesn't look like a model problem.
  async assertReady(): Promise<void> {
    const state = (await this.run(['get-state'])).toString('utf8').trim();
    if (state !== 'device') throw new DeviceError(`device not ready (state: ${state || 'unknown'})`);
  }

  async size(): Promise<Size> {
    if (this.cachedSize) return this.cachedSize;
    const out = await this.shell('wm size');
    // If there's an "Override size" line, that's the size the screen actually uses.
    const match = out.match(/Override size: (\d+)x(\d+)/) ?? out.match(/Physical size: (\d+)x(\d+)/);
    if (!match) throw new DeviceError(`could not parse screen size from: ${out}`);
    this.cachedSize = { width: Number(match[1]), height: Number(match[2]) };
    return this.cachedSize;
  }

  async screenshot(): Promise<Buffer> {
    const png = await this.run(['exec-out', 'screencap', '-p']);
    if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) {
      throw new DeviceError('screencap did not return a PNG');
    }
    return png;
  }

  async tap(x: number, y: number): Promise<void> {
    const p = toPixels(x, y, await this.size());
    await this.shell(`input tap ${p.x} ${p.y}`);
  }

  async longPress(x: number, y: number, ms: number): Promise<void> {
    const p = toPixels(x, y, await this.size());
    await this.shell(`input swipe ${p.x} ${p.y} ${p.x} ${p.y} ${Math.round(ms)}`);
  }

  async doubleTap(x: number, y: number): Promise<void> {
    await this.tap(x, y);
    await sleep(120);
    await this.tap(x, y);
  }

  // Two-finger pinch centred on a point (normalized 0..1000). The helper sends both fingers to the foreground app.
  // Fingers start 8% of the shorter screen side from the centre and end 30% out (pinch out), or the reverse (pinch in).
  async pinch(x: number, y: number, direction: 'in' | 'out'): Promise<void> {
    const screen = await this.size();
    const p = toPixels(x, y, screen);
    const shorter = Math.min(screen.width, screen.height);
    const reply = await this.helperCall({
      cmd: 'pinch', x: p.x, y: p.y, direction,
      near: Math.round(shorter * 0.08), far: Math.round(shorter * 0.3),
    });
    if (!reply.ok) throw new DeviceError(`pinch failed: ${reply.error ?? 'unknown error'}`);
  }

  // Clicks the element with this label through the helper. On failure it throws, and the run taps the coordinates instead.
  async pressLabel(label: string): Promise<void> {
    if (!this.helperEnabled) throw new DeviceError('label press needs the uiautomator2 helper');
    const reply = await this.helperCall({ cmd: 'press_label', label });
    if (!reply.ok) throw new DeviceError(reply.error ?? `no element labelled ${label}`);
  }

  async swipe(x1: number, y1: number, x2: number, y2: number): Promise<void> {
    const size = await this.size();
    const a = toPixels(x1, y1, size);
    const b = toPixels(x2, y2, size);
    await this.shell(`input swipe ${a.x} ${a.y} ${b.x} ${b.y} 300`);
  }

  // Types one key event per character. A long `input text` string drops characters on some emulators
  // (the email came out as "traltterk..."), but key events came out exact. The field is cleared first, so a
  // a retry replaces the old text instead of appending. Errors are ignored when no field is focused.
  async type(text: string): Promise<void> {
    if (this.helperEnabled) {
      try {
        await this.helperCall({ cmd: 'type', text });
        // Read the field back. If it doesn't match what was sent, clear it and type once more.
        // Password fields hide their text, so there's nothing to check. They're accepted as typed.
        const check = await this.helperCall({ cmd: 'focused_text' });
        const hidden = (r: HelperReply) => r.password || /^•+$/.test(r.text ?? '');
        if (hidden(check) || check.text === text) return;
        await this.helperCall({ cmd: 'type', text });
        const retry = await this.helperCall({ cmd: 'focused_text' });
        if (!hidden(retry) && retry.text !== text) {
          console.warn(`warning: the field shows "${retry.text}", not the text sent ("${text}")`);
        }
        return;
      } catch (err) {
        this.warnFallback('type', err); // falls back to key events below
      }
    }
    await this.shell('input keycombination 113 29').catch(() => {}); // Ctrl+A
    await this.shell('input keyevent 67').catch(() => {});           // Delete
    for (const ch of text.replace(/[\r\n]+/g, ' ')) {
      const key = keyFor(ch);
      if (key) {
        await this.shell(key.shift ? `input keycombination 59 ${key.code}` : `input keyevent ${key.code}`);
      } else if (ch.charCodeAt(0) < 128) {
        await this.shell(`input text ${escapeAdbText(ch)}`);
      }
      // Non-ASCII characters get skipped, since `input text` can't type them.
      await sleep(150);
    }
  }

  async back(): Promise<void> {
    await this.shell('input keyevent 4');
  }

  // Installs an APK. -r replaces an existing install and keeps its data.
  async installApp(apkPath: string): Promise<void> {
    await this.run(['install', '-r', apkPath]);
  }

  // Removes an app and its data. A missing app is fine, since the run starts clean either way.
  async uninstallApp(packageName: string): Promise<void> {
    await this.run(['uninstall', packageName]).catch(() => {});
  }

  // Grants the location permissions so the app never asks. Background (Always) is granted too. Older Android
  // versions without that permission just ignore the grant.
  async grantLocationAlways(packageName: string): Promise<void> {
    for (const perm of ['ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION', 'ACCESS_BACKGROUND_LOCATION']) {
      await this.shell(`pm grant ${packageName} android.permission.${perm}`).catch(() => {});
    }
  }

  // Sets the emulator's GPS fix (emulator only). adb emu wants longitude first, then latitude.
  async setLocation(latitude: number, longitude: number): Promise<void> {
    await this.run(['emu', 'geo', 'fix', String(longitude), String(latitude)]);
  }

  // Launches an app by package name, like tapping its launcher icon.
  async openUrl(url: string): Promise<void> {
    // am start can print a failure and still exit 0, so the output needs checking too.
    const out = await this.shell(`am start -a android.intent.action.VIEW -d '${url}'`);
    if (/Error|Exception|Activity not started/i.test(out)) throw new DeviceError(`am start rejected the link: ${out.trim()}`);
  }

  // Force-stops the app, then starts it again from its launcher entry.
  async relaunchApp(packageName: string): Promise<void> {
    await this.shell(`am force-stop ${packageName}`);
    await this.shell(`monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`);
  }

  async launchApp(packageName: string): Promise<void> {
    await this.shell(`monkey -p ${packageName} -c android.intent.category.LAUNCHER 1`);
  }

  // Reads the accessibility tree with UIAutomator. The dump fails while the screen is animating, so
  // on failure this returns [] and the agent falls back to screenshot coordinates for that step.
  async elements(): Promise<RawElement[]> {
    if (this.helperEnabled) {
      try {
        return parseUiautomatorXml((await this.helperCall({ cmd: 'dump' })).xml ?? '');
      } catch (err) {
        this.warnFallback('screen tree', err); // falls back to the uiautomator dump below
      }
    }
    // The dump can collide with another UiAutomation session that's still open. One retry after a short pause covers
    // a brief collision. Every failure gets printed with its reason, so an empty list is never silent.
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        // adb can exit 0 on a failed dump, so we need the success line. Otherwise an old XML file would get read.
        const out = await this.shell('uiautomator dump /sdcard/agent_ui.xml');
        if (!/dumped to/i.test(out)) throw new DeviceError(out || 'no output from uiautomator dump');
        const xml = (await this.run(['exec-out', 'cat', '/sdcard/agent_ui.xml'])).toString('utf8');
        return parseUiautomatorXml(xml);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`warning: screen tree dump failed (attempt ${attempt} of 2): ${msg.split('\n')[0]}`);
        if (attempt === 1) await sleep(500);
      }
    }
    return [];
  }

  // Do Not Disturb keeps pop-ups out of the run. Callers restore the old value when they're done.
  async getZenMode(): Promise<string> {
    return this.shell('settings get global zen_mode');
  }

  async setZenMode(value: string): Promise<void> {
    await this.shell(`settings put global zen_mode ${value}`);
  }

  // Show touches draws a dot where each tap lands, so you can follow the run on screen. Callers restore the value.
  async getShowTouches(): Promise<string> {
    return (await this.shell('settings get system show_touches')).trim();
  }

  async setShowTouches(value: '0' | '1'): Promise<void> {
    await this.shell(`settings put system show_touches ${value}`);
  }
}
