// Reads the numbered steps out of a plain-English test, and matches quotes against them.

// The step's wording for a label, such as "Name tab" from "Tap the Name tab button". Falls back to the label.
export function stepPhrase(goal: string, label: string): string {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`${esc}(?:\\s+[A-Za-z][\\w-]*)?`, 'i').exec(goal);
  return m ? m[0] : label;
}

// The part each numbered step belongs to ("Part 1", "Part 2"), in the same order as numberedSteps. A goal with no part
// headers gives "" for every step, so the messages read as before.
export function stepParts(goal: string): string[] {
  const out: string[] = [];
  let current = '';
  for (const line of goal.split('\n')) {
    const header = /^\s*(Part \d+) of \d+/.exec(line);
    if (header) current = header[1];
    if (/^\s*\d+\.\s+\S/.test(line)) out.push(current);
  }
  return out;
}

// The numbered lines of the test, in order. Parts are read in the order they appear in the goal.
export function numberedSteps(goal: string): string[] {
  const out: string[] = [];
  for (const line of goal.split('\n')) {
    const m = /^\s*\d+\.\s+(.*\S)\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

// Indexes of the numbered steps a quote matches. A quote needs at least 15 characters, so a short word can't match by accident.
export function stepIndexes(quoted: string, steps: string[]): number[] {
  const norm = (t: string) => t.toLowerCase().replace(/^\s*(step\s*\d+\s*[:.)-]?|\d+[.)])\s*/i, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const q = norm(quoted);
  if (q.length < 15) return [];
  const hits: number[] = [];
  steps.forEach((s, i) => {
    const t = norm(s);
    if (t.includes(q) || (t.length >= 15 && q.includes(t))) hits.push(i);
  });
  return hits;
}
