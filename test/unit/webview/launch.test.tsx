// AFD-82: the launch dialog. Every input with what it reads as, the inventory's groups for host
// lists, the facts of the run, Run with one message; secrets never leave the dialog's own state.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { FlowDocument } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import type { Snapshot } from '../../../src/core/protocol';
import type { LaunchFacts, LaunchPlan } from '../../../src/core/run/launch';
import { LaunchDialog } from '../../../src/webview/panels/LaunchDialog';
import { useUi } from '../../../src/webview/store';
import { playbookFlow } from '../../shared/playbookStep';
import { posted } from './setup';

const plan: LaunchPlan = {
  token: 't-1',
  mode: 'real',
  flow: 'NTP rollout',
  fields: [
    { name: 'devices', type: 'host_list', required: true, secret: false, text: '', targets: true },
    {
      name: 'ntp_servers',
      type: 'list',
      required: true,
      secret: false,
      text: '',
      description: 'The time servers every switch syncs from',
    },
    { name: 'enable_secret', type: 'string', required: true, secret: true, text: '' },
    { name: 'change_ticket', type: 'string', required: false, secret: false, text: 'CHG-0000' },
  ],
  groups: ['lab', 'core'],
  groupHosts: {
    lab: { count: 4, hosts: ['lab-sw-01', 'lab-sw-02', 'lab-sw-03', 'lab-sw-04'] },
    core: { count: 2, hosts: ['core-sp-01', 'core-sp-02'] },
  },
  facts: {
    sources: ['inventory/lab.ini'],
    count: 4,
    hosts: ['lab-sw-01', 'lab-sw-02', 'lab-sw-03', 'lab-sw-04'],
    unknown: [],
    uses: [],
    prod: [],
    vault: true,
    environment: 'docker: afd-ee:2.19',
  },
  vault: true,
  environment: 'docker: afd-ee:2.19',
};

const sent = (type: string) => posted.filter((m) => (m as { type: string }).type === type);

beforeEach(() => {
  posted.length = 0;
  useUi.setState({ launch: null, launchNotice: undefined, runAsked: false });
});
afterEach(cleanup);

function open(p: LaunchPlan = plan) {
  act(() => useUi.getState().setLaunch(p));
  render(<LaunchDialog />);
  return screen.getByRole('dialog');
}

/** The host answers the question the dialog asks a moment after the last change. */
async function answered(facts: Partial<LaunchFacts> = {}) {
  await act(() => new Promise((r) => setTimeout(r, 450)));
  act(() => useUi.getState().setLaunchFacts('t-1', { ...(plan.facts as LaunchFacts), ...facts }));
}

