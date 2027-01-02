// AFD-601: a step keeps its place on the screen when the mode changes. jsdom lays nothing out, so
// the canvas's place is given here as the shell's grid gives it: the palette (Design) takes 184 px
// at its left, and React Flow hears of the new size after the change, as from the browser.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { buildModel, ROOT } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { Snapshot } from '../../../src/core/protocol';
import { App, forgetViewRestored } from '../../../src/webview/App';
import { useUi } from '../../../src/webview/store';

const doc = parse(
  readFileSync(join(__dirname, '../../../samples/hello.flow.yaml'), 'utf8'),
) as FlowDocument;
const snapshot: Snapshot = {
  docVersion: 1,
  doc,
  stale: false,
  findings: [],
  openPorts: openFailPorts(buildModel(doc)),
  autoPositions: {},
};

const left = () => (document.querySelector('.afd-left') ? 184 : 0);
const width = () => 1440 - left() - 340;
let sizes: (() => void)[] = [];
let later = 0;

beforeEach(() => {
  sizes = [];
  later = 0;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private told: (seen: []) => void) {}
      observe() {
        sizes.push(() => this.told([]));
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const now = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => now() + later);
  const proto = HTMLElement.prototype;
  const canvas = (el: HTMLElement) => !!el.closest('.react-flow');
  vi.spyOn(proto, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return canvas(this) ? width() : 0;
  });
  vi.spyOn(proto, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return canvas(this) ? 860 : 0;
  });
  vi.spyOn(proto, 'getBoundingClientRect').mockImplementation(
    () => ({ left: left(), top: 38, width: width(), height: 860 }) as DOMRect,
  );
  forgetViewRestored();
  useUi.setState({ snapshot: null, selection: {}, mode: 'design', level: ROOT, run: null });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const resized = () => act(async () => sizes.forEach((told) => void told()));
/** Where the flow's origin is on the screen, and the zoom. */
const place = () => {
  const style = document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform;
  const [x, y, zoom] = (style?.match(/-?[\d.]+/g) ?? []).map(Number);
  return { x: (x ?? 0) + left(), y, zoom };
};
const open = async () => {
  render(<App />);
  await act(async () => useUi.getState().setSnapshot(snapshot));
  await resized();
};
const mode = (to: 'design' | 'code' | 'run') => act(async () => useUi.getState().setMode(to));

it('a step stays where it is over Design, Code and Run, before and after the new size is known', async () => {
  await open();
  const before = place();
  expect(before.x).toBeGreaterThan(184);
  later = 1000;
  for (const to of ['code', 'run', 'design', 'run', 'design'] as const) {
    await mode(to);
    expect([to, place()]).toEqual([to, before]);
    await resized();
    expect([to, place()]).toEqual([to, before]);
  }
});

it('a flow that opens into Run is fitted to the canvas Run has', async () => {
  await open();
  const inDesign = place();
  await mode('run');
  await resized();
  // In the middle of a canvas that starts 184 px further left.
  expect(place().x).toBe(inDesign.x - 92);
});
