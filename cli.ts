#!/usr/bin/env node
// Entry point. Launch the app on the emulator or device first, then run this.
//
//   node src/cli.ts "Open Settings and turn on Dark theme"
//   node src/cli.ts                       (prompts for the test case)
//
// Exit codes: 0 PASS, 1 FAIL, 2 HALT (safety gate or contract violation), 3 ERROR (device or network failed, app not judged), 64 usage or setup error.
import { androidCrashLog, iosCrashReports, readCrashFile } from './crash-logs.ts';
import { triage, triageLine, type AuditEvent } from './triage.ts';
import { writeBatchReport, totals, formatMs, trendLine, type BatchRow } from './batch-report.ts';
import { mkdir, writeFile, appendFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { joinParts, loadCase, parseTemplateText, saveCaseFile, slugify, type Part } from './test-file.ts';
import { listTemplates, selectTemplates } from './template-select.ts';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { AdbDevice } from './android-device.ts';
import { IosDevice } from './ios-device.ts';
import { runTest, type RecordedStep } from './run-loop.ts';
import { ClaudeVision, DEFAULT_MODEL, type Usage } from './claude-vision.ts';
import { addCall, type Bucket } from './cost.ts';
import { writeFlowReport } from './flow-report.ts';
import { toSteps } from './steps-format.ts';
import { randomBytes } from 'node:crypto';
import { GeminiVision, GEMINI_DEFAULT_MODEL } from './gemini-vision.ts';
import type { Device } from './types.ts';
import { findOnPath, runCommand, sleep } from './run-command.ts';
import { ensureOcrBinary, recognizeText, type OcrLine } from './ocr.ts';
import { checkTap, validateFinal, TAP_CHECK_MODEL, FINAL_CHECK_MODEL, type FinalCheck } from './judge.ts';

// Builds the OCR helper on first use. Returns a function that reads a screenshot into prompt lines.
// OCR is optional. If the helper won't build or a read fails, the run just goes on without it.
async function makeOcr(): Promise<((png: Buffer) => Promise<OcrLine[]>) | undefined> {
  let bin: string;
  try {
    bin = await ensureOcrBinary();
  } catch (err) {
    console.warn(`warning: OCR off, the Vision helper could not be built (${(err as Error).message.split('\n')[0]}). Use --no-ocr to hide this.`);
    return undefined;
  }
  let warned = false;
  return async (png) => {
    try {
      return await recognizeText(png, bin);
    } catch (err) {
      if (!warned) console.warn(`warning: OCR read failed, continuing without it (${(err as Error).message.split('\n')[0]})`);
      warned = true;
      return [];
    }
  };
}

interface Args {
  goal?: string;
  platform?: 'android' | 'ios'; // unset: taken from the case file, or android
  serial?: string;
  udid?: string;
  scale: number;
  adb?: string;
  provider?: 'claude' | 'gemini'; // unset: ask the user, or fail when not interactive
  model?: string; // empty: use the provider's default
  maxSteps?: number; // unset: case file, else 50
  maxInterruptions: number;
  maxVisionCalls: number; // screenshot calls per run. The run fails once they run out.
  outRoot: string;
  check: boolean;
  test?: string; // path to a test file. Its text is the goal.
  repeat?: number; // batch only: how many times to run each test, for a pass rate
  template?: string; // path to a template file. Its steps are the goal, and nothing is saved.
  noCaptures: boolean; // skip screenshots in runs/ (the audit log is still written)
  fullVision: boolean; // send every step to the vision model, no cheap text-only steps
  showTouches: boolean; // Android: show a dot where each tap lands (on by default)
  ocr?: boolean; // iOS only: read each screenshot with Apple Vision and pass the text to the model. On by default for iOS.
  judge?: boolean; // after a PASS, Haiku checks the final screenshot and has to confirm it (on by default, --no-judge turns it off)
  tapCheck?: boolean; // opt-in: a second model checks each tap before it is sent
  maxEscalations: number; // stronger-model calls per run for stuck steps (Claude only, 0 turns it off)
  replay?: boolean; // opt-in: replay the taps and waits from the last passing run of this test, as long as the screen matches
  textModel?: string; // cheap model for text-only steps. Defaults to claude-haiku-5-5.
  appPath?: string; // build to install: .apk for Android, simulator .app for iOS
  appId?: string; // package name on Android, bundle ID on iOS
  caseName?: string; // file name for a passing prompt (asked for in interactive mode)
}

function parseArgs(rawArgv: string[]): Args {
  // Both "--app-id value" and "--app-id=value" work.
  const argv = rawArgv.flatMap((a) => (a.startsWith('--') && a.includes('=')
    ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]
    : [a]));
  const args: Args = { scale: 3, maxInterruptions: 15, maxVisionCalls: 40, outRoot: 'runs', check: false, noCaptures: false, fullVision: false, showTouches: true };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--platform': {
        const p = next();
        if (p !== 'android' && p !== 'ios') throw new Error('--platform must be android or ios');
        args.platform = p;
        break;
      }
      case '--serial': args.serial = next(); break;
      case '--udid': args.udid = next(); break;
      case '--scale': args.scale = Number(next()); break;
      case '--adb': args.adb = next(); break;
      case '--provider': {
        const p = next();
        if (p !== 'claude' && p !== 'gemini') throw new Error('--provider must be claude or gemini');
        args.provider = p;
        break;
      }
      case '--model': args.model = next(); break;
      case '--max-steps': args.maxSteps = Number(next()); break;
      case '--max-interruptions': args.maxInterruptions = Number(next()); break;
      case '--max-vision-calls': args.maxVisionCalls = Number(next()); break;
      case '--out': args.outRoot = next(); break;
      case '--check': args.check = true; break;
      case '--test': args.test = next(); break;
      case '--repeat': {
        const n = Number(next());
        if (!Number.isInteger(n) || n < 1) throw new Error('--repeat must be a whole number of 1 or more');
        args.repeat = n;
        break;
      }
      case '--template': args.template = next(); break;
      case '--no-captures': args.noCaptures = true; break;
      case '--no-show-touches': args.showTouches = false; break;
      case '--full-vision': args.fullVision = true; break;
      case '--ocr': args.ocr = true; break;
      case '--no-ocr': args.ocr = false; break;
      case '--tap-check': args.tapCheck = true; break;
      case '--judge': args.judge = true; break;
      case '--no-judge': args.judge = false; break;
      case '--replay': args.replay = true; break;
      case '--max-escalations': args.maxEscalations = Number(next()); break;
      case '--text-model': args.textModel = next(); break;
      case '--app-path': args.appPath = next(); break;
      case '--app-id': args.appId = next(); break;
      case '--name': args.caseName = next(); break;
      case '-h':
      case '--help':
        console.log('usage: node src/cli.ts [options] ["test case in plain English"]');
        console.log('  --check                  check installed tools and device readiness, then exit');
        console.log('  --app-path <file>        install this build first (.apk for Android, simulator .app for iOS)');
        console.log('  --app-id <id>            launch this app before the test (Android package, iOS bundle ID)');
        console.log('  --platform <android|ios> target platform (default android)');
        console.log('  --judge / --no-judge     after a PASS, Haiku checks the final screenshot and must confirm the PASS (on by default; uses ANTHROPIC_API_KEY; needs captures)');
        console.log('  --max-escalations <n>    extra Haiku calls per run for steps the driver cannot act on (default 0, off; Claude only)');
        console.log('  --replay                 replay the last passing run of this test for its taps and waits, calling the model only when the screen differs (typing always goes to the model)');
        console.log('  --serial <id>            Android: adb device serial (default: the only attached device)');
        console.log('  --udid <id|booted>       iOS: simulator or device UDID (default: the booted simulator)');
        console.log('  --scale <n>              iOS: pixels per point (default 3)');
        console.log('  --provider <claude|gemini> vision model provider (default claude; key from ANTHROPIC_API_KEY or GEMINI_API_KEY)');
        console.log('  --model <id>             model id (default ' + DEFAULT_MODEL + ' for claude, ' + GEMINI_DEFAULT_MODEL + ' for gemini)');
        console.log('  --max-steps <n>          action budget (default 50)');
        console.log('  --test <file>            run a test file (its text is the goal), e.g. tests/android/signup.txt');
        console.log('  --test <a>,<b>,...       run several test files in turn, comma-separated (no spaces needed)');
        console.log('  --test all               run every test in tests/<platform>/ and print a summary');
        console.log('  --repeat <n>             run each test n times in a batch, for a pass rate and step spread (default 1)');
        console.log('  --template <file>        run a template on its own, e.g. templates/android/email-signup.txt (not saved)');
        console.log('  --no-captures            do not save screenshots in runs/ (for tests with credentials or personal data)');
        console.log('  --no-show-touches        Android: do not draw a dot where each tap lands (on by default)');
        console.log('  --full-vision            send every step to the vision model (costs more, no text-only steps)');
        console.log('  --no-ocr                 iOS: skip Apple Vision text reading (on by default for iOS; Android never uses it)');
        console.log('  --tap-check              a second model checks every tap before it is sent (off by default; needs GEMINI_API_KEY)');
        console.log('  --text-model <id>        cheap model for steps the element list can answer (default claude-haiku-5-5)');
        console.log('  --max-interruptions <n>  pop-up budget (default 10)');
        console.log('  --max-vision-calls <n>   screenshot model calls per run (default 40); the run fails when used up');
        console.log('  --name <name>            file name for a passing prompt (asked when interactive)');
        console.log('  --out <dir>              where run artifacts go (default runs/)');
        process.exit(0);
        break;
      default:
        if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
        positional.push(a);
    }
  }
  if (positional.length) args.goal = positional.join(' ');
  if (args.maxSteps !== undefined && (!Number.isInteger(args.maxSteps) || args.maxSteps < 1)) throw new Error('--max-steps must be a positive integer');
  if (!Number.isInteger(args.maxInterruptions) || args.maxInterruptions < 0) throw new Error('--max-interruptions must be 0 or more');
  if (!Number.isInteger(args.maxVisionCalls) || args.maxVisionCalls < 0) throw new Error('--max-vision-calls must be 0 or more');
  return args;
}

