// Engine contract tests (AFD-4 acceptance 3 and 4): generated code runs for real in each Ansible
// image against a fictional inventory, with simulated outcomes, and every host must take exactly the
// ports the flow designs. Opt-in (Docker): `just test-engine`. One container per image runs all
// scenarios; the afd_events callback reports routing groups, mapped back to nodes via the routes.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../src/core/engine/optionA';
import type { GenerateResult } from '../../src/core/engine/types';
import { planCommand } from '../../src/core/flow/commands';
import { completeIds } from '../../src/core/flow/completeIds';
import { createIdFactory } from '../../src/core/flow/ids';
import { buildModel } from '../../src/core/flow/model';
import { scriptFields, withFieldArgument } from '../../src/core/flow/scriptFields';
import type { FlowDocument, FlowNode } from '../../src/core/flow/types';
import { recordedSummaries, summarizeRun } from '../../src/core/run/events';
import { launchVars } from '../../src/core/run/launchVars';
import { BACKSLASHES, TEXTS } from '../shared/backslashCases';
import { CONDITIONS, VALUES } from '../shared/conditionCases';

const IMAGES = (
  process.env.AFD_ENGINE_IMAGES ?? 'ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21'
).split(',');
const REPO = resolve(__dirname, '../..');
const CONTENT = join(REPO, 'test/fixtures/engine/content');
const CALLBACKS = join(REPO, 'probe/callback_plugins');

interface Scenario {
  name: string;
  flow: string;
  check?: boolean;
  syntaxOnly?: boolean;
  vars: Record<string, unknown>;
  /** Per host: every `key.port` it was routed through, and the outcome task that failed it. */
  expect?: Record<string, { ports: string[]; outcome?: string }>;
  rc?: number;
  /** Extra assertion on the parsed run. */
  also?: (run: Run) => void;
  /** Repository root as seen from generated/ (playbook bindings). */
  root?: string;
  /**
   * AWX workflow segments to run in order (AFD-11): each one gets the set_stats data of the one
   * before it as extra vars, as AWX passes artifacts down a workflow.
   */
  chain?: string[];
  /** AFD-7: the flow as this edit leaves it (an extraction into a subflow). */
  transform?: (text: string) => string;
  /** AFD-341: environment variables of the run, and shell lines before it (in its folder). */
  env?: Record<string, string>;
  pre?: string[];
  /** AFD-341: more ansible-playbook arguments (an extra vars file, the vault password file). */
  flags?: string;
}

interface Run {
  rc: number;
  events: Record<string, unknown>[];
  ports: Map<string, Set<string>>;
  outcome: Map<string, string>;
}

const flowPath = (f: string) => join(REPO, f);
const nodeId = (flow: string, key: string) =>
  [...buildModel(parse(readFileSync(flowPath(flow), 'utf8')) as FlowDocument).nodes.values()].find(
    (n) => n.node.key === key,
  )?.node.id;

const EDGE = 'examples/edge-baseline.flow.yaml';
const OS = 'examples/os-upgrade.flow.yaml';
const PORTS = 'test/fixtures/engine/routing-ports.flow.yaml';
const LEVELS = 'test/fixtures/engine/routing-levels.flow.yaml';
const DATA = 'test/fixtures/engine/data-passing.flow.yaml';
const TARGET = 'test/fixtures/engine/inventory-target.flow.yaml';
const SEG = 'test/fixtures/engine/approval-segments.flow.yaml';
const ACROSS = 'test/fixtures/engine/data-across.flow.yaml';
const SAME_FACT = 'test/fixtures/engine/same-fact.flow.yaml';
/** AFD-177/179/181/186: repository root, failure facts, a named exit. */
const REPO_ROOT = 'test/fixtures/engine/repo-root-failures.flow.yaml';
/** AFD-275: script steps on the controller and the targets. */
const SCRIPTS = 'test/fixtures/engine/script-steps.flow.yaml';
/** AFD-469: a run_once script or module step that fails, failing every host. */
const RUN_ONCE = 'test/fixtures/engine/run-once-failure.flow.yaml';
/** AFD-416: a script skipped by creates, text that is not JSON, a skipped script's output read. */
const SCRIPT_EDGES = 'test/fixtures/engine/script-edges.flow.yaml';
/** What a failed result of `task` on `host` said. */
const failedMsg = (run: Run, host: string, task: string) =>
  run.events
    .filter((e) => e.event === 'result' && e.host === host && e.status === 'failed')
    .filter((e) => String(e.task) === task)
    .map((e) => JSON.stringify(e))
    .join(' ');
const SCRIPT_PORTS = [
  'py-ctl.ok_hosts',
  'sh-ctl.ok_hosts',
  'py-tgt.ok_hosts',
  'sh-tgt.ok_hosts',
  'check.ok_hosts',
];
/** AFD-112: retries, delay and timeout given at run time through flow inputs. */
const RUN_TIME = 'test/fixtures/engine/run-time-timing.flow.yaml';
/** The line count Count the tries printed for a host: how many tries the poll made. */
const tries = (run: Run, host: string) =>
  run.events
    // The step's own task; its routing tasks print nothing.
    .filter((e) => e.event === 'result' && e.host === host && e.task === '[count] Count the tries')
    .map((e) => Number(String((e.out as { stdout?: string } | undefined)?.stdout).split(' ')[0]));
/** The tasks the run says may still be going on a host. */
const left = (run: Run) => run.events.filter((e) => e.going).map((e) => e.task);
/** AFD-66: notes on nodes become comments in the code. */
/** AFD-281: the Hello sample. */
const HELLO = 'samples/hello.flow.yaml';
const ANNOTATED = 'test/fixtures/flows/annotated.flow.yaml';
/** Every YAML line break, in a note that tries to end its comment and become code. */
const BREAKS = [0x0d, 0x0a, 0x85, 0x2028, 0x2029].map((c) => String.fromCharCode(c));
/** AFD-560: each condition as a step's `when:` and as a decision, one after the other. */
const conditionsFlow = (conditions: string[], values: unknown) => () => {
  const id = createIdFactory();
  const node = (key: string, type: string, more: Record<string, unknown>) => ({
    id: id(),
    key,
    type,
    title: key,
    status: 'implemented',
    ...more,
  });
  const module = (ref: string, params: unknown, keywords?: unknown) => ({
    impl: { kind: 'module', ref: `ansible.builtin.${ref}`, params, keywords },
  });
  const nodes = [
    node('start', 'start', {}),
    node('values', 'task', module('set_fact', values)),
    ...conditions.flatMap((condition, i) => [
      node(
        `when-${i}`,
        'task',
        module('debug', { msg: 'holds' }, { when: condition, ignore_errors: true }),
      ),
      node(`ask-${i}`, 'decision', { condition }),
    ]),
    node('done', 'end', { outcome: 'success' }),
  ];
  const edges = nodes.slice(1).flatMap((n, i) => {
    const from = nodes[i] as (typeof nodes)[number];
    const ports = from.type === 'decision' ? ['true', 'false'] : ['ok_hosts'];
    return ports.map((port) => ({
      id: id(),
      from: { node: from.id, port },
      to: { node: n.id, port: 'in' },
    }));
  });
  const inputs = { devices: { type: 'host_list', required: true, targets: true } };
  const flow = { id: id(), key: 'conditions', name: 'Conditions', version: 1, inputs };
  return JSON.stringify({ schema_version: 2, flow, nodes, edges });
};
/** One step that looks at three peers in a loop; the second is down. */
const loopFlow = () => {
  const flow = JSON.parse(conditionsFlow(['true'], {})()) as FlowDocument;
  const step = flow.nodes.find((n) => n.key === 'values') as FlowNode;
  step.impl = {
    kind: 'module',
    ref: 'ansible.builtin.assert',
    params: { that: ["item != 'fw-02'"], fail_msg: 'peer {{ item }} is down' },
    keywords: { loop: ['fw-01', 'fw-02', 'fw-03'] },
  };
  return JSON.stringify(flow);
};
const injected = (text: string) => {
  const precheck = (parse(text) as FlowDocument).nodes.find((n) => n.key === 'precheck')?.id;
  return planCommand(
    text,
    {
      kind: 'addAnnotation',
      annotation: {
        text: BREAKS.map((b, i) => `line ${i}${b}- hosts: all${b}  tasks: []`).join(''),
        on: precheck,
        x: 0,
        y: 200,
      },
    },
    { newId: createIdFactory() },
  ).text;
};
/** The ports every host takes in ACROSS up to the approval (AFD-21); exits count as the subflow's. */
const ACROSS_PORTS = [
  'precheck.ok_hosts',
  'backup.ok_hosts',
  'check-file.ok_hosts',
  'poll.ok_hosts',
  'restore.ok_hosts',
];
const byKey = (text: string) => completeIds(text, createIdFactory()).text;
/** How often a node's TODO task ran for a host, across every segment of a chain. */
const todoRuns = (run: Run, key: string, host: string) =>
  run.events.filter(
    (e) =>
      e.event === 'result' &&
      e.host === host &&
      e.node === nodeId(SEG, key) &&
      e.task === `[${key}] TODO`,
  ).length;
