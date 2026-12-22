// The step loop: look at the screen, ask the model, check its answer, act, repeat. The safety gate is off (see below).
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pngSize, shrinkForModel } from './image.ts';
import { sleep } from './run-command.ts';
// import { checkAction } from './safety-gate.ts'; // gate is off for now, see the commented block in runTest
import { NO_REASON } from './decision-contract.ts';
import type { TapCheck, TapCheckInput } from './judge.ts';
import { findAllTextTargets, findTextTarget, formatOcr, type OcrLine } from './ocr.ts';
import { labelKey, normalizeElements } from './ui-tree.ts';
import { stepPhrase, stepParts, numberedSteps, stepIndexes } from './goal-steps.ts';
import { labelSimilarity, elementsKey, snapToElement, resolveElement } from './element-match.ts';
import { regionOf, validateBeforeAct } from './validate-action.ts';
import { ContractError, DeviceError, type Decision, type Device, type Size, type UiElement, type VisionInput, type VisionModel } from './types.ts';

// PASS and FAIL are about the app. HALT is a contract or safety stop. ERROR means the tooling broke (device, network
// or model call) and the run could not finish. It says nothing about the app.
export type Verdict = 'PASS' | 'FAIL' | 'HALT' | 'ERROR';

// Re-exported so existing imports from this module keep working.
export { stepParts, numberedSteps, stepIndexes, labelSimilarity, resolveElement, validateBeforeAct };

export interface RunResult {
  verdict: Verdict;
  exitCode: 0 | 1 | 2;
  reason: string;
  steps: number;
  interruptions: number;
  recording: RecordedStep[]; // actions this run sent. The caller saves them to replay on a later run of this test
  stepEvidence: StepEvidence[]; // screen each step was confirmed on, so the final check sees every part, not just the last one
}

export interface StepEvidence { testStep: number; png: Buffer }

// An action that was sent, with the lowercase element labels of the screen it was sent on.
export interface RecordedStep {
  decision: Decision;
  labels: string[];
}

export interface RunOptions {
  // Steps from an earlier passing run. One is used with no model call when the screen still matches.
  replay?: RecordedStep[];
  // Judge that checks each tap against the screen before it goes out. Unset means taps go out unchecked.
  tapCheck?: (input: TapCheckInput) => Promise<TapCheck>;
  goal: string;
  device: Device;
  model: VisionModel;
  // Cheap text-only model for steps the element list can answer. Without it, every step goes to `model` with a screenshot.
  textModel?: VisionModel;
  // Stronger screenshot model, for when the driver gives no action or no reason. Capped per run.
  escalationModel?: VisionModel;
  maxEscalations?: number; // default 2
  maxSteps?: number;
  maxInterruptions?: number;
  // Cap on vision calls per run, so retries and stuck screens can't run up the bill.
  maxVisionCalls?: number;
  // Identical screenshots in a row before the run counts as stuck.
  stagnationLimit?: number;
  heldLimit?: number; // held or refused steps in a row on the same screen before the run stops; default 3
  settleMs?: number;
  outDir?: string;
  // false keeps the audit log but skips screenshots. Use it for tests that type credentials or personal data.
  saveCaptures?: boolean;
  audit?: (event: Record<string, unknown>) => void;
  sleep?: (ms: number) => Promise<void>;
  waitCapMs?: number; // hard ceiling for one wait, even while the screen keeps changing; default 120000
  waitIdleMs?: number; // a wait gives up after this long with no change on screen (second wait in a row); default 20000
  waitGlanceMs?: number; // first wait gives up after this long with no change, so the model can close a pop-up; default 5000
  actionSettleCapMs?: number; // longest to wait for an animation after a tap, swipe or deeplink; default 2000
  maxWaitTimeouts?: number; // timed-out waits in a row before the run fails; default 2
  // Reads text off a screenshot (see ocr.ts). Off unless --ocr is passed. The lines go to the model as extra context.
  ocr?: (png: Buffer) => Promise<OcrLine[]>;
  // Text read for one case: a labelled tap whose label is not in the element list (a tab bar item, a map label). Used
  // when --ocr is off, so the tap lands where the text is, not only on the model's guess.
  ocrFallback?: (png: Buffer) => Promise<OcrLine[]>;
  // Wait for a steady screen before each tap. On by default. Tests with a fake screen that keeps changing turn it off.
  stableScreen?: boolean;
  // Closes and reopens the app under test. The relaunch action calls it.
  relaunch?: () => Promise<void>;
  // Crash evidence so far (new crash reports or crash-buffer lines). Checked before every step. Any entry fails the run
  // at once, so the run folder keeps only the steps before the crash.
  crashCheck?: () => Promise<string[]>;
  loopWarnAt?: number; // times the same action on the same screen before the model is warned; default 2
  loopFailAt?: number; // times the same action on the same screen before the run fails as a loop; default 4
}

const EXIT: Record<Verdict, 0 | 1 | 2 | 3> = { PASS: 0, FAIL: 1, HALT: 2, ERROR: 3 };
const defaultSleep = sleep;

function describe(d: Decision): string {
  switch (d.action) {
    case 'tap': return `tap "${d.target_label ?? '?'}" at (${d.x},${d.y})`;
    case 'swipe': return `swipe (${d.x},${d.y}) -> (${d.x2},${d.y2})`;
    case 'long_press': return `long press "${d.target_label ?? '?'}" at (${d.x},${d.y})`;
    case 'double_tap': return `double tap "${d.target_label ?? '?'}" at (${d.x},${d.y})`;
    case 'pinch_in': return `pinch in at (${d.x},${d.y})`;
    case 'pinch_out': return `pinch out at (${d.x},${d.y})`;
    case 'relaunch': return 'relaunch app';
    case 'set_location': return `set location to ${d.latitude},${d.longitude}`;
    case 'type': return `type "${d.text}"`;
    default: return d.action;
  }
}

// One model call. If the answer has no tool call (the model replied in words), it asks once more with a note.
async function askOnce(model: VisionModel, input: VisionInput): Promise<Decision> {
  try {
    return await model.decide(input);
  } catch (err) {
    if (!(err instanceof ContractError)) throw err;
    // The model answered in words instead of using the action tool. Say so and ask again.
    return model.decide({ ...input, goal: `${input.goal}\n\nAnswer by calling the device_action tool. Do not reply in plain text.` });
  }
}

// A malformed answer gets one retry, and a second malformed answer still throws. A missing reason is asked for again,
// up to `reasonRetries` times, because the audit log and flow report show the reason for every step. If it still has
// none, the action is kept and marked.
async function decideWithRetry(model: VisionModel, input: VisionInput, reasonRetries = 2): Promise<Decision> {
  let decision: Decision = await askOnce(model, input);
  for (let i = 0; i < reasonRetries && decision.reason === NO_REASON; i += 1) {
    try {
      // If the retry has no tool call, keep the first answer. A retry should not halt the run.
      decision = await askOnce(model, {
        ...input,
        goal: `${input.goal}\n\nYour last answer had no reason. Repeat the same action with a short reason that says what is on screen and why this step is next.`,
      });
    } catch (err) {
      if (!(err instanceof ContractError)) throw err;
      break;
    }
  }
  return decision;
}

