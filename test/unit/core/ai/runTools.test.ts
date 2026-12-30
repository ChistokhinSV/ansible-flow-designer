// AFD-398 (ADR-0041): the run tools' arguments, what is refused before a run, and the answers.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { runTool } from '../../../../src/core/ai/handlers';
import {
  type AgentRunSettings,
  agentInputs,
  blockers,
  checkModeInText,
  checkModeSteps,
  checkOnlyText,
  checkText,
  inspectText,
  pointSpecs,
  RUN_TOOLS,
  type RunPreflight,
  readInspect,
  readLaunch,
  readStatus,
  readStep,
  runConfirmation,
  scriptOutputReads,
  statusText,
} from '../../../../src/core/ai/runTools';
import { TOOL_SPECS } from '../../../../src/core/ai/specs';
import { completeIds } from '../../../../src/core/flow/completeIds';
import { createIdFactory } from '../../../../src/core/flow/ids';
import { modelOf } from '../../../../src/core/flow/model';
import type { FlowDocument } from '../../../../src/core/flow/types';
import type { RunView } from '../../../../src/core/protocol';
import type { StepPause } from '../../../../src/core/run/step';

const ULID = /[0-9A-HJKMNP-TV-Z]{26}/;
const doc = parse(
  readFileSync(join(__dirname, '../../../fixtures/engine/routing-ports.flow.yaml'), 'utf8'),
) as FlowDocument;
const model = modelOf(doc);
const PROBE = '01JCR1N0000000000000000002';
const WORK = '01JCR1N0000000000000000003';

const settings: AgentRunSettings = { allowProduction: false, runMinutes: 15 };
const preflight = (over: Partial<RunPreflight> = {}): RunPreflight => ({
  path: 'flows/routing-ports.flow.yaml',
  flowName: 'Engine test',
  environment: 'afd-ee:2.19 (docker)',
  inputs: { devices: ['fw-01'] },
  missing: [],
  secretNeeded: [],
  inputProblems: [],
  checkModeFalse: [],
  unchecked: [],
  facts: {
    sources: ['inventory/hosts.yml'],
    count: 1,
    hosts: ['fw-01'],
    unknown: [],
    uses: [],
    prod: [],
    vault: false,
    environment: 'afd-ee:2.19 (docker)',
  },
  ...over,
});

describe('AFD-398: the run tools as specs', () => {
  it('five tools, the read-only ones marked, none mentions a real run', () => {
    const specs = TOOL_SPECS.filter((s) => (RUN_TOOLS as readonly string[]).includes(s.name));
    expect(specs.map((s) => s.name)).toEqual([...RUN_TOOLS]);
    expect(specs.filter((s) => s.readOnly).map((s) => s.name)).toEqual([
      'flow_run_check',
      'flow_run_status',
      'flow_run_inspect',
    ]);
    for (const s of specs) {
      expect(s.description).not.toMatch(/real run|for real|mode: real/i);
      expect(JSON.stringify(s.inputSchema)).not.toMatch(/"mode"|vault_password|"real"/);
    }
  });

  it('a host without runs answers that it does not run flows', async () => {
    const io = { list: async () => [], read: async () => '' } as never;
    const r = await runTool(io, 'flow_run_launch', {});
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/not offered here/);
  });
});

