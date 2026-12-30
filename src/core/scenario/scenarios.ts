// Scenario tests (AFD-58): `<flow key>.scenarios.yaml` next to a flow says, per scenario, the run
// inputs, the outcomes to force on chosen hosts and steps, and where each host must end. A scenario
// runs the flow's SCENARIO build (every step as its stub, no binding runs) on local-connection
// hosts, and the run's routing events say where each host really ended. Pure: the host or the CLI
// writes the files and runs ansible-playbook.
import { parse } from 'yaml';
import { engineFor } from '../engine/engines';
import type { GenerateResult } from '../engine/types';
import { checksum, sha256 } from '../engine/util';
import { flowFileKey } from '../flow/ids';
import { runsPlaybook } from '../flow/joins';
import { modelOf } from '../flow/model';
import { portsFor } from '../flow/ports';
import { canonical } from '../flow/semantic';
import type { FlowDocument, FlowNode, Ulid } from '../flow/types';
import type { RunSummary } from '../run/events';
import { arrivals } from '../run/view';

/** Ports a scenario can send a host down at a step, by what `afd_simulate` understands. */
export const FORCEABLE = ['failed', 'unreachable', 'timeout', 'unchanged', 'false'] as const;
export type Forced = (typeof FORCEABLE)[number];

/** The port a forced outcome sends a host down. */
const PORT_OF: Record<Forced, string> = {
  failed: 'failed_hosts',
  unreachable: 'unreachable',
  timeout: 'timeout',
  unchanged: 'unchanged',
  false: 'false',
};

export interface Scenario {
  name: string;
  /** Run inputs; the flow's targets input lists the hosts. */
  inputs?: Record<string, unknown>;
  /** Inventory groups for patterns the flow uses besides the targets (inventory_target). */
  groups?: Record<string, string[]>;
  /** Per step (key, or path `sub/step` inside subflows): the hosts sent down each port. */
  force?: Record<string, Partial<Record<Forced, string[]>>>;
  /** Per approval key: the outcome a local run takes (default approved). */
  approvals?: Record<string, 'approved' | 'rejected' | 'timeout'>;
  /** Per host: the end node it must reach (key or path), or `<step>.<port>` it must stop at. */
  expect: Record<string, string>;
}

export interface ScenarioFile {
  flow?: string;
  scenarios: Scenario[];
}

export interface ScenarioProblem {
  /** Index of the scenario, or -1 for the file. */
  scenario: number;
  /** YAML path inside the file, for the editor. */
  path: (string | number)[];
  message: string;
  /** A warning does not stop a run (AFD-114); an error does. */
  severity?: 'warning';
}

/** `<key>.scenarios.yaml`; a key that is not a slug throws (AFD-133). */
export const scenariosFileName = (flowKey: string) => `${flowFileKey(flowKey)}.scenarios.yaml`;

export function parseScenarios(text: string): { file?: ScenarioFile; error?: string } {
  let data: unknown;
  try {
    data = parse(text);
  } catch (e) {
    return { error: (e as Error).message };
  }
  const file = data as ScenarioFile | null;
  if (!file || typeof file !== 'object' || !Array.isArray(file.scenarios))
    return { error: 'A scenarios file has a `scenarios:` list' };
  return { file };
}

/** Node key paths (`sub/step` inside subflows) of a flow, by path. */
export function byPath(doc: FlowDocument): Map<string, FlowNode> {
  const model = modelOf(doc);
  const out = new Map<string, FlowNode>();
  const path = (id: Ulid): string => {
    const entry = model.nodes.get(id);
    if (!entry) return '';
    const up = model.nodes.get(entry.level);
    return up ? `${path(up.node.id)}/${entry.node.key}` : entry.node.key;
  };
  for (const { node } of model.nodes.values()) out.set(path(node.id), node);
  return out;
}

/**
 * The flow input that lists the hosts a run targets: `targets: true`, else the first host_list,
 * as the generated start play reads it (AFD-114: a host_list before the targets input was taken).
 */
export function targetsInput(doc: FlowDocument): string | undefined {
  const lists = Object.entries(doc.flow.inputs ?? {}).filter(([, f]) => f?.type === 'host_list');
  return (lists.find(([, f]) => f.targets) ?? lists[0])?.[0];
}

