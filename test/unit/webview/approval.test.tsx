// AFD-11: Run mode for an AWX workflow split at an approval: the approval node shows its AWX
// decision, its panel links to the approval in AWX, and the run panel lists the segment jobs.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { buildModel } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { RunView } from '../../../src/core/protocol';
import { FlowCanvas } from '../../../src/webview/canvas/FlowCanvas';
import { Details } from '../../../src/webview/details/Details';
import { pickedInputs } from '../../../src/webview/details/TemplateField';
import { NodeRunPanel, RunPanel } from '../../../src/webview/panels/RunPanel';
import { TopBar } from '../../../src/webview/panels/TopBar';
import { useUi } from '../../../src/webview/store';
import { posted } from './setup';

const doc = parse(
  readFileSync(join(__dirname, '../../fixtures/engine/approval-segments.flow.yaml'), 'utf8'),
) as FlowDocument;
const id = (key: string) => doc.nodes.find((n) => n.key === key)?.id as string;
const run = (status: 'waiting' | 'denied'): RunView => ({
  id: 'r1',
  mode: 'real',
  state: status === 'waiting' ? 'running' : 'done',
  rc: status === 'waiting' ? undefined : 2,
  startedAt: '2026-10-30T08:00:00Z',
  source: 'awx',
  flowVersion: 1,
  environment: 'AWX workflow: AFD · approval-segments',
  awx: {
    jobId: 40,
    url: 'http://awx.example.net/#/jobs/workflow/40/output',
    template: 'AFD · approval-segments',
    status: status === 'waiting' ? 'running' : 'successful',
    workflow: true,
    approvals: {
      [id('gate')]: { status, url: 'http://awx.example.net/#/workflow_approvals/42/details' },
    },
    segments: [
      { name: 'start', job: 41, status: 'successful' },
      ...(status === 'denied' ? [{ name: 'gate-rejected', job: 43, status: 'successful' }] : []),
    ],
  },
  summary: {
    hosts: ['h01', 'h02'],
    nodes: { [id('check')]: { ok_hosts: ['h01', 'h02'] } },
    outcome: {},
    failures: [],
    unreachable: [],
    stoppedEarly: false,
  } satisfies RunView['summary'],
});

beforeEach(() => {
  posted.length = 0;
  useUi.setState({ snapshot: null, selection: {}, optimistic: {}, mode: 'run', run: null });
  act(() => {
    useUi.getState().setSnapshot({
      docVersion: 1,
      doc,
      stale: false,
      findings: [],
      openPorts: openFailPorts(buildModel(doc)),
      autoPositions: Object.fromEntries(doc.nodes.map((n, i) => [n.id, { x: i * 260, y: 0 }])),
    });
    useUi.getState().setRun(run('waiting'));
  });
});
afterEach(cleanup);

