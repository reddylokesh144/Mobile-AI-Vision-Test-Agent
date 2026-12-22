// On-device text recognition for --ocr. Uses Apple's Vision framework through a small Swift helper, compiled once
// into the user's cache folder. Screenshots come from the Mac for both iOS and Android, so one path serves both.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './run-command.ts';

export interface OcrLine {
  text: string;
  x: number; // top-left corner, 0..1 of the image
  y: number;
  w: number;
  h: number;
  confidence: number;
}

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), 'ocr', 'vision-ocr.swift');
const CACHE_DIR = join(homedir(), 'Library', 'Caches', 'mobile-vision-agent');

// Compiles the helper the first time it is needed. Later runs reuse the binary.
export async function ensureOcrBinary(): Promise<string> {
  const bin = join(CACHE_DIR, 'vision-ocr');
  if (existsSync(bin)) return bin;
  await mkdir(CACHE_DIR, { recursive: true });
  await runCommand('swiftc', ['-O', SOURCE, '-o', bin], 300_000);
  return bin;
}

export async function recognizeText(png: Buffer, bin: string): Promise<OcrLine[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ocr-'));
  const file = join(dir, 'screen.png');
  try {
    await writeFile(file, png);
    const out = (await runCommand(bin, [file], 30_000)).toString('utf8');
    return JSON.parse(out) as OcrLine[];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Lines for the model, with the same 0..1000 coordinates it uses for taps.
export function formatOcr(lines: OcrLine[]): string[] {
  return lines
    .filter((l) => l.text.trim() !== '')
    .map((l) => `"${l.text.trim()}" at ${Math.round(l.x * 1000)},${Math.round(l.y * 1000)}`);
}

// Every text box that matches the label, as centres (0..1000). Used when the same word appears in more than one place.
export function findAllTextTargets(lines: OcrLine[], label: string): Array<{ x: number; y: number }> {
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const want = norm(label);
  const out: Array<{ x: number; y: number }> = [];
  for (const line of lines) {
    const text = norm(line.text);
    if (text.length < 3 || line.confidence < 0.3) continue;
    const exact = text === want;
    const shortVariant = text.includes(want) && text.length <= want.length * 1.5 + 2;
    const partOfLabel = want.includes(text) && text.length >= 8 && text.length >= want.length * 0.6;
    if (!(exact || shortVariant || partOfLabel)) continue;
    out.push({ x: Math.round((line.x + line.w / 2) * 1000), y: Math.round((line.y + line.h / 2) * 1000) });
  }
  return out;
}

// Finds the screen position of a label in the OCR lines, as the centre of the best matching text box (0..1000).
// Matching is by text containment in either direction, ignoring case and spacing. Short or unsure reads are skipped.
export function findTextTarget(lines: OcrLine[], label: string): { x: number; y: number } | null {
  const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const want = norm(label);
  let best: { line: OcrLine; score: number } | null = null;
  for (const line of lines) {
    const text = norm(line.text);
    if (text.length < 3 || line.confidence < 0.3) continue;
    // A match is the label itself or a close variant. A longer line that only contains the label (an upsell's
    // promo line, or a toast that repeats the control's word) is not the control. Matching it once caused a purchase tap.
    const exact = text === want;
    const shortVariant = text.includes(want) && text.length <= want.length * 1.5 + 2;
    const partOfLabel = want.includes(text) && text.length >= 8 && text.length >= want.length * 0.6;
    const hit = exact || shortVariant || partOfLabel;
    if (!hit) continue;
    if (!best || text.length > best.score) best = { line, score: text.length };
  }
  if (!best) return null;
  const { x, y, w, h } = best.line;
  return { x: Math.round((x + w / 2) * 1000), y: Math.round((y + h / 2) * 1000) };
}
