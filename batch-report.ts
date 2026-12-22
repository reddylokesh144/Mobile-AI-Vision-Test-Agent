// Batch report for `--test all` (or a list of tests): one row per test with its verdict, time, steps, model calls and first
// guard, plus the totals. Saved as report.md (a table) and results.json, next to the full console log.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface BatchRow {
  test: string;
  verdict: string;        // PASS, FAIL, HALT, SETUP ERROR, or ERROR
  exitCode: number;
  durationMs?: number;
  steps?: number;
  modelCalls?: string;    // "text 4, vision 2"
  firstGuard?: string;    // "step 5 order_rejected"
  reason?: string;
  runDir?: string;        // the run's folder, where its audit.jsonl and screenshots are
  attempt?: number;      // which repeat of the test this is (1 when not repeated)
}

export function formatMs(ms: number | undefined): string {
  if (ms === undefined) return '-';
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
}

export function totals(rows: BatchRow[]): Record<string, number> {
  const out: Record<string, number> = { total: rows.length };
  for (const r of rows) out[r.verdict] = (out[r.verdict] ?? 0) + 1;
  out.totalMs = rows.reduce((sum, r) => sum + (r.durationMs ?? 0), 0);
  return out;
}

// Per test: run count, pass count, and the spread of steps and time. A test that only sometimes passes is flaky.
export interface PassRate { test: string; runs: number; passes: number; passRate: number; stepsMin?: number; stepsMax?: number; medianMs?: number }

export function passRates(rows: BatchRow[]): PassRate[] {
  const byTest = new Map<string, BatchRow[]>();
  for (const r of rows) byTest.set(r.test, [...(byTest.get(r.test) ?? []), r]);
  return [...byTest].map(([test, runs]) => {
    const steps = runs.map((r) => r.steps).filter((n): n is number => n !== undefined).sort((a, b) => a - b);
    const times = runs.map((r) => r.durationMs).filter((n): n is number => n !== undefined).sort((a, b) => a - b);
    const passes = runs.filter((r) => r.verdict === 'PASS').length;
    return {
      test,
      runs: runs.length,
      passes,
      passRate: runs.length ? passes / runs.length : 0,
      stepsMin: steps[0],
      stepsMax: steps[steps.length - 1],
      medianMs: times.length ? times[Math.floor(times.length / 2)] : undefined,
    };
  });
}

export function markdown(rows: BatchRow[]): string {
  const t = totals(rows);
  const lines = [
    `# Batch report`,
    '',
    `${t.total} tests: ${t.PASS ?? 0} passed, ${t.FAIL ?? 0} failed, ${t.HALT ?? 0} halted, ${(t['SETUP ERROR'] ?? 0) + (t.ERROR ?? 0)} setup errors. Total time ${formatMs(t.totalMs)}.`,
    '',
    '| Test | Verdict | Time | Steps | Model calls | First guard | Reason | Run folder |',
    '|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.test} | ${r.verdict} | ${formatMs(r.durationMs)} | ${r.steps ?? '-'} | ${r.modelCalls ?? '-'} | ${r.firstGuard ?? '-'} | ${(r.reason ?? '').replace(/\|/g, '/').slice(0, 200)} | ${r.runDir ?? '-'} |`),
    '',
    '## Pass rate per test',
    '',
    '| Test | Passed | Pass rate | Steps (min-max) | Median time |',
    '|---|---|---|---|---|',
    ...passRates(rows).map((p) => `| ${p.test} | ${p.passes}/${p.runs} | ${Math.round(p.passRate * 100)}% | ${p.stepsMin ?? '-'}-${p.stepsMax ?? '-'} | ${formatMs(p.medianMs)} |`),
    '',
  ];
  return lines.join('\n');
}

// Writes the report next to the batch's console log: report.md for reading, results.json for scripts.
// One line per batch goes to trend.jsonl (verdict, steps and time for each test), so batches can be compared over time.
export function trendLine(batch: string, rows: BatchRow[]): string {
  return JSON.stringify({ batch, totals: totals(rows), tests: rows.map((r) => ({ test: r.test, verdict: r.verdict, steps: r.steps ?? null, durationMs: r.durationMs ?? null })) });
}

export async function writeBatchReport(dir: string, rows: BatchRow[]): Promise<void> {
  await writeFile(join(dir, 'report.md'), markdown(rows));
  await writeFile(join(dir, 'results.json'), JSON.stringify({ totals: totals(rows), rows }, null, 2));
}
