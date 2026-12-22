// Reads result.json from each run in a compare folder and prints one line per mode.
// Usage: node scripts/summarize-compare.mjs <compare-dir>
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const modes = ['default', 'full-vision'];
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

console.log('mode         runs  pass  median time  median steps  median cost');
for (const mode of modes) {
  const modeDir = join(dir, mode);
  if (!existsSync(modeDir)) continue;
  const runs = [];
  for (const run of readdirSync(modeDir)) {
    const file = join(modeDir, run, 'result.json');
    if (!existsSync(file)) continue;
    const r = JSON.parse(readFileSync(file, 'utf8'));
    const cost = Object.values(r.cost || {}).reduce((sum, b) => sum + (b.cost_usd || 0), 0);
    runs.push({ verdict: r.verdict, ms: r.durationMs || 0, steps: r.steps || 0, cost, reason: r.reason || '' });
  }
  if (!runs.length) continue;
  const pass = runs.filter((r) => r.verdict === 'PASS').length;
  const secs = Math.round(median(runs.map((r) => r.ms)) / 1000);
  console.log(
    `${mode.padEnd(12)} ${String(runs.length).padEnd(5)} ${String(pass).padEnd(5)} ${(secs + 's').padStart(11)}  ${String(median(runs.map((r) => r.steps))).padStart(12)}  $${median(runs.map((r) => r.cost)).toFixed(3)}`,
  );
  for (const r of runs.filter((r) => r.verdict !== 'PASS')) console.log(`  not passed: ${r.reason.slice(0, 140)}`);
}