const isMap = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * A name an INI inventory line holds as one host or group (AFD-159): no space, `=`, `:` or `[`
 * that would start variables, a port, a range or a section, and no line break that would start a
 * line of its own (`x\nevil ansible_connection=ssh`).
 */
export const INVENTORY_NAME = /^\w[\w.-]*$/;

/** Run variables a scenario's inputs cannot set: every Ansible magic variable (AFD-159). */
const CONNECTION_VAR = /^ansible_/;

/** Hosts listed under a scenario's groups, the lists only. */
const groupHosts = (s: Scenario): string[] =>
  Object.values(isMap(s.groups) ? s.groups : {})
    .filter(Array.isArray)
    .flat()
    .map(String);

/** The hosts a scenario runs on: the targets input's list. */
export function scenarioHosts(doc: FlowDocument, s: Scenario): string[] {
  const input = targetsInput(doc);
  const value = input && isMap(s?.inputs) ? s.inputs[input] : undefined;
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  return [...new Set(list.map((h) => String(h).trim()).filter(Boolean))];
}

const FILE_FIELDS = ['flow', 'scenarios'];
const FIELDS = ['name', 'inputs', 'groups', 'force', 'approvals', 'expect'] as const;

/** What is wrong with a scenarios file for this flow: names, ports, hosts and ends that do not exist. */
export function checkScenarios(doc: FlowDocument, file: ScenarioFile): ScenarioProblem[] {
  const out: ScenarioProblem[] = [];
  const nodes = byPath(doc);
  const input = targetsInput(doc);
  if (file.flow && file.flow !== doc.flow.key)
    out.push({
      scenario: -1,
      path: ['flow'],
      message: `This file is for flow ${file.flow}; the flow next to it is ${doc.flow.key}`,
    });
  // A field nothing reads (`forces:`) would be a scenario that tests something else than it says.
  const unread = (
    map: object,
    known: readonly string[],
    scenario: number,
    at: (string | number)[],
  ) => {
    for (const k of Object.keys(map))
      if (!known.includes(k))
        out.push({
          scenario,
          path: [...at, k],
          message: `Nothing reads "${k}" here: the fields are ${known.join(', ')}`,
          severity: 'warning',
        });
  };
  unread(file, FILE_FIELDS, -1, []);
  const names = new Set<string>();
  file.scenarios.forEach((s, i) => {
    const at = (...p: (string | number)[]) => ['scenarios', i, ...p];
    const add = (path: (string | number)[], message: string) =>
      out.push({ scenario: i, path, message });
    // AFD-159: an empty or scalar entry (`- ` alone) is no scenario; reading it threw.
    if (!isMap(s)) {
      add(at(), 'A scenario is a map: name, inputs, force, expect');
      return;
    }
    unread(s, FIELDS, i, at());
    if (!s.name) add(at(), 'A scenario needs a name');
    else if (typeof s.name !== 'string') add(at('name'), 'A scenario name is text');
    else if (names.has(s.name)) add(at('name'), `Two scenarios are called "${s.name}"`);
    names.add(s.name);
    for (const k of ['inputs', 'groups', 'force', 'approvals', 'expect'] as const)
      if (s[k] !== undefined && s[k] !== null && !isMap(s[k])) add(at(k), `${k} is a map`);
    // AFD-159: extra vars outrank the inventory, so these would take the run off the local
    // connection (ansible_connection, ansible_host) onto real machines.
    for (const k of Object.keys(isMap(s.inputs) ? s.inputs : {}))
      if (CONNECTION_VAR.test(k))
        add(
          at('inputs', k),
          `${k}: a scenario runs every host on a local connection, so it sets no ansible_* variable`,
        );
    const hosts = scenarioHosts(doc, s);
    if (!input) add(at('inputs'), 'The flow has no targets input (a host_list) to list the hosts');
    else if (hosts.length === 0) add(at('inputs'), `Set inputs.${input} to the hosts to run on`);
    for (const h of hosts)
      if (!INVENTORY_NAME.test(h))
        add(at('inputs', input ?? ''), `"${h}" is not a host name: letters, digits, . _ -`);
    for (const [group, members] of Object.entries(isMap(s.groups) ? s.groups : {})) {
      if (!INVENTORY_NAME.test(group))
        add(at('groups', group), `"${group}" is not a group name: letters, digits, . _ -`);
      if (!Array.isArray(members)) add(at('groups', group), `${group}: give a list of hosts`);
      else
        for (const h of members)
          if (typeof h !== 'string' || !INVENTORY_NAME.test(h))
            add(at('groups', group), `"${h}" is not a host name: letters, digits, . _ -`);
    }
    const known = new Set([...hosts, ...groupHosts(s)]);
    for (const [path, ports] of Object.entries(s.force ?? {})) {
      const node = nodes.get(path);
      if (!node) {
        add(at('force', path), `No step ${path}: use a key, or sub/step inside a subflow`);
        continue;
      }
      if (node.type === 'subflow' && node.subflow?.nodes?.length) {
        add(at('force', path), `${path} is a subflow with steps: force its steps (${path}/<step>)`);
        continue;
      }
      for (const [port, list] of Object.entries(ports ?? {})) {
        // AFD-114: a string or null here is no list; the run would read it as no host.
        if (!Array.isArray(list)) {
          add(at('force', path, port), `${path}.${port}: give a list of hosts, like [host-01]`);
          continue;
        }
        const name = PORT_OF[port as Forced];
        if (!name)
          add(at('force', path, port), `${port} cannot be forced: use ${FORCEABLE.join(', ')}`);
        else if (!portsFor(node).some((p) => p.name === name))
          add(
            at('force', path, port),
            node.type === 'decision' || port === 'false'
              ? `${path}: force false on a decision, failed on a step`
              : `${path} has no ${name} port: enable it, or force failed`,
          );
        for (const h of list ?? [])
          if (!known.has(h)) add(at('force', path, port), `${h} is not a host of this scenario`);
      }
    }
    for (const [key, pick] of Object.entries(s.approvals ?? {})) {
      const gate = nodes.get(key);
      if (gate?.type !== 'approval')
        add(at('approvals', key), `No approval ${key} on the top level`);
      else {
        // AFD-114: the run stops at an outcome the approval has no port for.
        const ports = portsFor(gate)
          .filter((p) => p.direction === 'out')
          .map((p) => p.name);
        if (!ports.includes(String(pick)))
          add(at('approvals', key), `${key}: give one of ${ports.join(', ')}`);
      }
    }
    if (!s.expect || Object.keys(s.expect).length === 0)
      add(at('expect'), 'Say where each host must end (expect: host: end key)');
    for (const [host, where] of Object.entries(s.expect ?? {})) {
      if (!hosts.includes(host)) add(at('expect', host), `${host} is not in inputs.${input}`);
      const dot = String(where).lastIndexOf('.');
      const end = nodes.get(String(where));
      if (end?.type === 'end') continue;
      // AFD-460: a host an end's stop left behind, when the flow has such an end.
      if (where === STOPPED) {
        if (
          ![...nodes.values()].some(
            (n) => n.type === 'end' && n.stops_run && n.outcome === 'failed',
          )
        )
          add(
            at('expect', host),
            `${STOPPED} needs an end that stops the run, and the flow has none`,
          );
        continue;
      }
      const step = dot > 0 ? nodes.get(String(where).slice(0, dot)) : undefined;
      const port = String(where).slice(dot + 1);
      if (!step || !portsFor(step).some((p) => p.name === port && p.direction === 'out'))
        add(
          at('expect', host),
          `${where} is neither an end node nor a step's output port (<step>.<port>)`,
        );
      // AFD-114: a host on a wired port goes on, so it never stops there.
      else if (wired(doc, step.id, port) && !(runsPlaybook(step) && port === 'failed_hosts'))
        add(
          at('expect', host),
          `${where} is wired: a host goes on from there; expect the end it reaches`,
        );
    }
    // AFD-114: a host with no expectation is never checked.
    if (s.expect && typeof s.expect === 'object')
      for (const host of hosts)
        if (!(host in s.expect))
          out.push({
            scenario: i,
            path: at('expect'),
            message: `${host} runs but has no expectation, so where it ends is not checked`,
            severity: 'warning',
          });
  });
  return out;
}

