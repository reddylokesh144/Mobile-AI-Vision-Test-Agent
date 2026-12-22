// Turns token counts into dollars per model, so a run can show what each part cost.
import type { Usage } from './claude-vision.ts';

export interface Price {
  input: number; // USD per million tokens
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

// Prices come from third-party pricing reports (Dec 2026), not Anthropic's pricing page. Check them before trusting the totals.
// Prompts stay under 100K tokens, so the higher long-context tier never kicks in.
export const PRICES: Record<string, Price> = {
  'claude-haiku-5-5': { input: 0.10, output: 0.50, cacheWrite: 0.125, cacheRead: 0.01 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.10 },
  // The Gemini judge (gemini-3.5-flash-lite) has no price yet. Add one after checking Google's pricing page.
  // Until then the run prints "no price for this model" for the judge.
};

// Returns the dollar cost of one call, or null when the model has no price in the table.
export function costUsd(model: string, u: Usage): number | null {
  const p = PRICES[model];
  if (!p) return null;
  const m = 1_000_000;
  return ((u.input_tokens ?? 0) * p.input
    + (u.output_tokens ?? 0) * p.output
    + (u.cache_creation_input_tokens ?? 0) * p.cacheWrite
    + (u.cache_read_input_tokens ?? 0) * p.cacheRead) / m;
}

export interface Bucket {
  model: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  cost_usd: number | null;
}

// Adds one call to a bucket. If the bucket sees a model with no price, its cost is null, not zero.
export function addCall(bucket: Bucket | undefined, model: string, u: Usage): Bucket {
  const b: Bucket = bucket ?? {
    model, calls: 0, input_tokens: 0, output_tokens: 0,
    cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cost_usd: 0,
  };
  const c = costUsd(model, u);
  b.calls += 1;
  b.input_tokens += u.input_tokens ?? 0;
  b.output_tokens += u.output_tokens ?? 0;
  b.cache_creation_input_tokens += u.cache_creation_input_tokens ?? 0;
  b.cache_read_input_tokens += u.cache_read_input_tokens ?? 0;
  b.cost_usd = c === null || b.cost_usd === null ? null : b.cost_usd + c;
  return b;
}
