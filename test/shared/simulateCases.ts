// The cases the scenario simulator is held to Ansible on (AFD-114): the engine fixtures and
// examples, the transforms the engine tests make (extracted, rolled, privileged), and seeded random
// flows with random scenarios. test/engine/simulate.test.ts runs them in Ansible; the unit tier
// checks they generate and that the simulator models nearly all of them.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { planCommand } from '../../src/core/flow/commands';
import { completeIds } from '../../src/core/flow/completeIds';
import { createIdFactory } from '../../src/core/flow/ids';
import { buildModel } from '../../src/core/flow/model';
import type { FlowDocument } from '../../src/core/flow/types';
import type { RunSummary } from '../../src/core/run/events';
import { type Scenario, targetsInput } from '../../src/core/scenario/scenarios';
import { fuzzFlow, fuzzScenario } from './flowFuzz';

const REPO = resolve(__dirname, '../..');

export type Run = Omit<Scenario, 'expect' | 'name'>;
export interface Case {
  name: string;
  doc: FlowDocument;
  s: Run;
}

const read = (file: string) => readFileSync(join(REPO, file), 'utf8');
/** Fixtures written by key get their IDs first, as the engine tests give them (byKey). */
const load = (file: string, transform?: (text: string) => string) => {
  const text = completeIds(read(file), createIdFactory()).text;
  return parse(transform ? transform(text) : text) as FlowDocument;
};
const idOf = (text: string, key: string) =>
  [...buildModel(parse(text) as FlowDocument).nodes.values()].find((n) => n.node.key === key)?.node
    .id as string;
const extracted = (keys: string[], title: string) => (text: string) =>
  planCommand(
    text,
    { kind: 'extractSubflow', nodes: keys.map((k) => idOf(text, k)), title },
    { newId: createIdFactory() },
  ).text;
const rolled = (subflow: string, batch: number) => (text: string) =>
  planCommand(
    text,
    { kind: 'updateNode', id: idOf(text, subflow), patch: { settings: { rolling: batch } } },
    { newId: createIdFactory() },
  ).text;
const privileged = (subflow: string, user: string) => (text: string) => {
  const ctx = { newId: createIdFactory() };
  const v2 = planCommand(text, { kind: 'upgradeFormat' }, ctx).text;
  return planCommand(
    v2,
    {
      kind: 'updateNode',
      id: idOf(v2, subflow),
      patch: { settings: { become: true, become_user: user } },
    },
    ctx,
  ).text;
};

/** A copy of the flow whose steps of these keys are modules that run once for all hosts. */
function withRunOnce(doc: FlowDocument, ...keys: string[]): FlowDocument {
  const copy = structuredClone(doc);
  for (const { node } of buildModel(copy).nodes.values())
    if (keys.includes(node.key))
      node.impl = { kind: 'module', ref: 'ansible.builtin.ping', keywords: { run_once: true } };
  return copy;
}

/** A copy whose steps of these keys (or every nth step) run a playbook (AFD-560). */
function withPlaybook(doc: FlowDocument, ...keys: (string | number)[]): FlowDocument {
  const copy = structuredClone(doc);
  let i = 0;
  for (const { node } of buildModel(copy).nodes.values())
    if (
      node.type === 'task' &&
      (keys.includes(node.key) || (typeof keys[0] === 'number' && i++ % keys[0] === 0))
    )
      node.impl = { kind: 'playbook', ref: 'playbooks/site.yml' };
  return copy;
}

/** A copy whose steps and subflows with a target of their own pass over an empty one (AFD-562). */
function withEmptyTargets(doc: FlowDocument): FlowDocument {
  const copy = structuredClone(doc);
  for (const { node } of buildModel(copy).nodes.values())
    if (node.settings?.inventory_target) node.settings.target_optional = true;
  return copy;
}

function withSettings(doc: FlowDocument, key: string, settings: object): FlowDocument {
  const copy = structuredClone(doc);
  for (const { node } of buildModel(copy).nodes.values())
    if (node.key === key) node.settings = { ...node.settings, ...settings };
  return copy;
}

