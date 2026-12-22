// Vision grounding with Google Gemini. Same prompt, action tool and contract as the Claude
// provider, so the two can be compared run for run.
import { parseDecision } from './decision-contract.ts';
import { buildUserText, SYSTEM_PROMPT, TOOL } from './claude-vision.ts';
import { ContractError, type Decision, type VisionInput, type VisionModel } from './types.ts';

// Check the current model ids in Google AI Studio before relying on this default.
export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

// Gemini's function schema uses upper-case type names (OBJECT, STRING, ...). Convert the shared schema.
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (typeof schema !== 'object' || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'type' && typeof value === 'string') out[key] = value.toUpperCase();
    else if (key === 'properties' && typeof value === 'object' && value !== null) {
      out[key] = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toGeminiSchema(v)]));
    } else out[key] = toGeminiSchema(value);
  }
  return out;
}

export interface GeminiOptions {
  apiKey: string;
  model?: string;
  maxOutputTokens?: number;
  fetchImpl?: typeof fetch;
}

interface GeminiPart {
  text?: string;
  functionCall?: { name?: string; args?: unknown };
}

export class GeminiVision implements VisionModel {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly maxOutputTokens: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: GeminiOptions) {
    this.apiKey = opts.apiKey;
    this.model = opts.model ?? GEMINI_DEFAULT_MODEL;
    this.maxOutputTokens = opts.maxOutputTokens ?? 1024;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async decide(input: VisionInput): Promise<Decision> {
    const body = {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [
        {
          role: 'user',
          parts: [
            ...(input.screenshot ? [{ inline_data: { mime_type: 'image/png', data: input.screenshot.toString('base64') } }] : []),
            { text: buildUserText(input) },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            { name: TOOL.name, description: TOOL.description, parameters: toGeminiSchema(TOOL.input_schema) },
          ],
        },
      ],
      // Force the model to answer with the device_action call, the same as tool_choice on Claude.
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [TOOL.name] } },
      generationConfig: { maxOutputTokens: this.maxOutputTokens, temperature: 0 },
    };

    const url = `${API_BASE}/${encodeURIComponent(this.model)}:generateContent`;
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      // Throw so the run ends as FAIL with the status, instead of quietly taking a wrong action.
      const detail = await res.text().catch(() => '');
      throw new Error(`Gemini API ${res.status}: ${detail.slice(0, 300)}`);
    }

    const payload = (await res.json()) as { candidates?: Array<{ content?: { parts?: GeminiPart[] } }> };
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const call = parts.find((p) => p.functionCall?.name === TOOL.name)?.functionCall;
    if (!call) throw new ContractError('model returned no device_action function call');
    return parseDecision(call.args);
  }
}
