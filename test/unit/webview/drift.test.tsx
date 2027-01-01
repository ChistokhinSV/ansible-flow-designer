// M6 (AFD-9): Implementation mode's "Design vs code" panel (mockup 04) on the drift fixture's real
// scan: matched count, items with both directions, Ignore with a reason, host actions.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { CodeScan } from '../../../src/core/drift/types';
import type { FlowCommand } from '../../../src/core/flow/commands';
import { buildModel } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import type { FlowDocument } from '../../../src/core/flow/types';
import { lensView } from '../../../src/core/lens';
import type { CodeFacts } from '../../../src/core/lens/types';
import { summarizeRun } from '../../../src/core/run/events';
import type { ScenarioResult } from '../../../src/core/scenario/scenarios';
import { scenarioRun } from '../../../src/core/scenario/view';
import { ago } from '../../../src/webview/constants';
import { DriftPanel, IgnoreDialog, NodeCodePanel } from '../../../src/webview/panels/DriftPanel';
import { RunPanel } from '../../../src/webview/panels/RunPanel';
import { useUi } from '../../../src/webview/store';
import { posted } from './setup';

const DIR = join(__dirname, '../../fixtures/drift');
const doc = parse(
  readFileSync(join(DIR, 'flows/edge-drift/edge-drift.flow.yaml'), 'utf8'),
) as FlowDocument;
const scan: CodeScan = {
  at: new Date().toISOString(),
  environment: 'docker: ps-probe-env:2.19',
  git: {
    branch: 'main',
    commit: '4f2c1a9',
    when: new Date(Date.now() - 5 * 60_000).toISOString(),
    dirty: ['roles/netops_validate/tasks/main.yml'],
  },
  ...JSON.parse(readFileSync(join(DIR, 'scan.json'), 'utf8')),
};
const idOf = (key: string) =>
  [...buildModel(doc).nodes.values()].find((e) => e.node.key === key)?.node.id as string;
const commands = () =>
  posted
    .filter((m) => (m as { type: string }).type === 'command')
    .map((m) => (m as { command: FlowCommand }).command);

/** The host's answer to every command posted so far (buttons wait for it). */
async function ackAll() {
  await act(async () => {
    for (const m of posted as { type: string; reqId?: number }[])
      if (m.type === 'command' || m.type === 'driftAction')
        window.dispatchEvent(
          new MessageEvent('message', { data: { type: 'ack', reqId: m.reqId, ok: true } }),
        );
  });
}

beforeEach(() => {
  posted.length = 0;
  useUi.setState({
    snapshot: null,
    sync: { state: 'idle' },
    drift: null,
    handEdits: [],
    lensFacts: {},
    lensView: null,
    ignore: null,
    detailsTab: 'general',
    pendingBinding: null,
    leave: null,
    mode: 'code',
    run: null,
  });
  act(() => {
    useUi.getState().setSnapshot({
      docVersion: 1,
      doc,
      stale: false,
      findings: [],
      openPorts: openFailPorts(buildModel(doc)),
      autoPositions: {},
    });
    useUi.getState().setSync({ state: 'done', scan });
  });
});
afterEach(cleanup);