describe('launch dialog', () => {
  it('a real run that can be cut short asks for a tick, a check only says it (AFD-566)', () => {
    const doc = parse(playbookFlow()) as FlowDocument;
    useUi.setState({
      snapshot: { doc, findings: validateFlow(doc).findings } as unknown as Snapshot,
    });
    const ready = { ...plan, vault: false, fields: [] };
    const dialog = open(ready);
    expect(dialog.textContent).toContain('This run can be cut short');
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement);
    expect(sent('launchRun')).toHaveLength(0);
    expect(within(dialog).getByRole('alert').textContent).toContain('Tick this');
    fireEvent.click(within(dialog).getByLabelText('Run it anyway'));
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement);
    expect(sent('launchRun')).toHaveLength(1);
    cleanup();
    const check = open({ ...ready, token: 't-2', mode: 'check' });
    expect(check.textContent).toContain('This run can be cut short');
    expect(within(check).queryByLabelText('Run it anyway')).toBeNull();
    useUi.setState({ snapshot: null });
  });

  it('a real run waits until the hosts it names are those of the fields (AFD-558)', async () => {
    const dialog = open({
      ...plan,
      vault: false,
      fields: [{ ...(plan.fields[0] as LaunchPlan['fields'][0]), text: 'lab' }],
    });
    const run = () => within(dialog).getByRole('button', { name: 'Run for Real' });
    const typed = (value: string) =>
      fireEvent.change(within(dialog).getByLabelText(/devices/), { target: { value } });
    const off = () => (run() as HTMLButtonElement).disabled;
    expect(dialog.textContent).toContain('for real on 4 hosts');
    typed('core');
    // The old question is gone at once, and nothing starts by a click or by Enter.
    expect(dialog.textContent).not.toContain('for real on');
    expect(dialog.textContent).toContain('Reading the hosts');
    expect(off()).toBe(true);
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement);
    expect(sent('launchRun')).toHaveLength(0);
    // Changed again while the first question is out: its answer is not of these fields.
    await act(() => new Promise((r) => setTimeout(r, 450)));
    typed('core, lab');
    await act(() => new Promise((r) => setTimeout(r, 450)));
    expect(sent('launchCheck')).toHaveLength(1);
    act(() => useUi.getState().setLaunchFacts('t-1', { ...(plan.facts as LaunchFacts), count: 2 }));
    expect(off()).toBe(true);
    expect(dialog.textContent).not.toContain('for real on');
    await answered({ count: 6 });
    expect(sent('launchCheck').at(-1)).toMatchObject({ inputs: { devices: ['core', 'lab'] } });
    expect(dialog.textContent).toContain('for real on 6 hosts');
    fireEvent.click(run());
    expect(sent('launchRun')[0]).toMatchObject({ inputs: { devices: ['core', 'lab'] } });
  });

  it('a text of several lines has a box of several lines and runs byte for byte (AFD-512)', () => {
    const cert = '-----BEGIN-----\nabc\n-----END-----\n';
    const text = { type: 'string', required: false, secret: false } as const;
    const dialog = open({
      ...plan,
      vault: false,
      facts: { ...(plan.facts as LaunchFacts), vault: false },
      fields: [
        { ...text, name: 'devices', type: 'host_list', text: 'lab', targets: true },
        { ...text, name: 'cert', text: cert, value: cert },
        { ...text, name: 'lead', text: '  lead', value: '  lead' },
      ],
    });
    // A one-line box would lose the line ends with the first letter typed.
    expect(within(dialog).getByLabelText(/cert/).tagName).toBe('TEXTAREA');
    fireEvent.submit(dialog.querySelector('form') ?? dialog);
    const run = within(dialog).getAllByRole('button', { name: /^Run/ })[0] as HTMLElement;
    if (!sent('launchRun').length) fireEvent.click(run);
    expect(sent('launchRun')[0]).toMatchObject({ inputs: { cert, lead: '  lead' } });
  });

  it('names every input with its type, shows what a list reads as and offers the groups', async () => {
    const dialog = open();
    expect(within(dialog).getByRole('heading').textContent).toBe('Run for Real: NTP rollout');
    const servers = within(dialog).getByLabelText(/ntp_servers/) as HTMLInputElement;
    fireEvent.change(servers, { target: { value: '10.20.0.10, 10.20.0.11' } });
    expect(within(dialog).getByText(/2 items: "10.20.0.10", "10.20.0.11"$/)).toBeTruthy();
    // A group chip adds the group to the host list; again, it takes it out.
    fireEvent.click(within(dialog).getByRole('button', { name: 'lab' }));
    const devices = within(dialog).getByLabelText(/devices/) as HTMLInputElement;
    expect(devices.value).toBe('lab');
    // The targets changed: the host counts them again for this dialog.
    await act(() => new Promise((r) => setTimeout(r, 450)));
    expect(sent('launchCheck').at(-1)).toMatchObject({
      token: 't-1',
      inputs: { devices: ['lab'], ntp_servers: ['10.20.0.10', '10.20.0.11'] },
    });
    act(() => useUi.getState().setLaunchFacts('t-1', plan.facts));
    expect(JSON.stringify(sent('launchCheck'))).not.toContain('enable_secret');
    // A real run's confirmation, in the dialog.
    expect(within(dialog).getByText('Run "NTP rollout" for real on 4 hosts?')).toBeTruthy();
    expect(
      within(dialog).getByText('Hosts: 4 (lab-sw-01, lab-sw-02, lab-sw-03, lab-sw-04)'),
    ).toBeTruthy();
  });

  it('Run sends the inputs, the secret and the vault password once; the store never holds them', async () => {
    const dialog = open();
    const type = (label: RegExp, value: string) =>
      fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
    // A missing input is named, and nothing is sent.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Run for Real' }));
    expect(within(dialog).getByText('devices is required')).toBeTruthy();
    expect(sent('launchRun')).toHaveLength(0);
    type(/devices/, 'lab');
    await answered();
    type(/ntp_servers/, '10.20.0.10');
    type(/enable_secret/, 'S3cr3t!');
    type(/Vault password/, 'v4ult');
    expect(JSON.stringify(useUi.getState())).not.toMatch(/S3cr3t!|v4ult/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Run for Real' }));
    expect(sent('launchRun')).toEqual([
      {
        type: 'launchRun',
        token: 't-1',
        inputs: {
          devices: ['lab'],
          ntp_servers: ['10.20.0.10'],
          enable_secret: 'S3cr3t!',
          change_ticket: 'CHG-0000',
        },
        vaultPassword: 'v4ult',
      },
    ]);
    expect(useUi.getState().launch).toBeNull();
    expect(useUi.getState().runAsked).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Save as Operation only where the host offers it; no secrets, the dialog stays (AFD-300)', () => {
    expect(within(open()).queryByRole('button', { name: /Save as Launch/ })).toBeNull();
    cleanup();
    const dialog = open({ ...plan, canSave: true });
    const type = (label: RegExp, value: string) =>
      fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
    type(/devices/, 'lab, core');
    type(/enable_secret/, 'S3cr3t!');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save as Operation…' }));
    expect(sent('launchSave')).toEqual([
      {
        type: 'launchSave',
        token: 't-1',
        inputs: { devices: ['lab', 'core'], change_ticket: 'CHG-0000' },
      },
    ]);
    expect(JSON.stringify(sent('launchSave'))).not.toMatch(/S3cr3t!/);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('Escape cancels, and the host drops the token; no facts, no Run', () => {
    const dialog = open({
      ...plan,
      mode: 'check',
      facts: undefined,
      factsError: 'None of the targets (x) is in the inventory',
    });
    expect(within(dialog).getByText(/None of the targets/)).toBeTruthy();
    expect(
      (within(dialog).getByRole('button', { name: 'Run as Skeleton' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(sent('launchCancel')).toEqual([{ type: 'launchCancel', token: 't-1' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a host list set while another input is empty is counted; the opening problem goes (AFD-91)', async () => {
    // Round 2 (S5): the dialog opened with devices empty, then devices was set first.
    const dialog = open({ ...plan, facts: undefined, factsError: 'devices is required' });
    const run = () => within(dialog).getByRole('button', { name: 'Run for Real' });
    expect((run() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/devices/), { target: { value: 'lab' } });
    await act(() => new Promise((r) => setTimeout(r, 450)));
    expect(sent('launchCheck').at(-1)).toMatchObject({
      token: 't-1',
      inputs: { devices: ['lab'] },
    });
    act(() => useUi.getState().setLaunchFacts('t-1', plan.facts));
    expect(within(dialog).queryByText('devices is required')).toBeNull();
    expect((run() as HTMLButtonElement).disabled).toBe(false);
    // Emptied again: the dialog says so at once, without asking the host.
    const checks = sent('launchCheck').length;
    fireEvent.change(within(dialog).getByLabelText(/devices/), { target: { value: '' } });
    await act(() => new Promise((r) => setTimeout(r, 450)));
    expect(sent('launchCheck').length).toBe(checks);
    expect(within(dialog).getByText('devices is required')).toBeTruthy();
  });

  it('facts for another dialog are dropped; a notice says why the dialog opened again', () => {
    act(() =>
      useUi
        .getState()
        .setLaunch(plan, 'The targets match other hosts now: check them, then Run again.'),
    );
    render(<LaunchDialog />);
    expect(screen.getByRole('alert').textContent).toMatch(/other hosts now/);
    act(() => useUi.getState().setLaunchFacts('old-token', undefined, 'nope'));
    expect(useUi.getState().launch?.facts?.count).toBe(4);
    act(() => useUi.getState().setLaunchFacts('t-1', undefined, 'No answer'));
    expect(screen.getByText('No answer')).toBeTruthy();
  });

  it('check mode does not promise that nothing changes: check_mode: false steps change hosts (AFD-408)', () => {
    for (const debug of [false, true]) {
      cleanup();
      const dialog = open({
        ...plan,
        mode: 'check',
        ...(debug ? { steps: { on: false, debug: true } } : {}),
      });
      const text = dialog.textContent ?? '';
      expect(text).toContain('Check mode: bound steps report what they would change');
      expect(text).toContain('steps set to run even in a check change hosts');
      expect(text).not.toMatch(/change nothing|nothing changes/i);
    }
  });

  it("AFD-474: says what this flow may change, in the impact model's words", () => {
    const doc = parse(
      readFileSync(join(__dirname, '../../../contract/flows/impact.flow.yaml'), 'utf8'),
    ) as FlowDocument;
    act(() =>
      useUi.setState({
        snapshot: {
          docVersion: 1,
          doc,
          stale: false,
          findings: [],
          openPorts: [],
          autoPositions: {},
        } as unknown as ReturnType<typeof useUi.getState>['snapshot'],
      }),
    );
    const check = open({ ...plan, mode: 'check' }).querySelector('[data-launch-impact]');
    expect(check?.textContent?.trim()).toBe(
      'Check mode. It reports what would change, where a step supports it. These steps change devices even in a check: Save the running config. It cannot be known from the flow whether Tidy the temp files changes anything. No approval wait in a check: its approvals pass by themselves.',
    );
    cleanup();
    const real = open({ ...plan, mode: 'real' }).querySelector('[data-launch-impact]');
    expect(real?.textContent?.trim()).toBe(
      'Not check mode. It may change the devices. It cannot be known from the flow whether Tidy the temp files changes anything.',
    );
    act(() => useUi.setState({ snapshot: null }));
  });

  it('groups say how many hosts and which; an input says what it is for (AFD-95)', () => {
    const dialog = open();
    const lab = within(dialog).getByRole('button', { name: 'lab' });
    expect(lab.getAttribute('title')).toBe(
      'lab: 4 hosts: lab-sw-01, lab-sw-02, lab-sw-03, lab-sw-04',
    );
    expect(lab.textContent).toBe('lab · 4');
    expect(within(dialog).getByText('Inventory groups')).toBeTruthy();
    const help = dialog.querySelector('[data-launch-field="ntp_servers"] [data-launch-help]');
    expect(help?.textContent).toMatch(/^The time servers every switch syncs from/);
  });
});

describe('many inventory groups (AFD-434)', () => {
  const many = Array.from({ length: 20 }, (_, i) => `rack-${String(i + 1).padStart(2, '0')}`);
  const withMany = (text: string): LaunchPlan => ({
    ...plan,
    fields: plan.fields.map((f) => (f.type === 'host_list' ? { ...f, text } : f)),
    groups: many,
    groupHosts: {},
  });
  const hosts = (dialog: HTMLElement) =>
    dialog.querySelector('[data-launch-field] fieldset.afd-launch-groups') as HTMLElement;

  it('a dozen at first, the rest one press away and back', () => {
    const groups = hosts(open(withMany('')));
    expect(within(groups).queryByRole('button', { name: 'rack-13' })).toBeNull();
    const more = within(groups).getByRole('button', { name: '8 more' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(within(groups).getByRole('button', { name: 'rack-20' })).toBeTruthy();
    fireEvent.click(within(groups).getByRole('button', { name: 'Fewer' }));
    expect(within(groups).queryByRole('button', { name: 'rack-20' })).toBeNull();
  });

  it('a chosen group past the dozen stays in view', () => {
    const groups = hosts(open(withMany('rack-17')));
    const chosen = within(groups).getByRole('button', { name: 'rack-17' });
    expect(chosen.getAttribute('aria-pressed')).toBe('true');
    expect(within(groups).getByRole('button', { name: '7 more' })).toBeTruthy();
  });
});

describe('the Debug dialog in a web page (AFD-404)', () => {
  it("names F5, the key of the page's debug toolbar; a step-by-step run keeps F8", () => {
    const g = globalThis as { acquireVsCodeApi?: unknown };
    const vscode = g.acquireVsCodeApi;
    delete g.acquireVsCodeApi;
    useUi.setState({ hostToolbar: false });
    try {
      const help = () => document.querySelector('.afd-launch-step .afd-help')?.textContent;
      open({ ...plan, steps: { on: false, debug: true } });
      expect(help()).toContain('Continue (F5)');
      expect(help()).not.toContain('F8');
      cleanup();
      open({ ...plan, steps: { on: false } });
      expect(help()).toContain('Continue (F8)');
    } finally {
      g.acquireVsCodeApi = vscode;
    }
  });
});

describe('as the server launch form (AFD-355)', () => {
  it('a boolean input is a true/false select; each input says where it goes when the host says', () => {
    const dialog = open({
      ...plan,
      fields: [
        ...plan.fields,
        { name: 'dry_run', type: 'boolean', required: false, secret: false, text: 'true' },
      ],
      origins: { change_ticket: 'Read by Open the change. Default CHG-0000.' },
    });
    const dry = within(dialog).getByLabelText(/dry_run/) as HTMLSelectElement;
    expect(dry.tagName).toBe('SELECT');
    expect(dry.value).toBe('true');
    expect([...dry.options].map((o) => o.value)).toEqual(['', 'true', 'false']);
    expect(dialog.querySelector('[data-launch-origin="change_ticket"]')?.textContent).toBe(
      'Read by Open the change. Default CHG-0000.',
    );
    expect(dialog.querySelectorAll('[data-launch-origin]')).toHaveLength(1);
  });

  it('the host list says what it is once (AFS-208)', () => {
    const dialog = open({
      ...plan,
      origins: { devices: 'The hosts the run starts on; read by Ping.' },
    });
    const help = dialog.querySelector('[data-launch-field="devices"] [data-launch-help]');
    expect(help?.textContent).toBe(
      'The hosts or groups the run starts on: comma-separated, or a JSON list',
    );
    expect(dialog.querySelector('[data-launch-origin="devices"]')?.textContent).toBe(
      'Read by Ping.',
    );
    // AFS-232: the empty field shows an example, not the help line again.
    const box = dialog.querySelector<HTMLInputElement>('[data-launch-field="devices"] input');
    expect(box?.placeholder).toBe('e.g. edge, core-01');
    cleanup();
    const only = open({ ...plan, origins: { devices: 'The hosts the run starts on.' } });
    expect(only.querySelector('[data-launch-origin="devices"]')).toBeNull();
  });
});

describe('a flow with errors', () => {
  it('names each error with a link to its step; the link closes the dialog and shows the step', () => {
    const step = '01JC0000000000000000000PNG';
    useUi.setState({
      snapshot: {
        docVersion: 1,
        doc: {
          schema_version: 2,
          flow: { id: '01JC000000000000000000FLOW', key: 'f', name: 'F', version: 1 },
          nodes: [{ id: step, key: 'ping', type: 'task', title: 'Ping', status: 'draft' }],
          edges: [],
        },
        stale: false,
        findings: [
          {
            code: 'E1',
            severity: 'error',
            message: '"Ping" needs a module',
            brief: 'Needs a module',
            path: [],
            node: step,
          },
        ],
        openPorts: [],
        autoPositions: {},
      } as never,
      launchNotice:
        'The flow has 1 error, so it cannot run until it is fixed: Ping: needs a module',
    });
    const dialog = open();
    // Said once, with the link, not again as the host's text.
    expect(within(dialog).queryByRole('alert')).toBeNull();
    const link = within(dialog).getByRole('button', { name: 'Ping: Needs a module' });
    fireEvent.click(link);
    expect(useUi.getState().launch).toBeNull();
    expect(useUi.getState().selection.node).toBe(step);
    expect(sent('launchCancel')).toHaveLength(1);
  });
});

describe('what a check run cannot promise (AFD-445)', () => {
  const realInCheck = {
    steps: ['reload (role netops.os_upgrade: check_mode: false)'],
    unchecked: ['audit (role acme.audit.report)'],
  };

  it('a check run names the steps that change hosts anyway, and the ones not read', () => {
    const dialog = open({ ...plan, mode: 'check', realInCheck });
    const box = dialog.querySelector('[data-launch-real="1"]');
    expect(box?.textContent).toContain('This step changes hosts in this check run too:');
    expect(box?.textContent).toContain('reload (role netops.os_upgrade: check_mode: false)');
    expect(box?.textContent).toContain('Not known whether this step changes');
    expect(box?.querySelector('[data-launch-unread="1"]')?.textContent).toContain('acme.audit');
  });

  it('a real run does not say it', () => {
    const dialog = open({ ...plan, realInCheck });
    expect(dialog.querySelector('[data-launch-real]')).toBeNull();
  });
});

describe('Check My Work on Server in the dialog (AFD-438)', () => {
  it('a check dialog of a connected host sends the work with the inputs; a real run does not offer it', () => {
    const fields = plan.fields.filter((f) => !f.required);
    const dialog = open({
      ...plan,
      fields,
      vault: false,
      mode: 'check',
      server: { environment: 'net-tools' },
    });
    const button = dialog.querySelector('[data-launch-server]') as HTMLButtonElement;
    expect(button.title).toContain('net-tools');
    fireEvent.click(button);
    expect(sent('launchServer')).toEqual([
      { type: 'launchServer', token: 't-1', inputs: { change_ticket: 'CHG-0000' } },
    ]);
    cleanup();
    expect(open({ ...plan, server: {} }).querySelector('[data-launch-server]')).toBeNull();
    cleanup();
    expect(open({ ...plan, mode: 'check' }).querySelector('[data-launch-server]')).toBeNull();
  });
});