/** A copy whose subflows of steps have hosts of their own that go their own way (AFD-562). */
function withOwnWays(
  doc: FlowDocument,
  target_mode: 'play' | 'job',
  inventory_target = 'own',
): FlowDocument {
  const copy = structuredClone(doc);
  for (const { node } of buildModel(copy).nodes.values())
    if (node.subflow?.nodes?.length && node.settings?.rolling === undefined)
      node.settings = {
        ...node.settings,
        inventory_target,
        target_mode,
        ...(target_mode === 'play' ? { target_optional: true } : {}),
      };
  return copy;
}

/** A random scenario on any flow: its targets input gets the hosts, other inputs a value. */
function randomRun(doc: FlowDocument, seed: number, groups?: Record<string, string[]>): Run {
  const s = fuzzScenario(doc, seed);
  const hosts = s.inputs?.devices as string[];
  const inputs: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(doc.flow.inputs ?? {}))
    inputs[name] =
      f?.type === 'host_list' ? hosts : f?.type === 'boolean' ? false : (f?.default ?? 'x');
  inputs[targetsInput(doc) ?? 'devices'] = hosts;
  return { ...s, inputs, ...(groups ? { groups } : {}) };
}

const LEVELS = 'test/fixtures/engine/routing-levels.flow.yaml';
const PORTS = 'test/fixtures/engine/routing-ports.flow.yaml';
const TARGET = 'test/fixtures/engine/inventory-target.flow.yaml';
const ONCE = 'test/fixtures/engine/run-once-failure.flow.yaml';
const OS = 'examples/os-upgrade.flow.yaml';
const FIVE = ['h01', 'h02', 'h03', 'h04', 'h05'];
const LB = { lb: ['lb-01', 'lb-02'] };
const OS_GROUPS = { edge_switches: ['sw-edge-01', 'sw-edge-02'], core_spines: ['sp-01'] };