// A random test address: "testuser" plus 15 lowercase letters and digits, at gmail.com.
function uniqueTestEmail(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(15);
  let local = '';
  for (const b of bytes) local += alphabet[b % alphabet.length];
  return `testuser${local}@gmail.com`;
}

// Prints the model and cost for each part of the run.

function printCost(costs: Record<string, Bucket>): void {
  const parts = Object.entries(costs);
  if (parts.length === 0) return;
  console.log('Cost by part:');
  let total: number | null = 0;
  for (const [part, b] of parts) {
    const cost = b.cost_usd === null ? 'no price for this model' : `$${b.cost_usd.toFixed(4)}`;
    console.log(`  ${part.padEnd(11)} ${b.model}  ${b.calls} calls  in ${b.input_tokens}  out ${b.output_tokens}  cache r/w ${b.cache_read_input_tokens}/${b.cache_creation_input_tokens}  ${cost}`);
    total = total === null || b.cost_usd === null ? null : total + b.cost_usd;
  }
  console.log(`  total       ${total === null ? 'unknown (a model has no price)' : '$' + total.toFixed(4)}`);
  console.log('  (prices from secondary sources; verify against the Anthropic console)');
}

// Asks which vision model to use. Shows which API key is already set, so the choice is informed.
async function chooseProvider(): Promise<'claude' | 'gemini'> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('Which vision model should read the screen?');
    console.log(`  1) Claude   (${DEFAULT_MODEL})   key: ${process.env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY set' : 'ANTHROPIC_API_KEY missing'}`);
    console.log(`  2) Gemini   (${GEMINI_DEFAULT_MODEL})   key: ${process.env.GEMINI_API_KEY ? 'GEMINI_API_KEY set' : 'GEMINI_API_KEY missing'}`);
    for (;;) {
      const answer = (await rl.question('Enter 1 or 2 (or claude / gemini): ')).trim().toLowerCase();
      if (answer === '1' || answer === 'claude') return 'claude';
      if (answer === '2' || answer === 'gemini') return 'gemini';
      console.log('Please enter 1, 2, claude, or gemini.');
    }
  } finally {
    rl.close();
  }
}