describe('AFD-398: arguments', () => {
  it('refuses a real run in any spelling, and nothing else is taken for it', () => {
    for (const bad of [{ mode: 'real' }, { real: true }, { check: false }, { check_mode: false }])
      expect(readLaunch(bad)).toEqual({ error: checkOnlyText(Object.keys(bad)[0] as string) });
    // AFD-402: the refusal names the argument given, not mode.
    expect(readLaunch({ check: false })).toEqual({
      error:
        'The run tools run flows in check mode only and take no check: nothing ran. Leave check out.',
    });
    expect(readLaunch({ mode: 'check' })).not.toHaveProperty('error');
  });

  it('refuses secrets as arguments: a secret-looking input, a vault password', () => {
    // AFD-442: an input is refused once the flow is read (its own flag may say it is not one).
    expect(agentInputs(doc, { admin_password: 'x' })).toMatchObject({
      inputs: {},
      problems: expect.arrayContaining([expect.stringMatching(/admin_password is secret/)]),
    });
    expect(readLaunch({ vault_password: 'x' })).toMatchObject({
      error: expect.stringMatching(/afd\.ai\.vaultPasswordFile/),
    });
  });

  it('reads wait_s, points and failures, and points make a debug run', () => {
    expect(readLaunch({ wait_s: 121 })).toMatchObject({ error: expect.stringMatching(/0 to 120/) });
    expect(readLaunch({ wait_s: -1 })).toHaveProperty('error');
    const a = readLaunch({ points: ['work', { node: 'probe', hits: 2 }] });
    expect(a).toMatchObject({
      debug: true,
      waitS: 30,
      points: ['work', { node: 'probe', hits: 2 }],
    });
    expect(readLaunch({ points: [{ node: 'probe', hits: 0 }] })).toHaveProperty('error');
    expect(readLaunch({ debug: false, stop_on_entry: true })).toHaveProperty('error');
    expect(readLaunch({ failures: { unreachable: 'yes' } })).toHaveProperty('error');
    expect(readLaunch({ partial: { node: '' } })).toHaveProperty('error');
  });

  it('reads step, status and inspect', () => {
    expect(readStep({ command: 'jump' })).toHaveProperty('error');
    expect(readStep({ command: 'retry', run: 'R1' })).toEqual({
      run: 'R1',
      command: 'retry',
      waitS: 30,
    });
    expect(readStatus({ output_tail: 20_001 })).toHaveProperty('error');
    expect(readInspect({ op: 'vars', host: 'fw-01' })).toMatchObject({
      error: expect.stringMatching(/scope/),
    });
    expect(readInspect({ op: 'eval' })).toMatchObject({ error: expect.stringMatching(/host/) });
    // At most 200 rows a page; {{ }} are taken off an expression.
    expect(readInspect({ op: 'vars', host: 'h', scope: 'host', count: 900 })).toMatchObject({
      args: { count: 200 },
    });
    expect(readInspect({ op: 'eval', host: 'h', expr: '{{ x | int }}' })).toMatchObject({
      args: { expr: 'x | int' },
    });
  });
});

