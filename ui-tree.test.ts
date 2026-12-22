import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUiautomatorXml, parseIdbDescribeAll, normalizeElements, formatElements } from '../src/ui-tree.ts';

const UIAUTOMATOR_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node text="Settings" class="android.widget.TextView" clickable="false" bounds="[0,0][1000,200]" />
  <node text="" content-desc="Dark theme" class="android.widget.Switch" clickable="true" bounds="[0,400][1000,500]" />
  <node text="Delete &amp; reset" class="android.widget.Button" clickable="true" bounds="[0,800][1000,900]" />
  <node text="" class="android.view.View" clickable="false" bounds="[0,0][0,0]" />
</hierarchy>`;

test('parseUiautomatorXml reads labels, roles, clickability and bounds, and unescapes entities', () => {
  const els = parseUiautomatorXml(UIAUTOMATOR_XML);
  assert.equal(els.length, 3); // the zero-size node is dropped
  assert.deepEqual(els[1], {
    label: 'Dark theme', kind: 'android.widget.Switch', clickable: true,
    bounds: { x1: 0, y1: 400, x2: 1000, y2: 500 },
  });
  assert.equal(els[2].label, 'Delete & reset');
});

test('parseIdbDescribeAll walks the tree and reads AXLabel and frames in points', () => {
  const json = JSON.stringify([{
    type: 'Window', frame: { x: 0, y: 0, width: 393, height: 852 },
    children: [{ type: 'Button', AXLabel: 'Dark Mode', enabled: true, frame: { x: 20, y: 300, width: 353, height: 44 } }],
  }]);
  const els = parseIdbDescribeAll(json);
  const button = els.find((e) => e.label === 'Dark Mode');
  assert.ok(button);
  assert.equal(button.clickable, true);
  assert.deepEqual(button.bounds, { x1: 20, y1: 300, x2: 373, y2: 344 });
});

test('normalizeElements numbers top to bottom and converts centers to 0..1000', () => {
  const screen = { width: 1000, height: 1000 };
  const els = normalizeElements(parseUiautomatorXml(UIAUTOMATOR_XML), screen);
  assert.deepEqual(els.map((e) => e.label), ['Settings', 'Dark theme', 'Delete & reset']);
  assert.deepEqual(els.map((e) => e.index), [0, 1, 2]);
  assert.deepEqual({ x: els[1].x, y: els[1].y }, { x: 500, y: 450 });
});

test('formatElements gives the model a numbered list and says so when there is none', () => {
  const els = normalizeElements(parseUiautomatorXml(UIAUTOMATOR_XML), { width: 1000, height: 1000 });
  assert.match(formatElements(els), /\[1\] "Dark theme" \(android\.widget\.Switch\) at 500,450 clickable/);
  assert.match(formatElements([]), /no accessibility elements/);
});

test('checked state is read from Android checkable nodes and iOS AXValue, and shown to the model', async () => {
  const xml = '<hierarchy><node text="Favorites" class="android.widget.CheckBox" checkable="true" checked="true" clickable="true" bounds="[0,0][100,100]"/></hierarchy>';
  const raw = parseUiautomatorXml(xml);
  assert.equal(raw[0].state, 'checked');
  const idb = JSON.stringify({ AXLabel: 'Favorites', AXValue: '0', type: 'Switch', frame: { x: 0, y: 0, width: 50, height: 50 } });
  const ios = parseIdbDescribeAll(idb);
  assert.equal(ios[0].label, 'Favorites');
  assert.equal(ios[0].state, 'unchecked');
  const text = formatElements(normalizeElements(ios, { width: 100, height: 100 }));
  assert.match(text, /"Favorites".*\[unchecked\]/);
});

test('normalizeElements drops off-screen nodes and counts them as omitted', () => {
  const raw = [
    { label: 'Visible', kind: 'Button', clickable: true, bounds: { x1: 0, y1: 0, x2: 100, y2: 100 } },
    { label: 'Scrolled away', kind: 'Button', clickable: true, bounds: { x1: 0, y1: 1200, x2: 100, y2: 1300 } },
  ];
  const els = normalizeElements(raw, { width: 1000, height: 1000 });
  assert.deepEqual(els.map((e) => e.label), ['Visible']);
  assert.equal(els.omitted, 1);
  assert.match(formatElements(els), /1 more not listed/);
});

test('normalizeElements keeps labelled tappable controls first when the list is too long', () => {
  const raw = [];
  for (let i = 0; i < 90; i++) raw.push({ label: '', kind: 'View', clickable: true, bounds: { x1: 0, y1: i, x2: 10, y2: i + 1 } });
  raw.push({ label: 'Sign up', kind: 'Button', clickable: true, bounds: { x1: 0, y1: 950, x2: 10, y2: 960 } });
  const els = normalizeElements(raw, { width: 1000, height: 1000 });
  assert.equal(els.length, 80);
  assert.ok(els.some((e) => e.label === 'Sign up'), 'the labelled control survives the cut');
  assert.equal(els.omitted, 11);
});
