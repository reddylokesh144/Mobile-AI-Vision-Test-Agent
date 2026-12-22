// Matches the model's answers to what is on screen: element indexes, labels and positions.
import { ContractError, type Decision, type UiElement } from './types.ts';

// Share of labels two screens have in common, from 0 to 1. Decides whether a recorded step still fits.
export function labelSimilarity(a: string[], b: string[]): number {
  const A = new Set(a.filter(Boolean));
  const B = new Set(b.filter(Boolean));
  if (A.size === 0 && B.size === 0) return 1;
  let common = 0;
  for (const x of A) if (B.has(x)) common += 1;
  return common / (A.size + B.size - common);
}

// The element list as one string, for comparing two reads of the same screen.
export function elementsKey(els: UiElement[]): string {
  return els.map((e) => `${e.label}|${e.x},${e.y}`).join('\n');
}

// Swaps the model's label for the exact label of the one element it fits. Only when exactly one fits. If several do,
// the label stays as it is, so the ambiguity check can ask the model to choose.
export function snapToElement(d: Decision, elements: UiElement[]): Decision {
  if (d.action !== 'tap' || d.element_index !== undefined || !d.target_label) return d;
  const norm = (t: string) => t.toLowerCase().replace(/\s+/g, ' ').trim();
  const want = norm(d.target_label);
  if (want.length < 3) return d;
  const fits = elements.filter((e) => {
    const have = norm(e.label);
    return have.length >= 3 && (have.includes(want) || want.includes(have));
  });
  if (fits.length !== 1) return d;
  const el = fits[0];
  if (el.label === d.target_label) return d;
  return { ...d, target_label: el.label, x: el.x, y: el.y };
}

// Replaces an element_index with that element's center and real label. An index that is not on screen
// is a contract violation: the model is referring to something it cannot see.
export function resolveElement(d: Decision, elements: UiElement[]): Decision {
  if (d.element_index === undefined) return d;
  const el = elements.find((e) => e.index === d.element_index);
  if (!el) throw new ContractError(`element_index ${d.element_index} is not on this screen`);
  return { ...d, x: el.x, y: el.y, target_label: el.label };
}