/** AFD-502: typed text through every place a value reaches. */
const TYPED = 'test/fixtures/engine/typed-data.flow.yaml';
const LOOKUP = "{{ lookup('ansible.builtin.env', 'HOME') }}";
/** AFD-503, 492: a script with ordinary argparse options, called as its fields are written. */
const OPTIONS = 'test/fixtures/engine/script-options.flow.yaml';
const OPTIONS_ARGS = () =>
  scriptFields(
    readFileSync(join(CONTENT, 'scripts/options.py'), 'utf8'),
    'scripts/options.py',
  ).reduce<string | undefined>(withFieldArgument, undefined) as string;
const optionsRun = (
  name: string,
  given: Record<string, unknown>,
  want: Record<string, unknown>,
  more: Partial<Scenario> = {},
): Scenario => ({
  name: `script options: ${name}`,
  flow: OPTIONS,
  transform: (text) => byKey(text.replace('args: ARGS', `args: ${JSON.stringify(OPTIONS_ARGS())}`)),
  vars: {
    devices: ['h01'],
    target: 't',
    ...given,
    want: {
      target: 't',
      files: [],
      text: 'd',
      count: 3,
      note: null,
      short: null,
      color: true,
      fast: null,
      strict: true,
      tag: null,
      ports: ['a', 'b'],
      dry_run: false,
      ...want,
    },
  },
  root: '../../content',
  rc: 0,
  expect: { h01: { ports: ['run.ok_hosts', 'check.ok_hosts'] } },
  ...more,
});
/** Over ssh, through a stand-in that gives a terminal when asked for one, as sshd does. */
const OVER_SSH: Partial<Scenario> = {
  env: {
    ANSIBLE_SSH_EXECUTABLE: '/work/content/scripts/ssh.sh',
    ANSIBLE_SSH_TRANSFER_METHOD: 'piped',
  },
  flags: '-e ansible_connection=ssh',
};
const LAB = ['h01', 'h02', 'h03', 'h04', 'h05', 'h06', 'h07'];
/** AFD-460: an end that stops the run for every host. */
const STOP_ALL = 'test/fixtures/engine/stop-all.flow.yaml';
/** The hosts a task of this name ran for (a skipped task did not run). */
const stepRan = (run: Run, task: string) =>
  run.events
    .filter((e) => e.event === 'result' && e.task === task && e.status !== 'skipped')
    .map((e) => String(e.host))
    .sort();
const stoppedAt = (run: Run) =>
  summarizeRun(run.events.map((e) => JSON.stringify(e)).join(String.fromCharCode(10)), {})
    .stoppedAll?.node;
/** AFD-341: recorded input values. */
const RECORD = 'test/fixtures/engine/record-inputs.flow.yaml';
const RECORD_VARS = {
  devices: ['h01', 'h02'],
  greeting: 'hello',
  api_token: 'tok-123',
  blob: 'x'.repeat(5000),
};
/** Vaulted extra vars, made in the container: motd at the top, nested.inner inside a dict. */
const RECORD_VAULT = [
  'echo vault-pw > vault-pass',
  "ansible-vault encrypt_string --vault-password-file vault-pass 'vaulted-motd' --name motd > vault.yml 2>/dev/null",
  "echo 'nested:' >> vault.yml",
  "ansible-vault encrypt_string --vault-password-file vault-pass 'vaulted-inner' --name inner 2>/dev/null | sed 's/^/  /' >> vault.yml",
];
const RECORD_PASS = Object.fromEntries(
  ['h01', 'h02'].map((h) => [h, { ports: ['show.ok_hosts', 'quiet.ok_hosts'] }]),
);
type Recorded = Record<string, { value?: unknown; missing?: string; cut?: number }>;
/** The inputs events of a step, per host. */
const recordedAt = (run: Run, key: string): Record<string, Recorded> =>
  Object.fromEntries(
    run.events
      .filter((e) => e.event === 'inputs' && e.node === nodeId(RECORD, key))
      .map((e) => [String(e.host), e.inputs as Recorded]),
  );
const EDGE_HOSTS = ['sw-edge-01', 'sw-edge-02', 'sw-edge-03', 'sw-edge-04'];

const targetHappy = [
  'precheck.ok_hosts',
  'drain.ok_hosts',
  'announce.ok_hosts',
  'quiesce.ok_hosts',
  'maint.ok_hosts',
  'consume.ok_hosts',
];

/** Extract these nodes into a subflow with the real command (AFD-7). */
const extracted = (keys: string[], title: string) => (text: string) => {
  const doc = parse(text) as FlowDocument;
  const nodes = keys.map(
    (k) => [...buildModel(doc).nodes.values()].find((n) => n.node.key === k)?.node.id as string,
  );
  return planCommand(text, { kind: 'extractSubflow', nodes, title }, { newId: createIdFactory() })
    .text;
};

/** AFD-52: the flow in format 2, with become (and whom) on a subflow for its steps. */
const privileged = (subflow: string, user: string) => (text: string) => {
  const ctx = { newId: createIdFactory() };
  const v2 = planCommand(text, { kind: 'upgradeFormat' }, ctx).text;
  const id = [...buildModel(parse(v2) as FlowDocument).nodes.values()].find(
    (n) => n.node.key === subflow,
  )?.node.id as string;
  return planCommand(
    v2,
    { kind: 'updateNode', id, patch: { settings: { become: true, become_user: user } } },
    ctx,
  ).text;
};

/** AFD-55: the subflow rolls, `batch` hosts at a time through every step inside. */
const rolled = (subflow: string, batch: number | string) => (text: string) => {
  const ctx = { newId: createIdFactory() };
  const id = [...buildModel(parse(text) as FlowDocument).nodes.values()].find(
    (n) => n.node.key === subflow,
  )?.node.id as string;
  return planCommand(text, { kind: 'updateNode', id, patch: { settings: { rolling: batch } } }, ctx)
    .text;
};

const OS_CHECK_VARS = {
  devices: EDGE_HOSTS,
  ansible_net_version: '15.2',
  target_version: '17.3',
  target_image: 'edge-17.3.bin',
  afd_simulate: { 'pre-checks': { failed: ['sw-edge-04'] } },
};
const OS_CHECK_EXPECT = {
  ...Object.fromEntries(
    ['sw-edge-01', 'sw-edge-02', 'sw-edge-03'].map((h) => [
      h,
      {
        ports: [
          'pre-checks.ok_hosts',
          'upgrade-needed.true',
          'change-approval.approved',
          'backup-config.ok_hosts',
          'drain-traffic.ok_hosts',
          'stage-image.ok_hosts',
          'verify-checksum.ok_hosts',
          'upgrade-os.failed_hosts',
          'rollback.ok_hosts',
        ],
        outcome: '[failed] Failed',
      },
    ]),
  ),
  'sw-edge-04': { ports: ['pre-checks.failed_hosts'], outcome: '[excluded] Excluded' },
};

const portsHappy = [
  'probe.unchanged',
  'work.ok_hosts',
  'work.always',
  'decide.true',
  'fan.branch_1',
  'fan.branch_2',
];
const portsExpect: Scenario['expect'] = {
  h01: { ports: [...portsHappy, 'br1.ok_hosts', 'br2.ok_hosts', 'join.ok_hosts'] },
  h02: {
    ports: ['probe.unchanged', 'work.ok_hosts', 'work.always', 'decide.false', 'approve.approved'],
  },
  h03: {
    ports: [
      ...portsHappy,
      'br1.failed_hosts',
      'notify.ok_hosts',
      'br2.ok_hosts',
      'join.failed_hosts',
    ],
    outcome: '[stopped] Stopped',
  },
  h04: {
    ports: ['probe.unchanged', 'work.ok_hosts', 'work.always', 'decide.false', 'approve.rejected'],
    outcome: '[stopped] Stopped',
  },
  h05: {
    ports: ['probe.unchanged', 'work.failed_hosts', 'work.always', 'rollback.ok_hosts'],
    outcome: '[failed] Failed',
  },
  h06: {
    ports: ['probe.unchanged', 'work.timeout', 'work.always'],
    outcome: '[work] timeout is open',
  },
  h07: { ports: ['probe.unreachable', 'notify.ok_hosts'], outcome: '[stopped] Stopped' },
};
const portsVars = {
  devices: LAB,
  afd_simulate: {
    work: { timeout: ['h06'], failed: ['h05'] },
    decide: { false: ['h02', 'h04'] },
    approve: { rejected: ['h04'] },
    br1: { failed: ['h03'] },
  },
};

