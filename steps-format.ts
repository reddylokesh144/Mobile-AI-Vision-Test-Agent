// Splits a plain-English prompt into numbered steps for a saved case file. Uses one small text-only model call.
// If the call fails or the reply has no steps, the original text is kept, so saving never fails over this.
export const STEPS_MODEL = 'claude-haiku-5-5';

export function stepsRequest(prompt: string): string {
  return `Rewrite this test prompt as numbered steps, one action per step, in the same order and wording as the prompt. Keep every detail (names, values, what to assert). Do not add steps. Reply with only the numbered list.\n\nPrompt: ${prompt}`;
}

// Keeps only numbered lines ("1. ..."). Returns null when there are none.
export function parseSteps(reply: string): string | null {
  const lines = reply
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\d+[.)]\s+\S/.test(l))
    .map((l) => l.replace(/^(\d+)\)\s+/, '$1. '));
  return lines.length ? lines.join('\n') : null;
}

export async function toSteps(prompt: string, apiKey: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  try {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: STEPS_MODEL,
        max_tokens: 800,
        messages: [{ role: 'user', content: stepsRequest(prompt) }],
      }),
    });
    if (!res.ok) return prompt;
    const payload = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = payload.content?.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n') ?? '';
    return parseSteps(text) ?? prompt;
  } catch {
    return prompt;
  }
}
