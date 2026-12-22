// Picks reusable templates for a plain-English test prompt. One small text-only model call sees the list of
// templates (name and description) and returns the names that apply. Any name not in the list gets dropped, so the
// model can't make one up.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface TemplateInfo {
  name: string; // template file name without .txt, e.g. "email-signup"
  description: string;
}

// Lists every template in templates/, including platform folders (templates/android/, templates/ios/).
// A file with no "description:" line (for example a shared context file) is not offered for selection, so the
// model only picks real templates. Names carry their folder: "android/email-signup".
export async function listTemplates(templatesDir: string, platform?: string): Promise<TemplateInfo[]> {
  const out: TemplateInfo[] = [];
  const files: string[] = [];
  let entries: import('node:fs').Dirent[] = [];
  try {
    entries = await readdir(templatesDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isFile() && entry.name.endsWith('.txt')) {
      files.push(entry.name);
    } else if (entry.isDirectory() && (!platform || entry.name === platform)) {
      // Only the folder for the platform being run; other platforms' templates would not apply.
      const inner = await readdir(join(templatesDir, entry.name)).catch(() => [] as string[]);
      for (const f of inner.filter((n) => n.endsWith('.txt')).sort()) files.push(`${entry.name}/${f}`);
    }
  }
  for (const rel of files) {
    const text = await readFile(join(templatesDir, rel), 'utf8');
    const line = text.split(/\r?\n/).find((l) => l.trim().startsWith('description:'));
    if (!line) continue;
    out.push({
      name: rel.replace(/\.txt$/, ''),
      description: line.slice(line.indexOf(':') + 1).trim(),
    });
  }
  return out;
}

export function selectionPrompt(prompt: string, templates: TemplateInfo[]): string {
  const list = templates.map((t) => `- ${t.name}: ${t.description}`).join('\n');
  return `Test prompt: ${prompt}\n\nAvailable templates:\n${list}\n\nWhich templates should be used for this test prompt? Reply with only a JSON array of template names from the list, for example ["signup/email-signup"]. Use [] if none apply.`;
}

// Parses the model's reply and keeps only names that exist in the template list.
export function parseSelection(reply: string, templates: TemplateInfo[]): string[] {
  const match = reply.match(/\[[\s\S]*?\]/);
  if (!match) return [];
  let names: unknown;
  try {
    names = JSON.parse(match[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(names)) return [];
  const known = new Set(templates.map((t) => t.name));
  return names.filter((n): n is string => typeof n === 'string' && known.has(n));
}

// Asks the model which templates apply. Returns [] on any failure, so a bad reply never blocks a run.
export async function selectTemplates(
  prompt: string,
  templates: TemplateInfo[],
  apiKey: string,
  model: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  if (templates.length === 0) return [];
  try {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model,
        max_tokens: 200,
        messages: [{ role: 'user', content: selectionPrompt(prompt, templates) }],
      }),
    });
    if (!res.ok) return [];
    const payload = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = payload.content?.find((b) => b.type === 'text')?.text ?? '';
    return parseSelection(text, templates);
  } catch {
    return [];
  }
}
