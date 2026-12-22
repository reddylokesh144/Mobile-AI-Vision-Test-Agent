import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSteps, toSteps } from '../src/steps-format.ts';

test('parseSteps keeps numbered lines and drops the rest', () => {
  const reply = 'Here you go:\n1. Open the map\n2) Tap the pencil icon\nthanks';
  assert.equal(parseSteps(reply), '1. Open the map\n2. Tap the pencil icon');
});

test('parseSteps returns null when there are no numbered lines', () => {
  assert.equal(parseSteps('no list here'), null);
});

test('toSteps falls back to the original prompt when the request fails', async () => {
  const fail = (async () => new Response('err', { status: 500 })) as unknown as typeof fetch;
  assert.equal(await toSteps('Open the map and tap save', 'k', fail), 'Open the map and tap save');
});
