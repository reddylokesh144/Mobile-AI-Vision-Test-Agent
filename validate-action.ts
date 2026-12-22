// Checks an action against the test and the model's description of the screen before it is sent.
import type { Decision } from './types.ts';

// Where a control sits on screen, from its normalized y (0 = top, 1000 = bottom).
export function regionOf(y: number): string {
  if (y < 300) return 'top of screen';
  if (y > 700) return 'bottom of screen';
  return 'middle of screen';
}

// Checks an action against the test and the model's own description of the screen. These checks only run when the model
// filled in step_text and screen. An answer without them is not rejected for that reason.
// screenLabels are the labels on the real screen. The model's description is used only when there is no element list,
// since it is free text and can leave out a control that is on screen.
export function validateBeforeAct(d: Decision, goal: string, screenLabels: string[] = []): string | null {
  // A location change must use coordinates the test writes out, not ones the model made up.
  if (d.action === 'set_location') {
    const written = (n: number | undefined) => n !== undefined && goal.includes(String(n));
    if (!written(d.latitude) || !written(d.longitude)) {
      return `the location ${d.latitude},${d.longitude} is not written in the test. Set a location only when a step gives its coordinates.`;
    }
  }
  // A tap or pinch needs a position: the model's own coordinates, or a list element to tap instead.
  if (['tap', 'pinch_in', 'pinch_out'].includes(d.action) && d.element_index === undefined && (d.x === undefined || d.y === undefined)) {
    return `"${d.action}" has no x and y. Give a position from the screenshot, or the element_index of the control.`;
  }
  // A tap on a control must name it, so the label, then the text on screen, can find it before the model's coordinates
  // are used. Dismissing a pop-up by its dimmed area is the exception: there is no control to name.
  if (d.action === 'tap' && !d.is_interruption && d.element_index === undefined && !d.target_label) {
    return 'name the control you are tapping in target_label (use the text on screen for it), so it can be found on screen before your coordinates are used.';
  }
  const norm = (t: string) => t.toLowerCase().replace(/^\s*(step\s*\d+\s*[:.)-]?|\d+[.)])\s*/i, '').replace(/[^a-z0-9]+/g, ' ').trim();
  if (d.step_text !== undefined) {
    const quoted = norm(d.step_text);
    if (quoted.length >= 15 && !norm(goal).includes(quoted)) {
      return `the step you quoted ("${d.step_text}") is not in the test.`;
    }
  }
  const screenText = screenLabels.length > 0 ? screenLabels.join(' ') : (d.screen ?? '');
  if (d.action === 'tap' && d.target_label && !d.is_interruption && d.step_text !== undefined && (screenLabels.length > 0 || d.screen !== undefined)) {
    const context = norm(`${d.step_text} ${screenText}`);
    const words = norm(d.target_label).split(' ').filter((w) => w.length >= 4);
    if (words.length > 0 && !words.some((w) => context.includes(w))) {
      return `the control "${d.target_label}" is not named in the step or on the screen you described.`;
    }
  }
  return null;
}