// Preflight check: looks for the platform's tools on PATH and makes sure the device responds.
// Runs no tests and calls no model, so it's safe to run anytime.
async function runCheck(args: Args): Promise<number> {
  const tools: Array<[string, string]> = args.platform === 'ios'
    ? [
        ['xcrun', 'install Xcode, then run: xcode-select --install'],
        ['idb', 'brew install idb-companion && pip3 install fb-idb'],
      ]
    : [[args.adb ?? 'adb', 'install Android platform-tools (macOS: brew install android-platform-tools; Linux: sudo apt install adb, or the SDK platform-tools zip; Windows: the SDK platform-tools zip)']];

  let ok = true;
  for (const [tool, install] of tools) {
    const path = await findOnPath(tool);
    console.log(path ? `ok    ${tool} -> ${path}` : `MISS  ${tool} (${install})`);
    if (!path) ok = false;
  }
  if (!ok) return 64;

  const device: Device & { assertReady(): Promise<void> } =
    args.platform === 'ios'
      ? new IosDevice({ udid: args.udid, scale: args.scale })
      : new AdbDevice({ serial: args.serial, adb: args.adb });
  try {
    await device.assertReady();
    const size = await device.size();
    console.log(`ok    device ready (screen ${size.width}x${size.height} ${args.platform === 'ios' ? 'points' : 'px'})`);
  } catch (err) {
    console.log(`MISS  device: ${(err as Error).message}`);
    console.log(args.platform === 'ios'
      ? '      boot a simulator (xcrun simctl boot "iPhone 16") and open the app under test'
      : '      start an emulator (emulator -avd <name>) or plug in a phone, then check adb devices');
    return 64;
  }
  console.log('All checks passed.');
  return 0;
}

// Installs the build if one was given, then launches the app if one was given. The agent starts on the app's own screen.
// San Francisco. Every iOS run uses it, so location-dependent screens look the same each time.
const SF_LATITUDE = 37.7749;
const SF_LONGITUDE = -122.4194;

type InstallTarget = Pick<AdbDevice | IosDevice, 'uninstallApp' | 'installApp' | 'grantLocationAlways'>;

// Every run starts from a fresh install: the old app and its data are removed, then the build is installed.
async function installFresh(device: InstallTarget, appPath: string, appId?: string): Promise<void> {
  if (appId) await device.uninstallApp(appId);
  await device.installApp(appPath);
  console.log(`Installed ${appPath} fresh`);
  if (appId) {
    await device.grantLocationAlways(appId);
    console.log('Location permission set to Always');
  }
}

