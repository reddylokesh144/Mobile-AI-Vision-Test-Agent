// Contract check: turns raw model output into a Decision, or throws ContractError.
import { ContractError, type ActionKind, type Decision, type InterruptionType } from './types.ts';

// Placed in `reason` when the model gave none. The run checks for it and asks again before acting.
export const NO_REASON = '(no reason given by model)';

const ACTIONS: ActionKind[] = ['tap', 'type', 'swipe', 'back', 'wait', 'open_url', 'done', 'fail', 'long_press', 'double_tap', 'pinch_in', 'pinch_out', 'relaunch', 'set_location'];
const INTERRUPTIONS: InterruptionType[] = ['none', 'rating', 'upsell', 'alert', 'other'];

function coord(raw: Record<string, unknown>, key: string, action: string): number {
  const v = raw[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000) {
    throw new ContractError(`${action} needs ${key} as a number in 0..1000, got ${JSON.stringify(v)}`);
  }
  return v;
}

export function parseDecision(input: unknown): Decision {
  if (typeof input === 'string') {
    // Some providers return tool input as a JSON string. Accept it, but keep the same checks.
    try {
      input = JSON.parse(input);
    } catch {
      throw new ContractError('model output is not valid JSON');
    }
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ContractError('model output must be an object');
  }
  const raw = input as Record<string, unknown>;

  const action = raw.action;
  if (typeof action !== 'string' || !ACTIONS.includes(action as ActionKind)) {
    throw new ContractError(`unknown action ${JSON.stringify(action)}`);
  }
  // A missing reason no longer halts the run. The action still has valid coordinates or an element, so it's
  // kept, and the reason is marked so the audit log shows the gap.
  // If the model wrote reasoning but left reason empty, the reasoning stands in for it.
  const fromReasoning = typeof raw.reasoning === 'string' ? raw.reasoning.trim().split(/(?<=[.!?])\s+/).slice(-1)[0] : '';
  const reason = typeof raw.reason === 'string' && raw.reason.trim() !== ''
    ? raw.reason
    : (fromReasoning || NO_REASON);

  const interruptionType = (raw.interruption_type ?? 'none') as string;
  if (!INTERRUPTIONS.includes(interruptionType as InterruptionType)) {
    throw new ContractError(`unknown interruption_type ${JSON.stringify(interruptionType)}`);
  }

  const decision: Decision = {
    action: action as ActionKind,
    is_interruption: raw.is_interruption === true,
    ...(raw.map_point === true ? { map_point: true } : {}),
    interruption_type: interruptionType as InterruptionType,
    target_label: typeof raw.target_label === 'string' ? raw.target_label : undefined,
    reason,
  };
  if (raw.needs_vision === true) decision.needs_vision = true;
  if (typeof raw.expect === 'string' && raw.expect.trim() !== '') decision.expect = raw.expect.trim();
  if (typeof raw.expect_met === 'boolean') decision.expect_met = raw.expect_met;
  if (typeof raw.step_text === 'string' && raw.step_text.trim() !== '') decision.step_text = raw.step_text.trim();
  if (typeof raw.step_done === 'boolean') decision.step_done = raw.step_done;
  if (typeof raw.screen === 'string' && raw.screen.trim() !== '') decision.screen = raw.screen.trim();
  if (typeof raw.reasoning === 'string' && raw.reasoning.trim() !== '') decision.reasoning = raw.reasoning.trim();
  if (typeof raw.current_step === 'number' && Number.isInteger(raw.current_step) && raw.current_step > 0) decision.current_step = raw.current_step;

  if (raw.element_index !== undefined) {
    const idx = raw.element_index;
    if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) {
      throw new ContractError('element_index must be a non-negative integer');
    }
    decision.element_index = idx;
  }

  switch (decision.action) {
    case 'tap':
      // A tap by element_index gets its coordinates from the element list later, so x and y are optional then.
      if (decision.element_index === undefined) {
        if (raw.box !== undefined && (raw.x === undefined || raw.y === undefined)) {
          const b = raw.box;
          if (!Array.isArray(b) || b.length !== 4 || b.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1000)) {
            throw new ContractError(`tap needs box as four numbers in 0..1000, got ${JSON.stringify(b)}`);
          }
          const [x1, y1, x2, y2] = b as number[];
          if (x2 <= x1 || y2 <= y1) throw new ContractError('tap box must have x2 > x1 and y2 > y1');
          decision.box = [x1, y1, x2, y2];
          decision.x = (x1 + x2) / 2;
          decision.y = (y1 + y2) / 2;
        } else {
          decision.x = coord(raw, 'x', 'tap');
          decision.y = coord(raw, 'y', 'tap');
        }
      }
      break;
    case 'wait':
      if (raw.wait_seconds !== undefined) {
        const secs = raw.wait_seconds;
        if (typeof secs !== 'number' || !Number.isFinite(secs) || secs < 0 || secs > 300) {
          throw new ContractError(`wait needs wait_seconds as a number from 0 to 300, got ${JSON.stringify(secs)}`);
        }
        decision.wait_seconds = secs;
      }
      break;
    case 'swipe':
      decision.x = coord(raw, 'x', 'swipe');
      decision.y = coord(raw, 'y', 'swipe');
      decision.x2 = coord(raw, 'x2', 'swipe');
      decision.y2 = coord(raw, 'y2', 'swipe');
      break;
    case 'long_press':
    case 'double_tap':
    case 'pinch_in':
    case 'pinch_out':
      // Like a tap: by element_index (coordinates come later) or by x and y. A pinch is centred on x and y.
      if (decision.element_index === undefined) {
        decision.x = coord(raw, 'x', decision.action);
        decision.y = coord(raw, 'y', decision.action);
      }
      break;
    case 'set_location': {
      // Degrees, not the 0..1000 screen scale, so they are read on their own range.
      const degrees = (key: string, limit: number): number => {
        const v = raw[key];
        if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > limit) {
          throw new ContractError(`set_location needs ${key} as a number in -${limit}..${limit} degrees, got ${JSON.stringify(v)}`);
        }
        return v;
      };
      decision.latitude = degrees('latitude', 90);
      decision.longitude = degrees('longitude', 180);
      break;
    }
    case 'open_url':
      if (typeof raw.url !== 'string' || !/^[a-z][a-z0-9+.-]*:\/\//.test(raw.url)) {
        throw new ContractError('open_url needs a url with a scheme, such as myapp://path');
      }
      decision.url = raw.url;
      break;
    case 'type':
      if (typeof raw.text !== 'string' || raw.text.length === 0) {
        throw new ContractError('type needs non-empty text');
      }
      decision.text = raw.text;
      break;
    default:
      break;
  }
  return decision;
}
