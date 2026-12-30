// ADR-0040 on the canvas (AFD-371, AFD-372), the same in VS Code and a server's pages: Edit Pause
// Point… (always, when a condition holds, after N, log only; the failure filters) through
// setPausePoint and setFailureFilters; the dots of points with settings; a failure pause's bar
// and Run panel lines with Retry (its warning), Continue and Stop, and the refusal where Retry is
// not offered; Run ▾ › Debug and the launch dialog's Debug. Fictional hosts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { canvasMenu } from '../../../src/core/flow/canvasMenu';
import { buildModel, ROOT } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { RunView } from '../../../src/core/protocol';
import { conditionProblem } from '../../../src/core/run/condition';
import type { LaunchPlan } from '../../../src/core/run/launch';
import type { StepPause } from '../../../src/core/run/step';
import { FlowCanvas } from '../../../src/webview/canvas/FlowCanvas';
import { LaunchDialog } from '../../../src/webview/panels/LaunchDialog';
import { PausePointDialog } from '../../../src/webview/panels/PausePointDialog';
import { RunPanel } from '../../../src/webview/panels/RunPanel';
import { FailureBar, refusedLine } from '../../../src/webview/panels/StepBar';
import { useUi } from '../../../src/webview/store';
import { posted } from './setup';

const doc = parse(
  readFileSync(join(__dirname, '../../../samples/hello.flow.yaml'), 'utf8'),
) as FlowDocument;
const steps = doc.nodes.filter((n) => n.type === 'task') as { id: string; title: string }[];
const first = steps[0] as { id: string; title: string };
const second = steps[1] as { id: string; title: string };
const sent = (type: string) => posted.filter((m) => (m as { type: string }).type === type);

const failurePause: StepPause = {
  id: 'k-3',
  node: first.id,
  play: `[x] ${first.title}`,
  hosts: ['web-01', 'web-02', 'web-03'],
  since: Date.now() / 1000,
  timeout: 3600,
  kind: 'failure',
  attempt: 1,
  debug: true,
  failed: [{ host: 'web-02', task: 'ping', msg: 'host answered nothing' }],
};
const failed = (pause: StepPause = failurePause): RunView => ({
  id: 'r1',
  mode: 'check',
  state: 'running',
  startedAt: new Date().toISOString(),
  source: 'local',
  summary: { hosts: [], nodes: {}, failures: [], outcome: {}, unreachable: [] } as never,
  step: { every: false, points: [], pauses: 1, debug: true, paused: pause },
});

beforeEach(() => {
  posted.length = 0;
  useUi.setState({
    snapshot: null,
    selection: {},
    optimistic: {},
    mode: 'run',
    run: null,
    stepRuns: true,
    debugRuns: true,
    pausePoints: [],
    pointSettings: {},
    failureFilters: {},
    pointEdit: null,
    launch: null,
  });
  act(() => {
    useUi.getState().setSnapshot({
      docVersion: 1,
      doc,
      stale: false,
      findings: [],
      openPorts: openFailPorts(buildModel(doc)),
      autoPositions: Object.fromEntries(doc.nodes.map((n, i) => [n.id, { x: i * 260, y: 0 }])),
    });
  });
});
afterEach(cleanup);

