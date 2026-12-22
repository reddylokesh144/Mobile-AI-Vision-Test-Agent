import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCaseText, templatePath, templatesDirFor } from '../src/test-file.ts';

test('parseCaseText reads settings, repeated uses, and the steps after ---', () => {
  const parsed = parseCaseText(
    'platform: ios\napp_id: com.x.y\nmax_steps: 20\ncaptures: no\nuses: a\nuses: b\n---\nTap Finish.',
  );
  assert.deepEqual(parsed.settings, { platform: 'ios', app_id: 'com.x.y', max_steps: 20, captures: false });
  assert.deepEqual(parsed.uses, ['a', 'b']);
  assert.equal(parsed.body, 'Tap Finish.');
});

test('parseCaseText rejects a missing separator, unknown keys, and empty steps', () => {
  assert.throws(() => parseCaseText('platform: ios\nTap Finish.'), /missing the ---/);
  assert.throws(() => parseCaseText('colour: red\n---\nTap.'), /unknown setting "colour"/);
  assert.throws(() => parseCaseText('max_steps: 0\n---\nTap.'), /max_steps must be a positive integer/);
  assert.throws(() => parseCaseText('platform: ios\n---\n   '), /no test steps/);
});

test('templatesDirFor and templatePath point at the shared templates folder', () => {
  assert.equal(templatePath('/x/templates', 'email-signup'), '/x/templates/email-signup.txt');
  assert.match(templatesDirFor('tests/new-user.txt'), /\/templates$/);
});

test('parseTemplateText keeps the steps after --- and accepts a description header', async () => {
  const { parseTemplateText } = await import('../src/test-file.ts');
  assert.equal(parseTemplateText('description: d\n---\n1. Tap A.'), '1. Tap A.');
  assert.equal(parseTemplateText('Plain text template.'), 'Plain text template.');
  assert.throws(() => parseTemplateText('platform: ios\n---\n1. Tap A.'), /only accept a "description:" header/);
});

test('joinParts tells the model how many parts there are, so a template end is not the test end', async () => {
  const { joinParts } = await import('../src/test-file.ts');
  assert.equal(joinParts([{ label: 'x', text: 'only part' }]), 'only part');
  const goal = joinParts([{ label: 'template "email-signup", run first', text: '1. Sign up.' }, { label: 'own steps', text: '1. Open the map.' }]);
  assert.match(goal, /This test has 2 parts/);
  assert.match(goal, /Part 1 of 2 \(template "email-signup", run first\):\n1\. Sign up\./);
  assert.match(goal, /Part 2 of 2 \(own steps\):\n1\. Open the map\./);
});