/** Whether a node's output port has a wire on its level. */
function wired(doc: FlowDocument, node: Ulid, port: string): boolean {
  const model = modelOf(doc);
  const level = model.levels.get(model.nodes.get(node)?.level ?? '');
  return !!level?.edges.some((e) => e?.from?.node === node && e.from.port === port);
}

/** Errors stop a run; warnings only show (AFD-114). */
export const blocking = (problems: ScenarioProblem[]) =>
  problems.filter((p) => p.severity !== 'warning');

/**
 * AFD-504: why a scenario cannot be judged, or undefined: the errors of the file as a whole and of
 * this scenario. A verdict opens real runs on a server, so each runner asks this itself: a
 * scenario with no hosts, nothing expected or another flow's name passed, having shown nothing.
 */
export function scenarioError(
  doc: FlowDocument,
  file: ScenarioFile,
  index: number,
): string | undefined {
  const found = blocking(checkScenarios(doc, file)).filter(
    (p) => p.scenario === -1 || p.scenario === index,
  );
  if (!found.length) return undefined;
  return `This scenario was not run, so it says nothing about the flow. Correct the scenarios file: ${found.map((p) => p.message).join('; ')}`;
}

/** Something in the flow or the scenario the simulator does not model: check it in Ansible. */
export interface Unsupported {
  code:
    | 'serial-max-fail'
    | 'target-pattern'
    | 'jinja-text'
    | 'start-pattern'
    | 'stop-in-batches'
    | 'run-once-batches';
  message: string;
  node?: Ulid;
}

