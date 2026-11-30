// AFD-48: navigation and onboarding. Ctrl+F finds a node on any level and shows it, the box
// staying open; the run panel's failed steps open where they are; the palette folds to icons, the
// legend opens from "?", the side panel folds to a strip; a level with only Start and End offers a
// way to begin.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel, ROOT } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import { newFlowText } from '../../../src/core/flow/template';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { RunView } from '../../../src/core/protocol';
import { App } from '../../../src/webview/App';
import { useUi } from '../../../src/webview/store';
import { posted } from './setup';

const os = parse(
  readFileSync(join(__dirname, '../../../examples/os-upgrade.flow.yaml'), 'utf8'),
) as FlowDocument;
const model = buildModel(os);
const inner = [...model.nodes.values()].find((e) => e.level !== ROOT && e.node.type === 'task');
if (!inner) throw new Error('the sample has no step inside a subflow');
const settle = () => act(() => new Promise((r) => setTimeout(r, 10)));
const key = (el: Element, k: string, init: KeyboardEventInit = {}) =>
  act(() => {
    fireEvent.keyDown(el, { key: k, ...init });
  });

function show(doc: FlowDocument) {
  act(() =>
    useUi.getState().setSnapshot({
      docVersion: Date.now(),
      doc,
      stale: false,
      findings: [],
      openPorts: openFailPorts(buildModel(doc)),
      autoPositions: {},
    }),
  );
}

beforeEach(() => {
  posted.length = 0;
  useUi.setState({
    snapshot: null,
    selection: {},
    contextMenu: null,
    portMenu: null,
    quickAdd: null,
    pick: null,
    find: false,
    findQuery: '',
    centerOn: null,
    paletteCollapsed: false,
    panelCollapsed: false,
    pendingBinding: null,
    leave: null,
    run: null,
    runNodes: null,
    mode: 'design',
    level: ROOT,
    testMode: true,
  });
  // AFD-360: a desktop-wide designer: below 1200 px the palette opens folded.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
  show(os);
});
afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
});

describe('find', () => {
  it('Ctrl+F finds a step inside a subflow and shows it there; the box stays open', async () => {
    render(<App />);
    key(document.body, 'f', { ctrlKey: true });
    await settle();
    const box = screen.getByRole('combobox', { name: 'Find a node' });
    expect(document.activeElement).toBe(box);
    fireEvent.change(box, { target: { value: inner.node.title } });
    const option = document.querySelector(`[data-found="${inner.node.id}"]`) as HTMLElement;
    expect(option.textContent).toContain(model.nodes.get(inner.level)?.node.title);
    // The first result is the active one; arrows move, Enter shows it, opening its level.
    const index = [...document.querySelectorAll('[data-found]')].indexOf(option);
    for (let i = 0; i < index; i++) key(box, 'ArrowDown');
    // The canvas brings the node to the middle once its level is drawn (and clears the request).
    const centered: (string | null)[] = [];
    const off = useUi.subscribe((st) => centered.push(st.centerOn));
    key(box, 'Enter');
    off();
    expect(useUi.getState().level).toBe(inner.level);
    expect(useUi.getState().selection).toEqual({ node: inner.node.id });
    expect(centered).toContain(inner.node.id);
    await settle();
    // The canvas is new on that level; the box came back with what was typed, focused.
    const again = screen.getByRole('combobox', { name: 'Find a node' }) as HTMLInputElement;
    expect(again.value).toBe(inner.node.title);
    expect(document.activeElement).toBe(again);
    key(again, 'Escape');
    expect(useUi.getState().find).toBe(false);
  });

  it('Ctrl+F works from a field, and Find Node… is in the canvas menu', async () => {
    render(<App />);
    const field = screen.getByLabelText('Name');
    act(() => field.focus());
    key(field, 'f', { ctrlKey: true });
    expect(useUi.getState().find).toBe(true);
    act(() => useUi.getState().openFind(false));
    act(() => useUi.getState().openContextMenu({ target: { kind: 'pane' }, x: 10, y: 10 }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Find Node/ }));
    expect(useUi.getState().find).toBe(true);
  });
});

