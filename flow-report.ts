// Builds flow.html in a run folder: each step's screenshot with a marker where the agent tapped or swiped.
// Plain HTML, no image library needed. Marker positions use the same 0..1000 coordinates as the model.
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

interface ActEvent {
  step: number;
  capture?: number; // the saved screenshot for this action; absent for waits
  action: string;
  testStep?: number; // the numbered step of the test this action belongs to
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  label?: string;
  reason?: string;
  found?: string; // how the target was located, filled in from the audit
  decidedBy?: string; // which model made the decision
  text?: string;
}

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const pct = (v: number) => `${(v / 1000) * 100}%`;
const pad = (n: number) => String(n).padStart(3, '0');

function marker(a: ActEvent): string {
  if (a.x === undefined || a.y === undefined) return '';
  const start = `<div class="dot" style="left:${pct(a.x)};top:${pct(a.y)}"></div>`;
  if (a.action === 'swipe' && a.x2 !== undefined && a.y2 !== undefined) {
    const end = `<div class="dot end" style="left:${pct(a.x2)};top:${pct(a.y2)}"></div>`;
    return start + end;
  }
  return start;
}

function describe(a: ActEvent): string {
  if (a.action === 'tap') return `tap "${esc(a.label ?? '?')}"`;
  if (a.action === 'swipe') return 'swipe';
  if (a.action === 'type') return `type "${esc(a.text ?? '')}"`;
  if (a.action === 'open_url') return 'open link';
  return esc(a.action);
}

// Writes flow.html from the run's audit log. Returns the path, or null when there are no captures to show.
export async function writeFlowReport(outDir: string): Promise<string | null> {
  const auditText = await readFile(join(outDir, 'audit.jsonl'), 'utf8').catch(() => '');
  const events = auditText.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { event: string; [k: string]: unknown });
  // Only actions that have a saved screenshot can be shown (waits have none).
  const acts = (events.filter((e) => e.event === 'act') as unknown as ActEvent[]).filter((a) => a.capture !== undefined);
  const verdict = events.filter((e) => e.event === 'verdict').pop() as { verdict?: string; reason?: string } | undefined;
  if (acts.length === 0) return null;

  // Fill in, for each action: which model decided it, and how its target was found. Events after an act (up to the next
  // act) hold the tap or zoom attempts, and the decision event for the same step comes before it.
  const FOUND: Record<string, string> = {
    label: 'accessibility element label', ocr: 'OCR text on screen', coordinates: 'model coordinates',
    pinch: 'pinch gesture', double_tap: 'double-tap (zoom fallback)',
  };
  for (const a of acts) {
    const i = events.indexOf(a as unknown as { event: string; [k: string]: unknown });
    const dec = events.slice(0, i).reverse().find((e) => e.event === 'decision' && e.step === a.step) as { mode?: string } | undefined;
    a.decidedBy = dec?.mode === 'vision' ? 'vision model (screenshot)' : dec?.mode === 'text' ? 'text model (element list)' : undefined;
    const after = [];
    for (let j = i + 1; j < events.length && events[j].event !== 'act'; j++) after.push(events[j]);
    const attempts = after.filter((e) => e.event === 'tap_attempt' || e.event === 'zoom_attempt') as Array<{ method?: string; ok?: boolean; changed?: boolean }>;
    const won = attempts.find((e) => e.changed === true && e.ok !== false) ?? attempts.filter((e) => e.ok !== false).pop();
    if (won?.method) a.found = FOUND[won.method] ?? won.method;
  }

  const cards = acts.map((a) => `
    <figure>
      <div class="shot">
        <img src="capture_${pad(a.capture)}.png" alt="step ${a.step}">
        ${marker(a)}
      </div>
      <figcaption><b>Action ${a.step}</b>${a.testStep ? ` · test step ${a.testStep}` : ''}: ${describe(a)}<br>${esc(a.reason)}<br><i>Found by: ${esc(a.found ?? (['tap', 'long_press', 'double_tap', 'pinch_in', 'pinch_out'].includes(a.action) ? 'not recorded' : 'no target to find'))}${a.decidedBy ? ` · decided by: ${esc(a.decidedBy)}` : ''}</i></figcaption>
    </figure>`).join('\n');

  // The screen the run ended on, saved by the CLI as final.png. Shown after the step cards.
  const hasFinal = await access(join(outDir, 'final.png')).then(() => true, () => false);
  const finalShot = hasFinal ? `
  <div class="final">
    <div class="label"><b>Final screen</b></div>
    <img src="final.png" alt="final screen">
  </div>` : '';

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Run flow</title>
<style>
  body { font-family: -apple-system, sans-serif; margin: 24px; background: #fafafa; color: #111; }
  .verdict { font-size: 18px; margin-bottom: 16px; }
  .grid { display: flex; flex-wrap: wrap; gap: 20px; }
  figure { margin: 0; width: 240px; }
  .shot { position: relative; border: 1px solid #ccc; background: #fff; }
  .shot img { display: block; width: 100%; }
  .dot { position: absolute; width: 18px; height: 18px; margin: -9px 0 0 -9px; border-radius: 50%;
         background: rgba(255, 0, 0, 0.6); border: 2px solid #fff; box-shadow: 0 0 0 1px #900; }
  .dot.end { background: rgba(0, 120, 255, 0.6); box-shadow: 0 0 0 1px #024; }
  figcaption { font-size: 13px; margin-top: 6px; }
  .final { margin-bottom: 20px; width: 240px; }
  .final img { display: block; width: 100%; border: 1px solid #ccc; background: #fff; }
  .final .label { font-size: 13px; margin-bottom: 6px; }
</style></head>
<body>
  <div class="verdict"><b>${esc(verdict?.verdict ?? 'no verdict')}</b>: ${esc(verdict?.reason)}</div>
  <div class="grid">
${cards}
  </div>${finalShot}
</body></html>`;

  const path = join(outDir, 'flow.html');
  await writeFile(path, html);
  return path;
}
