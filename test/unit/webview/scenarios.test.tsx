// AFD-116: scenarios in the designer: the chip opens the Scenarios tab; rows read in titles; New
// Scenario, Accept New Ends, Undo and the host checklist each ask the host for one change.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildModel } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { ScenarioHostResult } from '../../../src/core/protocol';
import { readonlyRows } from '../../../src/core/scenario/authoring';
import { checkLive } from '../../../src/core/scenario/live';
import { HostPickDialog } from '../../../src/webview/panels/HostPickDialog';
import { ScenariosPanel } from '../../../src/webview/panels/ScenariosPanel';
import { TopBar } from '../../../src/webview/panels/TopBar';
import { useUi } from '../../../src/webview/store';
import { posted } from './setup';

const FIX = join(__dirname, '../../fixtures/engine');
const doc = parse(readFileSync(join(FIX, 'routing-levels.flow.yaml'), 'utf8')) as FlowDocument;
const TEXT = readFileSync(join(FIX, 'routing-levels.scenarios.yaml'), 'utf8');
const WRONG = TEXT.replace('h03: gate.failed_hosts', 'h03: done');
const THIRD = 'a failed stage is handled, a failed gate stops the host there';
const requests = () =>
  posted
    .filter((m) => (m as { type: string }).type === 'scenarioEdit')
    .map((m) => (m as { request: unknown }).request);

beforeEach(() => {
  posted.length = 0;
  useUi.setState({
    snapshot: null,
    selection: {},
    mode: 'design',
    run: null,
    scenarioCheck: null,
    scenariosOpen: false,
    scenariosTab: false,
    scenarioEditing: null,
    scenarioShown: null,
    scenarios: null,
    hostPick: null,
    viewer: false,
    scenariosReadonly: false,
    scenarioResults: null,
    scenarioKeys: null,
    mayCheckScenarios: true,
  });
  act(() =>
    useUi.getState().setSnapshot({
      docVersion: 1,
      doc,
      stale: false,
      findings: [],
      openPorts: openFailPorts(buildModel(doc)),
      autoPositions: {},
    }),
  );
});
afterEach(cleanup);

describe('scenarios in the designer (AFD-116)', () => {
  it('the chip offers to add scenarios, then says how they stand, and opens the tab', () => {
    render(<TopBar />);
    const chip = () => document.querySelector<HTMLElement>('[data-scenario-chip]');
    expect(chip()?.textContent).toContain('Add Scenarios');
    act(() => useUi.getState().setScenarioCheck(checkLive(doc, WRONG), 0));
    expect(chip()?.textContent).toContain('Scenarios · 1 of 3 failing');
    expect(chip()?.dataset.scenarioChip).toBe('warn');
    fireEvent.click(chip() as HTMLElement);
    expect(useUi.getState()).toMatchObject({ scenariosOpen: true, scenariosTab: true });
  });

  it('rows read in titles; Accept New Ends asks the host to expect the new ends', () => {
    act(() => useUi.getState().setScenarioCheck(checkLive(doc, WRONG), 2));
    render(<ScenariosPanel />);
    const row = document.querySelector<HTMLElement>(`[data-scenario="${THIRD}"]`);
    expect(row?.dataset.verdict).toBe('fail');
    expect(row?.textContent).toContain('Prepare fails for h02; Gate fails for h03');
    expect(row?.textContent).toContain("h03 now ends at Gate's open failed_hosts; expected Done");
    fireEvent.click(row?.querySelector('[data-accept-ends]') as HTMLElement);
    expect(requests()).toEqual([{ kind: 'acceptEnds', name: THIRD }]);
    // Two changes made here can be taken back.
    fireEvent.click(screen.getByText('Undo'));
    expect(posted.some((m) => (m as { type: string }).type === 'scenarioUndo')).toBe(true);
    // Verify one in Ansible.
    fireEvent.click(row?.querySelectorAll('button')[2] as HTMLElement);
    expect(posted.at(-1)).toEqual({ type: 'runScenarios', names: [THIRD] });
  });

  it('New Scenario asks for one with hosts on the targets input and no expectations', () => {
    act(() => useUi.getState().setScenarioCheck(checkLive(doc, undefined), 0));
    render(<ScenariosPanel />);
    expect(document.querySelector('[data-scenarios-empty]')).not.toBeNull();
    fireEvent.click(screen.getByText('New Scenario'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'gate fails' } });
    fireEvent.change(screen.getByLabelText('Hosts'), { target: { value: '2' } });
    fireEvent.click(screen.getByText('Add Scenario'));
    expect(requests()).toEqual([
      {
        kind: 'add',
        scenario: { name: 'gate fails', inputs: { devices: ['host-01', 'host-02'] }, expect: {} },
      },
    ]);
  });

  it('the host checklist starts from the forced hosts and asks for the ones ticked', () => {
    act(() => {
      useUi.getState().setScenarioCheck(checkLive(doc, TEXT), 0);
      useUi
        .getState()
        .setHostPick({ scenario: THIRD, step: 'gate', outcome: 'failed', title: 'Fail for' });
    });
    render(<HostPickDialog />);
    expect(screen.getByRole('dialog').textContent).toContain('Gate: Fail for…');
    const box = (h: string) => screen.getByLabelText(h) as HTMLInputElement;
    expect(['h01', 'h02', 'h03', 'h04', 'h05'].map((h) => box(h).checked)).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]);
    fireEvent.click(box('h04'));
    fireEvent.click(box('h03'));
    fireEvent.click(screen.getByText('Save'));
    expect(requests()).toEqual([
      { kind: 'force', name: THIRD, step: 'gate', outcome: 'failed', hosts: ['h04'] },
    ]);
  });

  it('a scenario shown on the canvas follows each check, and Done goes back', () => {
    act(() => useUi.getState().setScenarioCheck(checkLive(doc, TEXT), 0));
    act(() => useUi.getState().editScenario(THIRD));
    expect(useUi.getState().mode).toBe('run');
    expect(useUi.getState().run?.scenario?.name).toBe(THIRD);
    expect(useUi.getState().run?.scenario?.passed).toBe(true);
    act(() => useUi.getState().setScenarioCheck(checkLive(doc, WRONG), 1));
    expect(useUi.getState().run?.scenario?.passed).toBe(false);
    act(() => useUi.getState().editScenario(null));
    expect(useUi.getState()).toMatchObject({ scenarioEditing: null, run: null });
  });
});

