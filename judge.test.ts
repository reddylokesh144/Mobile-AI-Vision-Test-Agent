import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTap, validateFinal, FINAL_CHECK_MODEL } from '../src/judge.ts';

const GOAL = '1. Open the Activity tab\n2. Check that the profile icon is visible';

function tapFetch(args: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ functionCall: { name: 'confirm_tap', args } }] } }],
  }), { status: 200 })) as typeof fetch;
}
const TAP_INPUT = { screenshot: Buffer.from('png'), elements: ['[1] "Done" at 500,900'], goal: GOAL, stepText: 'Finish', tap: 'tap "Done" at (500,900)' };

test('a tap check sends the tap only on an explicit ok:true', async () => {
  const yes = await checkTap(TAP_INPUT, { apiKey: 'k', fetchImpl: tapFetch({ ok: true, reason: 'Done is on screen' }) });
  assert.equal(yes.ok, true);
  const missing = await checkTap(TAP_INPUT, { apiKey: 'k', fetchImpl: tapFetch({ reason: 'no ok field' }) });
  assert.equal(missing.ok, false, 'a missing ok holds the tap');
  const text = await checkTap(TAP_INPUT, { apiKey: 'k', fetchImpl: tapFetch({ ok: 'true', reason: 'string, not boolean' }) });
  assert.equal(text.ok, false, 'a non-boolean ok holds the tap');
});

test('the tap judge is given the driver reasoning and its answer is read from that call', async () => {
  const seen: { body?: any } = {};
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    seen.body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'confirm_tap', args: { ok: true, reason: 'agree' } } }] } }] }), { status: 200 });
  }) as typeof fetch;
  const out = await checkTap({ ...TAP_INPUT, reasoning: 'The Done button is at the bottom, and step 2 asks to finish.' }, { apiKey: 'k', fetchImpl });
  assert.equal(out.ok, true);
  const text = seen.body.contents[0].parts.map((p: any) => p.text ?? '').join('\n');
  assert.match(text, /Driver's reasoning before the tap:\nThe Done button is at the bottom/);
});

test('the final check sends only the final screen to Sonnet and reads an explicit PASS', async () => {
  const seen: { url?: string; body?: any } = {};
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.url = url; seen.body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'validate_result', input: { verdict: 'PASS', reason: 'route polyline visible' } }] }), { status: 200 });
  }) as typeof fetch;
  const out = await validateFinal({ goal: GOAL, finalPng: Buffer.from('png'), driverReason: 'route saved' }, { apiKey: 'k', fetchImpl });
  assert.equal(out.verdict, 'PASS');
  assert.match(seen.url!, /api\.anthropic\.com\/v1\/messages$/);
  assert.equal(seen.body.model, FINAL_CHECK_MODEL);
  const images = seen.body.messages[0].content.filter((c: any) => c.type === 'image');
  assert.equal(images.length, 1, 'only the final screen is sent');
});

test('the final check is a FAIL unless Sonnet says PASS explicitly', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ content: [{ type: 'tool_use', name: 'validate_result', input: { verdict: 'yes', reason: 'x' } }] }), { status: 200 })) as typeof fetch;
  const out = await validateFinal({ goal: GOAL, finalPng: Buffer.from('png'), driverReason: '' }, { apiKey: 'k', fetchImpl });
  assert.equal(out.verdict, 'FAIL');
});
