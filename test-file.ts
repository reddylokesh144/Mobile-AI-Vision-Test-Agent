// Test case files. A case lives in tests/<name>.txt and is built from:
//   - templates/<x>.txt  reusable steps, pulled in with `uses: <x>` (in the order written)
//   - the case body, after the `---` line
import { readFile } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';

export interface CaseSettings {
  platform?: 'android' | 'ios';
  app_id?: string;
  max_steps?: number;
  captures?: boolean;
}

export interface CaseFile {
  settings: CaseSettings;
  uses: string[];
  body: string;
}

const SETTING_KEYS = new Set(['platform', 'app_id', 'max_steps', 'captures', 'uses']);

// Parses a case file's text. Header lines are `key: value`; everything after `---` is the test steps.
export function parseCaseText(text: string, source = 'case file'): CaseFile {
  const lines = text.split(/\r?\n/);
  const sep = lines.indexOf('---');
  if (sep === -1) throw new Error(`${source}: missing the --- line that separates settings from steps`);

  const settings: CaseSettings = {};
  const uses: string[] = [];
  for (const raw of lines.slice(0, sep)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) throw new Error(`${source}: expected "key: value", got "${line}"`);
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!SETTING_KEYS.has(key)) throw new Error(`${source}: unknown setting "${key}"`);
    switch (key) {
      case 'platform':
        if (value !== 'android' && value !== 'ios') throw new Error(`${source}: platform must be android or ios`);
        settings.platform = value;
        break;
      case 'app_id':
        settings.app_id = value;
        break;
      case 'max_steps': {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1) throw new Error(`${source}: max_steps must be a positive integer`);
        settings.max_steps = n;
        break;
      }
      case 'captures':
        if (value !== 'yes' && value !== 'no') throw new Error(`${source}: captures must be yes or no`);
        settings.captures = value === 'yes';
        break;
      case 'uses':
        if (value === '') throw new Error(`${source}: uses needs a template name`);
        uses.push(value);
        break;
    }
  }

  const body = lines.slice(sep + 1).join('\n').trim();
  if (body === '') throw new Error(`${source}: no test steps after the --- line`);
  return { settings, uses, body };
}

// Resolves one `uses:` value to a template path: templates/<use>.txt.
export function templatePath(templatesDir: string, use: string): string {
  return join(templatesDir, `${use}.txt`);
}

// Parses a template: optional `description:` header lines, a `---` line, then the numbered steps.
// A template with no `---` line is plain text and is used as-is.
export function parseTemplateText(text: string, source = 'template'): string {
  const lines = text.split(/\r?\n/);
  const sep = lines.indexOf('---');
  if (sep === -1) return text.trim();
  for (const raw of lines.slice(0, sep)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1 || line.slice(0, colon).trim() !== 'description') {
      throw new Error(`${source}: templates only accept a "description:" header, got "${line}"`);
    }
  }
  const body = lines.slice(sep + 1).join('\n').trim();
  if (body === '') throw new Error(`${source}: no steps after the --- line`);
  return body;
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return (await readFile(path, 'utf8')).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

// The templates folder sits next to the tests folder: tests/<name>.txt -> templates/.
// Walks up from the case to find tests/, so cases can also sit in
// platform folders: tests/android/<name>.txt -> templates/.
export function templatesDirFor(casePath: string): string {
  let dir = dirname(resolve(casePath));
  while (basename(dir) !== 'tests' && dirname(dir) !== dir) dir = dirname(dir);
  if (basename(dir) === 'tests') return join(dirname(dir), 'templates');
  return join(dirname(resolve(casePath)), '..', 'templates');
}

// Builds the full goal sent to the model: each template in the order it is listed, then the case steps.
export async function loadCase(casePath: string): Promise<{ goal: string; settings: CaseSettings }> {
  const parsed = parseCaseText(await readFile(casePath, 'utf8'), casePath);
  const templatesDir = templatesDirFor(casePath);

  const parts: Part[] = [];
  for (const use of parsed.uses) {
    const path = templatePath(templatesDir, use);
    const raw = await readOptional(path);
    if (raw === null) throw new Error(`${casePath}: template "${use}" not found at ${path}`);
    parts.push({ label: `template "${use}", run first`, text: parseTemplateText(raw, path) });
  }

  parts.push({ label: 'this test\'s own steps, run after the parts above', text: parsed.body });
  return { goal: joinParts(parts), settings: parsed.settings };
}

// Joins the parts into one goal, in order. Each template runs first, then the case's own steps.
// With more than one part, the goal says so, so the model does not treat the end of a template as the end of the test.
export interface Part {
  label: string; // what the part is, for example template "email-signup" (run first)
  text: string;
}

export function joinParts(parts: Part[]): string {
  if (parts.length <= 1) return parts.map((p) => p.text).join('\n\n');
  const guide = `This test has ${parts.length} parts, to be run in this order. Finish each part before starting the next. `
    + 'Do not report done after a template: continue with the parts after it. Report done only when the last step of the last part is complete.';
  return [guide, ...parts.map((p, i) => `Part ${i + 1} of ${parts.length} (${p.label}):\n${p.text}`)].join('\n\n');
}

// Turns a prompt into a file-name slug, for example "Add a route to Angels Landing" -> "add-a-route-to-angels-landing".
export function slugify(text: string, maxWords = 6): string {
  const words = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  return words.slice(0, maxWords).join('-') || 'case';
}

// Writes a case file for a prompt that passed. The file keeps the prompt as its steps and lists the templates
// it used with `uses:`, so it can be rerun with --test. Never overwrites: a taken name gets -2, -3, and so on.
export async function saveCaseFile(opts: {
  testsRoot: string;
  prompt: string;
  name?: string; // file name without .txt; defaults to a slug of the prompt
  uses: string[];
  settings: { platform: string; appId: string; maxSteps: number; captures: boolean };
}): Promise<string> {
  const { writeFile, mkdir, access } = await import('node:fs/promises');
  const dir = opts.testsRoot;
  await mkdir(dir, { recursive: true });
  const base = slugify(opts.name ?? opts.prompt);
  let name = base;
  for (let n = 2; ; n++) {
    try {
      await access(join(dir, `${name}.txt`));
      name = `${base}-${n}`;
    } catch {
      break;
    }
  }
  const header = [
    `platform: ${opts.settings.platform}`,
    `app_id: ${opts.settings.appId}`,
    `max_steps: ${opts.settings.maxSteps}`,
    `captures: ${opts.settings.captures ? 'yes' : 'no'}`,
    ...opts.uses.map((u) => `uses: ${u}`),
  ];
  const path = join(dir, `${name}.txt`);
  await writeFile(path, `${header.join('\n')}\n---\n${opts.prompt.trim()}\n`);
  return path;
}
