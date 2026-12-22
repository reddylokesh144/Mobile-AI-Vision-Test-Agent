import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recentCrashReports, isForApp, appFatalBlocks } from '../src/crash-logs.ts';

test('only crash reports written after the run started are kept', () => {
  const entries = [
    { name: 'report-212000.ips', mtimeMs: 2000 },
    { name: 'report-200000.ips', mtimeMs: 500 }, // before the run
    { name: 'report-212500.txt', mtimeMs: 2500 }, // not a report
  ];
  assert.deepEqual(recentCrashReports(entries, 1000), ['report-212000.ips']);
});

test('a report belongs to the app when its header bundle ID is the app\'s', () => {
  const header = '{"app_name":"MyApp","bundleID":"com.example.app","bug_type":"309"}';
  assert.equal(isForApp(header, 'com.example.app'), true);
  assert.equal(isForApp(header, 'com.other.App'), false);
  assert.equal(isForApp('not json', 'com.example.app'), false);
});

const APP = 'com.example.staging';
const toolingCrash = 'E AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: java.lang.IllegalStateException: already registered\nE AndroidRuntime: \tat com.android.commands.uiautomator.DumpCommand.run(DumpCommand.java:78)\n';
const otherProcessCrash = 'E AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: Process: com.google.android.gms, PID: 9\nE AndroidRuntime: java.lang.NullPointerException\n';
const appCrash = 'E AndroidRuntime: FATAL EXCEPTION: main\nE AndroidRuntime: Process: com.example.staging, PID: 1\nE AndroidRuntime: java.lang.NullPointerException\n';

test('appFatalBlocks keeps only the app under test', () => {
  assert.equal(appFatalBlocks(toolingCrash + otherProcessCrash + appCrash, APP), appCrash.trim());
});

test('appFatalBlocks reports nothing when the crash belongs to another process or the tooling', () => {
  assert.equal(appFatalBlocks(toolingCrash, APP), '');
  assert.equal(appFatalBlocks(otherProcessCrash, APP), '');
});

test('appFatalBlocks keeps the buffer header with an app crash and drops a header-only block', () => {
  const out = appFatalBlocks('--------- beginning of crash\n' + appCrash, APP);
  assert.match(out, /Process: com\.example\.staging/);
  assert.equal(appFatalBlocks('--------- beginning of crash\n' + toolingCrash, APP), '');
});

test('appFatalBlocks does not match a package that only starts with the app ID', () => {
  const longer = appCrash.replace('com.example.staging,', 'com.example.stagingX,');
  assert.equal(appFatalBlocks(longer, APP), '');
});
