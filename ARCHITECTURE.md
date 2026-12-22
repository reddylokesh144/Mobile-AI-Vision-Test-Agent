# Architecture

This agent runs a plain-English test on an Android emulator or an iOS simulator. It takes a screenshot, asks a
model what to do next, checks the answer, performs it, and repeats until the test passes, fails, or runs out of budget.

## One step, end to end

1. **Observe.** `run-loop.ts` takes a screenshot and, when the driver has one, reads the element list
   (`ui-tree.ts`). On iOS, Apple Vision also reads on-screen text (`ocr.ts`). It is on by default there and off on Android.
2. **Decide.** A cheap text model answers from the element list when it can. Otherwise a vision model
   (`claude-vision.ts`, or `gemini-vision.ts` with `--provider gemini`) answers from the screenshot.
   `--full-vision` skips the text step.
3. **Check the answer.** `decision-contract.ts` turns the raw answer into a `Decision` and rejects broken ones.
   `validate-action.ts` checks it against the test steps and the screen. `element-match.ts` snaps a label or
   element index to the real control. `goal-steps.ts` reads the numbered steps out of the test.
4. **Act.** `run-loop.ts` sends the tap, swipe, type, back, deeplink, or location change through the device.
   Taps try the accessibility label first, then a fresh read, then the model's coordinates.
   `--tap-check` asks Gemini (`judge.ts`) to confirm each tap before it is sent.
5. **Settle.** The loop waits for the screen to stop changing before the next step.

When the model says it is done, `judge.ts` (Sonnet) checks the final screenshot. The run passes only if that check agrees.

## Modules

| Area | File | What it does |
| --- | --- | --- |
| Entry | `cli.ts` | Parses flags, runs `--check`, picks the device and model, runs one test or a batch, writes the run folder. |
| Loop | `run-loop.ts` | `runTest`: the step loop, plus the tap, deeplink, zoom, and settle helpers it uses. |
| Checks | `decision-contract.ts` | Turns raw model output into a `Decision`, or throws `ContractError`. |
| Checks | `validate-action.ts` | Rejects actions that don't match the test or the screen. |
| Checks | `element-match.ts` | Matches labels and element indexes to controls on screen. |
| Checks | `goal-steps.ts` | Numbered steps, part headers, and quote matching. |
| Checks | `safety-gate.ts` | Label and reason checks for destructive actions. **Off for now**: `run-loop.ts` has it commented out. |
| Models | `claude-vision.ts` | Screenshot model (Claude). Builds the prompt and the action tool. |
| Models | `gemini-vision.ts` | Screenshot model (Gemini). Same prompt and tool as Claude. |
| Models | `judge.ts` | Tap check (Gemini, opt-in) and final check (Sonnet). |
| Models | `template-select.ts`, `steps-format.ts` | Text-only Claude calls: pick templates, split a prompt into steps. |
| Devices | `types.ts` | The `Device` interface and shared types. |
| Devices | `android-device.ts` | adb, plus a UIAutomator helper for the element list. |
| Devices | `ui-tree.ts` | Parses the Android UIAutomator XML and the iOS `idb ui describe-all` output into one element list. |
| Devices | `ios-device.ts` | `simctl` and `idb` for simulators. macOS only. |
| Devices | `ocr.ts`, `ocr/vision-ocr.swift` | Apple Vision text reading for iOS. macOS only. |
| Devices | `crash-logs.ts` | Crash evidence after a run: logcat on Android, crash reports on iOS. |
| Helpers | `run-command.ts` | Runs external tools, finds them on PATH, `sleep`. |
| Helpers | `image.ts` | Shrinks screenshots (ImageMagick, optional) and reads PNG size. |
| Helpers | `coordinates.ts` | Maps 0 to 1000 model coordinates to device pixels. |
| Helpers | `cost.ts` | Token counts to dollars, per model. |
| Test files | `test-file.ts` | Reads `tests/*.txt` and templates. |
| Reports | `flow-report.ts` | `flow.html`: each step's screenshot with the tap marked. |
| Reports | `timing-report.ts` | Per-step timing table from `audit.jsonl`. |
| Reports | `triage.ts` | `summary.json`: where the time went and which guards fired. |
| Reports | `batch-report.ts` | Batch tables and pass rates for `--test all`. |

## What a run writes

`runs/<timestamp>/` holds `result.json`, `audit.jsonl` (one event per line), `capture_NNN.png` for each action,
`final.png`, `flow.html`, and `summary.json`. Each finished run also adds a line to `runs/verdicts.jsonl`.
Passing runs save their recorded steps to `replays/`. A later run of the same test replays a step without a model call
when the screen still matches the recorded one.

## Known rough spots

- **`runTest` is about 1,000 lines.** Most of the state (step counters, budgets, last tap, held steps) lives in
  one closure, so it is hard to read in one go. The next fix is to move that state into one object and split
  the loop into observe, decide, check, and act functions.
- **`cli.ts` is about 800 lines.** Argument parsing, preflight, batch runs, and report writing could each be a module.
- **The safety gate is off.** It is still in the repo. Turn it back on or delete it, so the doc and code agree.
