// Safety gate. Checks what the control does (its label and the model's stated reason), not only the
// is_interruption flag. Destructive taps are blocked unless the test goal names them.
import type { Decision } from './types.ts';

export const DESTRUCTIVE_TERMS = ['delete', 'clear all', 'subscribe', 'purchase', 'reset', 'uninstall', 'buy', 'pay'];
export const BENIGN_DISMISSALS = ['close', 'dismiss', 'not now', 'skip', 'cancel', 'later', 'no thanks', 'x'];
// Permission grants. Only allowed when the goal asks for one, so an unexpected prompt still gets blocked.
export const PERMISSION_GRANTS = ['allow', 'allow while using app', 'allow once', 'while using the app', 'always allow'];
const PERMISSION_DENIALS = ['don\'t allow', 'do not allow', 'deny', 'not allow', 'never'];

export interface GateResult {
  allowed: boolean;
  reason: string;
}

function hasWord(text: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z])${escaped}($|[^a-z])`, 'i').test(text);
}

export function checkAction(decision: Decision, goal: string): GateResult {
  if (decision.action !== 'tap' && decision.action !== 'swipe') {
    return { allowed: true, reason: 'non-touch action' };
  }
  const intent = `${decision.target_label ?? ''} ${decision.reason}`.toLowerCase();
  const goalLower = goal.toLowerCase();

  for (const term of DESTRUCTIVE_TERMS) {
    if (hasWord(intent, term) && !hasWord(goalLower, term)) {
      return { allowed: false, reason: `destructive intent "${term}" is not in the goal` };
    }
  }

  if (decision.is_interruption && decision.action === 'tap') {
    // Icon-only controls (such as an X) have no label, so fall back to the model's stated reason for the tap.
    const label = (decision.target_label?.trim() || decision.reason).toLowerCase();
    const benign = BENIGN_DISMISSALS.some((term) => hasWord(label, term));
    const grantsPermission = hasWord(goalLower, 'permission') || hasWord(goalLower, 'permissions');
    const denies = PERMISSION_DENIALS.some((term) => label.includes(term));
    const isGrant = grantsPermission && !denies && PERMISSION_GRANTS.some((term) => label === term || label.startsWith(term + ' '));
    if (!benign && !isGrant) {
      return { allowed: false, reason: `interruption tap "${decision.target_label ?? ''}" is not a benign dismissal` };
    }
  }

  return { allowed: true, reason: 'ok' };
}