const SCENARIOS: Scenario[] = [
  {
    name: 'edge-baseline skeleton (check)',
    flow: EDGE,
    check: true,
    vars: {
      devices: EDGE_HOSTS,
      afd_simulate: { precheck: { failed: ['sw-edge-04'] }, validate: { failed: ['sw-edge-02'] } },
      afd_stub_fail: { [nodeId(EDGE, 'push-baseline') as string]: ['sw-edge-03'] },
    },
    rc: 2,
    expect: {
      'sw-edge-01': {
        ports: [
          'precheck.ok_hosts',
          'backup-config.ok_hosts',
          'push-baseline.ok_hosts',
          'validate.ok_hosts',
        ],
      },
      'sw-edge-02': {
        ports: [
          'precheck.ok_hosts',
          'backup-config.ok_hosts',
          'push-baseline.ok_hosts',
          'validate.failed_hosts',
        ],
        outcome: '[validate] failed_hosts is open',
      },
      'sw-edge-03': {
        ports: [
          'precheck.ok_hosts',
          'backup-config.ok_hosts',
          'push-baseline.failed_hosts',
          'rollback.ok_hosts',
        ],
        outcome: '[failed] Failed',
      },
      'sw-edge-04': {
        ports: ['precheck.failed_hosts'],
        outcome: '[precheck] failed_hosts is open',
      },
    },
  },
  {
    name: 'os-upgrade skeleton (check): module failure inside a subflow bubbles to rollback',
    flow: OS,
    check: true,
    vars: OS_CHECK_VARS,
    rc: 2,
    expect: OS_CHECK_EXPECT,
  },
  // AFD-7: extracting nodes into a subflow routes every host the same way.
  {
    name: 'extracted inside a subflow: the same hosts take the same ports',
    flow: OS,
    transform: extracted(['set-boot-variable', 'reload'], 'Switch image'),
    check: true,
    vars: OS_CHECK_VARS,
    rc: 2,
    expect: OS_CHECK_EXPECT,
  },
  {
    name: 'ports, parallel, join, approval, handlers',
    flow: PORTS,
    vars: portsVars,
    rc: 2,
    expect: portsExpect,
  },
  {
    name: 'same in check mode',
    flow: PORTS,
    check: true,
    vars: portsVars,
    rc: 2,
    expect: portsExpect,
  },
  {
    name: 'subflow bubbling and max_fail_percentage below the limit',
    flow: LEVELS,
    vars: {
      devices: LAB,
      afd_simulate: { 'stage/prepare': { failed: ['h02'] }, gate: { failed: ['h03', 'h04'] } },
    },
    rc: 2,
    expect: {
      ...Object.fromEntries(
        ['h01', 'h05', 'h06'].map((h) => [
          h,
          { ports: ['prepare.ok_hosts', 'stage.ok_hosts', 'gate.ok_hosts'] },
        ]),
      ),
      h02: { ports: ['stage.failed_hosts', 'handle.ok_hosts'], outcome: '[failed] Failed' },
      h03: {
        ports: ['prepare.ok_hosts', 'stage.ok_hosts', 'gate.failed_hosts'],
        outcome: '[gate] failed_hosts is open',
      },
      h04: {
        ports: ['prepare.ok_hosts', 'stage.ok_hosts', 'gate.failed_hosts'],
        outcome: '[gate] failed_hosts is open',
      },
      h07: {
        ports: ['prepare.ok_hosts', 'stage.unreachable', 'handle.ok_hosts'],
        outcome: '[failed] Failed',
      },
    },
  },
  // AFD-55: the same flow with its subflow rolling 2 at a time routes every host the same way, and
  // each batch finishes the subflow before the next one starts it.
  {
    name: 'rolling subflow: same routing, one batch through every step before the next',
    flow: LEVELS,
    transform: rolled('stage', 2),
    vars: {
      devices: LAB,
      afd_simulate: { 'stage/prepare': { failed: ['h02'] }, gate: { failed: ['h03', 'h04'] } },
    },
    rc: 2,
    expect: {
      ...Object.fromEntries(
        ['h01', 'h05', 'h06'].map((h) => [
          h,
          { ports: ['prepare.ok_hosts', 'stage.ok_hosts', 'gate.ok_hosts'] },
        ]),
      ),
      h02: { ports: ['stage.failed_hosts', 'handle.ok_hosts'], outcome: '[failed] Failed' },
      h03: {
        ports: ['prepare.ok_hosts', 'stage.ok_hosts', 'gate.failed_hosts'],
        outcome: '[gate] failed_hosts is open',
      },
      h04: {
        ports: ['prepare.ok_hosts', 'stage.ok_hosts', 'gate.failed_hosts'],
        outcome: '[gate] failed_hosts is open',
      },
      h07: {
        ports: ['prepare.ok_hosts', 'stage.unreachable', 'handle.ok_hosts'],
        outcome: '[failed] Failed',
      },
    },
    also: (run) => {
      const at = (task: string, host: string) =>
        run.events.findIndex((e) => e.host === host && String(e.task).startsWith(task));
      expect(at('[connect]', 'h01')).toBeGreaterThan(-1);
      expect(at('[connect]', 'h01')).toBeLessThan(at('[prepare]', 'h03'));
      expect(at('[connect]', 'h04')).toBeLessThan(at('[prepare]', 'h05'));
      expect(at('[connect]', 'h06')).toBeLessThan(at('[prepare]', 'h07'));
    },
  },
  {
    name: 'max_fail_percentage exceeded stops the whole flow',
    flow: LEVELS,
    vars: {
      devices: LAB,
      afd_simulate: {
        'stage/prepare': { failed: ['h02'] },
        gate: { failed: ['h03', 'h04', 'h05'] },
      },
    },
    rc: 2,
    also: (run) => {
      const stopped = run.events.filter(
        (e) => e.status === 'failed' && String(e.task).includes('max_fail_percentage 40 exceeded'),
      );
      expect(stopped.map((e) => e.host).sort()).toEqual(['h01', 'h03', 'h04', 'h05', 'h06']);
      expect(run.events.some((e) => e.event === 'play' && String(e.name).endsWith('Outcome'))).toBe(
        false,
      );
      expect(run.ports.get('h02')).toEqual(new Set(['stage.failed_hosts', 'handle.ok_hosts']));
    },
  },
  {
    // M5: real run (command does not run in check mode). produce → stub → playbook → assert.
    name: 'data passing: module output, stub output, flow input and a playbook binding',
    flow: DATA,
    root: '../../content',
    vars: { devices: ['h01', 'h02'], greeting: 'hello' },
    rc: 0,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        { ports: ['produce.ok_hosts', 'stub.ok_hosts', 'report.ok_hosts', 'consume.ok_hosts'] },
      ]),
    ),
  },
  {
    // AFD-309: the flow's outputs, per host, in the run's stats (set_stats afd_outputs).
    name: 'flow outputs: each host gives the values the run records',
    flow: DATA,
    transform: (text) =>
      text.replace(
        '    greeting:\n      type: string\n      required: true\nnodes:',
        '    greeting:\n      type: string\n      required: true\n  outputs:\n    line:\n      type: string\n      from: produce.line\n    marker:\n      type: string\n      from: stub.marker\n    missing:\n      type: string\n      from: produce.line.nothing_here\nnodes:',
      ),
    root: '../../content',
    vars: { devices: ['h01', 'h02'], greeting: 'hello' },
    rc: 0,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        { ports: ['produce.ok_hosts', 'stub.ok_hosts', 'report.ok_hosts', 'consume.ok_hosts'] },
      ]),
    ),
    also: (run) => {
      const stats = run.events.find((e) => e.event === 'stats') as
        | { custom?: { afd_outputs?: Record<string, Record<string, unknown>> } }
        | undefined;
      const outputs = stats?.custom?.afd_outputs ?? {};
      expect(Object.keys(outputs).sort()).toEqual(['h01', 'h02']);
      for (const h of ['h01', 'h02']) {
        expect(String(outputs[h]?.line)).toContain('hello');
        expect(outputs[h]).toHaveProperty('marker');
        // A value the host does not have is left out, not given as null.
        expect(outputs[h]).not.toHaveProperty('missing');
      }
    },
  },
  {
    // AFD-439: an end's summary, rendered once with what each host that ended there has.
    name: 'summary of an end: rendered once for the hosts there, in the stats',
    flow: DATA,
    transform: (text) =>
      text.replace(
        '    title: Done\n    outcome: success\n',
        '    title: Done\n    outcome: success\n    summary: "{{ afd_hosts | sort | join(\',\') }} ended. First said {{ said }}.{% for h, v in afd_each | dictsort %} {{ h }}={{ v.said }};{% endfor %}"\n    inputs:\n      said:\n        type: string\n        from: produce.line\n',
      ),
    root: '../../content',
    vars: { devices: ['h01', 'h02'], greeting: 'hello' },
    rc: 0,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        { ports: ['produce.ok_hosts', 'stub.ok_hosts', 'report.ok_hosts', 'consume.ok_hosts'] },
      ]),
    ),
    also: (run) => {
      const stats = run.events.find((e) => e.event === 'stats') as { custom?: unknown } | undefined;
      const said = recordedSummaries(stats?.custom)[nodeId(DATA, 'done') ?? ''] ?? '';
      expect(said).toMatch(/^h01,h02 ended\. First said hello/);
      expect(said).toMatch(/ h01=hello[^;]*; h02=hello[^;]*;$/);
    },
  },
  {
    // AFD-439: a summary that cannot be rendered is left out; no host fails for it.
    name: 'summary that cannot be rendered: the run goes on without it',
    flow: DATA,
    transform: (text) =>
      text.replace(
        '    title: Done\n    outcome: success\n',
        '    title: Done\n    outcome: success\n    summary: "{{ afd_no_such_thing.field }} and {{ afd_hosts | no_such_filter }}"\n',
      ),
    root: '../../content',
    vars: { devices: ['h01', 'h02'], greeting: 'hello' },
    rc: 0,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        { ports: ['produce.ok_hosts', 'stub.ok_hosts', 'report.ok_hosts', 'consume.ok_hosts'] },
      ]),
    ),
    also: (run) => {
      const stats = run.events.find((e) => e.event === 'stats') as { custom?: unknown } | undefined;
      expect(recordedSummaries(stats?.custom)).toEqual({});
    },
  },
  {
    // AFD-439: an approval's summary is in the stats of the segment before the gate, where a
    // runner that waits for a person reads it; the segment after the gate is not disturbed.
    name: 'summary of an approval: recorded by the segment before the gate',
    flow: SEG,
    transform: (text) =>
      text.replace(
        '    title: Approve the change\n',
        '    title: Approve the change\n    summary: "{{ afd_hosts | length }} hosts will change: {{ afd_hosts | sort | join(\', \') }}"\n',
      ),
    chain: ['start', 'gate-approved'],
    vars: { devices: ['h01', 'h02'] },
    rc: 0,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        { ports: ['check.ok_hosts', 'gate.approved', 'change.ok_hosts'] },
      ]),
    ),
    also: (run) => {
      const said = run.events
        .filter((e) => e.event === 'stats')
        .map(
          (e) => recordedSummaries((e as { custom?: unknown }).custom)[nodeId(SEG, 'gate') ?? ''],
        )
        .filter(Boolean);
      expect(said[0]).toBe('2 hosts will change: h01, h02');
    },
  },
  {
    name: 'extracted with lifted outputs: the data still reaches its readers',
    flow: DATA,
    transform: extracted(['produce', 'stub'], 'Make data'),
    root: '../../content',
    vars: { devices: ['h01', 'h02'], greeting: 'hello' },
    rc: 0,
    // stub's exit is now the subflow's; consume's assert checks every value it reads.
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        {
          ports: ['produce.ok_hosts', 'make-data.ok_hosts', 'report.ok_hosts', 'consume.ok_hosts'],
        },
      ]),
    ),
  },
  // AFD-14: nodes that run on their inventory_target; the arriving hosts leave together.
  {
    name: 'inventory_target: the work runs on the target, arrivals pass with its outputs',
    flow: TARGET,
    vars: { devices: ['h01', 'h02'], lb_group: 'lb' },
    rc: 0,
    expect: Object.fromEntries(['h01', 'h02'].map((h) => [h, { ports: targetHappy }])),
    also: (run) => {
      // Hosts with results in the node's plays; `work` leaves out the arrivals' bookkeeping.
      const ran = (key: string, work = true) =>
        new Set(
          run.events
            .filter(
              (e) =>
                e.event === 'result' &&
                e.node === nodeId(TARGET, key) &&
                !(
                  work &&
                  /route|arriving|matched no host|did not finish|outputs from|failure from/.test(
                    String(e.task),
                  )
                ),
            )
            .map((e) => String(e.host)),
        );
      expect([...ran('drain')].sort()).toEqual(['lb-01', 'lb-02']);
      expect([...ran('announce')].sort()).toEqual(['lb-01', 'lb-02']);
      // Inherited inside the subflow: the task on lb, the decision on the arrivals.
      expect([...ran('quiesce')].sort()).toEqual(['lb-01', 'lb-02']);
      expect([...ran('still-ok', false)].sort()).toEqual(['h01', 'h02']);
    },
  },
  {
    name: 'inventory_target: one of two target hosts failing is within max_fail_percentage 50',
    flow: TARGET,
    vars: {
      devices: ['h01', 'h02'],
      lb_group: 'lb',
      afd_simulate: { drain: { failed: ['lb-02'] } },
    },
    rc: 0,
    expect: Object.fromEntries(['h01', 'h02'].map((h) => [h, { ports: targetHappy }])),
  },
  {
    name: 'inventory_target: the whole target failing fails every arrival; nobody reaches announce',
    flow: TARGET,
    vars: {
      devices: ['h01', 'h02'],
      lb_group: 'lb',
      afd_simulate: { drain: { failed: ['lb-01', 'lb-02'] } },
    },
    rc: 2,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        {
          ports: ['precheck.ok_hosts', 'drain.failed_hosts', 'notify.ok_hosts'],
          outcome: '[failed] Failed',
        },
      ]),
    ),
    also: (run) =>
      expect(
        run.events.some(
          (e) =>
            e.event === 'result' &&
            e.node === nodeId(TARGET, 'announce') &&
            String(e.host).startsWith('lb-'),
        ),
      ).toBe(false),
  },
  {
    name: 'inventory_target: a pattern that matches no host fails every arrival',
    flow: TARGET,
    vars: { devices: ['h01', 'h02'], lb_group: 'no_such_group' },
    rc: 2,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        {
          ports: ['precheck.ok_hosts', 'drain.failed_hosts', 'notify.ok_hosts'],
          outcome: '[failed] Failed',
        },
      ]),
    ),
  },
  {
    name: 'inventory_target inherited: a failure on the subflow target bubbles for every arrival',
    flow: TARGET,
    vars: {
      devices: ['h01', 'h02'],
      lb_group: 'lb',
      afd_simulate: { 'maint/quiesce': { failed: ['lb-01'] } },
    },
    rc: 2,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        {
          ports: [
            'precheck.ok_hosts',
            'drain.ok_hosts',
            'announce.ok_hosts',
            'maint.failed_hosts',
            'notify.ok_hosts',
          ],
          outcome: '[failed] Failed',
        },
      ]),
    ),
  },
  // AFD-11: AWX workflow segments, chained like AWX chains them.
  {
    name: 'segments approved: failures fail in the last segment, hosts notified before stay done',
    flow: SEG,
    chain: ['start', 'gate-approved'],
    vars: {
      devices: ['h01', 'h02', 'h03'],
      afd_simulate: { check: { failed: ['h03'] }, change: { failed: ['h02'] } },
    },
    rc: 2,
    expect: {
      h01: { ports: ['check.ok_hosts', 'gate.approved', 'change.ok_hosts'] },
      h02: {
        ports: ['check.ok_hosts', 'gate.approved', 'change.failed_hosts', 'rollback.ok_hosts'],
        outcome: '[failed] Failed',
      },
      h03: { ports: ['check.failed_hosts', 'notify.ok_hosts'], outcome: '[failed] Failed' },
    },
    also: (run) => {
      expect(todoRuns(run, 'notify', 'h03')).toBe(1);
      expect(todoRuns(run, 'check', 'h01')).toBe(1);
    },
  },
  {
    name: 'segments rejected: notify runs once per host, before and after the gate',
    flow: SEG,
    chain: ['start', 'gate-rejected'],
    vars: { devices: ['h01', 'h02', 'h03'], afd_simulate: { check: { failed: ['h03'] } } },
    rc: 2,
    expect: {
      ...Object.fromEntries(
        ['h01', 'h02'].map((h) => [
          h,
          {
            ports: ['check.ok_hosts', 'gate.rejected', 'notify.ok_hosts'],
            outcome: '[failed] Failed',
          },
        ]),
      ),
      h03: { ports: ['check.failed_hosts', 'notify.ok_hosts'], outcome: '[failed] Failed' },
    },
    also: (run) => {
      for (const h of ['h01', 'h02', 'h03']) expect(todoRuns(run, 'notify', h), h).toBe(1);
      expect(todoRuns(run, 'change', 'h01')).toBe(0);
    },
  },
  // AFD-272: a runner that can tell a timeout from a rejection says so; the hosts take the
  // approval's timeout port in the rejected segment.
  {
    name: 'segments timed out: the waiting hosts take the timeout port',
    flow: SEG,
    chain: ['start', 'gate-rejected'],
    vars: {
      devices: ['h01', 'h02', 'h03'],
      afd_simulate: { check: { failed: ['h03'] } },
      afd_gate_outcome: 'timeout',
    },
    rc: 2,
    expect: {
      ...Object.fromEntries(
        ['h01', 'h02'].map((h) => [
          h,
          {
            ports: ['check.ok_hosts', 'gate.timeout', 'notify.ok_hosts'],
            outcome: '[failed] Failed',
          },
        ]),
      ),
      h03: { ports: ['check.failed_hosts', 'notify.ok_hosts'], outcome: '[failed] Failed' },
    },
  },
  {
    name: 'segments: nobody reaches the gate, start stops and finish fails the right hosts',
    flow: SEG,
    chain: ['start', 'finish'],
    vars: { devices: ['h01', 'h02'], afd_simulate: { check: { failed: ['h01', 'h02'] } } },
    rc: 2,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        { ports: ['check.failed_hosts', 'notify.ok_hosts'], outcome: '[failed] Failed' },
      ]),
    ),
    also: (run) => {
      const failed = (text: string) =>
        run.events.some(
          (e) => e.event === 'result' && e.status === 'failed' && String(e.task).includes(text),
        );
      expect(failed('end the segment when no host waits')).toBe(true);
      expect(failed('only after an approval')).toBe(false);
    },
  },
  // AFD-460: an end that stops the run for every host.
  {
    name: 'an end that stops the run: a failed pre-check stops every host before the upgrade',
    flow: STOP_ALL,
    vars: {
      devices: ['h01', 'h02', 'h03', 'h04'],
      afd_simulate: { precheck: { failed: ['h02'] } },
    },
    rc: 2,
    expect: {
      ...Object.fromEntries(
        ['h01', 'h03', 'h04'].map((h) => [h, { ports: ['precheck.ok_hosts'] }]),
      ),
      h02: { ports: ['precheck.failed_hosts'], outcome: '[halt] Halt the change' },
    },
    also: (run) => {
      expect(stepRan(run, '[upgrade] TODO')).toEqual([]);
      expect(stepRan(run, '[report] TODO')).toEqual([]);
      expect(stoppedAt(run)).toBe(nodeId(STOP_ALL, 'halt'));
    },
  },
  {
    // One host at a time: the first one fails, and the hosts of the batches after it never start.
    name: 'an end that stops the run: a failure in the first batch stops the batches after it',
    flow: STOP_ALL,
    vars: {
      devices: ['h01', 'h02', 'h03'],
      afd_simulate: { 'roll/upgrade': { failed: ['h01'] } },
    },
    rc: 2,
    expect: {
      h01: {
        ports: ['precheck.ok_hosts', 'roll.failed_hosts'],
        outcome: '[halt] Halt the change',
      },
      h02: { ports: ['precheck.ok_hosts'] },
      h03: { ports: ['precheck.ok_hosts'] },
    },
    also: (run) => {
      expect(stepRan(run, '[upgrade] TODO')).toEqual(['h01']);
      expect(stepRan(run, '[verify] TODO')).toEqual([]);
      expect(stoppedAt(run)).toBe(nodeId(STOP_ALL, 'halt'));
    },
  },
  {
    name: 'an end that stops the run: nobody fails, nothing stops',
    flow: STOP_ALL,
    vars: { devices: ['h01', 'h02'] },
    rc: 0,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        {
          ports: ['precheck.ok_hosts', 'upgrade.ok_hosts', 'roll.ok_hosts', 'report.ok_hosts'],
        },
      ]),
    ),
    also: (run) => expect(stoppedAt(run)).toBeUndefined(),
  },
  {
    // The stop comes while hosts wait at the gate: nobody is asked, the last segment only records.
    name: 'an end that stops the run before an approval: the gate is skipped, finish records',
    flow: SEG,
    transform: (text) =>
      text.replace(
        /(key: failed\n(?:.*\n)*?\s+outcome: failed\n)/,
        (m) => `${m}    stops_run: true\n`,
      ),
    chain: ['start', 'finish'],
    vars: { devices: ['h01', 'h02', 'h03'], afd_simulate: { check: { failed: ['h03'] } } },
    rc: 2,
    expect: {
      h01: { ports: ['check.ok_hosts'] },
      h02: { ports: ['check.ok_hosts'] },
      h03: { ports: ['check.failed_hosts', 'notify.ok_hosts'], outcome: '[failed] Failed' },
    },
    also: (run) => {
      const stats = run.events.filter((e) => e.event === 'stats') as {
        custom?: Record<string, unknown>;
      }[];
      expect(String(stats[0]?.custom?.afd_stopped_all).toLowerCase()).toBe('true');
      expect(String(stats[0]?.custom?.afd_gate_empty).toLowerCase()).toBe('true');
      expect(stepRan(run, '[change] TODO')).toEqual([]);
      const failed = (text: string) =>
        run.events.some(
          (e) => e.event === 'result' && e.status === 'failed' && String(e.task).includes(text),
        );
      expect(failed('end the segment when no host waits')).toBe(true);
      expect(failed('only after an approval')).toBe(false);
    },
  },
  // AFD-21: a subflow input read inside, outputs lifted by from and by name, until polling, and
  // the local approval outcome from afd_approvals. Each scenario polls on its own hosts.
  {
    name: 'data across levels: inputs and lifted outputs arrive, until polls, approved by default',
    flow: ACROSS,
    transform: byKey,
    vars: { devices: ['h01', 'h02'] },
    rc: 0,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [h, { ports: [...ACROSS_PORTS, 'approve.approved'] }]),
    ),
  },
  {
    name: 'afd_approvals rejected: the hosts take approve.rejected',
    flow: ACROSS,
    transform: byKey,
    vars: { devices: ['h03', 'h04'], afd_approvals: { approve: 'rejected' } },
    rc: 2,
    expect: Object.fromEntries(
      ['h03', 'h04'].map((h) => [
        h,
        { ports: [...ACROSS_PORTS, 'approve.rejected'], outcome: '[not-approved] Not approved' },
      ]),
    ),
  },
  {
    name: 'afd_approvals naming an outcome the approval lacks stops the hosts loudly',
    flow: ACROSS,
    transform: byKey,
    vars: { devices: ['h05'], afd_approvals: { approve: 'timeout' } },
    rc: 2,
    expect: { h05: { ports: ACROSS_PORTS } },
    also: (run) =>
      expect(
        run.events.some(
          (e) =>
            e.event === 'result' &&
            e.status === 'failed' &&
            e.task === '[approve] afd_approvals outcome',
        ),
      ).toBe(true),
  },
  {
    name: 'format 2: become and become_user on a subflow reach the plays of its steps',
    flow: OS,
    transform: privileged('upgrade-os', 'netops'),
    syntaxOnly: true,
    vars: { devices: LAB },
    rc: 0,
    root: '../../content',
  },
  // AFD-112 (round 4: Q4): Ansible renders retries, delay and timeout before the task runs, so a
  // flow input drives them; the poll fails on every try, so it makes 1 + retries tries.
  {
    name: 'Timing given at run time: retries 3 from a flow input makes 4 tries',
    flow: RUN_TIME,
    transform: byKey,
    // Flow input defaults reach a run through the launcher or the AWX survey, so all are given.
    vars: {
      devices: ['h01'],
      poll_tries: 3,
      poll_pause: 0,
      poll_limit: 5,
      poll_sleep: 0,
      poll_case: 'tries',
    },
    expect: { h01: { ports: ['poll.failed_hosts', 'count.ok_hosts'] } },
    also: (run) => {
      expect(tries(run, 'h01')).toEqual([4]);
      expect(left(run)).toEqual([]);
    },
  },
  // A try that runs over the timeout given at run time ends the step: no more tries.
  {
    name: 'Timing given at run time: a try over the timeout ends the step after 1 try',
    flow: RUN_TIME,
    transform: byKey,
    vars: {
      devices: ['h01'],
      poll_tries: 3,
      poll_pause: 0,
      poll_limit: 1,
      poll_sleep: 3,
      poll_case: 'timeout',
    },
    expect: { h01: { ports: ['poll.timeout', 'count.ok_hosts'] } },
    also: (run) => {
      expect(tries(run, 'h01')).toEqual([1]);
      // AFD-513: the shell it started is still going on the host.
      expect(left(run)).toEqual(['[poll] Poll until it works']);
    },
  },
  // AFD-53: two steps set the same fact; each reader gets the step's own value (the assert fails
  // when it reads whichever ran last).
  {
    name: 'two steps set the same fact: the reader gets each one, captured per step',
    flow: SAME_FACT,
    transform: byKey,
    vars: { devices: ['h01', 'h02'] },
    rc: 0,
    expect: Object.fromEntries(
      ['h01', 'h02'].map((h) => [
        h,
        { ports: ['running.ok_hosts', 'target.ok_hosts', 'compare.ok_hosts'] },
      ]),
    ),
  },
  {
    // AFD-177/179/181/186: a looped include through afd_repo_root, a failure read in a later
    // play, and hosts leaving a subflow through a named exit.
    name: 'repository root, failure facts and a named exit',
    flow: REPO_ROOT,
    transform: byKey,
    vars: { devices: ['h01', 'h02', 'h03'] },
    root: '../../content',
    rc: 0,
    also: (run) => {
      const ran = (task: string, host: string, status = 'ok') =>
        run.events.some(
          (e) =>
            e.event === 'result' &&
            e.host === host &&
            e.status === status &&
            String(e.task).startsWith(task),
        );
      for (const h of ['h01', 'h02', 'h03']) expect(ran('[check-seen]', h), h).toBe(true);
      expect(ran('[report-failure]', 'h02')).toBe(true);
      expect(ran('[report-failure]', 'h01')).toBe(false);
      expect(ran('[change/apply]', 'h03') || ran('[apply]', 'h03')).toBe(true);
      expect(ran('[change/apply]', 'h01') || ran('[apply]', 'h01')).toBe(false);
      expect(run.outcome.size).toBe(0);
      // AFD-459: the hosts a step's own task was skipped for (its `when` was false) are in the
      // run's summary: they left by ok_hosts without the step doing its work.
      const summary = summarizeRun(
        run.events.map((e) => JSON.stringify(e)).join(String.fromCharCode(10)),
        {},
      );
      const failSome = Object.entries(summary.skipped ?? {}).find(([, hosts]) =>
        hosts.includes('h01'),
      );
      expect(failSome?.[1]).toEqual(['h01', 'h03']);
    },
  },
  // AFD-469: a run_once step that fails sends every host to failed_hosts, not only the host it
  // ran on (the others used to leave the play with no end), with the script's own failure kept.
  {
    name: 'run once that fails: a script fails every host',
    flow: RUN_ONCE,
    transform: byKey,
    vars: { devices: ['h01', 'h02', 'h03'], site: 'lab', script_fails_on: 'h01' },
    root: '../../content',
    rc: 2,
    expect: Object.fromEntries(
      ['h01', 'h02', 'h03'].map((h) => [
        h,
        { ports: ['once-script.failed_hosts'], outcome: '[stopped] Stopped' },
      ]),
    ),
  },
  {
    name: 'run once that fails: a module fails every host; one that passes lets all go on',
    flow: RUN_ONCE,
    transform: byKey,
    vars: { devices: ['h01', 'h02', 'h03'], site: 'lab', module_fails: true },
    root: '../../content',
    rc: 2,
    expect: Object.fromEntries(
      ['h01', 'h02', 'h03'].map((h) => [
        h,
        {
          ports: ['once-script.ok_hosts', 'once-module.failed_hosts'],
          outcome: '[stopped] Stopped',
        },
      ]),
    ),
  },
  // AFD-275: Python and shell scripts from the repository, on the controller and on the targets.
  {
    name: 'script steps: inputs as JSON, outputs from printed JSON, a failing exit code',
    flow: SCRIPTS,
    transform: byKey,
    vars: { devices: ['h01', 'h02'], site: 'lab' },
    root: '../../content',
    rc: 0,
    expect: {
      h01: { ports: SCRIPT_PORTS },
      h02: { ports: ['py-ctl.failed_hosts', 'refused.ok_hosts'] },
    },
    also: (run) => {
      const failed = run.events.find(
        (e) => e.event === 'result' && e.host === 'h02' && e.status === 'failed',
      );
      expect(String(failed?.task)).toBe('[py-ctl] Python on the controller');
    },
  },
  {
    name: 'script steps in check mode: skipped, and every host goes on',
    flow: SCRIPTS,
    transform: byKey,
    check: true,
    vars: { devices: ['h01', 'h02'], site: 'lab' },
    root: '../../content',
    rc: 0,
    expect: { h01: { ports: SCRIPT_PORTS }, h02: { ports: SCRIPT_PORTS } },
    also: (run) => {
      const scripts = run.events.filter(
        (e) => e.event === 'result' && /^\[(py|sh)-(ctl|tgt)\] [PS]/.test(String(e.task)),
      );
      expect(scripts.length).toBe(8);
      for (const e of scripts) expect(e.status, String(e.task)).toBe('skipped');
    },
  },
  // AFD-416: creates that exists skips the script and keeps the host ok, outputs unset, on the
  // controller too; text that is not JSON fails the host saying the script must print JSON.
  {
    name: 'script steps: creates skips, text instead of JSON fails clearly',
    flow: SCRIPT_EDGES,
    transform: byKey,
    vars: { devices: ['h01'], site: 'lab' },
    root: '../../content',
    rc: 0,
    expect: {
      h01: {
        ports: [
          'skip-ctl.ok_hosts',
          'skip-tgt.ok_hosts',
          'unset.ok_hosts',
          'plain.failed_hosts',
          'noted.ok_hosts',
          'twice.failed_hosts',
        ],
      },
    },
    also: (run) => {
      expect(failedMsg(run, 'h01', '[plain] check the script printed JSON')).toMatch(
        /must print one JSON object.*it printed: hello from h01/,
      );
      // AFD-418: two objects, one per line, get the same words, not from_json's "Extra data".
      expect(failedMsg(run, 'h01', '[twice] check the script printed JSON')).toMatch(
        /must print one JSON object; it printed: \{\\"word\\": \\"one/,
      );
    },
  },
  {
    name: "script steps in check mode: a skipped script's output read names it",
    flow: SCRIPT_EDGES,
    transform: byKey,
    check: true,
    vars: { devices: ['h01'], site: 'lab' },
    root: '../../content',
    rc: 0,
    expect: {
      h01: {
        ports: [
          'skip-ctl.ok_hosts',
          'skip-tgt.ok_hosts',
          'unset.ok_hosts',
          'plain.ok_hosts',
          'reader.failed_hosts',
        ],
      },
    },
    also: (run) => {
      expect(failedMsg(run, 'h01', '[reader] Reads a skipped output')).toMatch(
        /skip-ctl\.greeting is unset: the script did not run \(check runs skip scripts\)/,
      );
    },
  },
  // AFD-502 (R1T6-16): a typed lookup was run on the controller, in every step that read it.
  {
    name: 'text typed at launch stays as typed in every place it reaches',
    flow: TYPED,
    transform: byKey,
    vars: {
      devices: ['h01'],
      text: LOOKUP,
      items_in: [LOOKUP, `a ${LOOKUP}`],
      condition: "lookup('ansible.builtin.env', 'HOME') != ''",
      first: "{{ groups['all'] | first }}",
    },
    root: '../../content',
    rc: 0,
    expect: {
      h01: {
        ports: ['fact.ok_hosts', 'each.ok_hosts', 'which.true', 'guarded.failed_hosts'],
      },
    },
    also: (run) => {
      const stats = run.events.find((e) => e.event === 'stats') as { custom?: unknown } | undefined;
      expect(Object.values(recordedSummaries(stats?.custom))).toEqual([`Text ${LOOKUP}`]);
    },
  },
  optionsRun('nothing given but what is needed, no #! line', {}, {}),
  optionsRun(
    'values that begin with a dash, spaces, quotes, templates, several values',
    {
      target: '-t',
      files: ['-x', '1 2'],
      text: '--dry-run',
      count: -5,
      note: `it's "q" $HOME ${LOOKUP}`,
      short: '-s=1',
      color: false,
      fast: true,
      strict: false,
      tag: ['--a', 'b c'],
      ports: ['1', '2 3'],
      dry_run: true,
    },
    {
      target: '-t',
      files: ['-x', '1 2'],
      text: '--dry-run',
      count: -5,
      note: `it's "q" $HOME ${LOOKUP}`,
      short: '-s=1',
      color: false,
      fast: true,
      strict: false,
      tag: ['--a', 'b c'],
      ports: ['1', '2 3'],
      dry_run: true,
    },
  ),
  // AFD-492 (R1T8-10): with a terminal the message was part of the output, and no JSON was read.
  optionsRun('a message on standard error over ssh', { fast: false }, { fast: false }, OVER_SSH),
  // AFD-341: the values each step's inputs had, per host: recorded, redacted, cut, limited, off.
  {
    name: 'record inputs: values per host, secrets as placeholders, long values cut',
    flow: RECORD,
    vars: RECORD_VARS,
    pre: RECORD_VAULT,
    flags: '-e @vault.yml --vault-password-file vault-pass',
    rc: 0,
    expect: RECORD_PASS,
    also: (run) => {
      const show = recordedAt(run, 'show');
      expect(Object.keys(show).sort()).toEqual(['h01', 'h02']);
      const h01 = show.h01 ?? {};
      expect(h01.word).toEqual({ value: 'hello' });
      // The dict keeps its keys; a secret-looking one loses its value.
      expect(h01.creds).toEqual({ value: { user: 'bob', password: '********' } });
      // Fed by a secret-looking flow input: never rendered by the task.
      expect(h01.access).toEqual({ missing: 'secret' });
      expect(h01.missing).toEqual({ missing: 'undefined' });
      expect(h01.blob?.cut).toBe(5002);
      expect(String(h01.blob?.value)).toHaveLength(1999);
      expect(String(h01.blob?.value)).toContain('…');
      // Vaulted, at the top and inside a dict: the plain text never reaches the events.
      expect(h01.motd).toEqual({ missing: 'secret' });
      expect(h01.nested).toEqual({ missing: 'secret' });
      // A no_log step records no value at all.
      expect(recordedAt(run, 'quiet').h01).toEqual({ word: { missing: 'secret' } });
      const text = JSON.stringify(run.events);
      for (const leak of ['hunter2', 'tok-123', 'vaulted-motd', 'vaulted-inner'])
        expect(text, leak).not.toContain(leak);
      // The record task is no task result: the host's Output has only the step's own.
      expect(
        run.events.some((e) => String(e.task).endsWith('] record inputs') && e.event === 'result'),
      ).toBe(false);
      expect(run.events.find((e) => e.event === 'start')?.record_inputs).toBe(true);
      // The run view reads them the same.
      const s = summarizeRun(
        run.events.map((e) => JSON.stringify(e)).join(String.fromCharCode(10)),
        {},
      );
      expect(s.inputs?.[nodeId(RECORD, 'show') as string]?.h02?.word).toEqual({ value: 'hello' });
    },
  },
  {
    name: "record inputs: past the run's budget, a value is not recorded",
    flow: RECORD,
    vars: RECORD_VARS,
    pre: RECORD_VAULT,
    flags: '-e @vault.yml --vault-password-file vault-pass',
    env: { AFD_RECORD_INPUTS_BUDGET: '40' },
    rc: 0,
    expect: RECORD_PASS,
    also: (run) => {
      const all = Object.values(recordedAt(run, 'show')).flatMap((byName) => Object.values(byName));
      expect(all.filter((r) => r.missing === 'limit').length).toBeGreaterThan(0);
      expect(all.filter((r) => 'value' in r).length).toBeGreaterThan(0);
    },
  },
  {
    name: 'record inputs off: no input values in the events at all',
    flow: RECORD,
    vars: RECORD_VARS,
    pre: RECORD_VAULT,
    flags: '-e @vault.yml --vault-password-file vault-pass',
    env: { AFD_RECORD_INPUTS: '0' },
    rc: 0,
    expect: RECORD_PASS,
    also: (run) => {
      expect(run.events.filter((e) => e.event === 'inputs')).toEqual([]);
      expect(run.events.find((e) => e.event === 'start')?.record_inputs).toBe(false);
      expect(JSON.stringify(run.events)).not.toContain('afd_inputs');
    },
  },
  {
    name: 'a decision answers as the same text does as a when: (AFD-560)',
    flow: HELLO,
    transform: conditionsFlow(
      CONDITIONS.map(([c]) => c),
      VALUES,
    ),
    vars: { devices: ['h01'] },
    rc: 0,
    also: (run) => {
      const got = CONDITIONS.map(([condition], i) => {
        const step = run.events.find(
          (e) => e.event === 'result' && e.task === `[when-${i}] when-${i}`,
        );
        const ports = run.ports.get('h01');
        const asked = ['true', 'false'].filter((p) => ports?.has(`ask-${i}.${p}`)).join();
        return [condition, `when ${step?.status === 'ok'}`, `decision ${asked}`];
      });
      expect(got).toEqual(
        CONDITIONS.map(([c, holds]) => [c, `when ${holds}`, `decision ${holds}`]),
      );
    },
  },
  {
    name: 'a decision keeps the backslashes nobody means as an escape (AFD-560)',
    flow: HELLO,
    transform: conditionsFlow(
      BACKSLASHES.map(([c]) => c),
      TEXTS,
    ),
    vars: { devices: ['h01'] },
    rc: 0,
    also: (run) => {
      const got = BACKSLASHES.map(([condition], i) => {
        const step = run.events.find(
          (e) => e.event === 'result' && e.task === `[when-${i}] when-${i}`,
        );
        const ports = run.ports.get('h01');
        const asked = ['true', 'false'].filter((p) => ports?.has(`ask-${i}.${p}`)).join();
        return [condition, step?.status === 'ok', asked];
      });
      expect(got).toEqual(BACKSLASHES.map(([c, , when, now]) => [c, when === true, `${now}`]));
    },
  },
  {
    name: 'a step in a loop says which item failed and why (AFD-559)',
    flow: HELLO,
    transform: loopFlow,
    vars: { devices: ['h01'] },
    rc: 2,
    also: (run) => {
      const step = run.events.find((e) => e.event === 'result' && e.status === 'failed');
      expect(step?.msg).toBe('fw-02: peer fw-02 is down (1 of 3 items failed)');
    },
  },
  ...[EDGE, OS, PORTS, LEVELS, DATA, TARGET].map((flow) => ({
    name: `syntax check ${basename(flow)}`,
    flow,
    syntaxOnly: true,
    vars: { devices: LAB, greeting: 'hello', lb_group: 'lb' },
    rc: 0,
    root: '../../content',
  })),
  // AFD-66: notes as comments, one of them trying every line break to become code.
  {
    name: 'syntax check annotated.flow.yaml: notes stay comments',
    flow: ANNOTATED,
    transform: injected,
    syntaxOnly: true,
    vars: { devices: LAB },
    rc: 0,
    root: '../../content',
  },
  // AFD-281: Ansible's implicit localhost (not in the inventory) as the target is a host of the run.
  {
    name: "hello on Ansible's implicit localhost: the summary lists it on every step",
    flow: HELLO,
    check: true,
    vars: { devices: ['localhost'] },
    rc: 0,
    expect: {
      localhost: { ports: ['ping.ok_hosts', 'facts.ok_hosts', 'say-hello.ok_hosts'] },
    },
    also: (run) => {
      const doc = parse(readFileSync(flowPath(HELLO), 'utf8')) as FlowDocument;
      const { routes } = optionA.generate(doc, { source: 'hello.flow.yaml' });
      const text = run.events.map((e) => JSON.stringify(e)).join('\n');
      const summary = summarizeRun(text, routes);
      expect(summary.hosts).toEqual(['localhost']);
      expect(summary.outcome).toEqual({});
    },
  },
];

