// Accessibility tree support. Parses the Android UIAutomator XML dump and the iOS `idb ui describe-all`
// JSON into raw elements, then normalizes them to the same 0..1000 space the model uses.
import type { RawElement, Size, UiElement } from './types.ts';

// How labels are compared: trimmed and lower case. Missing labels count as empty.
export function labelKey(label: string | undefined): string {
  return (label ?? '').trim().toLowerCase();
}

const MAX_ELEMENTS = 80; // keeps the prompt small on busy screens

const ENTITIES: Record<string, string> = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
const unescapeXml = (s: string) => s.replace(/&(amp|quot|apos|lt|gt);/g, (m) => ENTITIES[m] ?? m);

function parseAttributes(fragment: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of fragment.matchAll(/([\w-]+)="([^"]*)"/g)) out[m[1]] = unescapeXml(m[2]);
  return out;
}

// Adds the state key only when there is one, so elements without state stay unchanged.
const stateField = (state: string | undefined): { state?: string } => (state ? { state } : {});

// Checkable and selectable controls report their state. Without it the model cannot tell a ticked box from an empty one.
function uiautomatorState(attrs: Record<string, string>): string | undefined {
  if (attrs.checkable === 'true') return attrs.checked === 'true' ? 'checked' : 'unchecked';
  if (attrs.selected === 'true') return 'selected';
  return undefined;
}

// UIAutomator dump: every <node> carries text, content-desc, class, clickable and bounds="[x1,y1][x2,y2]".
export function parseUiautomatorXml(xml: string): RawElement[] {
  const out: RawElement[] = [];
  for (const m of xml.matchAll(/<node\b([^>]*?)\/?>/g)) {
    const attrs = parseAttributes(m[1]);
    const b = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attrs.bounds ?? '');
    if (!b || Number(b[3]) <= Number(b[1]) || Number(b[4]) <= Number(b[2])) continue; // skip zero-size nodes
    out.push({
      label: (attrs.text || attrs['content-desc'] || '').trim(),
      kind: attrs.class ?? '',
      clickable: attrs.clickable === 'true',
      ...stateField(uiautomatorState(attrs)),
      bounds: { x1: Number(b[1]), y1: Number(b[2]), x2: Number(b[3]), y2: Number(b[4]) },
    });
  }
  return out;
}

interface IdbEntry {
  AXLabel?: string | null;
  AXValue?: string | null;
  type?: string;
  enabled?: boolean;
  frame?: { x: number; y: number; width: number; height: number };
  children?: IdbEntry[];
}

// `idb ui describe-all --json` returns a tree of accessibility nodes with frames in points.
export function parseIdbDescribeAll(json: string): RawElement[] {
  const out: RawElement[] = [];
  const visit = (node: IdbEntry) => {
    if (node.frame && node.frame.width > 0 && node.frame.height > 0) {
      const f = node.frame;
      out.push({
        label: (node.AXLabel || (node.AXValue && !/^[01]$/.test(node.AXValue) ? node.AXValue : '') || '').trim(),
        kind: node.type ?? '',
        clickable: node.enabled !== false && (node.type === 'Button' || node.type === 'Cell' || node.type === 'Link'),
        // iOS reports a toggle's state as AXValue "1" (on) or "0" (off). It is kept apart from the label.
        ...stateField(node.AXValue === '1' ? 'checked' : node.AXValue === '0' ? 'unchecked' : undefined),
        bounds: { x1: f.x, y1: f.y, x2: f.x + f.width, y2: f.y + f.height },
      });
    }
    for (const child of node.children ?? []) visit(child);
  };
  const parsed = JSON.parse(json) as IdbEntry | IdbEntry[];
  for (const root of Array.isArray(parsed) ? parsed : [parsed]) visit(root);
  return out;
}

// A normalized element list. `omitted` counts usable elements left out (off-screen, or past the limit), so the
// model can be told to scroll for them instead of guessing that they do not exist.
export type ElementList = UiElement[] & { omitted?: number };

// Off-screen means the node's box does not overlap the screen at all (scrolled away, or outside the window).
const onScreen = (b: RawElement['bounds'], screen: Size) => b.x2 > 0 && b.y2 > 0 && b.x1 < screen.width && b.y1 < screen.height;

// Drops elements with no label that the user cannot tap, drops those off screen, converts bounds to 0..1000,
// keeps the most useful ones when there are too many (labelled and tappable first), and numbers them top to bottom.
export function normalizeElements(raw: RawElement[], screen: Size): ElementList {
  const clamp = (v: number) => Math.min(Math.max(Math.round(v), 0), 1000);
  const usable = raw.filter((e) => e.label || e.clickable);
  const visible = usable.filter((e) => onScreen(e.bounds, screen));
  // Rank before cutting: a labelled tappable control beats a labelled text, which beats an unlabelled one.
  const rank = (e: RawElement) => (e.label && e.clickable ? 0 : e.label ? 1 : 2);
  const byPosition = (a: RawElement, b: RawElement) => a.bounds.y1 - b.bounds.y1 || a.bounds.x1 - b.bounds.x1;
  const kept = [...visible].sort((a, b) => rank(a) - rank(b) || byPosition(a, b)).slice(0, MAX_ELEMENTS).sort(byPosition);
  const out: ElementList = kept.map((e, i) => {
    const cx = (e.bounds.x1 + e.bounds.x2) / 2;
    const cy = (e.bounds.y1 + e.bounds.y2) / 2;
    return {
      index: i,
      label: e.label,
      kind: e.kind,
      clickable: e.clickable,
      ...stateField(e.state),
      x: clamp((cx * 1000) / screen.width),
      y: clamp((cy * 1000) / screen.height),
    };
  });
  out.omitted = usable.length - kept.length;
  return out;
}

// One line per element for the prompt: [3] "Dark theme" (Switch) at 620,410 clickable
export function formatElements(elements: ElementList): string {
  if (elements.length === 0) return '(no accessibility elements available; use x and y coordinates)';
  const lines = elements
    .map((e) => `[${e.index}] "${e.label || '(no label)'}" (${e.kind || 'view'}) at ${e.x},${e.y}${e.state ? ` [${e.state}]` : ''}${e.clickable ? ' clickable' : ''}`);
  if (elements.omitted) lines.push(`(${elements.omitted} more not listed: off-screen or past the limit. Swipe to see more before deciding it is not there.)`);
  return lines.join('\n');
}
