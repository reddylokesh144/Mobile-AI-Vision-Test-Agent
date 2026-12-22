import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GeminiVision, toGeminiSchema } from '../src/gemini-vision.ts';
import { TOOL } from '../src/claude-vision.ts';
import { ContractError, type VisionInput } from '../src/types.ts';

const input: VisionInput = {
  goal: 'Open Settings',
  screenshot: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  elements: [{ index: 0, label: 'Settings', kind: 'Button', clickable: true, x: 500, y: 100 }],
  history: [],
  step: 1,
  maxSteps: 10,
};

function fakeFetch(response: unknown, status = 200, capture?: { url?: string; init?: RequestInit }): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    if (capture) { capture.url = url; capture.init = init; }
    return new Response(JSON.stringify(response), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

test('toGeminiSchema upper-cases type names and keeps the rest of the schema', () => {
  const converted = toGeminiSchema(TOOL.input_schema) as { type: string; properties: Record<string, { type: string; enum?: string[] }> };
  assert.equal(converted.type, 'OBJECT');
  assert.equal(converted.properties.x.type, 'NUMBER');
  assert.equal(converted.properties.element_index.type, 'INTEGER');
  assert.deepEqual(converted.properties.action.enum, ['tap', 'type', 'swipe', 'back', 'wait', 'open_url', 'done', 'fail', 'long_press', 'double_tap', 'pinch_in', 'pinch_out', 'relaunch', 'set_location']);
});

test('GeminiVision sends the image, forces the device_action call, and parses the reply', async () => {
  const capture: { url?: string; init?: RequestInit } = {};
  const reply = {
    candidates: [{ content: { parts: [{ functionCall: { name: 'device_action', args: { action: 'tap', element_index: 0, is_interruption: false, interruption_type: 'none', reason: 'open settings' } } }] } }],
  };
  const model = new GeminiVision({ apiKey: 'test-key', model: 'gemini-test', fetchImpl: fakeFetch(reply, 200, capture) });
  const decision = await model.decide(input);

  assert.equal(decision.action, 'tap');
  assert.equal(decision.element_index, 0);
  assert.match(capture.url!, /models\/gemini-test:generateContent$/);
  const headers = capture.init!.headers as Record<string, string>;
  assert.equal(headers['x-goog-api-key'], 'test-key');
  const body = JSON.parse(capture.init!.body as string);
  assert.equal(body.contents[0].parts[0].inline_data.mime_type, 'image/png');
  assert.equal(body.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.deepEqual(body.toolConfig.functionCallingConfig.allowedFunctionNames, ['device_action']);
});

test('GeminiVision throws ContractError when the reply has no device_action call', async () => {
  const model = new GeminiVision({ apiKey: 'k', fetchImpl: fakeFetch({ candidates: [{ content: { parts: [{ text: 'hello' }] } }] }) });
  await assert.rejects(model.decide(input), ContractError);
});

test('GeminiVision reports HTTP errors as a run error, not a wrong action', async () => {
  const model = new GeminiVision({ apiKey: 'k', fetchImpl: fakeFetch({ error: 'quota' }, 429) });
  await assert.rejects(model.decide(input), /Gemini API 429/);
});