/** The extra vars of a scenario run: its inputs, the forced outcomes and the approvals. */
export function scenarioVars(s: Scenario): Record<string, unknown> {
  // AFD-159: checkScenarios refuses ansible_* inputs; a run that skipped the check drops them.
  const inputs = Object.entries(isMap(s.inputs) ? s.inputs : {}).filter(
    ([k]) => !CONNECTION_VAR.test(k),
  );
  return {
    ...Object.fromEntries(inputs),
    afd_simulate: s.force ?? {},
    ...(s.approvals ? { afd_approvals: s.approvals } : {}),
  };
}

/**
 * An INI inventory of local-connection hosts: nothing leaves the machine the scenario runs on.
 * AFD-159: throws on a name that is not one inventory word, which could add a line of its own.
 */
export function scenarioInventory(doc: FlowDocument, s: Scenario): string {
  const line = (h: string) => {
    if (!INVENTORY_NAME.test(h)) throw new Error(`"${h}" is not a host name`);
    return `${h} ansible_connection=local ansible_python_interpreter="{{ ansible_playbook_python }}"`;
  };
  const hosts = scenarioHosts(doc, s);
  const out = ['[afd_scenario]', ...hosts.map(line), ''];
  for (const [group, members] of Object.entries(isMap(s.groups) ? s.groups : {})) {
    if (!INVENTORY_NAME.test(group)) throw new Error(`"${group}" is not a group name`);
    out.push(`[${group}]`, ...(Array.isArray(members) ? members : []).map(String).map(line), '');
  }
  return out.join('\n');
}

/**
 * A host that dropped out of the run. AFD-94: it was `stopped`, which an end node keyed `stopped`
 * also reads as, so a host that dropped out passed `expect: stopped` (round 2's flows have one).
 * Parentheses never make a key.
 */
export const DROPPED = '(dropped out)';

/**
 * AFD-460: a host that was still going when an end stopped the run for every host. A scenario
 * expects it by this word: unlike a host that dropped out, it is where the flow means it to be.
 */
export const STOPPED = '(stopped)';

/**
 * Where each host ended, as a scenario names it: the key path of the end node it reached, the
 * `<step>.<port>` it stopped at (an output without a wire), STOPPED (an end stopped the run before
 * it reached one), or DROPPED (out of the run).
 */