describe('AFD-398: before a run', () => {
  it('fills defaults, reads text as the type, lists what is missing and secret', () => {
    const d = {
      ...doc,
      flow: {
        ...doc.flow,
        inputs: {
          devices: { type: 'host_list', required: true, targets: true },
          retries: { type: 'integer', default: 3 },
          enable_secret: { type: 'string', required: true },
        },
      },
    } as FlowDocument;
    expect(agentInputs(d, { devices: 'fw-01, sw-edge-01', other: 1 })).toEqual({
      inputs: { devices: ['fw-01', 'sw-edge-01'], retries: 3 },
      missing: [],
      secretNeeded: ['enable_secret'],
      problems: ['The flow has no input other'],
    });
    expect(agentInputs(d, {}).missing).toEqual(['devices']);
  });

  it('finds check_mode that is not plainly true, on bindings and in task files', () => {
    const d = structuredClone(doc);
    const probe = d.nodes.find((n) => n.id === PROBE);
    if (probe?.impl) probe.impl.keywords = { check_mode: false };
    expect(checkModeSteps(modelOf(d))).toEqual(['probe (check_mode: false)']);
    if (probe?.impl) probe.impl.keywords = { check_mode: true };
    expect(checkModeSteps(modelOf(d))).toEqual([]);
    expect(
      checkModeInText(
        '- name: a\n  check_mode: no\n- name: b\n  check_mode: true\n- name: c\n  check_mode: "{{ x }}"\n',
      ),
    ).toEqual(['false', '{{ x }}']); // `no` as Ansible reads it
  });

  it('refuses check_mode false, production hosts, vault without a file, missing inputs', () => {
    expect(blockers(preflight(), settings, false)).toEqual([]);
    const p = preflight({
      checkModeFalse: ['probe (check_mode: false)'],
      missing: ['devices'],
      secretNeeded: ['enable_secret'],
      facts: {
        ...(preflight().facts as NonNullable<RunPreflight['facts']>),
        prod: ['prod_core'],
        vault: true,
      },
    });
    const b = blockers(p, settings, false);
    expect(b.join('\n')).toMatch(/check_mode: false.*probe/);
    expect(b.join('\n')).toMatch(/Production-looking.*prod_core.*afd\.ai\.allowProductionHosts/);
    expect(b.join('\n')).toMatch(/vault.*afd\.ai\.vaultPasswordFile \(not set\)/);
    expect(b.join('\n')).toMatch(/Inputs missing: devices/);
    expect(b.join('\n')).toMatch(/secret input enable_secret/);
    // The user's settings allow production and name a vault file.
    const allowed = blockers(
      preflight({
        facts: {
          ...(preflight().facts as NonNullable<RunPreflight['facts']>),
          prod: ['prod_core'],
          vault: true,
        },
      }),
      { ...settings, allowProduction: true, vaultFile: '~/.vault-pass' },
      true,
    );
    expect(allowed).toEqual([]);
    expect(
      blockers(preflight(), { ...settings, vaultFile: '~/.vault-pass' }, false).join(),
    ).toMatch(/cannot be read/);
    expect(checkText(p, settings, false)).toMatch(/In the way:\n- /);
    expect(checkText(preflight(), settings, false)).toMatch(/Nothing in the way/);
    // AFD-474: the impact, as the launch dialog and the server say it.
    expect(
      checkText(
        preflight({
          impact: [
            'It reports what would change, where a step supports it',
            'These steps change devices even in a check: Save',
          ],
        }),
        settings,
        false,
      ),
    ).toContain(
      'What it may change: It reports what would change, where a step supports it. These steps change devices even in a check: Save.',
    );
  });

  // AFD-416: a check run skips scripts, so a step reading one's printed output fails there.
  it('names the steps that read what a script prints, and warns in flow_run_check', () => {
    const source = readFileSync(
      join(__dirname, '../../../fixtures/engine/script-steps.flow.yaml'),
      'utf8',
    );
    const scripted = parse(completeIds(source, createIdFactory()).text) as FlowDocument;
    const reads = scriptOutputReads(modelOf(scripted));
    // The register (py-ctl.result) is there whether the script ran or not.
    expect(reads).toEqual([
      'check reads py-ctl.greeting',
      'check reads py-ctl.piped',
      'check reads sh-ctl.words',
      'check reads sh-ctl.same',
      'check reads py-tgt.greeting',
      'check reads sh-tgt.mode',
      'check reads sh-tgt.words',
    ]);
    const text = checkText(preflight({ scriptReads: reads.slice(0, 1) }), settings, false);
    expect(text).toContain(
      'Warning: a check run skips scripts, so these steps fail reading their outputs: check reads py-ctl.greeting.',
    );
    // AFD-418: not "nothing" right under the warning.
    expect(text).toContain('Nothing else in the way (mind the warning above): flow_run_launch');
    expect(text).not.toMatch(/Nothing in the way/);
    expect(scriptOutputReads(model)).toEqual([]);
    // AFD-418: a script with check_mode false runs in a check run: its outputs are set there.
    const inCheck = structuredClone(scripted);
    for (const n of inCheck.nodes)
      if (n.key === 'py-ctl' && n.impl) n.impl.keywords = { check_mode: false };
    expect(scriptOutputReads(modelOf(inCheck))).toEqual(reads.slice(2));
  });

  it('turns point keys into ids; a start node cannot pause', () => {
    expect(pointSpecs(model, ['probe', { node: 'work', condition: 'x' }])).toEqual({
      points: [PROBE, { node: WORK, condition: 'x' }],
    });
    expect(pointSpecs(model, ['start'])).toMatchObject({
      error: expect.stringMatching(/start node/),
    });
    expect(pointSpecs(model, ['nope'])).toMatchObject({ error: expect.stringMatching(/No node/) });
  });
});