describe('failed steps in the run panel', () => {
  it('lists the steps where hosts failed, on any level, and shows one where it is', () => {
    const run: RunView = {
      id: 'r1',
      mode: 'check',
      state: 'done',
      rc: 2,
      startedAt: '2026-10-31T08:00:00Z',
      finishedAt: '2026-10-31T08:01:00Z',
      source: 'local',
      flowVersion: os.flow.version,
    };
    render(<App />);
    act(() =>
      useUi.setState({
        mode: 'run',
        run,
        runNodes: { [inner.node.id]: { state: 'failed', hosts: 3, failed: 1 } },
      }),
    );
    const list = document.querySelector('[data-failed-steps]') as HTMLElement;
    expect(list.textContent).toContain('1 of 3 hosts failed');
    // AFD-402: as the step's badge, a host that could not be reached is unreachable.
    act(() =>
      useUi.setState({
        runNodes: { [inner.node.id]: { state: 'failed', hosts: 3, failed: 1, unreachable: 1 } },
      }),
    );
    expect(document.querySelector('[data-failed-steps]')?.textContent).toContain(
      '1 of 3 hosts unreachable',
    );
    const shown = document.querySelector('[data-failed-steps]') as HTMLElement;
    fireEvent.click(within(shown).getByRole('button', { name: inner.node.title }));
    expect(useUi.getState().level).toBe(inner.level);
    expect(useUi.getState().selection).toEqual({ node: inner.node.id });
  });

  it('a run a rejection ended lists them as not approved, not failed (AFS-208)', () => {
    const run: RunView = {
      id: 'r2',
      mode: 'real',
      state: 'done',
      rc: 2,
      startedAt: '2026-10-31T08:00:00Z',
      finishedAt: '2026-10-31T08:01:00Z',
      source: 'local',
      flowVersion: os.flow.version,
      summary: {
        nodes: {},
        outcome: { 'fw-01': 'Rejected at [ask] Change approval. Ended at [no] Not approved' },
        failures: [],
        unreachable: [],
        hosts: ['fw-01'],
        stoppedEarly: false,
      },
    };
    render(<App />);
    act(() =>
      useUi.setState({
        mode: 'run',
        run,
        runNodes: { [inner.node.id]: { state: 'warn', hosts: 1, failed: 1 } },
      }),
    );
    const list = document.querySelector('[data-failed-steps]') as HTMLElement;
    expect(list.textContent).toContain('Not approved');
    expect(list.textContent).toContain('1 of 1 host rejected');
    expect(list.textContent).not.toContain('failed');
  });
});

describe('side panels', () => {
  it('the palette folds to named icons; the legend opens from "?" and Escape closes it', () => {
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Palette' }));
    expect(useUi.getState().paletteCollapsed).toBe(true);
    const palette = screen.getByRole('complementary', { name: 'Palette' });
    expect(within(palette).getByRole('button', { name: 'Task' }).textContent).toBe('');
    const legend = within(palette).getByRole('button', { name: 'Legend' });
    act(() => legend.focus());
    fireEvent.click(legend);
    expect(screen.getByRole('dialog', { name: 'Legend' }).textContent).toContain('Problem path');
    key(screen.getByRole('dialog', { name: 'Legend' }), 'Escape');
    expect(screen.queryByRole('dialog', { name: 'Legend' })).toBeNull();
    expect(document.activeElement).toBe(legend);
    fireEvent.click(within(palette).getByRole('button', { name: 'Expand Palette' }));
    expect(useUi.getState().paletteCollapsed).toBe(false);
  });

  it('the side panel folds to a strip (Enter on its edge or the "…" menu) and comes back', () => {
    render(<App />);
    const edge = screen.getByRole('separator', { name: 'Resize the side panel' });
    key(edge, 'Enter');
    expect(useUi.getState().panelCollapsed).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Show Side Panel' }));
    expect(useUi.getState().panelCollapsed).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Hide Side Panel' }));
    expect(useUi.getState().panelCollapsed).toBe(true);
  });

  it('AFD-164: a drag of the panel edge ends when the button is up, with no pointerup seen', () => {
    render(<App />);
    const edge = screen.getByRole('separator', { name: 'Resize the side panel' });
    const before = useUi.getState().panelWidth;
    fireEvent.pointerDown(edge, { clientX: 500, pointerId: 1, buttons: 1 });
    fireEvent.pointerMove(edge, { clientX: 460, pointerId: 1, buttons: 1 });
    const dragged = useUi.getState().panelWidth;
    expect(dragged).not.toBe(before);
    // Released outside the webview's frame: the next move comes with no button down.
    fireEvent.pointerMove(edge, { clientX: 420, pointerId: 1, buttons: 0 });
    fireEvent.pointerMove(edge, { clientX: 300, pointerId: 1, buttons: 1 });
    expect(useUi.getState().panelWidth).toBe(dragged);
  });
});

