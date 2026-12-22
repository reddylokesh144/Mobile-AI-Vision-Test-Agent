import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAction } from '../src/safety-gate.ts';
import type { Decision } from '../src/types.ts';

const base = { is_interruption: false, interruption_type: 'none' as const, reason: 'test' };
const tap = (label: string, extra: Partial<Decision> = {}): Decision => ({
  ...base, action: 'tap', x: 500, y: 500, target_label: label, ...extra,
});

test('safety gate blocks destructive taps unless the goal names them', () => {
  assert.equal(checkAction(tap('Delete all data'), 'Open Settings').allowed, false);
  assert.equal(checkAction(tap('Delete all data'), 'Delete the note titled milk').allowed, true);
  assert.equal(checkAction(tap('Open note'), 'Open Settings').allowed, true);
});

test('safety gate allows only benign dismissals of interruptions', () => {
  const interruption = (label: string) => ({ ...tap(label), is_interruption: true, interruption_type: 'upsell' as const });
  assert.equal(checkAction(interruption('Close'), 'Open Settings').allowed, true);
  assert.equal(checkAction(interruption('Not now'), 'Open Settings').allowed, true);
  assert.equal(checkAction(interruption('Go Pro $9.99/mo'), 'Open Settings').allowed, false);
});

test('safety gate catches destructive intent even when is_interruption is false', () => {
  const sneaky = tap('Clear all notes', { reason: 'storage full, clear all to continue' });
  assert.equal(checkAction(sneaky, 'Open Settings').allowed, false);
});

test('safety gate allows an icon-only close button when the reason names it', () => {
  const d = { action: 'tap', x: 80, y: 60, is_interruption: true, interruption_type: 'upsell', target_label: '', reason: 'Tapping the top-left close button to dismiss the upsell' } as Decision;
  assert.equal(checkAction(d, 'Search for a trail').allowed, true);
});

const prompt = (label: string) =>
  ({ action: 'tap', x: 500, y: 500, is_interruption: true, interruption_type: 'permission', target_label: label, reason: 'permission prompt' }) as Decision;

test('safety gate accepts a location grant when the goal asks for permissions', () => {
  assert.equal(checkAction(prompt('Allow While Using App'), 'accept location permissions').allowed, true);
});

test('safety gate blocks a permission grant the goal did not ask for, and any denial', () => {
  assert.equal(checkAction(prompt('Allow While Using App'), 'search for a trail').allowed, false);
  assert.equal(checkAction(prompt("Don't Allow"), 'accept location permissions').allowed, false);
});