describe('AFD-398: answers', () => {
  const paused: RunView = {
    id: 'R1',
    mode: 'check',
    state: 'running',
    startedAt: '2026-11-29T10:00:00Z',
    environment: 'local',
    summary: {
      nodes: { [PROBE]: { ok_hosts: ['fw-01'], failed_hosts: ['sw-edge-01'] } },
      outcome: {},
      failures: [],
      unreachable: [],
      hosts: ['fw-01', 'sw-edge-01'],
      stoppedEarly: false,
      problems: { [PROBE]: { 'sw-edge-01': { task: 'Ping', status: 'failed', msg: 'timed out' } } },
    },
    step: {
      pauses: 1,
      every: false,
      points: [],
      debug: true,
      paused: {
        id: 'k-1',
        node: PROBE,
        play: '[probe] Probe',
        hosts: ['fw-01', 'sw-edge-01'],
        since: 1000,
        timeout: 600,
        kind: 'failure',
        failed: [{ host: 'sw-edge-01', task: 'Ping', msg: 'timed out' }],
        attempt: 1,
      },
    },
  };

  it('a failure pause in the debugger’s words, by key, never with an id', () => {
    const text = statusText(
      paused,
      { run: 'R1', path: 'f.flow.yaml', model, debug: true },
      1_100_000,
    );
    expect(text).toContain('Paused after Probe: 1 of 2 hosts failed (attempt 1) [probe]');
    expect(text).toContain('- sw-edge-01: Ping: timed out');
    expect(text).toContain('Retry: Retry runs Probe again on sw-edge-01.');
    // AFD-559
    expect(text).toContain('It runs the step as it was when the run started');
    expect(text).toContain('- probe: ok_hosts 1 (fw-01); failed_hosts 1 (sw-edge-01)');
    expect(text).toMatch(/flow_run_step with retry/);
    expect(text).not.toMatch(ULID);
    const refused = statusText(
      {
        ...paused,
        step: {
          ...(paused.step as NonNullable<RunView['step']>),
          paused: {
            ...(paused.step?.paused as StepPause),
            retryRefused: 'A rolling subflow runs as one play.',
          },
        },
      },
      { run: 'R1', path: 'f', model, debug: true },
    );
    expect(refused).toContain('Retry is not offered here: A rolling subflow runs as one play.');
  });

  // AFD-416: the steps in the order the run reached them, not the file's.
  it('lists the steps in run order', () => {
    const summary = paused.summary as NonNullable<RunView['summary']>;
    const view: RunView = {
      ...paused,
      state: 'done',
      step: undefined,
      summary: {
        ...summary,
        nodes: { [WORK]: { ok_hosts: ['fw-01'] }, [PROBE]: { ok_hosts: ['fw-01'] } },
      },
    };
    const text = statusText(view, { run: 'R1', path: 'f', model, debug: false });
    expect(text.indexOf('- work: ok_hosts 1')).toBeGreaterThan(0);
    expect(text.indexOf('- work: ok_hosts 1')).toBeLessThan(text.indexOf('- probe: ok_hosts 1'));
    // AFD-499: a machine only delegated to is no host of the run, and is named all the same.
    const others = {
      ...view,
      summary: { ...view.summary, others: { 'backup.example.com': [WORK] } },
    };
    expect(statusText(others as RunView, { run: 'R1', path: 'f', model, debug: false })).toContain(
      'no hosts of the run (in no count):\n- backup.example.com: work',
    );
  });

  // AFD-418: a stop at a failure pause takes the failed host off the fail port it was on while
  // paused; the step stays listed with it. A step a stop ended in is listed too.
  it('a stopped run keeps the failed step and names the step it stopped in', () => {
    const summary = paused.summary as NonNullable<RunView['summary']>;
    const stopped: RunView = {
      ...paused,
      state: 'error',
      errorCode: 'cancelled',
      step: undefined,
      stoppedAt: WORK,
      summary: {
        ...summary,
        nodes: {},
        failures: [{ host: 'sw-edge-01', node: PROBE, task: 'Ping', msg: 'timed out' }],
      },
    };
    const text = statusText(stopped, { run: 'R1', path: 'f', model, debug: true });
    expect(text).toContain(
      ['Steps (hosts by port):', '- probe: failed 1 (sw-edge-01)', '- work: stopped here'].join(
        '\n',
      ),
    );
  });

  it('AFD-402: a failure not rescued is said once; stopping is not paused', () => {
    const summary = paused.summary as NonNullable<RunView['summary']>;
    const ended: RunView = {
      ...paused,
      state: 'error',
      summary: {
        ...summary,
        failures: [{ host: 'sw-edge-01', node: PROBE, task: 'Ping', msg: 'timed out' }],
        stoppedEarly: true,
      },
    };
    const text = statusText(ended, { run: 'R1', path: 'f', model, debug: true });
    expect(text).toContain('- sw-edge-01 at probe: failed: Ping: timed out');
    expect(text).not.toContain('not rescued');
    const stopping = statusText(paused, {
      run: 'R1',
      path: 'f',
      model,
      debug: true,
      paused: paused.step?.paused as StepPause,
      stopping: true,
    });
    expect(stopping).toMatch(/^Run R1: stopping/);
    expect(stopping).not.toContain('Paused');
    expect(stopping).toContain('Next: flow_run_status again: the run is stopping.');
  });

  it('AFD-402: flow_run_check says the part of the flow before the run', () => {
    const text = checkText(
      preflight({
        partialLine: 'Ran "Work" alone; 1 step before it did not run',
        partialPlan: 'Runs "Work" alone; 1 step before it does not run',
      }),
      settings,
      false,
    );
    expect(text).toContain('Part of the flow: Runs "Work" alone; 1 step before it does not run');
    expect(text).not.toContain('Ran "Work"');
    expect(pointSpecs(model, ['nosuchnodeatall'])).toMatchObject({
      error: expect.stringMatching(/No node "nosuchnodeatall"\. Nodes on the top level: /),
    });
  });

  it('inspect answers say masked values with why, never their size or value', () => {
    const r = inspectText({
      v: 1,
      n: 2,
      pause: 'k-1',
      host: 'fw-01',
      children: [
        { name: 'api_token', type: 'masked', masked: 'vault', size: 12 },
        { name: 'site', type: 'str', value: 'example.com' },
        { name: 'nested', type: 'dict', value: { __afd__: 'masked', masked: 'no_log' } as never },
      ],
    });
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('masked: vault');
    expect(r.text).toContain('masked: no_log');
    expect(r.text).not.toMatch(/"size"/);
    expect(inspectText({ gone: true })).toMatchObject({ isError: true });
    expect(inspectText({ error: 'lookup is not allowed', refused: true }).text).toMatch(
      /^Refused: /,
    );
  });

  it('VS Code asks before a launch and a step, naming what runs; reads ask nothing', () => {
    const launch = runConfirmation(
      'flow_run_launch',
      { path: 'flows/a.flow.yaml', debug: true, points: ['probe'] },
      { path: 'flows/a.flow.yaml', environment: 'afd-ee:2.19 (docker)', hosts: 3 },
    );
    expect(launch?.title).toBe('Run in Check Mode?');
    expect(launch?.message).toContain('**flows/a.flow.yaml** in **check mode**');
    expect(launch?.message).toContain('debug session');
    expect(launch?.message).toContain('before probe');
    expect(launch?.message).toContain('Environment: afd-ee:2.19 (docker). Hosts: 3.');
    expect(
      runConfirmation('flow_run_step', { command: 'retry', run: 'R1' }, undefined)?.message,
    ).toMatch(/not undone/);
    expect(runConfirmation('flow_run_status', {}, undefined)).toBeUndefined();
    expect(runConfirmation('flow_run_inspect', { op: 'scopes' }, undefined)).toBeUndefined();
  });
});
