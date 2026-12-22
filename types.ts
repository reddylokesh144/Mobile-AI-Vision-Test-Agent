// Shared types. Erasable TypeScript only (no enums, no parameter properties), so Node can run it as is.

export type ActionKind = 'tap' | 'type' | 'swipe' | 'back' | 'wait' | 'open_url' | 'done' | 'fail' | 'long_press' | 'double_tap' | 'pinch_in' | 'pinch_out' | 'relaunch' | 'set_location';

export type InterruptionType = 'none' | 'rating' | 'upsell' | 'alert' | 'other';

// One action the vision model proposes. Coordinates are normalized to 0..1000 of the screenshot.
// A control from the platform's accessibility tree, in device units (pixels on Android, points on iOS).
export interface RawElement {
  label: string; // visible text, or the content description or accessibility label
  kind: string; // class or role, e.g. android.widget.Button or Button
  clickable: boolean;
  state?: string; // 'checked', 'unchecked' or 'selected', if the control reports it
  bounds: { x1: number; y1: number; x2: number; y2: number };
}

// The same element, normalized to 0..1000 and numbered for the model.
export interface UiElement {
  index: number;
  label: string;
  kind: string;
  clickable: boolean;
  state?: string; // 'checked', 'unchecked' or 'selected', if the control reports it
  x: number; // center, normalized 0..1000
  y: number;
}

export interface Decision {
  action: ActionKind;
  url?: string; // open_url only: a deeplink such as myapp://path?x=y
  element_index?: number; // tap a numbered accessibility element instead of raw coordinates
  x?: number;
  y?: number;
  box?: [number, number, number, number]; // x1,y1,x2,y2 normalized 0..1000 around the control. The tap goes to the centre.
  x2?: number;
  wait_seconds?: number; // wait only: a fixed time the test asks for. Slept as is, no screen label awaited.
  latitude?: number; // set_location: degrees, as written in the test
  longitude?: number;
  y2?: number;
  text?: string;
  is_interruption: boolean;
  // The model says this tap is on an empty part of a map. It's a point it picked, not a named control.
  map_point?: boolean;
  interruption_type: InterruptionType;
  // The label the model gives the control it wants to touch (e.g. "Close", "Delete all data").
  target_label?: string;
  reason: string;
  reasoning?: string; // why the driver picked this action, and what it sees on screen. The tap judge reads it.
  // A text-only step sets this when the element list isn't enough. The run then asks the vision model instead.
  needs_vision?: boolean;
  // What the model expects to see after this action, in its own words (e.g. "the checkbox is now checked").
  expect?: string;
  // Set on the next step: whether the previous action's expectation held on screen.
  expect_met?: boolean;
  // The numbered test step this action belongs to, as the model reads it.
  current_step?: number;
  // Before acting: the step text copied from the test, and one line on what the screen shows.
  step_text?: string;
  // With a wait: the step in step_text is done on screen (e.g. a check like "no pop-ups"). No device action.
  step_done?: boolean;
  screen?: string;
}

export interface Size {
  width: number;
  height: number;
}

// All the loop needs from a device. ADB implements it, and tests use a fake.
export interface ReadDiagnostics {
  ok: boolean;
  items: number;
  bytes: number;
  error?: string;
  head?: string; // start of the raw output, when it parsed to no items
}

export interface Device {
  // What the last element read returned: count, raw size, the error, or the start of the raw output when empty. Logged per step.
  lastRead?: ReadDiagnostics;
  size(): Promise<Size>;
  screenshot(): Promise<Buffer>;
  tap(x: number, y: number): Promise<void>;
  swipe(x1: number, y1: number, x2: number, y2: number): Promise<void>;
  type(text: string): Promise<void>;
  back(): Promise<void>;
  openUrl(url: string): Promise<void>; // opens a URL or deeplink on the device
  // Gestures beyond tap and swipe. Optional. A driver without one fails that action with a clear message.
  longPress?(x: number, y: number, ms: number): Promise<void>;
  doubleTap?(x: number, y: number): Promise<void>;
  // Presses the element with this accessibility label instead of touching coordinates. Optional. Tried first on tap when a label is known.
  pressLabel?(label: string): Promise<void>;
  // A touch for maps and other views that reject a plain tap. Optional. Without it, the driver uses tap().
  tapOnMap?(x: number, y: number): Promise<void>;
  pinch?(x: number, y: number, direction: 'in' | 'out'): Promise<void>; // zoom centred on x,y, e.g. a map
  // Sets the device GPS position (simulator or emulator). Optional. Without it, a set_location action fails with a clear message.
  setLocation?(latitude: number, longitude: number): Promise<void>;
  // Accessibility tree for the current screen. Optional. A driver can return [] if it can't read one.
  elements?(): Promise<RawElement[]>;
}

export interface VisionInput {
  goal: string;
  screenshot: Buffer | null; // null on a text-only step. The model decides from the element list alone.
  elements: UiElement[];
  ocrText?: string[]; // text read from the screenshot, when --ocr is on
  lastExpect?: string; // what the previous action was supposed to produce, for the model to check
  history: string[];
  step: number;
  maxSteps: number;
}

export interface VisionModel {
  decide(input: VisionInput): Promise<Decision>;
}

// Model output that breaks the contract. The run halts and the agent never acts on it.
export class ContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContractError';
  }
}

// ADB or device failure. The run ends as a FAIL, not a crash.
export class DeviceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceError';
  }
}