async function installAndLaunch(device: Device, args: Args): Promise<void> {
  if (device instanceof IosDevice) {
    await device.disableSoftwareKeyboard();
    console.log('Software keyboard disabled (Connect Hardware Keyboard on)');
    // No --app-path: the app already on the simulator is used as it is.
    if (args.appPath) await installFresh(device, args.appPath, args.appId);
    await device.setLocation(SF_LATITUDE, SF_LONGITUDE);
    console.log('Location set to San Francisco');
  } else if (device instanceof AdbDevice && args.appPath) {
    await installFresh(device, args.appPath, args.appId);
    // Only emulators accept a fake GPS fix. On a real phone we warn and skip it instead of stopping.
    try {
      await device.setLocation(SF_LATITUDE, SF_LONGITUDE);
      console.log('Location set to San Francisco');
    } catch (err) {
      console.warn(`warning: could not set location (emulator only): ${(err as Error).message}`);
    }
  }
  if (args.appId) {
    await device.launchApp(args.appId);
    console.log(`Launched ${args.appId}`);
  }
}

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    return 64;
  }

  // --test all runs every .txt in tests/<platform>/. A comma-separated --test list runs the files one after another.
  // Each file gets its own child process, so each one runs just like a single --test: fresh device state,
  // its own output folder and its own verdicts.jsonl line. A summary prints at the end.
  if (args.test === 'all' || args.test?.includes(',')) {
    const platform = args.platform ?? 'android';
    const files = args.test === 'all'
      ? (await readdir(join('tests', platform))).filter((f) => f.endsWith('.txt')).sort().map((f) => join('tests', platform, f))
      : args.test!.split(',').map((f) => f.trim()).filter(Boolean);
    if (files.length === 0) {
      console.error('error: no test files to run');
      return 64;
    }
    const argv = process.argv.slice(2);
    const testIndex = argv.indexOf('--test');
    // The batch folder holds the full console log and the report. Each test's run folder is read once that test finishes.
    const batchDir = join(args.outRoot, 'batches', new Date().toISOString().replace(/[:.]/g, '-'));
    await mkdir(batchDir, { recursive: true });
    const consoleLog = join(batchDir, 'console.log');
    const rows: BatchRow[] = [];
    const labels: Record<number, string> = { 0: 'PASS', 1: 'FAIL', 2: 'HALT', 3: 'ERROR', 64: 'SETUP ERROR' };
    // Each test runs --repeat times (default 1). Repeats show how stable a test is. You get a pass rate, not one lucky run.
    const repeat = args.repeat ?? 1;
    const plan = files.flatMap((file) => Array.from({ length: repeat }, (_, i) => ({ file, attempt: i + 1 })));
    for (const { file, attempt } of plan) {
      const header = `\n=== ${file}${repeat > 1 ? ` (run ${attempt} of ${repeat})` : ''} ===\n`;
      process.stdout.write(header);
      await appendFile(consoleLog, header);
      const childArgv = [...argv];
      childArgv[testIndex + 1] = file;
      // Output streams to the terminal as it comes in, and is also kept in the batch log.
      const child = spawnSync(process.execPath, [...process.execArgv, process.argv[1], ...childArgv], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const out = `${child.stdout ?? ''}${child.stderr ?? ''}`;
      process.stdout.write(out);
      await appendFile(consoleLog, out);
      const code = child.status ?? 1;
      const runDir = out.match(/^Artifacts: (.+)$/m)?.[1]?.trim();
      const row: BatchRow = { test: file, attempt, verdict: labels[code] ?? 'ERROR', exitCode: code, runDir };
      if (runDir) {
        try {
          const result = JSON.parse(await readFile(join(runDir, 'result.json'), 'utf8'));
          row.verdict = result.verdict ?? row.verdict;
          row.durationMs = result.durationMs;
          row.steps = result.steps;
          row.reason = result.reason;
        } catch { /* no result: a setup error, the reason is in the console log */ }
        try {
          const summary = JSON.parse(await readFile(join(runDir, 'summary.json'), 'utf8'));
          row.modelCalls = Object.entries(summary.modelCalls ?? {}).filter(([k]) => k !== 'escalation_requested').map(([k, n]) => `${k} ${n}`).join(', ');
          if (summary.firstGuard) row.firstGuard = `step ${summary.firstGuard.step} ${summary.firstGuard.event}`;
        } catch { /* no summary */ }
      }
      if (!row.reason && code === 64) row.reason = 'setup error: see console.log';
      rows.push(row);
    }
    await writeBatchReport(batchDir, rows);
    await appendFile(join(args.outRoot, 'batches', 'trend.jsonl'), trendLine(basename(batchDir), rows) + '\n');
    const t = totals(rows);
    const table = [
      '',
      '=== Batch summary ===',
      `${rows.length} tests: ${t.PASS ?? 0} PASS, ${t.FAIL ?? 0} FAIL, ${t.HALT ?? 0} HALT, ${(t['SETUP ERROR'] ?? 0) + (t.ERROR ?? 0)} setup error. Total ${formatMs(t.totalMs)}.`,
      '',
      'Test                                  Verdict       Time      Steps  First guard',
      ...rows.map((r) => `${r.test.split('/').pop()!.padEnd(38)}${r.verdict.padEnd(14)}${formatMs(r.durationMs).padEnd(10)}${String(r.steps ?? '-').padEnd(7)}${r.firstGuard ?? '-'}`),
      '',
      `Report: ${join(batchDir, 'report.md')}`,
      `Full log: ${consoleLog}`,
    ].join('\n');
    console.log(table);
    await appendFile(consoleLog, table + '\n');
    return Math.max(0, ...rows.map((r) => r.exitCode));
  }

  // The case file gives the goal and default settings. Command-line flags override the file.
  if (args.test) {
    try {
      const loaded = await loadCase(args.test);
      args.goal = loaded.goal;
      args.platform ??= loaded.settings.platform;
      args.appId ??= loaded.settings.app_id;
      args.maxSteps ??= loaded.settings.max_steps;
      if (loaded.settings.captures === false) args.noCaptures = true;
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
      return 64;
    }
  }
  args.platform ??= 'android';
  // Apple Vision OCR is iOS-only. It's on for iOS runs by default (--no-ocr turns it off), and never used on Android.
  args.ocr ??= args.platform === 'ios';
  if (args.platform !== 'ios') args.ocr = false;
  // The final check (Haiku) is on by default. Use --no-judge to skip it.
  args.judge ??= true;
  args.maxEscalations ??= 0; // Haiku only. A second Haiku call on the same step doesn't help much, so this stays off unless asked for.

  if (args.platform === 'ios' && process.platform !== 'darwin') {
    console.error('error: iOS testing needs macOS (Xcode and the simulator only run there). Use --platform android on Windows.');
    return 64;
  }

  if (args.check) return runCheck(args);

  // Interactive runs ask which model to use. CI runs have to name one, so nothing gets picked silently.
  let provider = args.provider;
  if (!provider) {
    if (!process.stdin.isTTY) {
      console.error('error: pick a vision provider with --provider claude|gemini');
      return 64;
    }
    provider = await chooseProvider();
  }

  const keyName = provider === 'gemini' ? 'GEMINI_API_KEY' : 'ANTHROPIC_API_KEY';
  const apiKey = process.env[keyName];
  if (!apiKey) {
    console.error(`error: set ${keyName} for the ${provider} provider`);
    return 64;
  }
  const modelId = args.model ?? (provider === 'gemini' ? GEMINI_DEFAULT_MODEL : DEFAULT_MODEL);
  // Hybrid mode (Claude only): a cheap text model reads the element list, and the vision model only when needed.
  // Cost is split into "screenshots" (vision model, image calls) and "labels" (text model, element list).
  // Saved to result.json and printed at the end, so you can check the spend against the console.
  const costs: Record<string, Bucket> = {};
  const startedAt = Date.now(); // the whole run, from device setup to the final check
  const textModelId = args.textModel ?? 'claude-haiku-5-5';
  const record = (part: string, model: string) => (u: Usage) => {
    costs[part] = addCall(costs[part], model, u);
  };
  const textVision = provider === 'claude' && !args.fullVision
    ? new ClaudeVision({ apiKey, model: textModelId, onUsage: record('labels', textModelId) })
    : undefined;
  const vision = provider === 'gemini'
    ? new GeminiVision({ apiKey, model: modelId })
    : new ClaudeVision({ apiKey, model: modelId, onUsage: record('screenshots', modelId) });
  // Extra calls for stuck steps (Claude, off by default). Used when the driver gives no action or no reason, at most --max-escalations times. Haiku only.
  const escalationModelId = 'claude-haiku-5-5';
  const escalationVision = provider === 'claude' && args.maxEscalations > 0
    ? new ClaudeVision({ apiKey, model: escalationModelId, onUsage: record('escalations', escalationModelId) })
    : undefined;

  // Template run: the steps are the goal. Nothing is picked or saved.
  if (args.template) {
    try {
      args.goal = parseTemplateText(await readFile(args.template, 'utf8'), args.template);
    } catch (err) {
      console.error(`error: ${(err as Error).message}`);
      return 64;
    }
  }
  let goal = args.goal;
  if (!goal) {
    if (!process.stdin.isTTY) {
      console.error('error: pass the test case as an argument when not running interactively');
      return 64;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    goal = (await rl.question('Test case: ')).trim();
    rl.close();
  }
  // Inline goals: one small model call picks the templates that fit the prompt, and they go in before the goal.
  const inlinePrompt = !args.test && !args.template ? goal : undefined;
  let chosenTemplates: string[] = [];
  if (!args.test && !args.template && goal && provider === 'claude') {
    const templates = await listTemplates('templates', args.platform ?? 'android');
    const chosen = await selectTemplates(goal, templates, apiKey, 'claude-haiku-5-5');
    chosenTemplates = chosen;
    if (chosen.length) {
      const parts: Part[] = [];
      for (const name of chosen) {
        const text = await readFile(join('templates', `${name}.txt`), 'utf8');
        parts.push({ label: `template "${name}", run first`, text: parseTemplateText(text, name) });
      }
      parts.push({ label: 'this test\'s own steps, run after the parts above', text: goal });
      goal = joinParts(parts);
      console.log(`Templates: ${chosen.join(', ')}`);
    }
  }
  if (!goal) {
    console.error('error: a test case is required');
    return 64;
  }

  const device: Device & { assertReady(): Promise<void> } =
    args.platform === 'ios'
      ? new IosDevice({ udid: args.udid, scale: args.scale })
      : new AdbDevice({ serial: args.serial, adb: args.adb });
  try {
    await device.assertReady();
    await device.size();
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    console.error('Launch the emulator or simulator, or device, and the app under test, then retry.');
    return 64;
  }

  // Each run starts with a fresh launch, so the first screen is the app's own, not whatever was left open.
  if (!args.appId) {
    console.error('error: pass --app-id (iOS bundle ID or Android package) so the run launches the app first');
    return 64;
  }

  try {
    await installAndLaunch(device, args);
  } catch (err) {
    console.error(`error: ${(err as Error).message}`);
    return 64;
  }

  // Keeps pop-ups out of the run. The previous setting is restored afterwards.
  // Do Not Disturb is Android-only. iOS has no equivalent we can toggle from the command line.
  const adbDevice = device instanceof AdbDevice ? device : null;
  let previousZen: string | null = null;
  if (adbDevice) {
    try {
      previousZen = await adbDevice.getZenMode();
      await adbDevice.setZenMode('2');
    } catch {
      previousZen = null;
    }
  }
  // Show touches: a dot appears where each tap lands, so you can follow the run on the device. Restored afterwards.
  let previousTouches: string | null = null;
  if (adbDevice && args.showTouches) {
    try {
      previousTouches = await adbDevice.getShowTouches();
      await adbDevice.setShowTouches('1');
    } catch {
      previousTouches = null;
    }
  }

  // Taps are checked by the judge (Gemini). Without GEMINI_API_KEY, taps go unchecked and the run says so.
  // Off by default, so the driver model alone decides taps. --tap-check turns on the second check.
  const tapCheckKey = args.tapCheck ? process.env.GEMINI_API_KEY : undefined;
  if (args.tapCheck && !tapCheckKey) console.warn('warning: --tap-check needs GEMINI_API_KEY; taps are not checked');
  // Android: clear every log buffer so only this run's crashes get reported. Fatal-exception lines come from the
  // main log. Clearing only the crash buffer would leave it in place, and an old crash would fail the first step.
  if (args.platform !== 'ios') {
    await runCommand(args.adb ?? 'adb', [...(args.serial ? ['-s', args.serial] : []), 'logcat', '-c'], 10_000).catch(() => undefined);
  }
  let result;
  try {
    const runId = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = join(args.outRoot, runId);
    await mkdir(outDir, { recursive: true });
    const auditPath = join(outDir, 'audit.jsonl');
    const auditEvents: Array<Record<string, unknown>> = []; // also kept in memory for the triage summary at the end
    // Audit lines are appended in order. Each write goes through a queue instead of fire-and-forget, so a late or failed write
    // can't reorder the log, drop its last lines, or cause an unhandled rejection. The queue is awaited before the
    // result is written.
    let auditQueue: Promise<void> = Promise.resolve();
    const audit = (event: Record<string, unknown>) => {
      const stamped = { ts: new Date().toISOString(), ...event };
      auditEvents.push(stamped);
      const line = JSON.stringify(stamped) + '\n';
      auditQueue = auditQueue.then(() => appendFile(auditPath, line)).catch((err) => {
        console.warn(`warning: could not write the audit log: ${(err as Error).message}`);
      });
      // One line per action. "action" is the run's counter, "test step" is the numbered step of the test it belongs to.
      if (event.event === 'act') {
        const testStep = event.testStep ? ` · test step ${event.testStep}` : '';
        const target = event.label ? ` "${event.label}"` : '';
        console.log(`  action ${event.step}${testStep}: ${event.action}${target} - ${event.reason}`);
      }
    };

    console.log(`Goal: ${goal}`);
    console.log(`Artifacts: ${outDir}`);

    // Replay file for this test. Keyed by platform and test text, so the same test on the same platform reuses it.
    const replayFile = join(args.outRoot, 'replays', `${createHash('sha1').update(`${args.platform ?? 'android'}\n${goal}`).digest('hex').slice(0, 16)}.json`);
    let replaySteps: RecordedStep[] | undefined;
    if (args.replay) {
      try {
        replaySteps = JSON.parse(await readFile(replayFile, 'utf8')) as RecordedStep[];
        console.log(`Replay: ${replaySteps.length} recorded steps from the last passing run`);
      } catch {
        console.log('Replay: no saved run for this test yet; the model runs every step');
      }
    }
    // New email every run. The signup template uses {{email}}, so no two runs share an account.
    goal = goal.replaceAll('{{email}}', uniqueTestEmail());
    result = await runTest({
      goal,
      device,
      model: vision,
      replay: replaySteps,
      maxSteps: args.maxSteps ?? 50,
      maxInterruptions: args.maxInterruptions,
      ocr: args.ocr ? await makeOcr() : undefined,
      // iOS with --no-ocr: a labelled tap with no matching element still reads the screen text (macOS only).
      ocrFallback: args.platform === 'ios' && !args.ocr && process.platform === 'darwin' ? await makeOcr() : undefined,
      // The judge checks each tap before it's sent. Needs GEMINI_API_KEY.
      tapCheck: tapCheckKey ? (input) => checkTap(input, { apiKey: tapCheckKey, onUsage: record('tap checks', TAP_CHECK_MODEL) }) : undefined,
      relaunch: args.appId ? () => (device as IosDevice | AdbDevice).relaunchApp(args.appId!) : undefined,
      crashCheck: args.platform === 'ios'
        ? async () => args.appId ? (await iosCrashReports(args.appId, startedAt)).map((r) => r.name) : []
        : async () => {
          const log = await androidCrashLog(args.adb ?? 'adb', args.serial ? ['-s', args.serial] : [], args.appId).catch(() => '');
          return log ? [log.split('\n').slice(0, 3).join(' | ')] : [];
        },
      maxVisionCalls: args.maxVisionCalls,
      outDir,
      saveCaptures: !args.noCaptures,
      textModel: textVision,
      escalationModel: escalationVision,
      maxEscalations: args.maxEscalations,
      audit,
    });
    // Final screenshot of where the run ended, so you can eyeball the PASS or FAIL. Skipped with captures: no.
    if (!args.noCaptures) {
      try {
        await writeFile(join(outDir, 'final.png'), await device.screenshot());
      } catch (err) {
        console.warn(`warning: could not save the final screenshot (${(err as Error).message})`);
      }
    }
    // Per-step screenshots with the tap or swipe marked on them. Skipped with captures: no.
    if (!args.noCaptures) {
      try {
        const flow = await writeFlowReport(outDir);
        if (flow) console.log(`Flow: ${flow}`);
      } catch (err) {
        console.warn(`warning: could not build the flow report (${(err as Error).message})`);
      }
    }
    // A confirmed PASS saves its actions for replay. The recording stays out of result.json.
    const { recording, stepEvidence, ...runResult } = result;
    if (result.verdict === 'PASS' && recording.length > 0) {
      await mkdir(dirname(replayFile), { recursive: true });
      await writeFile(replayFile, JSON.stringify(recording));
    }
    // Final check: when the driver says PASS, Haiku looks at the final screen and has to confirm it. A PASS counts only when
    // Haiku confirms it. If the check can't run, the run is a FAIL. --no-judge turns it off.
    let judge: FinalCheck | { verdict: 'SKIPPED'; reason: string } | undefined;
    // iOS: a crash from the last tap is written a moment after the app dies. Before confirming a PASS, poll briefly for a
    // new report for this app. If one shows up, the run is a FAIL and the report is saved with it.
    if (args.platform === 'ios' && args.appId && result.verdict === 'PASS') {
      for (let waited = 0; waited <= 5_000; waited += 500) {
        const late = await iosCrashReports(args.appId, startedAt);
        if (late.length > 0) {
          result = { ...result, verdict: 'FAIL', exitCode: 1, reason: `app crashed right after the last step: ${late.map((r) => r.name).join(', ')}` };
          break;
        }
        await sleep(500);
      }
    }
    // Android: the crash buffer and fatal lines are read a few times before a PASS is confirmed, so a crash from the last tap
    // is caught by the run, and the judge is not asked about a crashed app.
    if (args.platform !== 'ios' && result.verdict === 'PASS') {
      for (let waited = 0; waited <= 1_500; waited += 500) {
        const log = await androidCrashLog(args.adb ?? 'adb', args.serial ? ['-s', args.serial] : [], args.appId).catch(() => '');
        if (log) {
          await mkdir(join(outDir, 'crash'), { recursive: true });
          await writeFile(join(outDir, 'crash', 'logcat.txt'), log + '\n');
          result = { ...result, verdict: 'FAIL', exitCode: 1, reason: 'app crashed right after the last step; logcat saved in crash/logcat.txt' };
          break;
        }
        await sleep(500);
      }
    }
    if (args.judge && result.verdict === 'PASS') {
      const judgeKey = process.env.ANTHROPIC_API_KEY;
      const unconfirmed = (why: string) => {
        result = { ...result, verdict: 'FAIL', exitCode: 1, reason: `final check did not confirm the PASS: ${why}` };
      };
      if (args.noCaptures) {
        unconfirmed('it needs the final screenshot, and --no-captures is set');
      } else if (!judgeKey) {
        unconfirmed('set ANTHROPIC_API_KEY (or pass --no-judge)');
      } else {
        try {
          const finalPng = await readFile(join(outDir, 'final.png'));
          const check = await validateFinal({ goal, finalPng, driverReason: result.reason, stepEvidence: result.stepEvidence }, { apiKey: judgeKey, onUsage: record('final check', FINAL_CHECK_MODEL) });
          console.log(`Final check (${FINAL_CHECK_MODEL}): ${check.verdict} - ${check.reason}`);
          judge = check;
          if (check.verdict === 'FAIL') result = { ...result, verdict: 'FAIL', exitCode: 1, reason: `final check: ${check.reason}` };
        } catch (err) {
          // The check itself failed (model or network), so the app was never judged. That's an ERROR, not a FAIL.
          judge = { verdict: 'SKIPPED', reason: (err as Error).message };
          result = { ...result, verdict: 'ERROR', exitCode: 3, reason: `final check could not run: ${(err as Error).message}` };
        }
      }
    }
    // A crash means the run failed for a reason outside the test. Keep the platform's crash logs with the run.
    let crash: { files: string[] } | undefined;
    try {
      const crashDir = join(outDir, 'crash');
      if (args.platform === 'ios' && args.appId) {
        // The simulator writes its report a moment after the app dies, so a failed run waits a bit for it.
        let reports = await iosCrashReports(args.appId, startedAt);
        for (let waited = 0; reports.length === 0 && result.verdict === 'FAIL' && waited < 10_000; waited += 1_000) {
          await sleep(1_000);
          reports = await iosCrashReports(args.appId, startedAt);
        }
        if (reports.length > 0) {
          await mkdir(crashDir, { recursive: true });
          for (const r of reports) await writeFile(join(crashDir, r.name), await readCrashFile(r));
          crash = { files: reports.map((r) => r.name) };
        }
      } else if (args.platform !== 'ios') {
        const log = await androidCrashLog(args.adb ?? 'adb', args.serial ? ['-s', args.serial] : [], args.appId);
        if (log) {
          await mkdir(crashDir, { recursive: true });
          await writeFile(join(crashDir, 'logcat.txt'), log + '\n');
          crash = { files: ['logcat.txt'] };
        }
      }
    } catch (err) {
      console.warn(`warning: could not collect crash logs: ${(err as Error).message}`);
    }
    if (crash && result.verdict !== 'FAIL') {
      result = { ...result, verdict: 'FAIL', exitCode: 1, reason: `app crashed during the run; logs saved in crash/ (${crash.files.join(', ')})` };
      console.log(`crash: ${crash.files.join(', ')} saved to ${join(outDir, 'crash')}`);
    }
    const durationMs = Date.now() - startedAt;
    await writeFile(join(outDir, 'result.json'), JSON.stringify({ goal, provider, model: modelId, ...runResult, verdict: result.verdict, reason: result.reason, exitCode: result.exitCode, durationMs, cost: costs, judge, crash }, null, 2));
    await auditQueue; // all audit lines hit disk before the result is written
    // Triage: where the run went, what fired, and the last actions. Saved next to result.json.
    const summary = triage(auditEvents as AuditEvent[], { verdict: result.verdict, reason: result.reason });
    await writeFile(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(`\n${result.verdict}: ${result.reason}`);
    console.log(triageLine(summary));
    console.log(`Total time: ${formatMs(durationMs)}`);
    printCost(costs);
    // One line per run, so verdicts (PASS, FAIL, HALT) are easy to count across runs.
    await mkdir(args.outRoot, { recursive: true });
    await appendFile(join(args.outRoot, 'verdicts.jsonl'), JSON.stringify({
      ts: new Date().toISOString(),
      case: args.test ?? inlinePrompt ?? '',
      platform: args.platform ?? 'android',
      model: modelId,
      verdict: result.verdict,
      reason: result.reason,
      steps: result.steps,
      interruptions: result.interruptions,
    }) + '\n');
  } finally {
    if (adbDevice && previousZen !== null) {
      await adbDevice.setZenMode(previousZen).catch(() => {});
    }
    if (adbDevice && previousTouches !== null) {
      await adbDevice.setShowTouches(previousTouches === '1' ? '1' : '0').catch(() => {});
    }
    adbDevice?.close();
  }

  // A passing inline prompt is saved as a case file, so you can rerun it with --test.
  if (inlinePrompt && result.verdict === 'PASS') {
    let caseName = args.caseName;
    // Asks for a test name unless --name was given. Enter keeps the default (a slug of the prompt).
    if (process.stdin.isTTY && !args.caseName) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const name = (await rl.question(`Test name? [${slugify(inlinePrompt)}] `)).trim();
        if (name) caseName = name;
      } finally {
        rl.close();
      }
    }
    // Steps go in as a numbered list, not one long line.
    const steps = await toSteps(inlinePrompt, apiKey);
    const casePath = await saveCaseFile({
      testsRoot: join('tests', args.platform ?? 'android'),
      prompt: steps,
      name: slugify(caseName ?? inlinePrompt),
      uses: chosenTemplates,
      settings: { platform: args.platform ?? 'android', appId: args.appId ?? '', maxSteps: args.maxSteps ?? 50, captures: !args.noCaptures },
    });
    console.log(`Saved case: ${casePath}`);
  }
  console.log(`steps=${result.steps} interruptions=${result.interruptions}`);
  return result.exitCode;
}

main().then(
  (code) => { process.exitCode = code; },
  (err) => { console.error(err); process.exitCode = 1; },
);