describe('AFD-371: Edit Pause Point…', () => {
  it("is in a step's menu where the host runs debug runs", () => {
    const model = buildModel(doc);
    const ctx = {
      mode: 'run' as const,
      level: ROOT,
      stale: false,
      openPorts: [],
      hasPlay: () => true,
    };
    const items = (extra: object) =>
      canvasMenu(model, { kind: 'node', id: first.id }, { ...ctx, pausePoints: [], ...extra })
        .flatMap((e) => (e.type === 'item' ? [e] : []))
        .map((e) => e.action.do);
    expect(items({ pointSettings: true, pausePoints: [first.id] })).toContain('editPausePoint');
    expect(items({})).not.toContain('editPausePoint');
    // AFS-369: no point on the step yet: Add Pause Point, nothing to edit.
    expect(items({ pointSettings: true })).toEqual(expect.not.arrayContaining(['editPausePoint']));
    expect(items({ pointSettings: true })).toContain('togglePausePoint');
  });

  it('saves a condition with a count, and the failure filters, through the host', () => {
    act(() => useUi.getState().setPointEdit(first.id));
    render(<PausePointDialog />);
    const dialog = document.querySelector('[data-point-dialog]') as HTMLElement;
    expect(dialog.textContent).toContain(`Pause point · ${first.title}`);
    fireEvent.click(dialog.querySelector('[data-point-how="when"]') as HTMLElement);
    // An empty condition is not saved.
    fireEvent.click(dialog.querySelector('[data-point-save]') as HTMLElement);
    expect(dialog.querySelector('[data-point-problem]')?.textContent).toMatch(/condition/);
    fireEvent.change(dialog.querySelector('[data-point-condition]') as HTMLElement, {
      target: { value: "{{ inventory_hostname is match('core') }}" },
    });
    fireEvent.click(dialog.querySelector('[data-point-counted]') as HTMLElement);
    fireEvent.change(dialog.querySelector('[data-point-hits]') as HTMLElement, {
      target: { value: '3' },
    });
    fireEvent.click(dialog.querySelector('[data-filter-unreachable]') as HTMLElement);
    fireEvent.click(dialog.querySelector('[data-point-save]') as HTMLElement);
    expect(sent('setPausePoint')).toEqual([
      {
        type: 'setPausePoint',
        node: first.id,
        point: { node: first.id, condition: "inventory_hostname is match('core')", hits: 3 },
      },
    ]);
    expect(sent('setFailureFilters')).toEqual([
      { type: 'setFailureFilters', failures: { failed: true, unreachable: true } },
    ]);
    expect(useUi.getState().pointEdit).toBeNull();
  });

  it('AFD-406: a condition that cannot parse keeps the dialog open and says why', () => {
    act(() => useUi.getState().setPointEdit(first.id));
    render(<PausePointDialog />);
    const dialog = document.querySelector('[data-point-dialog]') as HTMLElement;
    fireEvent.click(dialog.querySelector('[data-point-how="when"]') as HTMLElement);
    const problems: Record<string, RegExp> = {
      'inventory_hostname ==': /ends with ==/,
      "inventory_hostname == 'core": /quote ' is not closed/,
      '(x > 1': /\( is not closed/,
      'x == == 1': /== is followed by ==/,
      '!enabled': /! is not an operator/,
    };
    for (const [text, why] of Object.entries(problems)) {
      fireEvent.change(dialog.querySelector('[data-point-condition]') as HTMLElement, {
        target: { value: text },
      });
      fireEvent.click(dialog.querySelector('[data-point-save]') as HTMLElement);
      expect(dialog.querySelector('[data-point-problem]')?.textContent).toMatch(why);
    }
    expect(sent('setPausePoint')).toEqual([]);
    expect(useUi.getState().pointEdit).toBe(first.id);
    // Accepted as Jinja may read it: `is not`, `not in`, a filter's argument.
    for (const ok of ['x is not defined', "'a' not in groups", 'peers | default(value=1) > 0'])
      expect(conditionProblem(ok)).toBeUndefined();
  });

  it('opens with the point as kept; log only; Remove takes the point away', () => {
    act(() => {
      useUi
        .getState()
        .setPausePoints([first.id], [{ node: first.id, log: 'peers {{ peers | length }}' }], {
          failed: false,
        });
      useUi.getState().setPointEdit(first.id);
    });
    render(<PausePointDialog />);
    const dialog = document.querySelector('[data-point-dialog]') as HTMLElement;
    expect((dialog.querySelector('[data-point-how="log"]') as HTMLInputElement).checked).toBe(true);
    expect((dialog.querySelector('[data-point-log]') as HTMLInputElement).value).toBe(
      'peers {{ peers | length }}',
    );
    expect((dialog.querySelector('[data-filter-failed]') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(dialog.querySelector('[data-point-remove]') as HTMLElement);
    expect(sent('setPausePoint')).toEqual([{ type: 'setPausePoint', node: first.id, point: null }]);
  });

  it('a point with a condition or log only has a dot of its own', () => {
    act(() =>
      useUi.getState().setPausePoints(
        [first.id, second.id],
        [
          { node: first.id, condition: 'x > 1' },
          { node: second.id, log: 'hi' },
        ],
      ),
    );
    render(
      <ReactFlowProvider>
        <div style={{ width: 1600, height: 600 }}>
          <FlowCanvas cull={false} />
        </div>
      </ReactFlowProvider>,
    );
    const dot = (nid: string) =>
      document.querySelector<HTMLElement>(`[data-node-id="${nid}"] [data-pause-dot]`);
    expect(dot(first.id)?.dataset.pauseDot).toBe('condition');
    expect(dot(first.id)?.title).toMatch(/pauses when x > 1/);
    expect(dot(second.id)?.dataset.pauseDot).toBe('log');
    expect(dot(second.id)?.className).toContain(' log');
  });
});

describe('AFD-372: a failure pause', () => {
  it('the bar says the reason, the hosts, the warning; Retry, Continue and Stop go to the host', () => {
    act(() => useUi.getState().setRun(failed()));
    render(<FailureBar />);
    const bar = document.querySelector('[data-failure-bar]') as HTMLElement;
    expect(bar.textContent).toContain(
      `Paused after ${first.title}: 1 of 3 hosts failed (attempt 1)`,
    );
    expect(bar.textContent).toContain('web-02: ping: host answered nothing');
    expect(bar.textContent).toContain(
      `Retry runs ${first.title} again on web-02. Changes on hosts are not undone.`,
    );
    const retry = bar.querySelector('[data-step-command="retry"]') as HTMLElement;
    expect(retry.title).toMatch(/Changes on hosts are not undone/);
    for (const c of ['retry', 'continue', 'stop'])
      fireEvent.click(bar.querySelector(`[data-step-command="${c}"]`) as HTMLElement);
    expect(sent('stepRun').map((m) => (m as { command: string }).command)).toEqual([
      'retry',
      'continue',
      'stop',
    ]);
  });

  it('where Retry is not offered, it says why and sends nothing', () => {
    act(() =>
      useUi
        .getState()
        .setRun(failed({ ...failurePause, retryRefused: 'a rolling subflow runs as one play' })),
    );
    render(<RunPanel />);
    const panel = document.querySelector('.afd-step-section') as HTMLElement;
    expect(panel.querySelector('[data-step-paused]')?.textContent).toContain(
      `Paused after ${first.title}: 1 of 3 hosts failed (attempt 1)`,
    );
    expect(panel.querySelector('[data-retry-note]')?.textContent).toContain(
      'Retry is not offered here: a rolling subflow runs as one play',
    );
    const retry = panel.querySelector('[data-step-command="retry"]') as HTMLElement;
    expect(retry.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(retry);
    expect(sent('stepRun')).toEqual([]);
  });

  it('a reader of the pages sees the reason line without buttons; no bar for a plain pause', () => {
    act(() => {
      useUi.setState({ stepRuns: false });
      useUi.getState().setRun(failed());
    });
    render(<FailureBar />);
    expect(document.querySelector('[data-failure-bar]')?.textContent).toContain(
      '1 of 3 hosts failed',
    );
    expect(document.querySelector('[data-step-command]')).toBeNull();
    cleanup();
    act(() =>
      useUi.getState().setRun(failed({ ...failurePause, kind: 'step', failed: undefined })),
    );
    render(<FailureBar />);
    expect(document.querySelector('[data-failure-bar]')).toBeNull();
  });

  // AFS-359 (R1E4-8): three hosts, one failed: two wait, not three.
  it('the paused step reads failed on the canvas', () => {
    act(() => useUi.getState().setRun(failed()));
    render(
      <ReactFlowProvider>
        <div style={{ width: 1600, height: 600 }}>
          <FlowCanvas cull={false} />
        </div>
      </ReactFlowProvider>,
    );
    const n = document.querySelector<HTMLElement>(`[data-node-id="${first.id}"]`);
    expect(n?.className).toContain('step-failure-paused');
    expect(n?.querySelector('.afd-node-run')?.textContent).toBe(
      '1 host failed · paused · 2 waiting',
    );
  });

  it('AFD-380: an unreachable host reads unreachable on the paused step', () => {
    const pause = {
      ...failurePause,
      failed: [{ host: 'web-02', task: 'ping', msg: 'no route', unreachable: true }],
    } as StepPause;
    act(() => useUi.getState().setRun(failed(pause)));
    render(
      <ReactFlowProvider>
        <div style={{ width: 1600, height: 600 }}>
          <FlowCanvas cull={false} />
        </div>
      </ReactFlowProvider>,
    );
    const n = document.querySelector<HTMLElement>(`[data-node-id="${first.id}"]`);
    expect(n?.querySelector('.afd-node-run')?.textContent).toBe(
      '1 host unreachable · paused · 2 waiting',
    );
  });

  it('AFD-404: a single failed host is not counted twice on the paused step', () => {
    act(() => useUi.getState().setRun(failed({ ...failurePause, hosts: ['web-02'] })));
    render(
      <ReactFlowProvider>
        <div style={{ width: 1600, height: 600 }}>
          <FlowCanvas cull={false} />
        </div>
      </ReactFlowProvider>,
    );
    const n = document.querySelector<HTMLElement>(`[data-node-id="${first.id}"]`);
    expect(n?.querySelector('.afd-node-run')?.textContent).toBe('1 host failed · paused');
  });

  it('AFD-379: a refusal that already says Retry is not offered is not said twice', () => {
    expect(
      refusedLine("Retry is not offered for a host that failed outside the step's rescue."),
    ).toBe("Retry is not offered for a host that failed outside the step's rescue.");
    expect(refusedLine('a rolling subflow runs as one play')).toBe(
      'Retry is not offered here: a rolling subflow runs as one play.',
    );
  });

  it('log point lines show in the Run panel', () => {
    const run = failed({ ...failurePause, kind: 'point', failed: undefined });
    act(() =>
      useUi.getState().setRun({
        ...run,
        step: {
          ...(run.step as NonNullable<RunView['step']>),
          logs: [
            { node: second.id, host: 'web-01', message: 'peers 2', ts: 1 },
            {
              node: second.id,
              host: 'web-02',
              error: "'peers' is undefined",
              source: 'log',
              ts: 2,
            },
          ],
        },
      }),
    );
    render(<RunPanel />);
    const logs = document.querySelector('[data-point-logs]') as HTMLElement;
    expect(logs.textContent).toContain('web-01: peers 2');
    expect(logs.textContent).toContain("message failed: 'peers' is undefined");
  });
});

describe('AFD-390: a log point never pauses', () => {
  it("a Step's pause before a log point is not a pause point's, and Continue does not count it", () => {
    const log = { node: second.id, log: '{{ inventory_hostname }} reached the check' };
    const stepPause: StepPause = {
      ...failurePause,
      node: second.id,
      kind: 'step',
      failed: undefined,
    };
    act(() => {
      useUi.getState().setPausePoints([second.id], [log], {});
      useUi.getState().setRun({
        ...failed(stepPause),
        step: {
          every: false,
          points: [second.id],
          settings: [log],
          pauses: 2,
          debug: true,
          paused: stepPause,
        },
      });
    });
    render(<RunPanel />);
    const panel = document.querySelector('.afd-step-section') as HTMLElement;
    const line = panel.querySelector('[data-step-paused]')?.textContent ?? '';
    expect(line).toContain(`Paused before ${second.title} · 3 hosts`);
    expect(line).not.toContain('pause point');
    expect(panel.querySelector('[data-pause-points]')?.textContent).toBe(
      'No pause point: Continue runs to the end. Right-click a step to add one.',
    );
    cleanup();
    // A point that pauses is still named and counted.
    act(() => {
      useUi.getState().setPausePoints([first.id, second.id], [log], {});
      useUi.getState().setRun({
        ...failed(stepPause),
        step: {
          every: false,
          points: [second.id],
          pauses: 2,
          debug: true,
          paused: stepPause,
        },
      });
    });
    render(<RunPanel />);
    const again = document.querySelector('.afd-step-section') as HTMLElement;
    expect(again.querySelector('[data-step-paused]')?.textContent).toContain(
      `Paused before ${second.title} at a pause point · 3 hosts`,
    );
    expect(again.querySelector('[data-pause-points]')?.textContent).toBe(
      '1 pause point: Continue runs on to the next one.',
    );
  });
});

describe('AFD-402: how an ended debug run ran', () => {
  it.each([
    [0, true, 'Ran as a debug run: it did not pause.'],
    [2, true, 'Ran as a debug run: paused 2 times.'],
    [1, false, 'Ran step by step: paused 1 time.'],
  ])('%i pauses, debug %s', (pauses, debug, said) => {
    act(() =>
      useUi.getState().setRun({
        ...failed(),
        state: 'done',
        rc: 0,
        step: { every: !debug, points: [], pauses, debug },
      }),
    );
    render(<RunPanel />);
    expect(document.querySelector('[data-step-ran]')?.textContent).toBe(said);
  });
});

describe('ADR-0040: Debug in the launch dialog', () => {
  const debugPlan = (over: Partial<LaunchPlan> = {}): LaunchPlan => ({
    token: 't-1',
    mode: 'check',
    flow: 'Hello',
    fields: [
      { name: 'site', type: 'string', required: true, secret: false, text: '' },
      {
        name: 'devices',
        type: 'host_list',
        required: true,
        secret: false,
        text: '',
        targets: true,
      },
      { name: 'dry_run', type: 'boolean', required: false, secret: false, text: '' },
      { name: 'api_token', type: 'string', required: false, secret: true, text: '' },
    ],
    groups: [],
    vault: true,
    environment: 'local',
    inventory: 'inventory.ini',
    steps: { on: false, debug: true },
    ...over,
  });

  it('AFD-379: the first Debug dialog, opened with no hosts, gains the Vault field once they read', () => {
    act(() => useUi.getState().setLaunch(debugPlan({ vault: false })));
    render(<LaunchDialog />);
    expect(document.getElementById('afd-launch-__vault')).toBeNull();
    // The host's answer for the hosts typed: their inventory holds vaulted values.
    act(() => useUi.getState().setLaunchFacts('t-1', undefined, 'Pick the hosts', true));
    expect(document.getElementById('afd-launch-__vault')).not.toBeNull();
  });

  it('AFD-406: targets with no vaulted values take the Vault field and its check away', () => {
    act(() => useUi.getState().setLaunch(debugPlan({ fields: [], vault: false })));
    render(<LaunchDialog />);
    act(() => useUi.getState().setLaunchFacts('t-1', undefined, undefined, true));
    expect(document.getElementById('afd-launch-__vault')).not.toBeNull();
    // The targets changed to hosts with no vault data.
    act(() => useUi.getState().setLaunchFacts('t-1', undefined, undefined, false));
    expect(document.getElementById('afd-launch-__vault')).toBeNull();
    fireEvent.click(document.querySelector('[data-launch-run]') as HTMLButtonElement);
    expect(document.querySelector('[role="alert"]')?.textContent ?? '').not.toMatch(/vault/i);
    expect(sent('launchRun')[0]).not.toHaveProperty('vaultPassword');
  });

  it('AFD-376: Change beside the inventory keeps it a Debug dialog with what was typed', () => {
    act(() => useUi.getState().setLaunch(debugPlan()));
    render(<LaunchDialog />);
    fireEvent.change(document.getElementById('afd-launch-site') as HTMLInputElement, {
      target: { value: 'lab-east' },
    });
    fireEvent.change(document.getElementById('afd-launch-api_token') as HTMLInputElement, {
      target: { value: 'fictional-token' },
    });
    fireEvent.click(document.querySelector('[data-launch-step]') as HTMLInputElement);
    const changes = [...document.querySelectorAll('.afd-launch-where button')];
    fireEvent.click(changes[1] as HTMLElement);
    const m = sent('launchSwitch')[0] as Record<string, unknown>;
    expect(m).toMatchObject({ what: 'inventory', debug: true, step: true });
    expect(m.texts).toEqual({ site: 'lab-east', devices: '', dry_run: '' });
  });

  it('AFD-376: with the tick off a debug run does not pause before the first step', () => {
    act(() => useUi.getState().setLaunch(debugPlan({ fields: [], vault: false })));
    render(<LaunchDialog />);
    fireEvent.click(document.querySelector('[data-launch-run]') as HTMLButtonElement);
    expect(sent('launchRun')[0]).toMatchObject({ debug: true });
    expect(sent('launchRun')[0]).not.toHaveProperty('step');
  });

  it('AFD-405: the inventory is named once, not again as a full path with the hosts', () => {
    const facts = {
      sources: ['/home/dana/work/inventory.ini'],
      count: 2,
      hosts: ['fw-01', 'sw-edge-01'],
      unknown: [],
      uses: [],
      prod: [],
      vault: false,
      environment: 'local',
    };
    act(() => useUi.getState().setLaunch(debugPlan({ vault: false, facts })));
    render(<LaunchDialog />);
    const dialog = document.querySelector('.afd-launch') as HTMLElement;
    expect(dialog.textContent?.match(/Inventory:/g)).toHaveLength(1);
    expect(dialog.textContent).not.toContain('/home/dana');
    expect(document.querySelector('.afd-launch-facts')?.textContent).toContain('Hosts: 2');
  });

  it('AFD-405: in a web page with no pause points the tick stays on and says why', () => {
    act(() => {
      useUi.getState().setHostToolbar(true);
      useUi.getState().setPausePoints([]);
      useUi.getState().setLaunch(debugPlan({ fields: [], vault: false }));
    });
    try {
      render(<LaunchDialog />);
      const tick = document.querySelector('[data-launch-step]') as HTMLInputElement;
      expect(tick.checked).toBe(true);
      fireEvent.click(tick);
      expect(tick.checked).toBe(true);
      expect(document.querySelector('.afd-launch-step [role="status"]')?.textContent).toMatch(
        /no pause points on this flow: a debug run without them pauses before the first step/,
      );
      fireEvent.click(document.querySelector('[data-launch-run]') as HTMLButtonElement);
      expect(sent('launchRun')[0]).toMatchObject({ step: true, debug: true });
      cleanup();
      // With a pause point the tick may be off, as in VS Code.
      act(() => {
        useUi.getState().setPausePoints([first.id]);
        useUi.getState().setLaunch(debugPlan({ fields: [], vault: false, token: 't-2' }));
      });
      render(<LaunchDialog />);
      expect((document.querySelector('[data-launch-step]') as HTMLInputElement).checked).toBe(
        false,
      );
    } finally {
      act(() => {
        useUi.getState().setHostToolbar(false);
        useUi.getState().setPausePoints([]);
      });
    }
  });

  it('AFD-376: the tick sits with Run in the footer, below a vault field', () => {
    act(() => useUi.getState().setLaunch(debugPlan()));
    render(<LaunchDialog />);
    const footer = document.querySelector('.afd-launch-footer') as HTMLElement;
    expect(footer.querySelector('[data-launch-step]')).not.toBeNull();
    expect(footer.querySelector('[data-launch-run]')).not.toBeNull();
    expect(footer.querySelector('#afd-launch-__vault')).toBeNull();
  });

  it('AFD-378: input types read as in the side panel', () => {
    act(() => useUi.getState().setLaunch(debugPlan()));
    render(<LaunchDialog />);
    const type = (n: string) =>
      document.querySelector(`[data-launch-field="${n}"] [data-launch-type]`)?.textContent;
    expect([type('site'), type('devices'), type('dry_run')]).toEqual([
      'text',
      'host list',
      'yes/no',
    ]);
  });

  it('Run says Debug and the run is a debug run', () => {
    const plan: LaunchPlan = {
      token: 't-1',
      mode: 'check',
      flow: 'Hello',
      fields: [],
      groups: [],
      facts: {
        sources: ['inventory.ini'],
        count: 1,
        hosts: ['localhost'],
        unknown: [],
        uses: [],
        prod: [],
        vault: false,
        environment: 'local',
      },
      vault: false,
      environment: 'local',
      steps: { on: false, debug: true },
    };
    act(() => useUi.getState().setLaunch(plan));
    render(<LaunchDialog />);
    const run = document.querySelector('[data-launch-run]') as HTMLButtonElement;
    expect(run.textContent).toBe('Debug');
    // The tick asks for a pause before the first step.
    fireEvent.click(document.querySelector('[data-launch-step]') as HTMLInputElement);
    fireEvent.click(run);
    expect(sent('launchRun')[0]).toMatchObject({ step: true, debug: true });
  });
});

describe('a failure said in the Run panel too', () => {
  // jsdom has no IntersectionObserver: this one says what a test tells it.
  let watching: { tell: (seen: (el: Element) => boolean) => void }[] = [];
  class Observer {
    private readonly parts: Element[] = [];
    constructor(
      private readonly told: (entries: IntersectionObserverEntry[]) => void,
      readonly options: IntersectionObserverInit,
    ) {
      watching.push(this);
    }
    observe(el: Element) {
      this.parts.push(el);
    }
    disconnect() {
      watching = watching.filter((o) => o !== this);
    }
    tell(seen: (el: Element) => boolean) {
      this.told(
        this.parts.map((target) => {
          const on = seen(target);
          return { target, isIntersecting: on, intersectionRatio: on ? 1 : 0 };
        }) as unknown as IntersectionObserverEntry[],
      );
    }
  }
  const observe = () => vi.stubGlobal('IntersectionObserver', Observer);
  const see = (seen: (el: Element) => boolean) =>
    act(() => {
      for (const o of watching) o.tell(seen);
    });
  const view = (panel = true) => (
    <>
      <FailureBar />
      <aside className="afd-right">{panel ? <RunPanel /> : null}</aside>
    </>
  );
  const bar = () => document.querySelector('[data-failure-bar]') as HTMLElement;
  const isWhole = () => {
    expect(bar().dataset.failureSize).toBe('full');
    expect(bar().querySelector('[data-step-command="retry"]')).toBeTruthy();
    expect(bar().querySelector('[data-retry-note]')).toBeTruthy();
    expect(bar().querySelector('[data-failed-hosts]')).toBeTruthy();
  };
  const isReason = () => {
    expect(bar().dataset.failureSize).toBe('reason');
    expect(bar().textContent).toBe(
      `Paused after ${first.title}: 1 of 3 hosts failed (attempt 1) · stops by itself in 60 min`,
    );
    expect(bar().querySelector('button')).toBeNull();
  };
  const isButtons = (el: Element) => el.matches('.afd-step-buttons');
  beforeEach(() => {
    watching = [];
    useUi.setState({ hostToolbar: false, pauseInPanel: null });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('the bar says the reason alone while the hosts, the warning and the buttons are in view', () => {
    observe();
    act(() => useUi.getState().setRun(failed()));
    const { rerender } = render(view());
    isWhole();
    see(() => true);
    isReason();
    expect(bar().getAttribute('aria-live')).toBeNull();
    // Any one of them scrolled away brings all of it back, and it is not read out again.
    for (const away of ['[data-failed-hosts]', '[data-retry-note]', '.afd-step-buttons']) {
      see((el) => !el.matches(away));
      isWhole();
      expect(bar().getAttribute('role')).toBe('status');
      expect(bar().getAttribute('aria-live')).toBe('off');
      see(() => true);
      isReason();
    }
    // The panel folded, or showing something else.
    rerender(view(false));
    isWhole();
    expect(watching).toEqual([]);
  });

  it('a refused retry is never without its reason beside it', () => {
    observe();
    act(() =>
      useUi
        .getState()
        .setRun(failed({ ...failurePause, retryRefused: 'a rolling subflow runs as one play' })),
    );
    render(view());
    see(() => true);
    isReason();
    see(isButtons);
    isWhole();
    expect(bar().querySelector('[data-retry-note]')?.textContent).toContain(
      'Retry is not offered here: a rolling subflow runs as one play',
    );
  });

  it('keeps its buttons while the focus is on one', () => {
    observe();
    act(() => useUi.getState().setRun(failed()));
    render(view());
    const stop = bar().querySelector('[data-step-command="stop"]') as HTMLElement;
    act(() => stop.focus());
    see(() => true);
    isWhole();
    expect(document.activeElement).toBe(stop);
    act(() => (bar().querySelector('[data-step-command="retry"]') as HTMLElement).focus());
    isWhole();
    act(() =>
      (
        document.querySelector('.afd-step-section [data-step-command="retry"]') as HTMLElement
      ).focus(),
    );
    isReason();
  });

  it('a new pause starts whole, and a reader without buttons keeps the hosts', () => {
    observe();
    act(() => useUi.getState().setRun(failed()));
    render(view());
    see(() => true);
    act(() => useUi.getState().setRun(failed({ ...failurePause, id: 'k-4' })));
    isWhole();
    see(() => true);
    isReason();
    act(() => useUi.setState({ stepRuns: false }));
    expect(bar().dataset.failureSize).toBe('full');
    expect(bar().querySelector('[data-failed-hosts]')).toBeTruthy();
  });

  it("without an observer the bar stays whole; with the page's own toolbar there is none", () => {
    act(() => useUi.getState().setRun(failed()));
    render(view());
    isWhole();
    expect(useUi.getState().pauseInPanel).toBeNull();
    cleanup();
    observe();
    act(() => useUi.setState({ hostToolbar: true }));
    render(view());
    expect(watching).toEqual([]);
    expect(bar()).toBeNull();
    act(() => useUi.setState({ hostToolbar: false }));
  });
});
