// Reads a run's audit log and says where the time went, which guards held or refused actions, and what the last
// actions were. Written to summary.json and printed after each run, so a failed run can be read without opening the logs.

export interface AuditEvent { ts?: string; event: string; step?: number; [k: string]: unknown }

export interface Triage {
  verdict?: string;
  steps: number;                  // steps the loop took, from the last step number seen
  deviceActions: number;          // actions actually sent to the device
  modelCalls: Record<string, number>;   // text, vision, escalation, tap_check, final
  modelMs: Record<string, number>;      // time per model kind
  timeMs: Record<string, number>;       // time per phase: screenshot, elements, decision, etc.
  guards: Record<string, number>;       // how often each guard held, refused or rejected an action
  firstGuard?: { step: number; event: string; detail: string };
  lastActions: string[];          // the last 8 actions sent, in order
  failure?: string;               // the reason the run ended, if it failed
}

// Events that stop an action from being sent. Each one names the guard that fired.
const GUARD_EVENTS = new Set([
  'validation_rejected', 'order_rejected', 'no_reason_held', 'pin_tap_held', 'repeated_wait_held', 'pending_tap_held',
  'look_limit', 'loop_warning', 'loop', 'gesture_warning', 'crash', 'escalate_rejected', 'tap_check_held', 'stuck',
]);

const MODEL_KIND: Record<string, string> = {
  model_text: 'text', model_vision: 'vision', model_escalation: 'escalation', tap_check: 'tap_check', final_check: 'final',
};

function detail(e: AuditEvent): string {
  const reason = e.reason ?? e.action ?? e.found ?? '';
  return typeof reason === 'string' ? reason : JSON.stringify(reason);
}

export function triage(events: AuditEvent[], verdict?: { verdict?: string; reason?: string }): Triage {
  const t: Triage = { steps: 0, deviceActions: 0, modelCalls: {}, modelMs: {}, timeMs: {}, guards: {}, lastActions: [] };
  const sent: string[] = [];
  for (const e of events) {
    if (typeof e.step === 'number') t.steps = Math.max(t.steps, e.step);
    if (e.event === 'act') {
      t.deviceActions += 1;
      sent.push(`${e.step ?? '?'}: ${String(e.action)}${e.label ? ` "${e.label}"` : ''} ${e.reason ?? ''}`.trim());
    }
    if (e.event === 'timing') {
      const what = String(e.what);
      const ms = Number(e.ms) || 0;
      if (MODEL_KIND[what]) {
        const kind = MODEL_KIND[what];
        t.modelCalls[kind] = (t.modelCalls[kind] ?? 0) + 1;
        t.modelMs[kind] = (t.modelMs[kind] ?? 0) + ms;
      } else {
        t.timeMs[what] = (t.timeMs[what] ?? 0) + ms;
      }
    }
    if (e.event === 'escalate_model') {
      t.modelCalls.escalation_requested = (t.modelCalls.escalation_requested ?? 0) + 1;
    }
    if (GUARD_EVENTS.has(e.event)) {
      t.guards[e.event] = (t.guards[e.event] ?? 0) + 1;
      if (!t.firstGuard) t.firstGuard = { step: Number(e.step) || 0, event: e.event, detail: detail(e) };
    }
  }
  t.lastActions = sent.slice(-8);
  if (verdict) {
    t.verdict = verdict.verdict;
    if (verdict.verdict && verdict.verdict !== 'PASS') t.failure = verdict.reason;
  }
  return t;
}

// One line for the console: the verdict, the cost in model calls and time, and the first guard that fired.
export function triageLine(t: Triage): string {
  const calls = Object.entries(t.modelCalls).filter(([k]) => k !== 'escalation_requested').map(([k, n]) => `${k} ${n}`).join(', ');
  const guards = Object.entries(t.guards).map(([k, n]) => `${k} ${n}`).join(', ');
  const first = t.firstGuard ? `first guard: step ${t.firstGuard.step} ${t.firstGuard.event}` : 'no guard fired';
  return `Triage: ${t.steps} steps, ${t.deviceActions} actions sent, model calls [${calls || 'none'}], ${first}${guards ? `; guards [${guards}]` : ''}`;
}