/** Every case; `fuzz` seeded random flows at the end. */
export function simulateCases(fuzz = 60): Case[] {
  const out: Case[] = [];
  const add = (name: string, doc: FlowDocument, s: Run) => out.push({ name, doc, s });
  const levels = load(LEVELS);
  add('levels: every host goes through', levels, { inputs: { devices: ['h01', 'h02'] } });
  add('levels: hosts as text', levels, { inputs: { devices: 'h01,h02' } });
  add('levels: a stage failure is handled, a gate failure stops', levels, {
    inputs: { devices: FIVE },
    force: { 'stage/prepare': { failed: ['h02'] }, gate: { failed: ['h03'] } },
  });
  add('levels: within max_fail_percentage', levels, {
    inputs: { devices: FIVE },
    force: { gate: { failed: ['h01', 'h02'] } },
  });
  add('levels: over max_fail_percentage stops the flow', levels, {
    inputs: { devices: FIVE },
    force: { gate: { failed: ['h01', 'h02', 'h03'] } },
  });
  // AFD-562: with serial: the batches behind too many failures, of all hosts or of one batch.
  for (const max_fail_per_batch of [false, true])
    for (const serial of [2, '40%', 1]) {
      const at = `serial ${serial}${max_fail_per_batch ? ', per batch' : ''}`;
      const settings = { serial, max_fail_percentage: 49, max_fail_per_batch };
      for (const failed of [['h02'], ['h01', 'h02'], ['h05'], ['h02', 'h03', 'h04']])
        add(
          `levels: ${at}, a limit that stops, ${failed.join(' ')}`,
          withSettings(levels, 'gate', settings),
          {
            inputs: { devices: FIVE },
            force: { gate: { failed } },
          },
        );
      for (const [port, failed] of [
        ['failed', ['h02']],
        ['failed', ['h05']],
        ['unreachable', ['h01', 'h03', 'h05']],
      ] as const)
        add(
          `ports: ${at}, a limit that is handled, ${port} ${failed.join(' ')}`,
          withSettings(load(PORTS), 'probe', settings),
          {
            inputs: { devices: FIVE },
            force: { probe: { [port]: [...failed], unchanged: ['h04'] } },
          },
        );
    }
  add(
    'levels: serial 2, per batch, hosts named in another order',
    withSettings(levels, 'gate', { serial: 2, max_fail_percentage: 49, max_fail_per_batch: true }),
    {
      inputs: { devices: ['h05', 'h03', 'h01', 'h04', 'h02'] },
      force: { gate: { failed: ['h03'] } },
    },
  );
  add('levels: rolled stage', load(LEVELS, rolled('stage', 2)), {
    inputs: { devices: FIVE },
    force: { 'stage/prepare': { failed: ['h02'] }, 'stage/connect': { failed: ['h04'] } },
  });
  const ports = load(PORTS);
  const eight = ['h01', 'h02', 'h03', 'h04', 'h05', 'h06', 'h07', 'h08'];
  add('ports: every port in the order the code tests them', ports, {
    inputs: { devices: eight },
    force: {
      probe: {
        unreachable: ['h01', 'h08'],
        unchanged: ['h02', 'h03', 'h04', 'h05', 'h06', 'h08'],
        failed: ['h07'],
      },
      work: { timeout: ['h02'], failed: ['h02', 'h03'] },
      decide: { false: ['h05'] },
      br2: { failed: ['h06'] },
    },
  });
  const toApproval = {
    probe: { unchanged: ['h01', 'h02'] },
    decide: { false: ['h01', 'h02'] },
  };
  for (const pick of ['rejected', 'timeout', 'maybe'])
    add(`ports: approval ${pick}`, ports, {
      inputs: { devices: ['h01', 'h02'] },
      force: toApproval,
      approvals: { approve: pick as 'approved' },
    });
  add('ports: one host rejected', ports, {
    inputs: { devices: ['h01', 'h02'] },
    force: { ...toApproval, approve: { rejected: ['h02'] } as Record<string, string[]> },
  });
  // AFD-504: a step that runs once has one result, so what one host is given all of them have.
  const once = load(ONCE);
  for (const [name, force] of Object.entries<Run['force']>({
    'a failure on the second host': { 'once-script': { failed: ['h02'] } },
    'the second of two steps fails': { 'once-module': { failed: ['h01'] } },
    'a host that is not there': { 'once-module': { failed: ['h09'] } },
  }))
    add(`run once: ${name}`, once, { inputs: { devices: ['h01', 'h02', 'h03'] }, force });
  const portsOnce = withRunOnce(ports, 'probe', 'work');
  for (const port of ['unreachable', 'unchanged', 'failed'])
    add(`run once: ${port} for one is for all`, portsOnce, {
      inputs: { devices: eight },
      force: { probe: { [port]: ['h03'] }, work: { timeout: ['h02'], failed: ['h05'] } },
    });
  // AFD-560: a host that fails inside a playbook is out of the run, whatever its ports are wired to.
  add('playbook: failed hosts stop, the rest go on', withPlaybook(ports, 'work', 'br2'), {
    inputs: { devices: eight },
    force: {
      probe: { unchanged: ['h05', 'h06'] },
      work: { timeout: ['h02'], failed: ['h03'], unchanged: ['h04'] },
      br2: { failed: ['h06'] },
    },
  });
  add('playbook: every host fails, the run ends', withPlaybook(levels, 'gate'), {
    inputs: { devices: ['h01', 'h02'] },
    force: { gate: { failed: ['h01', 'h02'] } },
  });
  add('playbook: inside a subflow, nothing bubbles', withPlaybook(levels, 'prepare', 'gate'), {
    inputs: { devices: FIVE },
    force: { 'stage/prepare': { failed: ['h02'] }, gate: { failed: ['h03'] } },
  });
  const target = load(TARGET);
  const lb = (force?: Run['force'], lb_group = 'lb'): Run => ({
    inputs: { devices: ['h01', 'h02'], lb_group },
    groups: LB,
    ...(force ? { force } : {}),
  });
  add('target: arrivals pass', target, lb());
  const optional = withEmptyTargets(target);
  add('target: may be empty, and is not', optional, lb({ drain: { failed: ['lb-01'] } }));
  add('target: the steps whose empty target may be are passed over', optional, {
    inputs: { devices: ['h01', 'h02'], lb_group: 'nowhere' },
  });
  add(
    'target: may be empty, and its hosts fail',
    optional,
    lb({ announce: { failed: ['lb-01'] } }),
  );
  add('target: one of two within the limit', target, lb({ drain: { failed: ['lb-02'] } }));
  add(
    'target: a step that runs once fails on both, over the limit',
    withRunOnce(target, 'drain'),
    lb({ drain: { failed: ['lb-02'] } }),
  );
  add('target: the whole target fails', target, lb({ drain: { failed: ['lb-01', 'lb-02'] } }));
  const book = withPlaybook(target, 'drain', 'quiesce');
  add('target: a playbook fails on one', book, lb({ drain: { failed: ['lb-02'] } }));
  add('target: a playbook fails on all', book, lb({ drain: { failed: ['lb-01', 'lb-02'] } }));
  add('target: a playbook in a subflow', book, lb({ 'maint/quiesce': { failed: ['lb-01'] } }));
  add('target: no host matched', target, lb(undefined, 'no_such_group'));
  add('target: inherited, bubbles', target, lb({ 'maint/quiesce': { failed: ['lb-01'] } }));
  for (const mode of ['play', 'job'] as const) {
    const own = withOwnWays(target, mode, 'lb:h01');
    add(`own ways, ${mode}: all pass`, own, lb());
    for (const failed of [['lb-01'], ['h01'], ['lb-01', 'lb-02', 'h01']])
      add(
        `own ways, ${mode}: ${failed.join(', ')} failed`,
        own,
        lb({ 'maint/quiesce': { failed } }),
      );
    add(`own ways, ${mode}: no host`, withOwnWays(target, mode, 'nowhere'), lb());
  }
  const files: [string, string, ((t: string) => string)?, Record<string, string[]>?][] = [
    ['edge-baseline', 'examples/edge-baseline.flow.yaml'],
    ['os-upgrade', OS, undefined, OS_GROUPS],
    [
      'os-upgrade extracted',
      OS,
      extracted(['set-boot-variable', 'reload'], 'Switch image'),
      OS_GROUPS,
    ],
    ['os-upgrade privileged', OS, privileged('upgrade-os', 'netops'), OS_GROUPS],
    ['data-passing', 'test/fixtures/engine/data-passing.flow.yaml'],
    ['data-across', 'test/fixtures/engine/data-across.flow.yaml'],
    ['same-fact', 'test/fixtures/engine/same-fact.flow.yaml'],
    ['approval-segments', 'test/fixtures/engine/approval-segments.flow.yaml'],
    ['run-time-timing', 'test/fixtures/engine/run-time-timing.flow.yaml'],
    ['ports', PORTS],
    ['target', TARGET, undefined, LB],
  ];
  for (const [name, file, transform, groups] of files)
    for (const seed of [1, 2, 3]) {
      const doc = load(file, transform);
      const s = randomRun(doc, seed, groups);
      if (name === 'target') (s.inputs as Record<string, unknown>).lb_group = 'lb';
      add(`${name} #${seed}`, doc, s);
    }
  for (let seed = 1; seed <= fuzz; seed++) {
    const doc = fuzzFlow(seed);
    add(`fuzz ${seed}`, doc, fuzzScenario(doc, seed));
    if (seed % 3 === 0)
      add(
        `fuzz ${seed} with playbooks`,
        withPlaybook(doc, 1 + (seed % 2)),
        fuzzScenario(doc, seed),
      );
    // Half of the hosts that arrive and others, in groups of their own.
    const s = fuzzScenario(doc, seed);
    const devices = (s.inputs?.devices ?? []) as string[];
    const own = [...devices.filter((_, i) => i % 2 === 0), 'own-01', 'own-02'];
    for (const [i, mode] of (['play', 'job'] as const).entries())
      if (seed % 4 === i)
        add(`fuzz ${seed} with own ways, ${mode}`, withOwnWays(doc, mode), {
          ...s,
          groups: { own },
        });
  }
  return out;
}

/** What both summaries say, in one order: timings and run order are Ansible's own. */
export function normal(s: RunSummary | undefined) {
  if (!s) return undefined;
  return {
    nodes: s.nodes,
    outcome: s.outcome,
    failures: s.failures.map((f) => `${f.host} | ${f.node} | ${f.task} | ${f.msg}`).sort(),
    unreachable: s.unreachable,
    hosts: s.hosts,
    stoppedEarly: s.stoppedEarly,
    problems: s.problems ?? {},
  };
}
