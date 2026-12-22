import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCommand, findOnPath } from '../src/run-command.ts';
import { DeviceError } from '../src/types.ts';

test('a missing tool gives a readable message that says what to install', async () => {
  await assert.rejects(
    runCommand('definitely-not-a-real-tool-xyz', ['--version'], 2_000),
    (err: unknown) => err instanceof DeviceError && /not found on PATH/.test((err as Error).message),
  );
});

test('findOnPath returns null for a tool that does not exist', async () => {
  assert.equal(await findOnPath('definitely-not-a-real-tool-xyz'), null);
});
