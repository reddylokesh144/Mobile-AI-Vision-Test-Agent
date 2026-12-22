import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSelection, selectTemplates, type TemplateInfo } from '../src/template-select.ts';

const templates: TemplateInfo[] = [
  { name: 'signup/email-signup', description: 'Sign up with email' },
  { name: 'login/sign-in', description: 'Log in' },
];

test('parseSelection keeps only template names that exist', () => {
  assert.deepEqual(parseSelection('["signup/email-signup", "made/up"]', templates), ['signup/email-signup']);
  assert.deepEqual(parseSelection('Sure: ["login/sign-in"]', templates), ['login/sign-in']);
  assert.deepEqual(parseSelection('no json here', templates), []);
  assert.deepEqual(parseSelection('["bad json"', templates), []);
});

test('selectTemplates returns [] when the request fails, so a run is never blocked', async () => {
  const failing = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
  assert.deepEqual(await selectTemplates('sign up', templates, 'k', 'm', failing), []);
});