describe('AWX approvals in Run mode', () => {
  it('names the hosts that did not get to the approval, when the host says (AFS-571)', () => {
    const { awx: _awx, ...view } = run('waiting');
    act(() => {
      useUi.getState().setRun({
        ...view,
        approvals: {
          [id('gate')]: {
            status: 'waiting',
            mayDecide: true,
            hosts: ['h01'],
            notHere: [{ name: 'h02', words: 'unreachable at Check', reason: 'No route to host' }],
          },
        },
      } as RunView);
    });
    render(<NodeRunPanel id={id('gate')} />);
    expect(document.querySelector('[data-approval-not-here]')?.textContent).toBe(
      '1 host did not get here:h02: unreachable at Check (No route to host)',
    );
  });

  it('the approval node waits for its AWX decision; the top bar says so', () => {
    render(
      <ReactFlowProvider>
        <div style={{ width: 2400, height: 600 }}>
          <FlowCanvas cull={false} />
        </div>
      </ReactFlowProvider>,
    );
    const line = document.querySelector<HTMLElement>(
      `[data-node-id="${id('gate')}"] .afd-node-run`,
    );
    expect(line?.dataset.approval).toBe('waiting');
    // AFD-327: with the hosts that arrived there, waiting for the decision.
    expect(line?.textContent).toBe('waiting for approval · 2 hosts');
    // AFD-353: a step after the approval has not been reached yet; it does not wait itself.
    const after = doc.edges.find((e) => e.from.node === id('gate'))?.to.node;
    expect(
      document.querySelector<HTMLElement>(`[data-node-id="${after}"] .afd-node-run`)?.textContent,
    ).toBe('not reached yet');
    cleanup();
    render(<RunPanel />);
    expect(screen.getByText('waiting for approval')).toBeTruthy();
    cleanup();
    render(<TopBar />);
    expect(screen.getByText(/AWX workflow #40 · waiting for approval/)).toBeTruthy();
  });

  it('its panel opens the approval in AWX (the host resolves the URL)', () => {
    render(<NodeRunPanel id={id('gate')} />);
    fireEvent.click(screen.getByRole('button', { name: /Open approval in AWX/ }));
    expect(posted).toContainEqual({ type: 'showRunOutput', approval: id('gate') });
  });

  it('the run panel names the workflow and lists its segment jobs', () => {
    act(() => useUi.getState().setRun(run('denied')));
    render(<RunPanel />);
    expect(screen.getByText('AWX workflow #40 · AFD · approval-segments')).toBeTruthy();
    expect(document.querySelector<HTMLElement>('[data-run-segments]')?.textContent).toContain(
      'gate-rejected',
    );
    cleanup();
    render(<NodeRunPanel id={id('gate')} />);
    expect(document.querySelector<HTMLElement>('[data-approval]')?.dataset.approval).toBe('denied');
  });
});

// AFD-273: approvals of a run that is not AWX's (a server that runs segments): the run's own
// approvals, decided in the panel where the host allows it.
describe('approvals a host decides', () => {
  /** Yes, once it takes an answer (it waits a moment, see the double tap below). */
  const sure = async (name: string) => {
    const yes = screen.getByRole<HTMLButtonElement>('button', { name });
    await waitFor(() => expect(yes.disabled).toBe(false), { timeout: 5_000 });
    fireEvent.click(yes);
  };

  it('AFS-575: a double tap decides nothing; the question names the run', async () => {
    act(() =>
      useUi.getState().setRun({
        ...served({ [id('gate')]: { status: 'waiting', mayDecide: true } }),
        runner: {
          runId: 'r1',
          number: 12,
          url: 'https://afs.example.com/runs/r1',
          state: 'waiting',
          commit: 'a1b2c3d',
          config: 'Firmware upgrade',
        },
      }),
    );
    render(<NodeRunPanel id={id('gate')} />);
    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'No NOC slot' } });
    for (const [open, yes] of [
      ['Approve…', 'Approve'],
      ['Reject…', 'Reject'],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: open }));
      fireEvent.click(screen.getByRole('button', { name: yes }));
      expect(posted.some((m) => (m as { type?: string }).type === 'approve')).toBe(false);
      expect(document.querySelector('[data-approval-confirm]')?.textContent).toContain(
        ` of ${doc.flow.name} #12, a real run? `,
      );
      expect(document.activeElement?.textContent).toBe('Keep waiting');
      fireEvent.click(screen.getByRole('button', { name: 'Keep waiting' }));
    }
  });

  const served = (approval: RunView['approvals']): RunView => ({
    ...run('waiting'),
    awx: undefined,
    source: 'local',
    approvals: approval,
  });

  it('the node and the top bar wait; who may decide approves with a comment', async () => {
    act(() =>
      useUi.getState().setRun(served({ [id('gate')]: { status: 'waiting', mayDecide: true } })),
    );
    render(<TopBar />);
    expect(screen.getByText('Waiting for approval')).toBeTruthy();
    cleanup();
    render(<NodeRunPanel id={id('gate')} />);
    fireEvent.change(screen.getByLabelText('Comment'), {
      target: { value: 'Window confirmed with the NOC' },
    });
    // AFD-329: it asks once more, as the server's pages do.
    fireEvent.click(screen.getByRole('button', { name: 'Approve…' }));
    expect(posted.some((m) => (m as { type?: string }).type === 'approve')).toBe(false);
    expect(screen.getByText('Window confirmed with the NOC')).toBeTruthy();
    await sure('Approve');
    expect(posted).toContainEqual({
      type: 'approve',
      reqId: expect.any(Number),
      run: 'r1',
      node: id('gate'),
      decision: 'approved',
      comment: 'Window confirmed with the NOC',
    });
    expect(screen.getByRole('status').textContent).toMatch(/Sent: approved/);
  });

  it('a refused decision asks again with why, and another run was not decided', async () => {
    const waiting = served({ [id('gate')]: { status: 'waiting', mayDecide: true } });
    act(() => useUi.getState().setRun(waiting));
    render(<NodeRunPanel id={id('gate')} />);
    const approve = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve…' }));
      await sure('Approve');
      expect(screen.getByRole('status').textContent).toMatch(/Sent: approved/);
    };
    await approve();
    const { reqId } = posted.at(-1) as { reqId: number };
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'ack', reqId, ok: false, error: 'You launched this run' },
        }),
      );
    });
    expect(screen.queryByText(/Sent: approved/)).toBeNull();
    expect(document.body.textContent).toContain('You launched this run');
    // Decided again, then another run waits at the same step.
    await approve();
    act(() => useUi.getState().setRun({ ...waiting, id: 'r2' }));
    expect(screen.queryByText(/Sent: approved/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve…' })).toBeTruthy();
  });

  it('AFD-473: says how the run compares with the earlier check, and decides on that evidence', async () => {
    act(() =>
      useUi.getState().setRun(
        served({
          [id('gate')]: {
            status: 'waiting',
            mayDecide: true,
            evidence: {
              state: 'recorded',
              version: 'ev-7',
              checkRun: {
                number: 12,
                sameCommit: true,
                compared: {
                  commit: { is: 'same' },
                  inputs: { is: 'differs', how: 'a protected input differs' },
                  devices: { is: 'differs', how: 'fw-01 added' },
                  inventory: { is: 'not verified' },
                },
              },
            },
          },
        }),
      ),
    );
    render(<NodeRunPanel id={id('gate')} />);
    const line = document.querySelector('[data-approval-evidence]')?.textContent;
    expect(line).toBe('Compared with check 12: inputs and devices differ; inventory not verified.');
    // Only the names of the facts: never a value, a secret one least of all.
    expect(line).not.toMatch(/fw-01|protected/);
    fireEvent.click(screen.getByRole('button', { name: 'Approve…' }));
    await sure('Approve');
    expect(posted).toContainEqual({
      type: 'approve',
      reqId: expect.any(Number),
      run: 'r1',
      node: id('gate'),
      decision: 'approved',
      evidenceVersion: 'ev-7',
    });
  });

  it('Reject needs a comment and asks once more, naming where the hosts go (AFD-329)', async () => {
    act(() =>
      useUi.getState().setRun(
        served({
          [id('gate')]: {
            status: 'waiting',
            mayDecide: true,
            next: { rejected: 'Rollback' },
          },
        }),
      ),
    );
    render(<NodeRunPanel id={id('gate')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reject…' }));
    expect(screen.getByRole('alert').textContent).toMatch(/Say why you reject it/);
    fireEvent.change(screen.getByLabelText('Comment'), { target: { value: 'No NOC slot' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reject…' }));
    expect(screen.getByText(/go to "Rollback", not on to the change/)).toBeTruthy();
    expect(screen.getByText('No NOC slot')).toBeTruthy();
    // Keep waiting goes back to the comment, sending nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Keep waiting' }));
    expect(posted.some((m) => (m as { type?: string }).type === 'approve')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Reject…' }));
    await sure('Reject');
    expect(posted).toContainEqual({
      type: 'approve',
      reqId: expect.any(Number),
      run: 'r1',
      node: id('gate'),
      decision: 'rejected',
      comment: 'No NOC slot',
    });
  });

  it('someone who may not decide sees it wait, who decides, and the hosts waiting', () => {
    act(() =>
      useUi.getState().setRun(
        served({
          [id('gate')]: {
            status: 'waiting',
            deciders: ['change-board', 'Omar Haddad'],
            hosts: ['h01'],
          },
        }),
      ),
    );
    render(<NodeRunPanel id={id('gate')} />);
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull();
    expect(screen.getByText('change-board or Omar Haddad decides it.')).toBeTruthy();
    // AFD-329: the hosts waiting there, though none has left it yet.
    const row = document.querySelector<HTMLElement>('[data-host="h01"]');
    expect(row?.textContent).toMatch(/waiting for a decision/);
  });

  it('says why this person does not decide it, and the time with its zone (AFD-359)', () => {
    act(() =>
      useUi.getState().setRun(
        served({
          [id('gate')]: {
            status: 'waiting',
            deciders: ['change-board'],
            why: 'You launched this run, so others decide its approvals',
          },
        }),
      ),
    );
    render(<NodeRunPanel id={id('gate')} />);
    expect(
      screen.getByText(
        'You launched this run, so others decide its approvals. change-board decides it.',
      ),
    ).toBeTruthy();
    cleanup();
    act(() =>
      useUi.getState().setRun({
        ...served({
          [id('gate')]: { status: 'approved', by: 'Sam Reyes', at: '2026-11-21T07:40:05Z' },
        }),
        state: 'done',
      }),
    );
    render(<NodeRunPanel id={id('gate')} />);
    const when = new Date('2026-11-21T07:40:05Z').toLocaleString(undefined, {
      timeZoneName: 'short',
    });
    const zone = when.split(' ').at(-1) as string;
    expect(document.querySelector('[data-approval]')?.textContent).toContain(zone);
  });

  it('a decided one says who, and why', () => {
    act(() =>
      useUi.getState().setRun({
        ...served({
          [id('gate')]: {
            status: 'timed out',
            by: 'the server',
            at: '2026-11-13T10:30:00Z',
            comment: 'Nobody decided in 30m',
          },
        }),
        state: 'done',
      }),
    );
    render(<NodeRunPanel id={id('gate')} />);
    const section = document.querySelector<HTMLElement>('[data-approval]');
    expect(section?.dataset.approval).toBe('timed out');
    expect(section?.textContent).toMatch(/timed out by the server/);
    expect(screen.getByText('Nobody decided in 30m')).toBeTruthy();
  });

  it('a run stopped while it waited: the approval reads stopped, the top bar one word (AFS-147)', () => {
    act(() =>
      useUi.getState().setRun({
        ...served({}),
        state: 'error',
        errorCode: 'cancelled',
        error: 'Stopped by Dana Whitfield before it went on',
        stoppedAt: id('gate'),
      }),
    );
    render(
      <ReactFlowProvider>
        <div style={{ width: 2400, height: 600 }}>
          <FlowCanvas cull={false} />
        </div>
      </ReactFlowProvider>,
    );
    const line = document.querySelector<HTMLElement>(
      `[data-node-id="${id('gate')}"] .afd-node-run`,
    );
    expect(line?.dataset.runState).toBe('stopped');
    expect(line?.textContent).toBe('stopped · 2 hosts');
    // Nothing reads "waiting" on a run that ended.
    expect(document.body.textContent).not.toMatch(/waiting/);
    cleanup();
    render(<TopBar />);
    expect(screen.getByText('Stopped')).toBeTruthy();
  });

  it('a step stopped in its first task reads stopped while running, not not reached (AFD-418)', () => {
    const after = doc.edges.find((e) => e.from.node === id('gate'))?.to.node as string;
    act(() =>
      useUi.getState().setRun({
        ...served({}),
        state: 'error',
        errorCode: 'cancelled',
        error: 'Stopped by the user',
        stoppedAt: after,
      }),
    );
    render(
      <ReactFlowProvider>
        <div style={{ width: 2400, height: 600 }}>
          <FlowCanvas cull={false} />
        </div>
      </ReactFlowProvider>,
    );
    const line = document.querySelector<HTMLElement>(`[data-node-id="${after}"] .afd-node-run`);
    expect(line?.dataset.runState).toBe('stopped');
    expect(line?.textContent).toBe('stopped while running');
  });
});

describe('AFS-224: an empty Approvers says who will be asked', () => {
  const field = () => {
    act(() => {
      useUi.setState({ mode: 'design', run: null, detailsTab: 'general' });
      useUi.getState().openDetails(id('gate'), 'general');
    });
    render(<Details id={id('gate')} />);
    return screen.getByLabelText('Approvers') as HTMLInputElement;
  };

  it('names the people and groups the host says, as a tooltip and a line', () => {
    act(() => useUi.setState({ impliedApprovers: ['change-board', 'Sam Reyes'] }));
    const input = field();
    expect(input.title).toBe('Empty, so it asks: change-board, Sam Reyes');
    expect(document.querySelector('[data-field-note]')?.textContent).toBe(
      'Empty, so it asks: change-board, Sam Reyes',
    );
  });

  it('none: an administrator; a host that does not know (VS Code): nothing', () => {
    act(() => useUi.setState({ impliedApprovers: [] }));
    expect(field().title).toBe('Empty, so it asks: an administrator');
    cleanup();
    act(() => useUi.setState({ impliedApprovers: null }));
    expect(field().title).toBe('');
    expect(document.querySelector('[data-field-note]')).toBeNull();
  });
});

describe('a summary the run computed (AFD-439)', () => {
  const said = (extra: Partial<RunView>): RunView => {
    const base = run('waiting');
    return { ...base, source: 'runner', awx: undefined, ...extra };
  };

  it('is edited on an approval and on an end of the flow, as one field', () => {
    render(<Details id={id('gate')} />);
    const field = screen.getByLabelText('Summary') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: '{{ afd_hosts | length }} hosts will change' } });
    fireEvent.blur(field);
    expect(posted.at(-1)).toMatchObject({
      type: 'command',
      command: {
        kind: 'updateNode',
        id: id('gate'),
        patch: { summary: '{{ afd_hosts | length }} hosts will change' },
      },
    });
    cleanup();
    render(<Details id={id('done')} />);
    expect(screen.getByLabelText('Summary')).toBeTruthy();
    cleanup();
    // A task shows none: nothing would render it.
    render(<Details id={id('check')} />);
    expect(screen.queryByLabelText('Summary')).toBeNull();
  });

  it('an input picked for the text stays when only a field of each host reads it', () => {
    const text = '{% for h, has in afd_each.items() %}{{ h }}: {{ has.os_version }}{% endfor %}';
    const inputs = pickedInputs(text, [
      { name: 'os_version', field: { type: 'any', from: 'check.os_version' } },
      { name: 'dropped', field: { type: 'any', from: 'check.dropped' } },
    ]);
    expect(inputs).toEqual({ os_version: { type: 'any', from: 'check.os_version' } });
  });

  it('AFD-466: the message is shown as the run rendered it, Markdown and HTML, and edited with {{ }}', () => {
    act(() =>
      useUi.getState().setRun(
        said({
          approvals: {
            [id('gate')]: {
              status: 'waiting',
              mayDecide: true,
              message: 'Check **2** hosts: <b>h01</b>, h02<script>window.hit = 1</script>',
            },
          },
        }),
      ),
    );
    render(<NodeRunPanel id={id('gate')} />);
    const shown = document.querySelector('[data-approval-message]') as HTMLElement;
    expect(shown.textContent?.trim()).toBe('Check 2 hosts: h01, h02');
    expect(shown.querySelector('strong')?.textContent).toBe('2');
    expect(shown.querySelector('b')?.textContent).toBe('h01');
    expect(shown.querySelector('script')).toBeNull();
    cleanup();
    // Edited as the summary is: a box that colours {{ }}, saved when the focus leaves.
    render(<Details id={id('gate')} />);
    const field = screen.getByLabelText('Message') as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: 'Check {{ afd_hosts | length }} hosts' } });
    fireEvent.blur(field);
    expect(posted.at(-1)).toMatchObject({
      type: 'command',
      command: {
        kind: 'updateNode',
        id: id('gate'),
        patch: { approval: { message: 'Check {{ afd_hosts | length }} hosts' } },
      },
    });
  });

  it('AFD-466: Expand opens the field large; Ctrl+Enter keeps, Escape drops', () => {
    render(<Details id={id('gate')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Expand Summary' }));
    const dialog = screen.getByRole('dialog', { name: 'Summary' });
    const big = dialog.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(big, { target: { value: 'Dropped' } });
    fireEvent.keyDown(big, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posted.some((m) => JSON.stringify(m).includes('Dropped'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Expand Summary' }));
    const again = screen
      .getByRole('dialog', { name: 'Summary' })
      .querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(again, { target: { value: 'Kept {{ afd_hosts | length }}' } });
    // The large box colours {{ }} as the fields do.
    expect(
      screen.getByRole('dialog').querySelector('.afd-yaml-layer [class^="afd-syn-"]'),
    ).toBeTruthy();
    fireEvent.keyDown(again, { key: 'Enter', ctrlKey: true });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posted.at(-1)).toMatchObject({
      command: { kind: 'updateNode', patch: { summary: 'Kept {{ afd_hosts | length }}' } },
    });
    // A plain multi-line field opens large too.
    expect(screen.getByRole('button', { name: 'Expand What it does' })).toBeTruthy();
  });

  it("shows in the step's Run tab while the approval waits, and under Summary once the run has it", () => {
    act(() =>
      useUi.getState().setRun(
        said({
          approvals: {
            [id('gate')]: {
              status: 'waiting',
              mayDecide: true,
              summary: '**2 hosts** will change: h01, h02',
            },
          },
        }),
      ),
    );
    render(<NodeRunPanel id={id('gate')} />);
    const shown = document.querySelector(`[data-run-summary="${id('gate')}"]`);
    expect(shown?.textContent?.trim()).toBe('2 hosts will change: h01, h02');
    expect(shown?.querySelector('strong')?.textContent).toBe('2 hosts');
    cleanup();

    const base = said({ state: 'done', rc: 0 });
    act(() =>
      useUi.getState().setRun({
        ...base,
        summary: {
          ...(base.summary as NonNullable<RunView['summary']>),
          summaries: {
            [id('gate')]: '2 hosts will change: h01, h02',
            // AFD-464: its HTML as a server's page shows it; styles only when trusted.
            [id('done')]:
              '<p style="color:red;">Changed <b>2</b> hosts.</p><script>window.hit = 1</script>\n\n- h01\n- h02',
          },
        },
      }),
    );
    render(<RunPanel />);
    const all = document.querySelector('[data-run-summaries="2"]') as HTMLElement;
    const blocks = [...all.querySelectorAll('[data-run-summary]')];
    // The end first: it is the run's result.
    expect(blocks.map((b) => b.getAttribute('data-run-summary'))).toEqual([id('done'), id('gate')]);
    expect(blocks[0]?.textContent).toContain('Changed 2 hosts.');
    expect(blocks[0]?.querySelector('b')?.textContent).toBe('2');
    expect(blocks[0]?.querySelector('script, [style]')).toBeNull();
    expect(blocks[0]?.querySelectorAll('li')).toHaveLength(2);
    // Trusted (afd.run.summaryHtml): the style stays; a script never.
    act(() => useUi.setState({ summaryHtml: 'trusted' }));
    expect(blocks[0]?.isConnected).toBe(true);
    const styled = document.querySelector(`[data-run-summary="${id('done')}"] .afd-summary-html p`);
    expect(styled?.getAttribute('style')).toBe('color:red;');
    expect(document.querySelector('[data-run-summaries] script')).toBeNull();
    act(() => useUi.setState({ summaryHtml: 'safe' }));
    // AFD-459: an ended run says where its hosts ended, each counted once.
    expect(document.querySelector('[data-run-counts]')?.textContent).toMatch(/^2 hosts: /);
    cleanup();
    // A host with its own run page shows it there: the canvas says nothing.
    act(() => useUi.setState({ hostToolbar: true }));
    render(<RunPanel />);
    expect(document.querySelector('[data-run-summaries]')).toBeNull();
    expect(document.querySelector('[data-run-ends]')).toBeNull();
    act(() => useUi.setState({ hostToolbar: false }));
  });
});