describe('Design vs code panel', () => {
  it('shows the sync source, matches by ID and the drift items of mockup 04', () => {
    render(<DriftPanel />);
    expect(screen.getByText('4f2c1a9')).toBeTruthy();
    expect(screen.getByText('5 min ago', { exact: false })).toBeTruthy();
    expect(screen.getByText('1 uncommitted')).toBeTruthy();
    expect(document.querySelector('[data-matched]')?.getAttribute('data-matched')).toBe('7/7');
    const items = [
      ...document.querySelectorAll('[data-drift-panel] > .afd-drift-list [data-drift]'),
    ].map((e) => e.getAttribute('data-drift'));
    expect(items).toEqual([
      'task-file:wait_for_convergence',
      'output:validation_result',
      'input-required:site',
      `unbound:${idOf('rollback')}`,
    ]);
    // Notes (roles without specs) are listed apart and do not count as drift.
    expect(document.querySelector('[data-drift-notes]')?.getAttribute('data-drift-notes')).toBe(
      '3',
    );
  });

  it('AFD-480: a failed scenario on the canvas is named as one, with its result', () => {
    render(<DriftPanel />);
    const summary = summarizeRun('', {});
    const hosts = [{ host: 'fw-01', expected: 'done', actual: 'stopped' }];
    const show = (r: Partial<ScenarioResult>) =>
      act(() =>
        useUi.setState({
          run: scenarioRun(
            { name: 'backup fails', passed: false, hosts, summary, ...r } as ScenarioResult,
            new Date().toISOString(),
          ),
        }),
      );
    const said = () => document.querySelector('[data-last-run-summary]')?.textContent ?? '';
    show({});
    expect(said()).toMatch(/^Last scenariobackup fails · failed: 1 host ended elsewhere/);
    expect(said()).not.toMatch(/skeleton|not run/i);
    show({ summary: undefined, hosts: [], error: 'The scenario could not start' });
    expect(said()).toContain('failed: The scenario could not start');
    show({ passed: true, hosts: [] });
    expect(said()).toContain('passed');
  });

  // AFD-450: the panel said nothing of a generated file changed in an editor.
  it('a file edited by hand is a card, first: its steps, Show Changes and Overwrite for it', () => {
    render(<DriftPanel />);
    expect(document.querySelector('[data-hand-edits]')).toBeNull();
    const steps = [idOf('precheck'), idOf('backup-config')];
    act(() =>
      useUi
        .getState()
        .setRepo({ flows: 1, withErrors: 0, editedByHand: 1, outOfDate: 0 }, [
          { name: 'edge-drift.yml', nodes: [...steps, 'node_gone'] },
        ]),
    );
    const section = document.querySelector('[data-hand-edits]') as HTMLElement;
    // Before the drift items and the environment.
    const panel = document.querySelector('[data-drift-panel]') as HTMLElement;
    expect(
      section.compareDocumentPosition(panel.querySelector('.afd-matched') as Element) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const card = section.querySelector('[data-hand-edit="edge-drift.yml"]') as HTMLElement;
    expect(card.textContent).toContain('generated/edge-drift.yml');
    expect(card.textContent).toContain('Saving the flow leaves this file alone');
    // Both steps of the file, each a way to it; a step the flow no longer has is not named.
    const links = within(card.querySelector('[data-hand-edit-steps]') as HTMLElement).getAllByRole(
      'button',
    );
    expect(links.map((b) => b.textContent)).toEqual(['Pre-checks', 'Backup config']);
    fireEvent.click(links[1] as HTMLElement);
    expect(useUi.getState().selection.node).toBe(steps[1]);
    fireEvent.click(within(card).getByRole('button', { name: 'Show Changes' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Overwrite…' }));
    expect(posted.filter((m) => (m as { type: string }).type === 'handEdit')).toEqual([
      { type: 'handEdit', action: 'diff', file: 'edge-drift.yml' },
      { type: 'handEdit', action: 'overwrite', file: 'edge-drift.yml' },
    ]);
    // AFD-451: Keep, with Reason… records the choice as an accepted finding of the file as it is.
    const finding = 'code:hand-edit:edge-drift.yml:1a2b3c';
    act(() =>
      useUi
        .getState()
        .setRepo({ flows: 1, withErrors: 0, editedByHand: 1, outOfDate: 0 }, [
          { name: 'edge-drift.yml', nodes: steps, finding },
        ]),
    );
    fireEvent.click(within(card).getByRole('button', { name: 'Keep, with Reason…' }));
    expect(useUi.getState().accept).toMatchObject({ id: finding, keep: true });
    act(() => useUi.getState().setAccept(null));
    // Kept: no longer counted, the reason shown, Reopen takes it back; the file can still be
    // compared and overwritten.
    act(() =>
      useUi.getState().setRepo({ flows: 1, withErrors: 0, editedByHand: 0, outOfDate: 0 }, [
        {
          name: 'edge-drift.yml',
          nodes: steps,
          finding,
          accepted: { reason: 'A vendor workaround', by: 'Dana Whitfield' },
        },
      ]),
    );
    expect((document.querySelector('[data-hand-edits]') as HTMLElement).dataset.handEdits).toBe(
      '0',
    );
    const kept = document.querySelector('[data-hand-edit][data-kept]') as HTMLElement;
    expect(kept.querySelector('[data-hand-edit-kept]')?.textContent).toContain(
      'Kept by Dana Whitfield: A vendor workaround.',
    );
    expect(within(kept).queryByRole('button', { name: 'Keep, with Reason…' })).toBeNull();
    expect(within(kept).getByRole('button', { name: 'Show Changes' })).toBeTruthy();
    fireEvent.click(within(kept).getByRole('button', { name: 'Reopen' }));
    expect(commands().at(-1)).toEqual({ kind: 'clearFindingAccept', finding });
    // An older host sends no list: the card goes, nothing else changes.
    act(() => useUi.getState().setRepo({ flows: 1, withErrors: 0, editedByHand: 0, outOfDate: 0 }));
    expect(document.querySelector('[data-hand-edits]')).toBeNull();
  });

  it('a run that used a kept hand edit says so, with the file (AFD-451)', () => {
    act(() =>
      useUi.getState().setRun({
        id: 'run-1',
        mode: 'check',
        state: 'done',
        startedAt: new Date().toISOString(),
        source: 'local',
        keptCode: ['edge-drift.yml'],
      }),
    );
    render(<RunPanel />);
    expect(document.body.textContent).toContain(
      'ran generated code kept as edited by hand: edge-drift.yml',
    );
    act(() => useUi.getState().setRun(null));
  });

  // AFD-449: the Code lens's findings live here; none is lost on the way.
  it('Environment lists what the environment cannot run as bound, with Accept with Reason', () => {
    const backup = idOf('backup-config');
    const code: CodeFacts = {
      ready: true,
      environment: 'docker: afd-ee:2.19',
      collections: {},
      nodes: {
        [backup]: { kind: 'role', ref: 'netops_backup', state: 'not-in-ee' },
      },
    };
    render(<DriftPanel />);
    // No facts yet (a host without a catalog): no section, and nothing said about it.
    expect(document.querySelector('[data-environment]')).toBeNull();
    act(() => useUi.getState().setLensFacts({ code }));
    const section = document.querySelector('[data-environment]') as HTMLElement;
    const expected = lensView('code', doc, { code }, null).findings.map((f) => f.id);
    expect(expected).toEqual([`code:not-in-ee:${backup}`]);
    expect(
      [...section.querySelectorAll<HTMLElement>('[data-finding]')].map((r) => r.dataset.finding),
    ).toEqual(expected);
    expect(section.dataset.environment).toBe('1');
    expect(section.querySelector('h3')?.textContent).toBe('Environment · afd-ee:2.19');
    expect(within(section).getByRole('button', { name: 'Accept with Reason…' })).toBeTruthy();
    act(() => useUi.getState().setLensFacts({ code: { ...code, nodes: {} } }));
    expect(section.textContent).toContain('The environment has everything the steps are bound to.');
  });

  it('design-side actions are flow commands; code-side ones go to the host', async () => {
    render(<DriftPanel />);
    const card = (id: string) => document.querySelector(`[data-drift="${id}"]`) as HTMLElement;
    fireEvent.click(within(card('output:validation_result')).getByText('Update Design'));
    await ackAll();
    expect(commands().at(-1)).toMatchObject({
      kind: 'setContractField',
      target: idOf('validate'),
      side: 'outputs',
      name: 'validation_result',
      rename: 'diff_report',
    });
    fireEvent.click(within(card('output:validation_result')).getByText('Open Code'));
    expect(posted.at(-1)).toEqual({
      type: 'openCode',
      path: 'roles/netops_validate/tasks/main.yml',
      line: 2,
    });
    fireEvent.click(within(card(`unbound:${idOf('rollback')}`)).getByText('Generate Stub'));
    expect(posted.at(-1)).toMatchObject({
      type: 'driftAction',
      action: { kind: 'generateStub', node: idOf('rollback'), role: 'rollback' },
    });
    await ackAll();
    fireEvent.click(within(card(`unbound:${idOf('rollback')}`)).getByText('Bind Role'));
    expect(useUi.getState()).toMatchObject({
      selection: { node: idOf('rollback') },
      detailsTab: 'binding',
      bindKind: { node: idOf('rollback'), kind: 'role' },
    });
  });

  it('Accept with Reason… asks for a reason and records a drift_ignored decision', () => {
    render(
      <>
        <DriftPanel />
        <IgnoreDialog />
      </>,
    );
    const card = document.querySelector(
      '[data-drift="task-file:wait_for_convergence"]',
    ) as HTMLElement;
    fireEvent.click(within(card).getByText('Accept with Reason…'));
    const dialog = screen.getByRole('dialog', { name: 'Accept with Reason' });
    const submit = within(dialog).getByText('Accept', { selector: 'button' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    fireEvent.change(within(dialog).getByLabelText('Reason (optional)'), {
      target: { value: 'Runs from the role main' },
    });
    fireEvent.click(submit);
    expect(commands().at(-1)).toEqual({
      kind: 'ignoreDrift',
      node: idOf('push-baseline'),
      item: 'task-file:wait_for_convergence',
      reason: 'Runs from the role main',
    });
  });

  it('a selected node lists the tasks it runs, with file and line', () => {
    render(<NodeCodePanel id={idOf('precheck')} />);
    expect(screen.getByText('playbook: precheck.yml')).toBeTruthy();
    expect(screen.getByText('2 tasks')).toBeTruthy();
    fireEvent.click(screen.getByText('playbooks/precheck.yml:6'));
    expect(posted.at(-1)).toEqual({ type: 'openCode', path: 'playbooks/precheck.yml', line: 6 });
  });

  it('relative times', () => {
    const now = Date.parse('2026-10-29T12:00:00Z');
    expect(ago('2026-10-29T11:59:30Z', now)).toBe('just now');
    expect(ago('2026-10-29T11:55:00Z', now)).toBe('5 min ago');
    expect(ago('2026-10-28T12:00:00Z', now)).toBe('1 d ago');
  });
});