describe('read-only scenarios for web hosts (AFD-414)', () => {
  const FIRST = 'every host goes through';
  // The host's latest checks: the third failed at a1b2c3d in Ansible; the first passed on a key
  // the scenario no longer has, so it is stale.
  const failed = checkLive(doc, WRONG).results[2];
  const hostResults: ScenarioHostResult[] = [
    {
      name: FIRST,
      key: 'k-old',
      state: 'passed',
      commit: 'a1b2c3d4e5f6',
      at: '2026-12-01T10:00:00Z',
    },
    { name: THIRD, key: 'k3', state: 'failed', label: 'at a1b2c3d, Ansible', result: failed },
    {
      name: 'gone from the file',
      state: 'error',
      result: {
        name: 'gone from the file',
        passed: false,
        hosts: [{ host: 'fw-01', expected: 'done', actual: 'not run' }],
        error: 'The run stopped',
      },
    },
  ];
  const keys = { [FIRST]: 'k-new', [THIRD]: 'k3' };

  it('rows: expected ends in words, the latest result, stale by key, unknown names last', () => {
    const rows = readonlyRows(doc, checkLive(doc, TEXT), hostResults, keys);
    expect(rows.map((r) => r.name)).toEqual([
      FIRST,
      'hosts as comma-separated text, as an AWX survey answers',
      THIRD,
      'gone from the file',
    ]);
    expect(rows[0]?.latest).toMatchObject({ state: 'passed', stale: true, label: 'at a1b2c3d' });
    expect(rows[1]?.latest).toBeUndefined();
    expect(rows[2]?.latest).toMatchObject({
      state: 'failed',
      stale: false,
      label: 'at a1b2c3d, Ansible',
    });
    expect(rows[2]?.latest?.misses).toEqual([
      "h03: ended at Gate's open failed_hosts; the scenario expected Done",
    ]);
    expect(rows[2]?.expects).toContainEqual({ host: 'h03', end: "Gate's open failed_hosts" });
    expect(rows[3]).toMatchObject({
      planted: [],
      showable: false,
      expects: [{ host: 'fw-01', end: 'Done' }],
    });
    // Without keys, only the host's own word makes a result stale.
    expect(readonlyRows(doc, null, hostResults, null)[0]?.latest?.stale).toBe(false);
  });

  it('the panel shows and never edits; Show on Canvas asks nothing of the host', () => {
    act(() => {
      useUi.getState().setScenariosReadonly(true);
      useUi.getState().setScenarioCheck(checkLive(doc, TEXT), 3);
      useUi.getState().setScenarioResults(hostResults, keys);
    });
    render(<ScenariosPanel />);
    const panel = document.querySelector<HTMLElement>('[data-scenarios-readonly]');
    expect(panel?.dataset.scenariosPanel).toBe('4');
    for (const word of [
      'New Scenario',
      'Undo',
      'Open File',
      'Rename',
      'Duplicate',
      'Delete',
      'Accept New Ends',
    ])
      expect(screen.queryByText(word)).toBeNull();
    const row = (n: string) => document.querySelector<HTMLElement>(`[data-scenario="${n}"]`);
    expect(row(FIRST)?.dataset).toMatchObject({ state: 'passed', stale: 'true' });
    expect(row(THIRD)?.querySelector('[data-scenario-label]')?.textContent).toBe(
      'at a1b2c3d, Ansible',
    );
    expect(row(THIRD)?.querySelector('[data-scenario-expects]')?.textContent).toContain('h04Done');
    // Show on Canvas puts the host's result on the canvas, read-only: nothing is asked of the host.
    fireEvent.click(row(THIRD)?.querySelector('[aria-pressed]') as HTMLElement);
    expect(useUi.getState()).toMatchObject({
      mode: 'run',
      scenarioShown: THIRD,
      scenarioEditing: null,
    });
    expect(useUi.getState().run?.scenario?.passed).toBe(false);
    // A row the host has not checked shows the simulation's run.
    fireEvent.click(
      row('hosts as comma-separated text, as an AWX survey answers')?.querySelector(
        '[aria-pressed]',
      ) as HTMLElement,
    );
    expect(useUi.getState().run?.scenario?.passed).toBe(true);
    // Editing is refused: it would let a step's menu plant outcomes in the file.
    act(() => useUi.getState().editScenario(FIRST));
    expect(useUi.getState().scenarioEditing).toBeNull();
    expect(posted).toEqual([]);
  });

  it('Verify asks the host to run them; rows read being checked until results come', () => {
    act(() => {
      useUi.getState().setScenariosReadonly(true);
      useUi.getState().setScenarioCheck(checkLive(doc, TEXT), 0);
      useUi.getState().setScenarioResults(hostResults, keys);
    });
    render(<ScenariosPanel />);
    const row = (n: string) => document.querySelector<HTMLElement>(`[data-scenario="${n}"]`);
    const verify = (n: string) =>
      [...(row(n)?.querySelectorAll('button') ?? [])].find(
        (b) => b.textContent === 'Verify in Ansible',
      ) as HTMLButtonElement;
    fireEvent.click(verify(THIRD));
    expect(posted.at(-1)).toEqual({ type: 'runScenarios', names: [THIRD] });
    expect(row(THIRD)?.dataset.state).toBe('running');
    expect(verify(THIRD).disabled).toBe(true);
    // The last result's words stay while it runs again.
    expect(row(THIRD)?.querySelector('[data-scenario-label]')?.textContent).toBe(
      'at a1b2c3d, Ansible',
    );
    expect(row(FIRST)?.dataset.state).toBe('passed');
    fireEvent.click(screen.getByText('Verify All in Ansible'));
    expect(posted.at(-1)).toEqual({ type: 'runScenarios' });
    expect(row(FIRST)?.dataset.state).toBe('running');
    // The host's next answer says where each stands.
    act(() =>
      useUi
        .getState()
        .setScenarioResults([{ name: THIRD, state: 'passed', label: 'at b2c3d4e, Ansible' }], keys),
    );
    expect(row(THIRD)?.dataset.state).toBe('passed');
    expect(row(FIRST)?.dataset.state).toBe('none');
  });

  // AFS-359 R1E4-1 and R1E4-6: a web page in edit mode keeps scenarios read-only (never Add
  // Scenarios or New Scenario), and a person who cannot check them is offered no Verify.
  it('an editor page in read-only mode never offers adding; no Verify without checks', () => {
    act(() => {
      useUi.getState().setScenariosReadonly(true);
      useUi.getState().setMayCheckScenarios(false);
      useUi.getState().setScenarioResults(hostResults, keys);
    });
    render(<TopBar />);
    const chip = document.querySelector<HTMLElement>('[data-scenario-chip]');
    expect(chip?.textContent).toContain('Scenarios · 2 of 3 failed');
    expect(screen.queryByText(/Add Scenarios/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More run options' }));
    expect(screen.getByRole('menuitem', { name: 'Launch in AWX' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Run Scenarios' })).toBeNull();
    cleanup();
    render(<ScenariosPanel />);
    // What the host sent shows, without a check of its own (no scenarioCheck came).
    expect(document.querySelector('[data-scenario="every host goes through"]')).not.toBeNull();
    for (const word of ['New Scenario', 'Verify in Ansible', 'Verify All in Ansible'])
      expect(screen.queryByText(word)).toBeNull();
    // A host that says nothing about checks keeps offering them (older hosts).
    cleanup();
    act(() => useUi.getState().setMayCheckScenarios(true));
    render(<ScenariosPanel />);
    expect(screen.getByText('Verify All in Ansible')).toBeTruthy();
  });

  it('a viewer shows the chip only with the flag; the run menu keeps Run Scenarios', () => {
    act(() => {
      useUi.setState({ viewer: true });
      useUi.getState().setScenarioCheck(checkLive(doc, TEXT), 0);
    });
    render(<TopBar />);
    const chip = () => document.querySelector<HTMLElement>('[data-scenario-chip]');
    expect(chip()).toBeNull();
    act(() => useUi.getState().setScenariosReadonly(true));
    expect(chip()?.textContent).toContain('Scenarios · 3');
    act(() => useUi.getState().setScenarioResults(hostResults, keys));
    expect(chip()?.textContent).toContain('Scenarios · 2 of 4 failed');
    fireEvent.click(chip() as HTMLElement);
    expect(useUi.getState()).toMatchObject({ scenariosOpen: true, scenariosTab: true });
    cleanup();
    act(() => useUi.setState({ viewer: false }));
    render(<TopBar />);
    fireEvent.click(screen.getByRole('button', { name: 'More run options' }));
    expect(screen.getByRole('menuitem', { name: 'Launch in AWX' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Run Scenarios' }));
    expect(posted.at(-1)).toEqual({ type: 'runScenarios' });
  });
});