/** The scenario's flow document, after its transform. */
function scenarioDoc(s: Scenario): FlowDocument {
  let text = transformed.get(s);
  if (text === undefined) {
    const original = readFileSync(flowPath(s.flow), 'utf8');
    // Once per scenario: a transform mints new IDs, and the run is read with the same ones.
    text = s.transform ? s.transform(original) : original;
    transformed.set(s, text);
  }
  return parse(text) as FlowDocument;
}
const transformed = new Map<Scenario, string>();

function generate(s: Scenario): GenerateResult {
  const result = optionA.generate(scenarioDoc(s), {
    source: basename(s.flow),
    simulate: !s.syntaxOnly,
    root: s.root,
  });
  expect(result.ok, JSON.stringify(result.findings)).toBe(true);
  return result;
}

/** Merges the set_stats data of a segment's run into the next segment's extra vars (AFD-11). */
const CARRY = `import json, sys
def marked(v):
    if isinstance(v, str):
        return v if v.lower() in ("true", "false") else {"__ansible_unsafe": v}
    if isinstance(v, list):
        return [marked(x) for x in v]
    return {k: marked(x) for k, x in v.items()} if isinstance(v, dict) else v
events, given, out = sys.argv[1:4]
data = json.load(open(given))
for line in open(events):
    e = json.loads(line)
    if e.get("event") == "stats" and e.get("custom"):
        data.update(marked(e["custom"]))
json.dump(data, open(out, "w"))
`;