describe('a level with only Start and End', () => {
  const empty = parse(newFlowText('Edge checks', 'edge-checks', createIdFactory())) as FlowDocument;

  it('offers the first step on the Start to End wire, or an import or a sample', () => {
    show(empty);
    render(<App />);
    const card = screen.getByRole('region', { name: 'Start this level' });
    fireEvent.click(within(card).getByRole('button', { name: /Add a Step/ }));
    const wire = empty.edges?.[0];
    expect(useUi.getState().quickAdd).toMatchObject({ type: 'task', insertOn: wire?.id });
    act(() => useUi.getState().openQuickAdd(null));
    fireEvent.click(within(card).getByRole('button', { name: 'Import Ansible Playbooks…' }));
    fireEvent.click(within(card).getByRole('button', { name: /Import AWX Workflow/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Open Sample Flow…' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Get Started' }));
    expect(posted.filter((m) => (m as { type: string }).type === 'startFrom')).toEqual([
      { type: 'startFrom', what: 'playbooks' },
      { type: 'startFrom', what: 'awx' },
      { type: 'startFrom', what: 'sample' },
      { type: 'startFrom', what: 'tour' },
    ]);
  });

  it('a calmer first screen: the basics, the rest folded, nothing about failures yet (AFD-72)', () => {
    show(empty);
    render(<App />);
    const palette = screen.getByRole('complementary', { name: 'Palette' });
    const first = within(palette)
      .getAllByRole('button')
      .map((b) => b.textContent?.trim())
      .filter(Boolean);
    expect(first.slice(0, 4)).toEqual(['Task', 'Subflow', 'Decision', 'Approval']);
    const more = palette.querySelector('details[data-fold="palette-more"]') as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect(more.textContent).toMatch(/^More node types.*Parallel.*Join.*Start.*End/);
    // No step can fail yet: no patterns, no readiness, no lens.
    expect(within(palette).queryByText('Failure patterns')).toBeNull();
    expect(screen.queryByText('Readiness')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Lens/ })).toBeNull();
    // The flow's details are folded, with what they hold in the summary.
    const details = document.querySelector(
      'details[data-fold="flow-details"]',
    ) as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toBe('More: edge-checks · version 1');
    expect(screen.getByText(/What a run asks for/)).toBeTruthy();
  });

  // AFD-388: it was only in the empty canvas's right-click menu.
  it('the palette inserts a shared subflow on the open level, as the canvas menu does', () => {
    show(empty);
    render(<App />);
    const palette = screen.getByRole('complementary', { name: 'Palette' });
    const more = palette.querySelector('details[data-fold="palette-more"]') as HTMLDetailsElement;
    expect(more.textContent).toMatch(/End.*Shared Subflow…/);
    posted.length = 0;
    fireEvent.click(within(palette).getByRole('button', { name: 'Shared Subflow…' }));
    expect(posted.filter((m) => (m as { type: string }).type === 'insertShared')).toEqual([
      expect.objectContaining({ type: 'insertShared', level: 'root' }),
    ]);
    act(() => useUi.getState().setPaletteCollapsed(true));
    expect(within(palette).getByRole('button', { name: 'Shared Subflow…' })).toBeTruthy();
    act(() => useUi.getState().setPaletteCollapsed(false));
  });

  it('is not there in Code mode, nor once the level has a step', () => {
    show(empty);
    render(<App />);
    act(() => useUi.getState().setMode('code'));
    expect(screen.queryByRole('region', { name: 'Start this level' })).toBeNull();
    act(() => useUi.getState().setMode('design'));
    show(os);
    expect(screen.queryByRole('region', { name: 'Start this level' })).toBeNull();
  });
});
