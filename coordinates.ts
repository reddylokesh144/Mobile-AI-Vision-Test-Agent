// Maps the model's normalized 0..1000 coordinates to device pixels, clamped to the screen.
import type { Size } from './types.ts';

export function toPixels(x: number, y: number, screen: Size): { x: number; y: number } {
  const clamp = (v: number, max: number) => Math.min(Math.max(v, 0), max);
  return {
    x: clamp(Math.round((x * screen.width) / 1000), screen.width - 1),
    y: clamp(Math.round((y * screen.height) / 1000), screen.height - 1),
  };
}

// `adb shell input text` treats spaces and shell metacharacters specially, so escape them to get the
// text into the field unchanged. `input text` can't handle non-ASCII.
export function escapeAdbText(text: string): string {
  let out = '';
  for (const ch of text.replace(/[\r\n]+/g, ' ')) {
    if (ch === ' ') out += '%s';
    else if (ch === '%') out += '\\%';
    else if (/[A-Za-z0-9]/.test(ch)) out += ch;
    else if (/[-_.,:@/+=]/.test(ch)) out += ch;
    else if (ch.charCodeAt(0) < 128) out += '\\' + ch; // other ASCII symbols get a backslash
    // Non-ASCII characters (say, a Cyrillic letter that looks like a Latin one) can't go through
    // `input text` and would break the command, so they get dropped.
  }
  return out;
}

// Android keycode for a typed character, used to send one key event per character. Returns null for characters
// without a plain key (those go through `input text`). Uppercase letters need Shift, so the shift flag is set.
export function keyFor(ch: string): { code: number; shift: boolean } | null {
  if (/^[a-z]$/.test(ch)) return { code: ch.charCodeAt(0) - 97 + 29, shift: false };
  if (/^[A-Z]$/.test(ch)) return { code: ch.charCodeAt(0) - 65 + 29, shift: true };
  if (/^[0-9]$/.test(ch)) return { code: ch.charCodeAt(0) - 48 + 7, shift: false };
  const symbols: Record<string, number> = { ' ': 62, '@': 77, '.': 56, ',': 55, '-': 69, '/': 76 };
  return ch in symbols ? { code: symbols[ch], shift: false } : null;
}