function stage(dir: string): GenerateResult[] {
  cpSync(CONTENT, join(dir, 'content'), { recursive: true });
  writeFileSync(join(dir, 'carry.py'), CARRY);
  const lines = ['#!/bin/sh', 'export ANSIBLE_ROLES_PATH=/work/content/roles'];
  const results = SCENARIOS.map((s, i) => {
    const result = generate(s);
    const sdir = join(dir, `s${i}`);
    mkdirSync(join(sdir, 'generated'), { recursive: true });
    for (const f of result.files) writeFileSync(join(sdir, 'generated', f.name), f.text);
    // AFD-502: as a run hands them over: data, not templates.
    const vars = JSON.stringify(launchVars(scenarioDoc(s), s.vars));
    writeFileSync(join(sdir, 'vars.json'), vars);
    if (s.chain) {
      writeFileSync(join(sdir, 'vars-0.json'), vars);
      s.chain.forEach((name, k) => {
        const file = result.segments?.find((g) => g.name === name)?.file;
        if (!file) throw new Error(`${s.name}: no segment ${name}`);
        lines.push(
          `cd /work/s${i} && AFD_EVENTS=/work/s${i}/events-${k}.jsonl ansible-playbook -i /work/content/inventory.ini -e @vars-${k}.json generated/${file} > out-${k}.txt 2>&1; echo $? > rc`,
        );
        if (k < (s.chain?.length ?? 0) - 1)
          lines.push(
            `python3 -I /work/carry.py /work/s${i}/events-${k}.jsonl /work/s${i}/vars-${k}.json /work/s${i}/vars-${k + 1}.json`,
          );
      });
      lines.push(`cd /work/s${i} && cat events-*.jsonl > events.jsonl; cat out-*.txt > out.txt`);
      return result;
    }
    const root = result.files[0]?.name;
    const flags = [
      s.check ? '--check' : '',
      s.syntaxOnly ? '--syntax-check' : '',
      s.flags ?? '',
    ].join(' ');
    const env = Object.entries(s.env ?? {})
      .map(([k, v]) => `${k}=${v} `)
      .join('');
    for (const pre of s.pre ?? []) lines.push(`cd /work/s${i} && ${pre}`);
    lines.push(
      `cd /work/s${i} && ${env}AFD_EVENTS=/work/s${i}/events.jsonl ansible-playbook -i /work/content/inventory.ini -e @vars.json ${flags} generated/${root} > out.txt 2>&1; echo $? > rc`,
    );
    return result;
  });
  writeFileSync(join(dir, 'run-all.sh'), `${lines.join('\n')}\n`);
  return results;
}

