// Per-step timing table from a run's audit.jsonl. Each "timing" event is one phase of one step, in milliseconds.
// Usage: node src/timing-report.ts runs/<run-folder>
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Columns in the order a step runs. Any other phase is shown after these.
const COLUMNS = [
  'screenshot', 'elements', 'ocr', 'elements+ocr', 'model_text', 'model_vision', 'model_escalation',
  'wait_stable', 'wait_target', 'act_tap', 'act_type', 'act_swipe', 'act_back', 'act_open_url', 'act_wait',
  'post_settle', 'wait_step_done', 'tap_check',
];

export interface TimingRow { step: number; phases: Record<string, number>; total: number }

export function timingRows(auditLines: string[]): TimingRow[] {
  const byStep = new Map<number, Record<string, number>>();
  for (const line of auditLines) {
    if (!line.trim()) continue;
    let ev: { event?: string; step?: number; what?: string; ms?: number };
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.event !== 'timing' || typeof ev.step !== 'number' || !ev.what || typeof ev.ms !== 'number') continue;
    const phases = byStep.get(ev.step) ?? {};
    // A phase can run more than once in a step (for example, two waits). Its time adds up.
    phases[ev.what] = (phases[ev.what] ?? 0) + ev.ms;
    byStep.set(ev.step, phases);
  }
  return [...byStep.entries()]
    .sort(([a], [b]) => a - b)
    .map(([step, phases]) => ({ step, phases, total: Object.values(phases).reduce((s, v) => s + v, 0) }));
}

// The phases that identify and confirm the element, as a share of the step, to see where the time went.
export function formatTimingTable(rows: TimingRow[]): string {
  if (rows.length === 0) return 'No timing events in this run.';
  const seen = new Set(rows.flatMap((r) => Object.keys(r.phases)));
  const extra = [...seen].filter((p) => !COLUMNS.includes(p)).sort();
  const cols = [...COLUMNS.filter((c) => seen.has(c)), ...extra];
  const header = ['step', ...cols, 'total'];
  const lines = rows.map((r) => [
    String(r.step),
    ...cols.map((c) => (r.phases[c] === undefined ? '-' : String(r.phases[c]))),
    String(r.total),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...lines.map((l) => l[i].length)));
  const fmt = (cells: string[]) => cells.map((c, i) => c.padStart(widths[i])).join('  ');
  const totals = cols.map((c) => rows.reduce((s, r) => s + (r.phases[c] ?? 0), 0));
  const grand = rows.reduce((s, r) => s + r.total, 0);
  return [
    'All times in milliseconds.',
    fmt(header),
    ...lines.map(fmt),
    fmt(['sum', ...totals.map(String), String(grand)]),
  ].join('\n');
}

async function main(): Promise<void> {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node src/timing-report.ts runs/<run-folder>');
    process.exit(2);
  }
  const text = await readFile(join(dir, 'audit.jsonl'), 'utf8');
  console.log(formatTimingTable(timingRows(text.split('\n'))));
}

if (process.argv[1] && process.argv[1].endsWith('timing-report.ts')) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
