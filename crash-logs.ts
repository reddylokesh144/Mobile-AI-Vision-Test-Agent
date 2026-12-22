// Collects crash evidence after a run. Android: the logcat crash buffer and fatal exception lines. iOS: the crash reports
// the simulator app wrote during the run, from ~/Library/Logs/DiagnosticReports (read on the Mac, outside the device).
import { readdir, stat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from './run-command.ts';

export interface CrashFile { name: string; path: string }

// Pure function. Returns the report files written at or after the run started. The app is matched later, from each report's header.
export function recentCrashReports(entries: Array<{ name: string; mtimeMs: number }>, sinceMs: number): string[] {
  return entries
    .filter((e) => e.mtimeMs >= sinceMs && /\.(ips|crash)$/.test(e.name))
    .map((e) => e.name)
    .sort();
}

// Pure function: does this report belong to the app? The first line of an .ips report is a JSON header with its bundle ID.
export function isForApp(firstLine: string, appId: string): boolean {
  try {
    return (JSON.parse(firstLine) as { bundleID?: unknown }).bundleID === appId;
  } catch {
    return false;
  }
}

// Keeps only the fatal blocks of the app under test. A block is a run of lines starting at each "FATAL EXCEPTION" line,
// or at a "--------- beginning of" buffer header. An AndroidRuntime fatal names its process on a "Process: <package>," line,
// so a block counts only when that line names the app. Other processes (the uiautomator tool, system services) are dropped.
export function appFatalBlocks(text: string, appId: string): string {
  const blocks: string[][] = [];
  for (const line of text.split('\n')) {
    if (line.includes('FATAL EXCEPTION') || line.includes('--------- beginning of') || blocks.length === 0) blocks.push([]);
    blocks[blocks.length - 1].push(line);
  }
  const ours = new RegExp(`Process: ${appId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(,|\\s|$)`, 'm');
  const kept = blocks
    .map((lines) => lines.join('\n'))
    .filter((b) => b.includes('FATAL EXCEPTION') && ours.test(b));
  return kept.join('\n').trim();
}

// Android: fatal exceptions of the app under test, from the crash buffer and the main log. Empty when there was none.
// Without an app ID nothing can be attributed to the app, so nothing is reported.
export async function androidCrashLog(adb: string, serialArgs: string[], appId?: string): Promise<string> {
  if (!appId) return '';
  const crash = appFatalBlocks((await runCommand(adb, [...serialArgs, 'logcat', '-d', '-b', 'crash'], 20_000)).toString(), appId);
  const fatal = appFatalBlocks((await runCommand(adb, [...serialArgs, 'logcat', '-d', '-s', 'AndroidRuntime:E'], 20_000)).toString(), appId);
  return [crash, fatal].filter(Boolean).join('\n');
}

// iOS: crash reports for this app written since the run started. The app is identified by the bundle ID in each report's header.
export async function iosCrashReports(appId: string, sinceMs: number): Promise<CrashFile[]> {
  const dir = join(homedir(), 'Library', 'Logs', 'DiagnosticReports');
  let names: string[];
  try { names = await readdir(dir); } catch { return []; }
  const entries = await Promise.all(names.map(async (name) => ({ name, mtimeMs: (await stat(join(dir, name))).mtimeMs })));
  const found: CrashFile[] = [];
  for (const name of recentCrashReports(entries, sinceMs)) {
    const path = join(dir, name);
    const head = (await readFile(path, 'utf8').catch(() => '')).split('\n')[0] ?? '';
    if (isForApp(head, appId)) found.push({ name, path });
  }
  return found;
}

export async function readCrashFile(file: CrashFile): Promise<Buffer> {
  return readFile(file.path);
}