export function hostEnds(doc: FlowDocument, s: RunSummary): Record<string, string> {
  const model = modelOf(doc);
  const paths = new Map([...byPath(doc)].map(([path, n]) => [n.id, path]));
  const out: Record<string, string> = {};
  for (const { node } of model.nodes.values())
    if (node.type === 'end')
      for (const h of arrivals(model, s, node.id)) out[h] ??= paths.get(node.id) ?? node.key;
  for (const [id, ports] of Object.entries(s.nodes)) {
    const entry = model.nodes.get(id);
    if (!entry) continue;
    const level = model.levels.get(entry.level);
    for (const [port, hosts] of Object.entries(ports)) {
      const wired = level?.edges.some((e) => e?.from?.node === id && e.from.port === port);
      // `always` runs beside the other outputs: a host does not stop there.
      if (wired || port === 'always') continue;
      for (const h of hosts) out[h] ??= `${paths.get(id) ?? entry.node.key}.${port}`;
    }
  }
  // AFD-560: a host that failed inside a playbook step stopped there, whatever its wire says.
  for (const f of s.failures) {
    const at = f.node ? model.nodes.get(f.node)?.node : undefined;
    if (at && runsPlaybook(at)) out[f.host] ??= `${paths.get(at.id) ?? at.key}.failed_hosts`;
  }
  for (const h of s.hosts) out[h] ??= s.stoppedAll ? STOPPED : DROPPED;
  return out;
}

/**
 * AFD-105 (round 3: R8): an outcome the scenario plants on a host at a step. Results carry them,
 * so a planted failure can say so: the participant read the step's binding and the inventory to
 * find out why the host failed, when the scenario itself had made it fail.
 */
export interface ForcedOutcome {
  host: string;
  /** The step's key path, as the scenario file names it. */
  step: string;
  outcome: Forced;
  /** The port the outcome sends the host down. */
  port: string;
}

/** The scenario's `force` map as a list, one entry per host. */
export function forcedOf(s: Pick<Scenario, 'force'>): ForcedOutcome[] {
  const out: ForcedOutcome[] = [];
  for (const [step, by] of Object.entries(s.force ?? {}))
    for (const [outcome, hosts] of Object.entries(by ?? {})) {
      if (!(FORCEABLE as readonly string[]).includes(outcome)) continue;
      const o = outcome as Forced;
      for (const host of hosts ?? [])
        out.push({ host: String(host), step, outcome: o, port: PORT_OF[o] });
    }
  return out;
}

export interface ScenarioResult {
  name: string;
  passed: boolean;
  /** Per host: where it should and did end. */
  hosts: { host: string; expected: string; actual: string }[];
  /** AFD-105: what the scenario forced, per host and step. */
  forced?: ForcedOutcome[];
  /** Why the run itself failed to tell (the process error, no events). */
  error?: string;
  /** AFD-84: what the scenario's run did, for showing it on the canvas like a run. */
  summary?: RunSummary;
  /** AFD-114: computed by the simulator, or by an Ansible stub run (the default). */
  engine?: 'simulated' | 'ansible';
  /** AFD-114: what the simulator does not model in this scenario: check it in Ansible. */
  needsAnsible?: Unsupported[];
}

export function judge(
  doc: FlowDocument,
  s: Scenario,
  summary: RunSummary | undefined,
  error?: string,
): ScenarioResult {
  const ends = summary ? hostEnds(doc, summary) : {};
  const hosts = Object.entries(s.expect ?? {}).map(([host, expected]) => ({
    host,
    expected: String(expected),
    actual: ends[host] ?? (summary ? 'not run' : 'no run'),
  }));
  const forced = forcedOf(s);
  return {
    name: s.name,
    // AFD-504: nothing expected is nothing shown.
    passed: !error && !!summary && hosts.length > 0 && hosts.every((h) => h.expected === h.actual),
    hosts,
    ...(forced.length ? { forced } : {}),
    ...(error ? { error } : {}),
    ...(summary ? { summary } : {}),
  };
}