export async function runTest(opts: RunOptions): Promise<RunResult> {
  const maxSteps = opts.maxSteps ?? 50;
  const maxInterruptions = opts.maxInterruptions ?? 15;
  const maxVisionCalls = opts.maxVisionCalls ?? Infinity;
  let visionCalls = 0;
  const stagnationLimit = opts.stagnationLimit ?? 3;
  const settleMs = opts.settleMs ?? 300; // first check after an action. Short, because an unchanged screen settles right away.
  const sleep = opts.sleep ?? defaultSleep;
  const audit = opts.audit ?? (() => {});

  const history: string[] = [];
  let steps = 0;
  let escalations = 0; // escalation calls used so far
  let lastEscalationStep = -1; // the step the last escalation ran for
  const maxEscalations = opts.maxEscalations ?? 2;
  // Times one model call into the audit, so slow calls show up in the timing data.
  const timedDecide = async (what: string, fn: () => Promise<Decision>): Promise<Decision> => {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      audit({ event: 'timing', step: steps + 1, what, ms: Date.now() - t0 });
    }
  };
  // Times one phase of a step (finding the element, waiting for the screen, the device action) into the audit.
  const phase = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try {
      return await fn();
    } finally {
      audit({ event: 'timing', step: steps + 1, what, ms: Date.now() - t0 });
    }
  };
  // One call to the stronger model when the driver is stuck. Returns null if there is no escalation model or the cap is used up.
  const escalate = async (shot: Buffer, elements: UiElement[], ocrText: string | undefined): Promise<Decision | null> => {
    if (!opts.escalationModel || escalations >= maxEscalations) return null;
    if (lastEscalationStep === steps) return null; // at most one stronger-model call per step
    lastEscalationStep = steps;
    escalations += 1;
    audit({ event: 'escalate_model', step: steps + 1, count: escalations });
    try {
      const answer = await timedDecide('model_escalation', async () => decideWithRetry(opts.escalationModel!, {
        goal: opts.goal,
        screenshot: await shrinkForModel(shot),
        elements,
        ocrText,
        lastExpect,
        history,
        step: steps + 1,
        maxSteps,
      }));
      // An answer that quotes a step other than the current one or the next would fail the order check anyway. Drop it
      // here, so the driver picks again.
      if (answer.action !== 'done' && answer.action !== 'fail' && !answer.is_interruption && testSteps.length > 0) {
        const hits = answer.step_text ? stepIndexes(answer.step_text, testSteps) : [];
        if (!hits.some((i) => i === furthestIndex || i === furthestIndex + 1)) {
          audit({ event: 'escalate_rejected', step: steps + 1, step_text: answer.step_text ?? null });
          return null;
        }
      }
      return answer;
    } catch (err) {
      // A bad answer or a failed call (network, rate limit) should not end the run. The driver waits one step instead.
      audit({ event: 'escalate_failed', step: steps + 1, reason: (err as Error).message.slice(0, 200) });
      return null;
    }
  };
  let interruptions = 0;
  let noActionCount = 0; // steps where the model gave no usable action, even after a retry
  let rejectedDone = 0; // times the done-check said the goal is not finished
  let lastHash: string | null = null;
  let unchanged = 0;
  let captures = 0;
  const waitCapMs = opts.waitCapMs ?? 120000; // hard ceiling for one wait, so a spinner that never stops still ends
  const waitIdleMs = opts.waitIdleMs ?? 20000; // no change on screen for this long: give up
  const waitGlanceMs = opts.waitGlanceMs ?? 5000; // first look: no change for this long hands the screen to the model
  const actionSettleCapMs = opts.actionSettleCapMs ?? 2000; // longest to wait for an animation after a non-wait action
  const maxWaitTimeouts = opts.maxWaitTimeouts ?? 2; // timed-out waits in a row before the run fails
  let waitTimeouts = 0;
  // Loop guard. Counts how often the same action was taken on the same screen. Toggling a control and coming back to
  // the same screen (save, untick, done) repeats the same key, whatever the test is.
  const loopWarnAt = opts.loopWarnAt ?? 2;
  const loopFailAt = opts.loopFailAt ?? 4;
  const visits = new Map<string, number>();
  const lookMisses = new Map<string, number>(); // looks for a control missing from the element list, per screen
  let lookHash = '';
  const recorded: RecordedStep[] = []; // actions sent this run, for replay
  let replayPos = 0; // next recorded step to replay
  let noReasonCount = 0; // answers in a row with no reason; held back, not sent
  const stepEvidence: StepEvidence[] = []; // the screen each step was confirmed on
  const completed = new Set<number>(); // steps confirmed done by a step_done wait; a completed step is not acted on again
  let lastStateCheck: { label: string; before: string; after?: string } | undefined; // the last stateful tap, for the expect check
  let lastExpect: string | undefined;
  let lastTapLabel: string | undefined;
  let lastTapAt = 0; // when the last tap went out, so the next one waits and is not read as a double tap
  let lastTapPoint: { x: number; y: number } | undefined; // where the last sent tap landed, until its result is confirmed
  let lastOcrWords: Set<string> | undefined; // words on screen at the previous step, for the text-change check
  let lastActionTextChanged: boolean | undefined;
  let doubtful = false;
  let waitsInRow = 0; // waits in a row. A loading screen can look unchanged, so up to three in a row are allowed.
  let unsureTaps = 0; // taps held back in a row because the target was not confirmed on screen
  const heldLimit = opts.heldLimit ?? 3; // held or refused steps in a row on one screen before the run stops
  let heldOnScreen = 0;
  let heldHash: string | undefined;
  let lastWasRejected = false; // the last decision was held back, so the screen is not expected to change
  let furthestStep = 0; // the highest numbered step the model has reported
  const testSteps = numberedSteps(opts.goal); // the test's numbered steps, in order across all parts
  const partNames = stepParts(opts.goal);
  // The step the run is on and the one after it, with part names. Rejections include this, so the model knows its place.
  const placeLine = (): string => {
    const current = furthestIndex >= 0 ? furthestIndex : 0;
    const where = testSteps[current] ? ` You are on ${partNames[current] || 'step'} ${current + 1}: "${testSteps[current]}".` : '';
    const next = furthestIndex + 1 < testSteps.length ? ` Next step: ${partNames[furthestIndex + 1] || 'step'} ${furthestIndex + 2}: "${testSteps[furthestIndex + 1]}".` : '';
    return where + next;
  };
  let furthestIndex = -1; // furthest test step acted on so far
  // Controls that did nothing twice in a row. Blocked in code. The model is told, and the tap is not sent.
  const noEffectByLabel = new Map<string, number>();
  const blockedLabels = new Set<string>();
  const recentActions: string[] = [];
  const openedUrls = new Map<string, number>(); // deeplink path -> times opened in this run (each path opens once unless the test asks for more)
  let lastLocationSet: string | undefined; // the coordinates last sent with set_location
  // Coordinate taps that changed nothing, by screen. A tap close to one of these is a repeat.
  const blankTaps: Array<{ x: number; y: number; hash: string; label: string }> = [];
  let blankTapRepeats = 0;
  const LOOP_WINDOW = 12; // recent actions checked for repeats
  const LOOP_WINDOW_FAIL = 6; // repeats of one action inside the window that fail the run

  if (opts.outDir) await mkdir(opts.outDir, { recursive: true });
  const screen = await opts.device.size();

  // Text read of the last screen. Reused when the next screenshot is pixel-identical.
  let ocrCache: { hash: string; lines: OcrLine[] } | null = null;
  const readTextCached = async (png: Buffer, hash: string, reader = opts.ocr): Promise<OcrLine[] | undefined> => {
    if (!reader) return undefined;
    if (ocrCache && ocrCache.hash === hash) {
      audit({ event: 'timing', step: steps + 1, what: 'ocr_cached', ms: 0 });
      return ocrCache.lines;
    }
    const lines = await reader(png);
    ocrCache = { hash, lines };
    return lines;
  };

  let lastShot: Buffer | null = null; // newest screenshot, kept so a failed run still has its last screen
  const finish = (verdict: Verdict, reason: string): RunResult => {
    audit({ event: 'verdict', verdict, reason, steps, interruptions });
    // A failed run keeps its last screen even with captures off. Typed text may be on it, so this is the one image kept
    // in that case. It is saved as failure.png, not as a numbered capture.
    if (verdict !== 'PASS' && opts.outDir && lastShot) {
      try { writeFileSync(join(opts.outDir, 'failure.png'), lastShot); } catch { /* the verdict still returns */ }
    }
    return { verdict, exitCode: EXIT[verdict], reason, steps, interruptions, recording: recorded, stepEvidence: [...stepEvidence] };
  };

  // Calibration, before any tap. The screenshot's shape must match the screen size the driver reports. If it doesn't,
  // every coordinate would be scaled wrong, so the run stops here. This check makes no tap or model call.
  const calShot = await opts.device.screenshot().catch(() => null);
  let firstShot: Buffer | null = calShot; // the run's first step reuses this read rather than taking another
  const shotSize = calShot ? pngSize(calShot) : null;
  if (shotSize) {
    const mismatch = Math.abs((shotSize.width / shotSize.height) / (screen.width / screen.height) - 1);
    audit({ event: 'calibration', screenshot: shotSize, screen, ok: mismatch < 0.02 });
    if (mismatch >= 0.02) {
      return finish('FAIL', `screen calibration failed: the screenshot is ${shotSize.width}x${shotSize.height} but the device reports ${screen.width}x${screen.height}, so taps would land in the wrong place`);
    }
  }

  try {
    while (steps < maxSteps) {
      const tShot = Date.now();
      if (opts.crashCheck) {
        const crashed = await opts.crashCheck();
        if (crashed.length > 0) {
          audit({ event: 'crash', step: steps + 1, found: crashed });
          return finish('FAIL', `app crashed: ${crashed.join(', ')}`);
        }
      }
      const shot = firstShot ?? await opts.device.screenshot();
      firstShot = null;
      audit({ event: 'timing', step: steps + 1, what: 'screenshot', ms: Date.now() - tShot });
      lastShot = shot;
      const hash = hashShot(shot);
      unchanged = hash === lastHash ? unchanged + 1 : 0;
      lastHash = hash;
      const waitAllowed = waitsInRow > 0 && waitsInRow < 3; // a short run of waits on a loading screen is allowed
      if (unchanged >= stagnationLimit && !lastWasRejected && !waitAllowed) {
        // Put what the run was doing in the verdict, so a failure can be triaged from it alone.
        const doing = recentActions.slice(-3).join('; ') || 'nothing yet';
        const waiting = history.filter((h) => h.includes('waiting')).slice(-1)[0] ?? '';
        return finish('FAIL', `screen unchanged for ${stagnationLimit} screens; run is stuck. Last actions: ${doing}.${waiting ? ` Last wait: ${waiting}` : ''}`);
      }
      // Held or refused steps don't count as stuck, since nothing is sent and the screen shouldn't change. But if they keep
      // coming on the same screen, no action reaches the device and each one still costs model calls. Stop then.
      if (lastWasRejected) {
        heldOnScreen = hash === heldHash ? heldOnScreen + 1 : 1;
        heldHash = hash;
        if (heldOnScreen >= heldLimit) {
          return finish('FAIL', `stuck: ${heldOnScreen} steps in a row on the same screen with no action sent (${history.at(-1) ?? 'no reason given'})`);
        }
      } else {
        heldOnScreen = 0;
        heldHash = undefined;
      }

      // The element list and the text read both use this screenshot, so they run in parallel.
      const tRead = Date.now();
      const [rawElements, ocrLines] = await Promise.all([
        opts.device.elements ? phase('elements', () => opts.device.elements!()) : Promise.resolve(null),
        opts.ocr ? readTextCached(shot, hash) : Promise.resolve(undefined),
      ]);
      const elements = rawElements ? normalizeElements(rawElements, screen) : [];
      // What the decision is based on: the screen fingerprint and the element list read with it. A triage check can
      // compare this with the screenshot and the tap that followed.
      audit({
        event: 'elements', step: steps + 1, screen: hash.slice(0, 12), count: elements.length,
        read: opts.device.lastRead,
        items: elements.map((e) => ({ i: e.index, l: e.label, x: e.x, y: e.y })), omitted: elements.omitted ?? 0,
      });
      audit({ event: 'timing', step: steps + 1, what: 'elements+ocr', ms: Date.now() - tRead });
      const ocrText = ocrLines ? formatOcr(ocrLines) : undefined;
      // Compares the words on screen now with the words before the last action. If an action changed no text, a claim
      // that it worked is unsupported. Only runs when OCR is on.
      if (ocrLines) {
        const now = new Set(ocrLines.map((l) => normText(l.text)).filter((t) => t.length > 0));
        if (lastOcrWords) {
          const changed = [...now].filter((w) => !lastOcrWords!.has(w)).length + [...lastOcrWords].filter((w) => !now.has(w)).length;
          lastActionTextChanged = changed > 0;
          audit({ event: 'ocr_change', step: steps + 1, changed });
          if (!lastActionTextChanged) {
            history.push('No text on screen changed after your last action.');
            if (history.length > 3) history.shift();
          }
        }
        lastOcrWords = now;
      }
      // Hybrid mode. The text model answers from the element list. Escalate to a screenshot when the list is empty, the
      // text model asks for one, or the last action left the screen unchanged.
      let proposed: Decision | null = null;
      // One unchanged screen after an action goes back to the text model, so a missed tap doesn't cost a vision call.
      // A second unchanged screen escalates.
      // A zoom step needs to see where the pins are, so it goes to the screenshot model.
      const nextStep = testSteps[furthestIndex + 1] ?? '';
      const visualStep = /\b(zoom|zooming|pinch|pins?|markers?|clusters?)\b/i.test(nextStep);
      // Replay: use the recorded step with no model call when the screen has the labels it was recorded on.
      let fromReplay = false;
      if (opts.replay && replayPos < opts.replay.length && !doubtful) {
        const rec = opts.replay[replayPos];
        const labels = elements.map((e) => labelKey(e.label));
        const want = labelKey(rec.decision.target_label);
        const similarity = labelSimilarity(labels, rec.labels);
        if (similarity >= 0.7 && (!want || labels.includes(want))) {
          proposed = { ...rec.decision, reason: `${rec.decision.reason} (replayed)` };
          fromReplay = true;
          replayPos += 1;
          audit({ event: 'replay', step: steps + 1, action: describe(rec.decision), similarity: Math.round(similarity * 100) / 100 });
        } else {
          audit({ event: 'replay_miss', step: steps + 1, similarity: Math.round(similarity * 100) / 100, label: rec.decision.target_label ?? null });
        }
      }
      let textOutcome = 'not_tried'; // what the text model said for this step, for the vision-reason audit
  const canUseText = proposed === null && opts.textModel !== undefined && elements.length > 0 && unchanged < 2 && !doubtful && !visualStep;
      if (canUseText) {
        let quick: Decision | null = null;
        try {
          quick = await timedDecide('model_text', async () => decideWithRetry(opts.textModel!, {
            goal: opts.goal,
            screenshot: null,
            elements,
            ocrText,
            lastExpect,
            history,
            step: steps + 1,
            maxSteps,
          }));
        } catch (err) {
          // A text answer that breaks the contract (a tap with no element or coordinates, say) should not halt the run.
          // The screenshot model takes this step instead.
          if (!(err instanceof ContractError)) throw err;
          textOutcome = 'rejected';
          audit({ event: 'escalate', step: steps + 1, mode: 'text->vision', reason: `text answer rejected: ${err.message}` });
        }
        if (quick !== null && !quick.needs_vision) {
          proposed = quick;
          audit({ event: 'decision', step: steps + 1, mode: 'text', decision: quick });
        } else if (quick !== null) {
          textOutcome = 'needs_vision';
          audit({ event: 'escalate', step: steps + 1, mode: 'text->vision', reason: quick.reason });
        }
      }
      if (proposed === null) {
        if (visionCalls >= maxVisionCalls) {
          return finish('FAIL', `vision call budget of ${maxVisionCalls} exhausted`);
        }
        // Why the screenshot model is called on this step, so the next run shows which rule sends most calls to vision.
        const visionWhy = elements.length === 0 ? 'no_elements'
          : textOutcome !== 'not_tried' ? `text_${textOutcome}`
          : opts.textModel === undefined ? 'no_text_model'
          : doubtful ? 'doubtful'
          : unchanged >= 2 ? 'unchanged'
          : visualStep ? 'visual_step'
          : 'other';
        audit({ event: 'vision_reason', step: steps + 1, reason: visionWhy });
        visionCalls += 1;
        doubtful = false; // a screenshot decision clears the doubt
        try {
          proposed = await timedDecide('model_vision', async () => decideWithRetry(opts.model, {
            goal: opts.goal,
            screenshot: await shrinkForModel(shot),
            elements,
            ocrText,
            lastExpect,
            history,
            step: steps + 1,
            maxSteps,
          }));
          audit({ event: 'decision', step: steps + 1, mode: 'vision', decision: proposed });
        } catch (err) {
          // Still no action after the retry. The stronger model gets the step if the cap allows. Otherwise wait one step
          // instead of halting. Repeated failures end the run.
          if (!(err instanceof ContractError)) throw err;
          const escalated = await escalate(shot, elements, ocrText);
          if (escalated) {
            proposed = escalated;
          } else {
            noActionCount += 1;
            audit({ event: 'no_action', step: steps + 1, count: noActionCount, reason: err.message });
            if (noActionCount > 3) return finish('FAIL', `the model gave no usable action ${noActionCount} times: ${err.message}`);
            proposed = { action: 'wait', is_interruption: false, interruption_type: 'none', reason: 'model gave no action; waiting one step' };
          }
        }
      }
      // An element tap is resolved to its real coordinates and label below, so the checks see what the control says,
      // not what the model claims.
      // No reason, no action. The reason is what makes a tap checkable, so an answer without one is held. The next look is
      // a screenshot, and three refusals in a row end the run. A second reasonless answer in a row goes to the stronger
      // model first, if the cap allows.
      if (proposed.reason === NO_REASON && proposed.action !== 'fail' && noReasonCount >= 1) {
        const escalated = await escalate(shot, elements, ocrText);
        if (escalated && escalated.reason !== NO_REASON) proposed = escalated;
      }
      if (proposed.reason === NO_REASON && proposed.action !== 'fail') {
        noReasonCount += 1;
        audit({ event: 'no_reason_held', step: steps + 1, count: noReasonCount, action: describe(proposed) });
        if (noReasonCount >= 3) return finish('FAIL', 'the driver gave no reason for its action three times in a row');
        history.push('NOT SENT: your answer had no reason. Say what is on screen and why this action, then choose again.');
        if (history.length > 3) history.shift();
        doubtful = true;
        steps += 1;
        lastWasRejected = true;
        continue;
      }
      noReasonCount = 0;
      let decision = resolveElement(proposed, elements);
      // An unconfirmed tap may still be loading (a purchase, a save). A second tap at the same spot
      // is held back, and the run waits for the screen to settle before the model looks again.
      if (decision.action === 'tap' && lastTapPoint && lastExpect && decision.expect_met === undefined && decision.x !== undefined && decision.y !== undefined
        && Math.hypot(decision.x - lastTapPoint.x, decision.y - lastTapPoint.y) < 80) {
        history.push('NOT SENT: your last tap at this spot has not finished; the screen may still be loading. Answer wait until it changes, and do not tap here again.');
        if (history.length > 3) history.shift();
        audit({ event: 'pending_tap_held', step: steps + 1, action: describe(decision) });
        lastTapPoint = undefined;
        doubtful = true; // the screen may be loading: the next look is a screenshot, not the element list
        await settleScreen(opts.device, { capMs: waitCapMs, idleMs: waitGlanceMs, sleep, screen });
        steps += 1;
        lastWasRejected = true;
        continue;
      }
      // A control can be looked for at most twice on the same screen. A look is a decision that names a control missing
      // from the element list. A third look is not sent. The driver must close a cover or answer fail.
      if (decision.target_label && elements.length > 0 && !decision.is_interruption && decision.action !== 'done' && decision.action !== 'fail') {
        if (hash !== lookHash) { lookMisses.clear(); lookHash = hash; }
        const want = labelKey(decision.target_label);
        if (elements.some((e) => labelKey(e.label) === want)) {
          lookMisses.delete(want);
        } else {
          const misses = (lookMisses.get(want) ?? 0) + 1;
          lookMisses.set(want, misses);
          doubtful = true; // a control missing from the list may be under a cover, so the next look is a screenshot
          if (misses > 2) {
            history.push(`NOT SENT: you have looked for "${decision.target_label}" ${misses - 1} times on this screen and it is not on the element list. Stop looking for it. If a tooltip, pop-up or sheet covers the place it should be, close that cover; otherwise answer fail with reason "${decision.target_label} is not on screen".`);
            if (history.length > 3) history.shift();
            doubtful = true;
            audit({ event: 'look_limit', step: steps + 1, label: decision.target_label, count: misses });
            steps += 1;
            lastWasRejected = true;
            continue;
          }
        }
      }
      // A missing quote is filled in from the current step instead of sending the action back. Using the current step,
      // not the next one, means a guess can't move the run ahead.
      if (testSteps.length > 0 && decision.action !== 'done' && decision.action !== 'fail' && !decision.is_interruption && !decision.step_text) {
        decision = { ...decision, step_text: testSteps[Math.max(furthestIndex, 0)] };
        audit({ event: 'step_text_filled', step: steps + 1, step_text: decision.step_text });
      }
      // The model may shorten a label ("Name" for "Name, checked"). If exactly one element fits, use its exact label and
      // position, so the label press and the fallback hit the same control.
      decision = snapToElement(decision, elements);
      // Checks the model's claim that an expectation held against the state of the control it tapped last time.
      if (decision.expect_met === true && lastExpect && lastActionTextChanged === false) {
        audit({ event: 'expect_unsupported', step: steps + 1, expected: lastExpect });
      }
      if (decision.expect_met === true && lastStateCheck && lastStateCheck.before === lastStateCheck.after) {
        audit({ event: 'expect_disputed', step: steps + 1, label: lastStateCheck.label, state: lastStateCheck.before, expected: lastExpect });
      }

      if (decision.action === 'done') {
        // Steps already acted on are confirmed. The final screen may not show them.
        const doneSteps = testSteps.slice(0, furthestIndex + 1);
        // The model says it's finished. Check once more before counting a PASS, since a finished-looking screen can hide
        // skipped steps. This check doesn't use the vision budget.
        const check = await askOnce(opts.model, {
          goal: `${opts.goal}\n\nCHECK: The agent says this test is complete. Use only the numbered steps above, not your own knowledge of the app. ${doneSteps.length > 0 ? `These steps were already completed and confirmed earlier in this run, while they were on screen. Do not re-check them from this screen, and do not fail for them:\n${doneSteps.map((t, i) => `- ${t}`).join('\n')}\nFrom this screen, check only the steps after those, and the final result. ` : ''}If the remaining steps are done and the final result is visible on screen, answer with action "done" and name the evidence in reason. Otherwise answer with action "fail" and name the first remaining step that is not done in reason. Answer only "done" or "fail" here, never a tap or other action.`,
          screenshot: await shrinkForModel(shot),
          elements,
          ocrText,
          lastExpect,
          history: [...history, `agent claimed done: ${decision.reason}`],
          step: steps + 1,
          maxSteps,
        });
        audit({ event: 'verify', step: steps + 1, decision: check });
        if (check.action === 'done') return finish('PASS', check.reason);
        if (check.action === 'fail') return finish('FAIL', `claimed done but the check failed it: ${check.reason}`);
        // Not confirmed yet, for example a pop-up still on screen. Keep going. Give up after three rejections so the run
        // can't loop forever.
        rejectedDone += 1;
        history.push(`done rejected: ${check.reason}`);
        if (history.length > 3) history.shift();
        if (rejectedDone >= 3) {
          return finish('FAIL', `claimed done but the check did not confirm it three times: ${check.reason}`);
        }
        audit({ event: 'verify_rejected', step: steps + 1, reason: check.reason });
        continue;
      }
      if (decision.action === 'fail') {
        // A fail with no reason used to end the run with an empty verdict. Say what was on screen and what ran just before.
        if (decision.reason !== NO_REASON) return finish('FAIL', decision.reason);
        const onScreen = elements.map((e) => e.label).filter(Boolean).slice(0, 8).join(', ') || 'no readable elements';
        const before = recentActions.slice(-5).join('; ') || 'nothing yet';
        return finish('FAIL', `model gave up with no reason. On screen: ${onScreen}. Last actions: ${before}`);
      }

      if (decision.is_interruption) {
        interruptions += 1;
        if (interruptions > maxInterruptions) {
          return finish('FAIL', `interruption budget of ${maxInterruptions} exhausted`);
        }
      }

      // Safety gate is off, so nothing is checked before acting. To turn it back on, uncomment these lines and the
      // checkAction import above.
      // const gate = checkAction(decision, opts.goal);
      // audit({ event: 'gate', allowed: gate.allowed, reason: gate.reason });
      // if (!gate.allowed) return finish('HALT', `safety gate blocked action: ${gate.reason}`);

      if (decision.action === 'tap' && decision.target_label && blockedLabels.has(decision.target_label)) {
        history.push(`BLOCKED: "${decision.target_label}" did nothing twice, so it is not tapped again. Choose another action or answer fail.`);
        if (history.length > 3) history.shift();
        doubtful = true;
        audit({ event: 'blocked', step: steps + 1, label: decision.target_label });
        steps += 1;
        
        continue;
      }

      // A coordinate tap that changes its label but not its spot is one guess under several names: "map", then "pencil
      // icon", then "?", all at nearly the same point on the same screen. Refuse those, and after a few end the run.
      // Taps that repeat the same label are left to the label checks above.
      if (decision.action === 'tap' && decision.element_index === undefined && decision.x !== undefined && decision.y !== undefined) {
        const repeat = blankTaps.find((t) => t.hash === hash && t.label !== (decision.target_label ?? '')
          && Math.abs(t.x - decision.x!) <= 80 && Math.abs(t.y - decision.y!) <= 80);
        if (repeat) {
          blankTapRepeats += 1;
          audit({ event: 'blank_tap_repeat', step: steps + 1, x: decision.x, y: decision.y, count: blankTapRepeats });
          if (blankTapRepeats >= 3) {
            return finish('FAIL', `tapped the same spot (${repeat.x},${repeat.y}) ${blankTapRepeats + 1} times with no change and no named control; the step cannot be done from the screen`);
          }
          history.push(`REPEAT TAP: a tap at ${repeat.x},${repeat.y} with no label already did nothing on this screen. Do not tap bare coordinates again. Find the control by its label, or answer fail.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          steps += 1;
          lastWasRejected = true;
          continue;
        }
      }

      // Tap check. When a judge is set, it looks at the screen before each tap goes out. An unconfirmed tap is held back,
      // and the model is told why. Three holds in a row end the run.
      if (decision.action === 'tap' && opts.tapCheck) {
        let check: { ok: boolean; reason: string };
        const tTapCheck = Date.now();
        try {
          check = await opts.tapCheck({
            screenshot: shot,
            elements: elements.map((e) => `[${e.index}] "${e.label}" at ${e.x},${e.y}`),
            goal: opts.goal,
            stepText: decision.step_text ?? '',
            reasoning: decision.reasoning ?? '',
            tap: describe(decision),
          });
        } catch (err) {
          check = { ok: false, reason: `the tap check did not run (${(err as Error).message})` };
        }
        audit({ event: 'timing', step: steps + 1, what: 'tap_check', ms: Date.now() - tTapCheck });
        audit({ event: 'tap_check', step: steps + 1, ok: check.ok, reason: check.reason, driver_reasoning: decision.reasoning ?? '', action: describe(decision) });
        if (!check.ok) {
          unsureTaps += 1;
          if (unsureTaps >= 3) {
            return finish('FAIL', `three taps in a row were not confirmed on screen; last reason: ${check.reason}`);
          }
          history.push(`TAP NOT SENT: ${check.reason}. Choose a different action that is on the screen, or answer fail.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          steps += 1;
          lastWasRejected = true;
          continue;
        }
        unsureTaps = 0;
      }

      // An unlabelled coordinate tap that lands on or next to a labelled control is a guess. Ask the model to name the
      // control (or its element number) instead. Taps in open space, such as on a map, are not affected.
      if (decision.action === 'tap' && decision.element_index === undefined && !decision.target_label && decision.x !== undefined && decision.y !== undefined) {
        const near = elements.find((e) => e.label.trim() !== '' && Math.abs(e.x - decision.x!) <= 60 && Math.abs(e.y - decision.y!) <= 60);
        if (near) {
          history.push(`UNNAMED TAP: a tap at ${decision.x},${decision.y} with no label is next to "${near.label}" [${near.index}]. Name the control with its element_index.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          audit({ event: 'unnamed_tap', step: steps + 1, near: near.label });
          steps += 1;
          lastWasRejected = true;
          continue;
        }
      }

      // Checked before acting. The quoted step must come from the test, and the control must be named in that step or on the
      // screen the model describes. A mismatch goes back to the model instead of being tapped.
      // Steps run in order. An action must name its step, which has to be the current step or the next one. Going back
      // or skipping ahead is not sent to the device.
      let orderRejection: string | null = null;
      let stepIdx = -1;
      // Only for tests with numbered steps. A goal without them has no order to follow.
      if (testSteps.length > 0 && decision.action !== 'done' && decision.action !== 'fail' && !decision.is_interruption) {
        if (!decision.step_text) {
          orderRejection = 'every action needs step_text: copy the wording of the numbered step you are on, word for word, into step_text, and try again.';
        } else {
          const hits = stepIndexes(decision.step_text, testSteps);
          if (hits.length === 0) orderRejection = `"${decision.step_text}" is not one of the test's numbered steps.`;
          else {
            stepIdx = hits.find((i) => i >= furthestIndex) ?? hits[0];
            if (stepIdx < furthestIndex) orderRejection = `step ${stepIdx + 1} is already done. Never go back to an earlier step.`;
            else if (completed.has(stepIdx) && decision.action !== 'wait') orderRejection = `step ${stepIdx + 1} is already complete. Do not repeat it; do the next step.`;
            else if (stepIdx > furthestIndex + 1) orderRejection = `step ${furthestIndex + 2} is not done yet. Do the next step, not step ${stepIdx + 1}.`;
          }
        }
      }
      if (orderRejection) {
        // A replayed step that breaks the order means the recording no longer matches this run, so replay stops.
        if (fromReplay && opts.replay) replayPos = opts.replay.length;
        // Tell the model where it is. The model is wrong about its place, not the test.
        const current = furthestIndex >= 0 ? furthestIndex : 0;
        history.push(`NOT SENT: ${orderRejection}${placeLine()} Act on the step you are on, or the next one.`);
        lastWasRejected = true;
        if (history.length > 3) history.shift();
        doubtful = true;
        audit({ event: 'order_rejected', step: steps + 1, reason: orderRejection, action: describe(decision) });
        steps += 1;
        lastWasRejected = true;
        continue;
      }
      // A check step has no device action. When the driver says it's complete, record it and move on without touching the
      // device. A step completes once. After that its actions are rejected, not re-run.
      if (decision.action === 'wait' && decision.step_done === true && stepIdx >= 0 && !completed.has(stepIdx)) {
        // A step counts as done only when its result is on a screen that has stopped moving. A claim made while the app is
        // still loading or animating is not accepted. The run looks again on the next step.
        const settled = await phase('wait_step_done', () => waitForStableScreen(opts.device, sleep, 1500, screen));
        if (!settled) {
          history.push(`NOT DONE YET: the screen is still changing, so step ${stepIdx + 1} cannot be confirmed. Wait for it to settle, then check again.`);
          if (history.length > 3) history.shift();
          audit({ event: 'step_done_unsettled', step: steps + 1, testStep: stepIdx + 1 });
          steps += 1;
          lastWasRejected = true;
          continue;
        }
        completed.add(stepIdx);
        stepEvidence.push({ testStep: stepIdx + 1, png: shot });
        furthestIndex = Math.max(furthestIndex, stepIdx);
        const after = testSteps[furthestIndex + 1];
        history.push(`STEP DONE: step ${stepIdx + 1} is complete on screen; nothing was sent. ${after ? `Next step: "${after}".` : 'No steps are left: answer done.'}`);
        if (history.length > 3) history.shift();
        audit({ event: 'step_done', step: steps + 1, testStep: stepIdx + 1 });
        recorded.push({ decision, labels: elements.map((e) => labelKey(e.label)) });
        steps += 1;
        waitsInRow = 0;
        lastWasRejected = true; // a step with no device action must not count as a stuck screen
        continue;
      }
      if (stepIdx >= 0) furthestIndex = Math.max(furthestIndex, stepIdx);

      // A tap that is not on the named control can land on a nearby button (a map pin, the layers control). A tap within 110
      // units of a button is held back, so the driver picks another spot. Coordinates run from 0 to 1000.
      const onNamedControl = decision.target_label !== undefined && elements.some((e) => labelKey(e.label) === labelKey(decision.target_label!));
      if (decision.action === 'tap' && !onNamedControl && !decision.is_interruption && decision.x !== undefined && decision.y !== undefined) {
        // A tap on the bottom tab bar is not a map pin. The list names the bar as a container, but not its tabs.
        const onTabBar = elements.some((e) => /^tab bar$/i.test(e.label.trim()) && Math.abs(e.y - decision.y!) < 60);
        const pin = onTabBar ? undefined : elements.find((e) => e.kind === 'Button' && Math.hypot(e.x - decision.x!, e.y - decision.y!) < 110);
        if (pin) {
          history.push(`NOT SENT: that tap is on a map pin or unlabelled control. Pick a clear spot on the map, away from pins and controls.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          audit({ event: 'pin_tap_held', step: steps + 1, x: decision.x, y: decision.y });
          steps += 1;
          lastWasRejected = true;
          continue;
        }
      }
      // Waiting again on a screen that hasn't changed won't help once it has settled twice. A wait on that screen is
      // refused unless it marks the step done. The driver must act or say the step is done.
      if (decision.action === 'wait' && decision.step_done !== true && unchanged >= 2 && waitsInRow >= 2) {
        history.push('NOT SENT: you have waited twice on this screen and nothing changed. If the step\'s result is already on screen, answer wait with step_done true and step_text copied from that step. Otherwise choose an action.');
        if (history.length > 3) history.shift();
        doubtful = true;
        audit({ event: 'repeated_wait_held', step: steps + 1 });
        steps += 1;
        lastWasRejected = true;
        continue;
      }
      // Three gestures of one kind with no progress. Another one won't find the target.
      const gestureRepeats = recentActions.filter((a) => a === decision.action).length;
      // A location is not set twice. The first one already reached the device, and setting it again changes nothing.
      const locationKey = decision.action === 'set_location' ? `${decision.latitude},${decision.longitude}` : undefined;
      // A deeplink is opened once per run. Opening it again changes nothing the test needs, and it can loop the run.
      const deeplinkPath = decision.url?.split('?')[0];
      // A test asks for another open by writing "open again" in its numbered step for that deeplink. The count comes from
      // the test text, not the model's step_text, which the model can copy each time. Each request allows one more open.
      const opensAllowed = deeplinkPath === undefined ? 1 : 1 + testSteps.filter((t) => /\bopen again\b/i.test(t) && t.includes(deeplinkPath)).length;
      const deeplinkRepeat = decision.action === 'open_url' && deeplinkPath !== undefined && (openedUrls.get(deeplinkPath) ?? 0) >= opensAllowed;
      const rejection = deeplinkRepeat
        ? `the deeplink ${deeplinkPath} was already opened in this run. Do not open it again: wait for the screen it should show, or answer fail.`
        : ['pinch_in', 'pinch_out', 'swipe'].includes(decision.action) && gestureRepeats >= 3
        ? `you have used "${decision.action}" ${gestureRepeats} times without reaching the target. Do not gesture again; tap a cluster or named marker by its label, or answer fail.`
        : locationKey !== undefined && locationKey === lastLocationSet
          ? `location ${locationKey} is already set on the device. Setting it again does nothing. Recentre the map on the device location by its control, or answer fail.`
          : validateBeforeAct(decision, opts.goal, elements.map((e) => e.label));
      if (locationKey !== undefined && !rejection) lastLocationSet = locationKey;
      if (decision.action === 'open_url' && deeplinkPath !== undefined && !rejection) openedUrls.set(deeplinkPath, (openedUrls.get(deeplinkPath) ?? 0) + 1);
      // A relaunch starts the app again with no state from before, so its deeplinks may be opened again in the new session.
      if (decision.action === 'relaunch' && !rejection) openedUrls.clear();
      if (rejection) {
        history.push(`NOT SENT: ${rejection}${placeLine()} Check the test step and the screen, then choose again.`);
        if (history.length > 3) history.shift();
        doubtful = true;
        audit({ event: 'validation_rejected', step: steps + 1, reason: rejection, action: describe(decision) });
        steps += 1;
        lastWasRejected = true;
        continue;
      }

      furthestStep = Math.max(furthestStep, decision.current_step ?? 0);

      // A label that matches more than one control (a filter chip and a tab bar item sharing a word, say) is not tapped by
      // label, since the press would take the first match. The model picks one by element number.
      if (decision.action === 'tap' && decision.element_index === undefined && decision.target_label) {
        const label = decision.target_label.trim();
        const matches = elements.filter((e) => e.label.trim() === label);
        if (matches.length > 1) {
          // Show the model the step's wording and where each control sits, so it chooses by what the step says, not by the
          // bare label.
          const phrase = stepPhrase(opts.goal, label);
          const options = matches.map((m) => `[${m.index}] at ${m.x},${m.y} (${regionOf(m.y)})`).join('; ');
          history.push(`AMBIGUOUS: the step says "${phrase}". "${label}" matches ${matches.length} controls: ${options}. Pick the control that matches the words of the step, then give its element_index.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          audit({ event: 'ambiguous_label', step: steps + 1, label, matches: matches.map((m) => m.index) });
          steps += 1;
          lastWasRejected = true;
          continue;
        }
      }

      // Loop guard. The same action on the same screen again and again means the flow is cycling. Warn the model first so
      // it can check the control's real state. Fail the run if it keeps going.
      // Log what was actually done, with normalized coordinates, so the flow report can draw where it tapped.
      // Readiness is checked before the action is recorded. A labelled target that is missing or still moving is not tapped,
      // since the model's coordinates may point at something else by now (a splash screen, a paywall).
      // Freshness: the model's coordinates stay valid while the screen matches what it saw. The element list is the
      // comparison when the driver has one, since it ignores the status bar clock. Otherwise compare pixels.
      const decisionKey = elementsKey(elements);
      const unchangedSinceDecision = async (): Promise<boolean> => {
        if (opts.device.elements) {
          return elementsKey(normalizeElements(await opts.device.elements(), screen)) === decisionKey;
        }
        return (await screenHash(opts.device)) === hash;
      };
      // Screen stability, checked for every tap. A splash, spinner or animation changes the pixels whatever the app
      // exposes, so the tap waits until two reads in a row match.
      if (decision.action === 'tap' && opts.stableScreen !== false) {
        const stable = await phase('wait_stable', () => waitForStableScreen(opts.device, sleep, 1500, screen, shot));
        audit({ event: 'screen_stable', step: steps + 1, stable });
        // Pixels can keep moving behind a dialog. If the target label is on screen and steady in the accessibility list,
        // that's enough to tap it. Otherwise the tap waits.
        const targetSteady = !stable && !!decision.target_label && !!opts.device.elements
          && (await settleScreen(opts.device, { label: decision.target_label, capMs: 1500, pollMs: 150, sleep, screen: await opts.device.size() })) !== null;
        if (!stable && targetSteady) audit({ event: 'screen_unsettled_target_steady', step: steps + 1, label: decision.target_label });
        if (!stable && !targetSteady) {
          // Still moving after the cap, so not tapped. This is not a missing control, so it doesn't count toward blocking.
          history.push('NOT TAPPED: the screen is still changing. Look again once it has settled.');
          if (history.length > 3) history.shift();
          doubtful = true;
          lastWasRejected = true;
          steps += 1;
          continue;
        }
      }
      if (decision.action === 'tap' && decision.target_label && opts.device.elements) {
        const readyScreen = await opts.device.size();
        const ready = await phase('wait_target', () => settleScreen(opts.device, { label: decision.target_label, capMs: 1500, pollMs: 150, sleep, screen: readyScreen }));
        audit({ event: 'target_ready', label: decision.target_label, ready: ready !== null });
        // The model's coordinates are fresh if the screen hasn't changed since it looked. Then a control missing from
        // the accessibility list (a tab bar, say) can still be tapped where the model saw it. If the screen changed (a splash,
        // a paywall), the coordinates may be stale, so the tap is skipped.
        const screenStillSame = ready === null && (await unchangedSinceDecision());
        if (ready === null && screenStillSame) {
          audit({ event: 'tap_fresh_coordinates', step: steps + 1, label: decision.target_label });
        }
        if (ready === null && !screenStillSame) {
          audit({ event: 'tap_skipped', step: steps + 1, label: decision.target_label });
          history.push(`NOT TAPPED: "${decision.target_label}" changed on screen since you looked. Look at the screen again before you act.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          lastWasRejected = true;
          steps += 1;
          continue;
        }
      }
      // Loop counts only include actions that were really sent. A held-back tap is not a repeat.
      if (decision.action !== 'wait') {
        const key = `${hash}|${describe(decision)}`;
        const seen = (visits.get(key) ?? 0) + 1;
        visits.set(key, seen);
        // Window check. The same action keeps coming back even when toasts or sheets change the screenshot (Save, Done,
        // Save, Done). Counts repeats among the last LOOP_WINDOW actions. A gesture repeats in place, with each pinch
        // landing a few pixels away, so it's counted by kind, not by point.
        const repeatKey = ['pinch_in', 'pinch_out', 'swipe'].includes(decision.action) ? decision.action : describe(decision);
        recentActions.push(repeatKey);
        if (recentActions.length > LOOP_WINDOW) recentActions.shift();
        const inWindow = recentActions.filter((a) => a === repeatKey).length;
        if (repeatKey !== describe(decision) && inWindow === 3) {
          // Zooming again isn't finding anything. Point the model at what a person would tap instead.
          history.push(`GESTURE REPEATED: you have used "${repeatKey}" ${inWindow} times and the target is still not on screen. Stop zooming. Look for a cluster bubble with a count (for example "5 trails") or a marker with a name, and tap it by its label or box. Zoom again only if no cluster or marker is in view.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          audit({ event: 'gesture_warning', step: steps + 1, action: repeatKey, count: inWindow });
        }
        if (inWindow >= LOOP_WINDOW_FAIL) {
          audit({ event: 'loop', step: steps + 1, action: describe(decision), count: inWindow, window: LOOP_WINDOW });
          return finish('FAIL', `looped: "${repeatKey}" repeated ${inWindow} times in the last ${LOOP_WINDOW} actions`);
        }
        if (seen >= loopFailAt) {
          audit({ event: 'loop', step: steps + 1, action: describe(decision), count: seen });
          return finish('FAIL', `looped: "${describe(decision)}" on the same screen ${seen} times with no change`);
        }
        if (seen >= loopWarnAt) {
          history.push(`LOOP WARNING: "${describe(decision)}" was already taken on this exact screen ${seen - 1} time(s) and nothing moved on. Do not repeat it. Read the current state of the control (for example whether a checkbox is already ticked) and choose a different step, or answer fail.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          audit({ event: 'loop_warning', step: steps + 1, action: describe(decision), count: seen });
        }
      }

      waitsInRow = decision.action === 'wait' ? waitsInRow + 1 : 0;
      // Only sent actions get a saved screenshot: the screen the model acted on, taken before the tap. Waits are not saved,
      // and neither are screens that were only looked at (held back, skipped, or answered by a check).
      let capture: number | undefined;
      if (decision.action !== 'wait') {
        captures += 1;
        capture = captures;
        if (opts.outDir && opts.saveCaptures !== false) {
          await writeFile(join(opts.outDir, `capture_${String(capture).padStart(3, '0')}.png`), shot);
        }
      }
      // A label on more than one place on screen (a filter chip and a tab bar item with the same word, say) is not guessed.
      // The model's tap point decides. If it lies on one match, that match's exact position is tapped. If it lies on none,
      // nothing is tapped. The model is shown where each match is and asked to pick one. A labelled tap whose label is not
      // in the element list reads the text off the screen, if a reader is set. Empty space means the point is inside no
      // tappable element's box. A container's centre doesn't count.
      const px = decision.x !== undefined ? (decision.x * screen.width) / 1000 : -1;
      const py = decision.y !== undefined ? (decision.y * screen.height) / 1000 : -1;
      const onTappable = (rawElements ?? []).some((e) => e.clickable && px >= e.bounds.x1 && px <= e.bounds.x2 && py >= e.bounds.y1 && py <= e.bounds.y2);
      // Only when an element list was read: without one, nothing can say the point is empty.
      const emptySpace = (rawElements?.length ?? 0) > 0 && decision.element_index === undefined && decision.x !== undefined && decision.y !== undefined && !onTappable;
      let tapText = ocrLines;
      const labelOnList = decision.target_label !== undefined && elements.some((e) => e.label.trim() === decision.target_label!.trim());
      if (!tapText && opts.ocrFallback && !decision.map_point && decision.action === 'tap' && decision.element_index === undefined && decision.target_label && !labelOnList && !decision.is_interruption) {
        tapText = await readTextCached(shot, hash, opts.ocrFallback);
        audit({ event: 'ocr_fallback', step: steps + 1, label: decision.target_label, lines: tapText?.length ?? 0 });
      }
      let pinnedPoint: { x: number; y: number } | undefined;
      if (decision.action === 'tap' && !decision.map_point && decision.element_index === undefined && decision.target_label && tapText && !decision.is_interruption) {
        const hits = findAllTextTargets(tapText, decision.target_label);
        // One place on screen has this text, and the model's point is well away from it: the screen's text wins.
        if (hits.length === 1 && decision.x !== undefined && decision.y !== undefined && Math.hypot(hits[0].x - decision.x, hits[0].y - decision.y) > 80) {
          pinnedPoint = hits[0];
          audit({ event: 'text_corrected', step: steps + 1, label: decision.target_label, model: { x: decision.x, y: decision.y }, point: pinnedPoint });
        }
        if (hits.length > 1) {
          const near = decision.x !== undefined && decision.y !== undefined
            ? hits.filter((h) => Math.hypot(h.x - decision.x!, h.y - decision.y!) <= 80)
            : [];
          if (near.length === 1) {
            pinnedPoint = near[0];
            audit({ event: 'pinned', step: steps + 1, label: decision.target_label, point: pinnedPoint, matches: hits.length });
          } else {
            const options = hits.map((h, i) => `[${i + 1}] at ${h.x},${h.y} (${regionOf(h.y)})`).join('; ');
            history.push(`AMBIGUOUS: "${decision.target_label}" appears in ${hits.length} places on screen: ${options}. Tap the one your step means, using its position as x and y.`);
            if (history.length > 3) history.shift();
            doubtful = true;
            audit({ event: 'ambiguous_text', step: steps + 1, label: decision.target_label, matches: hits.length });
            steps += 1;
            lastWasRejected = true;
            continue;
          }
        }
      }
      // Logs what each source would have tapped for this label, so they can be compared on real runs. Elements and OCR
      // both use 0 to 1000, so the points compare directly.
      if (decision.target_label) {
        const el = elements.find((e) => e.label.trim() === decision.target_label);
        const ocrPoint = tapText ? findTextTarget(tapText, decision.target_label) : null;
        audit({
          event: 'pick', step: steps + 1, label: decision.target_label,
          element: el ? { index: el.index, x: el.x, y: el.y } : null,
          ocr: ocrPoint,
          model: decision.x !== undefined ? { x: decision.x, y: decision.y } : null,
        });
      }
      // Typing is never recorded, since typed text differs per run. Deeplinks aren't recorded either. A link can carry values
      // that change per run (a random signup email), so a replay could open the wrong account. The model decides those.
      if (['tap', 'wait'].includes(decision.action)) {
        recorded.push({ decision, labels: elements.map((e) => labelKey(e.label)) });
      }
      audit({
        event: 'act', step: steps + 1, capture, action: decision.action, screen: hash.slice(0, 12),
        testStep: stepIdx >= 0 ? stepIdx + 1 : undefined, // the numbered step of the test this action belongs to
        x: decision.x, y: decision.y, x2: decision.x2, y2: decision.y2,
        label: decision.target_label, reason: decision.reason, text: decision.text,
      });
      // A tap reports whether the screen changed. A tap that changed nothing isn't repeated, and the next step is told so.
      // A stateful control (checkbox, toggle) is read before and after the tap, so the model is told when it did not flip.
      const target = decision.element_index !== undefined
        ? elements.find((e) => e.index === decision.element_index)
        : elements.find((e) => e.label === decision.target_label);
      if (decision.action === 'tap' && !onNamedControl) {  // only map taps: a named control is not a double-tap risk
        const sinceLast = Date.now() - lastTapAt;
        if (lastTapAt > 0 && sinceLast < 1200) await sleep(1200 - sinceLast);
      }
      // A tap on empty space (no listed element near the point) is a point on a map or canvas. Its change shows in the pixels.
      const tapOutcome = decision.action === 'tap'
        ? await tapUntilScreenChanges(opts.device, decision, audit, sleep, tapText, pinnedPoint, onNamedControl || !opts.device.elements, emptySpace)
        : null;
      if (decision.action === 'tap') lastTapAt = Date.now();
      // A tap that moved the screen is progress: earlier zoom attempts no longer count toward the gesture loop.
      if (tapOutcome === 'changed') {
        for (let i = recentActions.length - 1; i >= 0; i--) {
          if (['pinch_in', 'pinch_out', 'swipe'].includes(recentActions[i])) recentActions.splice(i, 1);
        }
      }
      if (tapOutcome === 'skipped') {
        // Not sent, so it is not counted as a tap that did nothing. The model looks at the screen again.
        history.push(`NOT TAPPED: "${decision.target_label}" is not on screen yet, or still moving. Look at the screen again before you act.`);
        if (history.length > 3) history.shift();
        doubtful = true;
        lastWasRejected = true;
        steps += 1;
        continue;
      }
      const tapChanged = decision.action === 'tap'
        ? tapOutcome === 'changed'
        : (await phase(`act_${decision.action}`, () => act(opts.device, decision, audit, opts.goal, sleep, opts.relaunch)), true);
      history.push(describe(decision));
      if (history.length > 3) history.shift();
      // Expect, then verify. The model says what should happen, and the next step reports whether it did. A miss is logged
      // and reported back, so the model can see where its reading went wrong.
      // Two missed expectations on the same control count as failed attempts, and the control is blocked even if each tap
      // changed the screen. Without this, a row that keeps changing is tapped until the loop guard fires.
      if (decision.expect_met === false && lastExpect && lastTapLabel) {
        const misses = (noEffectByLabel.get(lastTapLabel) ?? 0) + 1;
        noEffectByLabel.set(lastTapLabel, misses);
        if (misses >= 2) blockedLabels.add(lastTapLabel);
      }
      if (decision.expect_met === false && lastExpect) {
        // The text model is told the expectation failed and looks again. This doesn't force a screenshot. Most expectations
        // are worded loosely, so forcing vision here cost a screenshot call after nearly every action.
        history.push(`Expectation not met: "${lastExpect}". Look at the screen again before the next action.`);
        if (history.length > 3) history.shift();
        audit({ event: 'expect_mismatch', step: steps + 1, expected: lastExpect });
      } else if (decision.expect_met === true && lastExpect) {
        audit({ event: 'expect_met', step: steps + 1, expected: lastExpect });
      }
      lastExpect = decision.expect;
      lastTapLabel = decision.action === 'tap' ? decision.target_label : undefined;
      lastTapPoint = decision.action === 'tap' && decision.x !== undefined && decision.y !== undefined ? { x: decision.x, y: decision.y } : undefined;
      lastStateCheck = undefined;
      if (decision.action === 'tap' && target?.state && opts.device.elements) {
        const after = normalizeElements(await opts.device.elements(), screen).find((e) => e.label === target.label);
        lastStateCheck = { label: target.label, before: target.state, after: after?.state };
        audit({ event: 'state_check', step: steps + 1, label: target.label, before: target.state, after: after?.state });
        if (after?.state === target.state) {
          history.push(`${target.label} is still ${target.state}: the tap did not change it.`);
          if (history.length > 3) history.shift();
          doubtful = true;
          audit({ event: 'state_unchanged', step: steps + 1, label: target.label, state: target.state });
        }
      }
      // A tap that worked clears that control's count, so old failures don't block the label on another screen.
      if (decision.action === 'tap' && tapChanged && decision.target_label && decision.expect_met !== false) {
        noEffectByLabel.delete(decision.target_label);
        blockedLabels.delete(decision.target_label);
      }
      if (decision.action === 'tap' && !tapChanged) {
        if (decision.element_index === undefined && decision.x !== undefined && decision.y !== undefined) {
          blankTaps.push({ x: decision.x, y: decision.y, hash, label: decision.target_label ?? '' });
        }
        // A label that is a whole sentence is usually tooltip text, not a control. The tap changed nothing, so the next choice
        // should be the cover's close control (or a tap outside it), not the same text again.
        const looksLikeText = (decision.target_label ?? '').trim().split(/\s+/).length >= 6;
        history.push(looksLikeText
          ? `LAST TAP CHANGED NOTHING: "${decision.target_label}" is a sentence, so it is probably a tooltip's text, not a control. Close the tooltip with its close control (X) or by tapping outside it, then tap the control the step needs. Do not tap that text again.`
          : `LAST TAP CHANGED NOTHING: ${describe(decision)}. Do not repeat it. Choose a different action from what is on screen, or answer fail.`);
        if (history.length > 3) history.shift();
        doubtful = true;
        audit({ event: 'tap_no_effect', step: steps + 1, action: describe(decision) });
        const label = decision.target_label;
        if (label) {
          const n = (noEffectByLabel.get(label) ?? 0) + 1;
          noEffectByLabel.set(label, n);
          if (n >= 2) blockedLabels.add(label);
        }
      }
      lastWasRejected = false;
      if (!decision.is_interruption) steps += 1;
      if (decision.action === 'wait' && decision.wait_seconds !== undefined) {
        // A wait the test asks for by time. Sleep it, then the next step looks at the screen. No label is awaited, so a
        // changing value like a timer can't be what the wait waits on.
        audit({ event: 'timed_wait', step: steps, seconds: decision.wait_seconds });
        await phase('wait_sleep', () => sleep(decision.wait_seconds! * 1000));
        waitTimeouts = 0;
      } else if (decision.action === 'wait') {
        // A control missing from the element list won't appear by waiting, so it only gets a short glance. That way a cover
        // (tooltip, pop-up) is looked for sooner. A control on the list gets the full wait to load.
        const waitLabel = decision.target_label?.trim().toLowerCase();
        const onList = waitLabel !== undefined && elements.some((e) => labelKey(e.label) === waitLabel);
        const settled = await phase('wait_screen', () => settleScreen(opts.device, {
          label: decision.target_label,
          capMs: waitCapMs,
          idleMs: waitTimeouts === 0 && (onList || !decision.target_label || elements.length === 0) ? waitGlanceMs : waitIdleMs,
          sleep,
          screen,
          requireContent: true,
        }));
        if (settled) {
          waitTimeouts = 0;
        } else {
          // The awaited label didn't show up. Hand the screen back to the model, since an upsell or pop-up may be covering it.
          // Timeouts past the cap fail the run.
          waitTimeouts += 1;
          audit({ event: 'wait_timeout', step: steps, label: decision.target_label, count: waitTimeouts });
          // Cover check. The control didn't appear, so ask the model, on a screenshot, whether something covers it. The next
          // decision goes to the screenshot model, so the check always looks at the screen.
          if (decision.target_label && waitTimeouts < maxWaitTimeouts) {
            history.push(`COVER CHECK: "${decision.target_label}" is not on screen. Look at the screenshot only. Is a tooltip, pop-up, banner or sheet covering the place where it should be? If yes, close that cover (its Close or X control, or its dismiss area; mark is_interruption true) and do not wait. If no, answer fail with reason "${decision.target_label} is not on screen".`);
            if (history.length > 3) history.shift();
            doubtful = true;
          }
          if (waitTimeouts >= maxWaitTimeouts) {
            const seen = opts.device.elements
              ? normalizeElements(await opts.device.elements(), screen).map((e) => e.label).filter(Boolean).slice(0, 8)
              : [];
            return finish('FAIL', `waited for "${decision.target_label ?? 'the screen'}" and the screen stopped changing without it; on screen: ${seen.join(', ') || 'nothing'}`);
          }
        }
      } else {
        waitTimeouts = 0;
        // Short settle after every other action, so the next decision doesn't read a screen mid-animation. Usually that is one
        // read and a short pause. If the screen changed, it is polled until it holds still. This uses pixels, not the
        // accessibility tree: a screenshot takes about 0.2 s, while a tree read took 1 to 6 s on the slow path. The cap
        // bounds the wait, so an animated screen costs at most actionSettleCapMs.
        await phase('post_settle', () => waitForStableScreen(opts.device, sleep, actionSettleCapMs, screen));
      }
    }
    return finish('FAIL', `step budget of ${maxSteps} exhausted`);
  } catch (err) {
    if (err instanceof ContractError) return finish('HALT', `contract violation: ${err.message}`);
    if (err instanceof DeviceError) return finish('ERROR', `device error: ${err.message}`);
    return finish('ERROR', `model error: ${(err as Error).message}`);
  }
}

// Polls until two reads in a row match, or the cap runs out. Returns whether it settled.
export async function waitForStableScreen(device: Device, sleep: (ms: number) => Promise<void>, capMs = 1500, screen?: Size, startShot?: Buffer): Promise<boolean> {
  // Uses the element list when the driver has one and the screen size is known, pixels otherwise. The step's own
  // screenshot can serve as the first pixel read, so the screen isn't read twice in a row.
  const hashOf = async () => (device.elements && screen
    ? elementsKey(normalizeElements(await device.elements(), screen))
    : hashShot(await device.screenshot()));
  let prev = startShot && !(device.elements && screen)
    ? hashShot(startShot)
    : await hashOf();
  let waited = 0;
  let delay = 150;
  while (waited < capMs) {
    await sleep(delay);
    waited += delay;
    const cur = await hashOf();
    if (cur === prev) return true;
    prev = cur;
    delay = Math.min(Math.round(delay * 1.5), 500);
  }
  return false;
}

// Lower-case words and digits only, so the text check ignores case and punctuation.
export function normText(t: string): string {
  return t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export interface SettleOptions {
  onRead?: (ms: number) => void; // called with the time each accessibility read took
  label?: string; // wait for an element with this label to exist and hold still
  capMs: number; // hard ceiling: longest to poll before giving up, even if the screen keeps changing
  idleMs?: number; // give up after this long with no change on screen (default: capMs)
  presentSettleMs?: number; // with a label: once the element is on screen, accept it after this long even if it is still moving (default 2000)
  pollMs?: number; // first poll delay; grows by 1.5x per poll up to 1000 ms
  before?: UiElement[]; // the element list the decision was made from; if the screen still matches it, the action changed nothing yet
  requireContent?: boolean; // without a label, an empty element list (a blank screen) is not ready yet; keep polling
  sleep: (ms: number) => Promise<void>;
  screen: Size;
}

// Polls the accessibility tree until the screen settles. No model call and no screenshot here.
// With a label, the element must exist and sit at the same position on two reads in a row, so one still sliding or
// fading in isn't ready yet. Without a label, the whole element list must match on two reads in a row. Returns the
// settled list, or null when the cap runs out.
export async function settleScreen(device: Device, o: SettleOptions): Promise<UiElement[] | null> {
  if (!device.elements) {
    await o.sleep(o.pollMs ?? 600);
    return o.label ? null : [];
  }
  const want = o.label?.trim().toLowerCase();
  const read = async () => {
    const t0 = Date.now();
    const els = normalizeElements(await device.elements!(), o.screen);
    o.onRead?.(Date.now() - t0);
    return els;
  };
  // null means "label not on screen yet"; null never counts as stable.
  const key = (els: UiElement[]): string | null => {
    if (want === undefined) {
      if (o.requireContent && els.length === 0) return null;
      return els.map((e) => `${e.label}|${e.x},${e.y}`).join('\n');
    }
    const hit = els.find((e) => e.label?.toLowerCase().includes(want));
    return hit ? `${hit.x},${hit.y}` : null;
  };
  // With a `before` snapshot and no label, the first poll compares against it. An unchanged screen settles after one read.
  const baseline = o.before && want === undefined ? o.before : await read();
  let prev = key(baseline);
  // Any change to the element list (a spinner moving, content appearing) counts as activity. Activity restarts the idle timer.
  const signature = (els: UiElement[]) => els.map((e) => `${e.label}|${e.x},${e.y}`).join('\n');
  let lastSig = signature(baseline);
  let delay = o.pollMs ?? 150;
  // Time is wall-clock, since device reads take real time. Counting only the sleeps would let a wait run long.
  // Sleeps count too, so a fake clock in tests (where sleep is instant) still advances.
  const start = Date.now();
  let slept = 0;
  const elapsed = () => Math.max(slept, Date.now() - start);
  const idle = o.idleMs ?? o.capMs;
  let lastChangeAt = 0;
  // With a label: the element is on screen from the first read where it appears. A control that keeps moving (a pulsing
  // icon, a slide-in) is accepted once it has been on screen for presentSettleMs, instead of waiting for it to stop.
  let presentSince: number | null = null;
  const presentSettleMs = o.presentSettleMs ?? 2000;
  while (elapsed() < o.capMs) {
    await o.sleep(delay);
    slept += delay;
    const els = await read();
    const cur = key(els);
    if (cur !== null && cur === prev) return els;
    if (want !== undefined && cur !== null) {
      if (presentSince === null) presentSince = elapsed();
      if (elapsed() - presentSince >= presentSettleMs) return els;
    }
    prev = cur;
    const sig = signature(els);
    if (sig !== lastSig) {
      lastSig = sig;
      lastChangeAt = elapsed();
    }
    // Nothing has changed on screen for the idle period: the screen has stopped, so give up.
    if (elapsed() - lastChangeAt >= idle) return null;
    delay = Math.min(Math.round(delay * 1.5), 1000);
  }
  return null;
}

// Opens a deeplink and logs the exact URL and whether the device accepted it, so a link that didn't launch is easy
// to find in the console and audit.jsonl. The error is re-thrown so the run still fails on a device error.
async function openDeeplink(device: Device, url: string, audit: (e: object) => void, goal: string): Promise<void> {
  // The model may only open deeplinks the test names. Matching on the path (no query) lets the values change, but a
  // path the test never mentions, like a feature-flag reset, is refused before it's sent.
  const path = url.split('?')[0];
  if (!goal.includes(path)) {
    audit({ event: 'deeplink', url, ok: false, error: 'not in the test steps' });
    throw new ContractError(`deeplink ${path} is not in the test steps; refusing to open it`);
  }
  try {
    await device.openUrl(url);
    console.log(`deeplink OK: ${url}`);
    audit({ event: 'deeplink', url, ok: true });
  } catch (err) {
    console.log(`deeplink FAILED: ${url}\n  ${(err as Error).message}`);
    audit({ event: 'deeplink', url, ok: false, error: (err as Error).message });
    throw err;
  }
}

// A pinch that leaves the screen unchanged is not a zoom. For a zoom in, a double-tap at the same point comes next,
// since most map views zoom on that. Each attempt is checked on the pixels, because a map change doesn't show in the
// element list.
async function zoomAt(device: Device, d: Decision, direction: 'in' | 'out', audit: (e: object) => void, sleep: (ms: number) => Promise<void>): Promise<void> {
  const pinch = needGesture(device.pinch, 'pinch');
  const before = await screenHash(device);
  await pinch.call(device, d.x!, d.y!, direction);
  let changed = false;
  for (let waited = 0; waited < 400 && !changed; waited += 100) {
    await sleep(100);
    changed = (await screenHash(device)) !== before;
  }
  audit({ event: 'zoom_attempt', method: 'pinch', direction, changed });
  if (changed || direction !== 'out' || !device.doubleTap) return;
  await device.doubleTap(d.x!, d.y!);
  await sleep(400);
  audit({ event: 'zoom_attempt', method: 'double_tap', direction, changed: (await screenHash(device)) !== before });
}

// Tap order: label press, then the OCR text point, then a fresh read of the element, then the model's coordinates.
// An attempt counts only if the screen changes after it. If nothing changes, the next step sees the same screen, and
// after two unchanged screens the vision model takes over.
async function tapUntilScreenChanges(device: Device, d: Decision, audit: (e: object) => void, sleep: (ms: number) => Promise<void>, ocrLines?: OcrLine[], pinned?: { x: number; y: number }, onList = true, emptySpace = false): Promise<'changed' | 'unchanged' | 'skipped'> {
  const attempts: Array<{ method: 'label' | 'ocr' | 'relabel' | 'coordinates'; run: () => Promise<void> }> = [];
  if (pinned) {
    // The word was matched to one place on screen by the step's wording: tap that place only.
    attempts.push({ method: 'ocr', run: () => device.tap(pinned.x, pinned.y) });
  }
  // Readiness comes before any attempt. The target must be on screen and hold still across two reads. A control still
  // sliding in or fading out isn't tapped, whichever method runs. This waits on the control, not on a clock.
  const screen = await device.size();
  // A label press or relabel only makes sense for a control the element list has. A map tap named by a word not in the
  // list ("map") goes straight to its coordinates, since a label press could match some other element.
  if (!pinned && device.pressLabel && d.target_label && onList) {
    const label = d.target_label;
    // Animating screens make label presses fail ("moved before the write"), so the press is tried twice before falling
    // back to coordinates.
    attempts.push({
      method: 'label',
      run: async () => {
        try {
          await device.pressLabel!(label);
        } catch {
          await sleep(300);
          await device.pressLabel!(label);
        }
      },
    });
  }
  // OCR comes after the accessibility press and before the model's coordinates, since a text box is measured, not guessed.
  const textPoint = !pinned && ocrLines && d.target_label ? findTextTarget(ocrLines, d.target_label) : null;
  if (textPoint) attempts.push({ method: 'ocr', run: () => device.tap(textPoint.x, textPoint.y) });
  // If the label press missed (on iOS the control often moves during the press), the control is found in a fresh read
  // and tapped where it is now. The model's coordinates are used only when no fresh read has the control.
  let foundFresh = false;
  if (d.target_label && device.elements && !pinned && onList) {
    const label = d.target_label;
    attempts.push({
      method: 'relabel',
      run: async () => {
        const fresh = normalizeElements(await device.elements!(), screen).find((e) => e.label === label);
        if (!fresh) throw new Error(`"${label}" is not on screen now`);
        foundFresh = true;
        await device.tap(fresh.x, fresh.y);
      },
    });
  }
  if (!pinned) {
    attempts.push({
      method: 'coordinates',
      run: async () => {
        if (foundFresh) throw new Error('the control was found in a fresh read and tapped there');
        // An unnamed tap (a map point) tries the press form first, which map views accept. A plain tap is the fallback.
        if (!d.target_label && device.tapOnMap) {
          try {
            return await device.tapOnMap(d.x!, d.y!);
          } catch {
            // fall through to the plain tap
          }
        }
        return device.tap(d.x!, d.y!);
      },
    });
  }
  for (const attempt of attempts) {
    // Each method waits for the control too. A fallback must not fire into a moving screen.
    if (d.target_label && device.elements && attempt.method !== 'label') {
      await settleScreen(device, { label: d.target_label, capMs: 1000, pollMs: 150, sleep, screen });
    }
    // A tap on empty space (a map point) is checked on the pixels, since a point dropped on a map doesn't change the element
    // list. Any other tap, including one on a listed control, is checked on the element list.
    const pixels = (emptySpace || d.map_point === true) && !onList;
    const before = await screenState(device, screen, pixels);
    try {
      await attempt.run();
    } catch (err) {
      audit({ event: 'tap_attempt', method: attempt.method, label: d.target_label, ok: false, error: (err as Error).message });
      continue;
    }
    // Give the screen a moment to react, and stop once it has moved (400 ms at most).
    let changed = false;
    for (let waited = 0; waited < 400 && !changed; waited += 100) {
      await sleep(100);
      changed = (await screenState(device, screen, pixels)) !== before;
    }
    audit({ event: 'tap_attempt', method: attempt.method, label: d.target_label, ok: true, changed });
    if (changed) return 'changed';
  }
  return 'unchanged';
}

async function screenHash(device: Device): Promise<string> {
  return hashShot(await device.screenshot());
}

// Fingerprint of one screenshot, used to tell whether the screen changed.
function hashShot(png: Buffer): string {
  return createHash('sha256').update(png).digest('hex');
}

// The screen's state for change checks. The element list reads much faster than a screenshot and ignores the status bar
// clock. Pixels are used with no element list, or when the tap wasn't on a named control (a map, say).
async function screenState(device: Device, screen: Size, pixels: boolean): Promise<string> {
  if (!pixels && device.elements) return elementsKey(normalizeElements(await device.elements(), screen));
  return screenHash(device);
}

// If the driver lacks a gesture, the run fails with a clear message instead of silently doing nothing.
function needGesture<T extends (...a: never[]) => Promise<void>>(fn: T | undefined, name: string): T {
  if (!fn) throw new DeviceError(`${name} is not supported on this device`);
  return fn;
}

async function act(device: Device, d: Decision, audit: (e: object) => void, goal: string, sleep: (ms: number) => Promise<void>, relaunch?: () => Promise<void>): Promise<void> {
  switch (d.action) {
    case 'tap': await tapUntilScreenChanges(device, d, audit, sleep); return;
    case 'swipe': return device.swipe(d.x!, d.y!, d.x2!, d.y2!);
    case 'type': return device.type(d.text!);
    case 'open_url': return openDeeplink(device, d.url!, audit, goal);
    case 'back': return device.back();
    case 'relaunch': return needGesture(relaunch, 'relaunch').call(undefined);
    case 'set_location': return needGesture(device.setLocation, 'set location').call(device, d.latitude!, d.longitude!);
    case 'long_press': return needGesture(device.longPress, 'long press').call(device, d.x!, d.y!, 1000);
    case 'double_tap': return needGesture(device.doubleTap, 'double tap').call(device, d.x!, d.y!);
    case 'pinch_in': return zoomAt(device, d, 'in', audit, sleep);
    case 'pinch_out': return zoomAt(device, d, 'out', audit, sleep);
    case 'wait': return;
    default: throw new ContractError(`action ${d.action} is not executable`);
  }
}