function readRun(dir: string, result: GenerateResult, s: Scenario): Run {
  const rc = Number(readFileSync(join(dir, 'rc'), 'utf8').trim());
  let raw = '';
  try {
    raw = readFileSync(join(dir, 'events.jsonl'), 'utf8');
  } catch {}
  const events = raw
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const keys = new Map(
    [...buildModel(scenarioDoc(s)).nodes.values()].map((n) => [n.node.id, n.node.key]),
  );
  const ports = new Map<string, Set<string>>();
  const outcome = new Map<string, string>();
  let play = '';
  for (const e of events) {
    if (e.event === 'play') play = String(e.name);
    if (e.event !== 'result') continue;
    const host = String(e.host);
    const route = typeof e.group === 'string' ? result.routes[e.group] : undefined;
    if (route && e.status === 'ok') {
      const set = ports.get(host) ?? new Set<string>();
      set.add(`${keys.get(route.node)}.${route.port}`);
      ports.set(host, set);
    }
    if (play.endsWith('] Outcome') && e.status === 'failed') outcome.set(host, String(e.task));
  }
  return { rc, events, ports, outcome };
}

describe.each(IMAGES)('engine on %s', (image) => {
  let dir = '';
  let results: GenerateResult[] = [];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'afd-engine-'));
    results = stage(dir);
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '-v',
        `${dir}:/work`,
        '-v',
        `${CALLBACKS}:/afd/callbacks:ro`,
        '-e',
        'ANSIBLE_CALLBACK_PLUGINS=/afd/callbacks',
        '-e',
        'ANSIBLE_CALLBACKS_ENABLED=afd_events',
        '-e',
        'ANSIBLE_COLLECTIONS_PATH=/work/content/collections:/usr/share/ansible/collections',
        '-e',
        'ANSIBLE_HOST_PATTERN_MISMATCH=ignore',
        '-e',
        'ANSIBLE_HOST_KEY_CHECKING=False',
        '-e',
        'ANSIBLE_LOCALHOST_WARNING=False',
        '-e',
        'ANSIBLE_DEPRECATION_WARNINGS=False',
        image,
        'sh',
        '/work/run-all.sh',
      ],
      { stdio: 'pipe', timeout: 600_000 },
    );
  }, 660_000);

  afterAll(() => {
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  SCENARIOS.forEach((s, i) => {
    it(s.name, () => {
      const run = readRun(join(dir, `s${i}`), results[i] as GenerateResult, s);
      const out = () => readFileSync(join(dir, `s${i}`, 'out.txt'), 'utf8').slice(-3000);
      if (s.rc !== undefined) expect(run.rc, out()).toBe(s.rc);
      for (const [host, want] of Object.entries(s.expect ?? {})) {
        expect([...(run.ports.get(host) ?? [])].sort(), `${host} ports`).toEqual(
          [...want.ports].sort(),
        );
        expect(run.outcome.get(host), `${host} outcome`).toBe(want.outcome);
      }
      try {
        s.also?.(run);
      } catch (e) {
        // A callback that fails leaves an event out and only warns.
        const warned = readFileSync(join(dir, `s${i}`, 'out.txt'), 'utf8').match(
          /^.*(WARNING|Traceback|Callback).*$/gm,
        );
        console.error(`${image}, ${s.name}:`, warned?.slice(-20) ?? 'no warning');
        throw e;
      }
      // AFD-81: task results carry their output (a TODO step's debug msg); routing tasks do not.
      const taskResults = run.events.filter((e) => e.event === 'result');
      for (const e of taskResults.filter((x) => x.group || x.added))
        expect(e.out, String(e.task)).toBeUndefined();
      const todo = taskResults.find((e) => String(e.task).endsWith('] TODO') && e.status === 'ok');
      if (todo) expect((todo.out as { msg?: string } | undefined)?.msg, 'TODO msg').toMatch(/TODO/);
    });
  });
});