/** A starter file: every host reaches the first success end, with the flow's inputs filled in. */
export function scenarioTemplate(doc: FlowDocument): string {
  const targets = targetsInput(doc) ?? 'devices';
  const end =
    [...modelOf(doc).nodes.values()].find(
      (e) => e.level === 'root' && e.node.type === 'end' && e.node.outcome !== 'failed',
    )?.node.key ?? 'done';
  const inputs = Object.entries(doc.flow.inputs ?? {})
    .filter(([name, f]) => name !== targets && f?.required)
    .map(
      ([name, f]) =>
        `      ${name}: ${f?.default !== undefined ? JSON.stringify(f.default) : f?.type === 'integer' ? '1' : f?.type === 'boolean' ? 'false' : '"example"'}`,
    );
  return [
    `# Scenario tests for flow ${doc.flow.key} (AFD-58). Run them with Ansible Flow: Run Scenarios, or`,
    '# in CI with node afd-scenarios.js. Each scenario runs every step as its stub on local-connection',
    '# hosts (no binding runs, nothing leaves the machine), forces the outcomes you list, and checks',
    '# where each host ends: an end node, or <step>.<port> for an output nobody wired.',
    `flow: ${doc.flow.key}`,
    'scenarios:',
    '  - name: every host reaches the end',
    '    inputs:',
    `      ${targets}: [host-01, host-02]`,
    ...inputs,
    '    # force:',
    '    #   <step key, or subflow/step>:',
    '    #     failed: [host-02]',
    '    expect:',
    `      host-01: ${end}`,
    `      host-02: ${end}`,
    '',
  ].join('\n');
}

/**
 * The SCENARIO build of a flow (AFD-58): every step as its stub, with the `afd_simulate` hooks.
 * `source` is the flow file's name, which the generated files point back to.
 */
export const scenarioBuild = (doc: FlowDocument, source: string): GenerateResult =>
  engineFor(doc).generate(doc, { source, simulate: true, stubAll: true });

/**
 * The scenario build as a scenario key reads it: its files, or why there are none. A flow the
 * engine cannot read still has one: checking it again finds the same error. AFD-418: without the
 * flow's version, which only the files' header says: an edit that bumps it and changes nothing
 * the stubs run (a step's binding through the agents' tools) keeps the verdicts, as the same edit
 * in the Binding tab does.
 */
function scenarioBuildParts(doc: FlowDocument, source: string): unknown {
  try {
    const generated = scenarioBuild({ ...doc, flow: { ...doc.flow, version: 0 } }, source);
    return generated.ok && generated.files.length > 0
      ? generated.files.map((f) => ({ name: f.name, text: f.text }))
      : { findings: generated.findings };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/**
 * AFD-416: the flow's part of a scenario key, the scenario build alone: what a kept verdict from
 * Ansible was made on. A change the stubs never run (a step's binding) leaves it as it was.
 */
export function scenarioDesign(doc: FlowDocument): string {
  const source = `${String(doc.flow?.key ?? '')}.flow.yaml`;
  // A local comparison, not a key: the short checksum keeps the full SHA-256 code out of bundles
  // that never make a key (the MCP server).
  return checksum(JSON.stringify(canonical(scenarioBuildParts(doc, source))));
}

/**
 * AFD-413: what a scenario key is made of; a new version changes every key. 2 (AFD-504): verdicts
 * given while a scenario with nothing to check still passed are not reused.
 */
const KEY_VERSION = 'afd-scenario-key/2';

/**
 * AFD-413 (server ADR-0041 D1): a stable key of what a scenario check depends on: the flow's
 * scenario build (what `stageScenario` stages), the scenarios file and the image it runs in.
 * Equal keys give equal verdicts, so a host may reuse a verdict for a commit that changed none of
 * them (a README, a step's binding, which the stubs never run). Key order in the file and its
 * comments do not count. For a key of one scenario, pass a file of that scenario alone.
 * `source` is the flow file's name, as the build is given it (default `<key>.flow.yaml`).
 */
export function scenarioKey(
  doc: FlowDocument,
  file: ScenarioFile,
  image?: string,
  source = `${String(doc.flow?.key ?? '')}.flow.yaml`,
): string {
  const parts = {
    build: scenarioBuildParts(doc, source),
    file: canonical(file),
    image: image ?? null,
  };
  return sha256(`${KEY_VERSION}
${JSON.stringify(canonical(parts))}`);
}
