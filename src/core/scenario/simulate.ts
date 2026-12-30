// The scenario simulator (AFD-114, ADR-0032): where each host of a scenario goes, computed in a
// few milliseconds instead of an Ansible stub run of minutes. It runs the plan the generator
// records for a scenario build (`GenerateResult.plan`): the plays in run order with the groups each
// port routes into, the generator's own wiring, subflow exits and bubbling. Only how a play treats
// its hosts is here: the stub's forced outcomes, decisions, approvals, branches, joins,
// max_fail_percentage, inventory_target and the outcome play, as the generated YAML does them.
// The result is the RunSummary summarizeRun makes from a real run's events, so judge(), the canvas
// and the run panel read both the same way. Pure.
import { optionA } from '../engine/optionA';
import { resolvePattern } from '../engine/targets';
import type { GenerateResult, PlanStep } from '../engine/types';
import { idGaps } from '../flow/completeIds';
import type { FlowDocument, Ulid } from '../flow/types';
import type { RunFailure, RunProblem, RunSummary } from '../run/events';
import { type Inventory, matchHosts } from './hostPattern';
import {
  judge,
  type Scenario,
  type ScenarioResult,
  scenarioError,
  scenarioHosts,
  type Unsupported,
} from './scenarios';

export type { Unsupported };

export interface Simulation {
  summary?: RunSummary;
  error?: string;
  /** Empty when the simulation is what Ansible would do; otherwise it is a best effort. */
  needsAnsible: Unsupported[];
  /** The routing groups as the run left them, host lists in inventory order (tests, debugging). */
  groups?: Record<string, string[]>;
}

const builds = new WeakMap<FlowDocument, GenerateResult>();

/** The scenario build of a flow (every step its stub), once per document object. */
export function prepare(doc: FlowDocument): GenerateResult {
  let build = builds.get(doc);
  if (!build) {
    build = optionA.generate(doc, { source: 'scenario.flow.yaml', simulate: true, stubAll: true });
    builds.set(doc, build);
  }
  return build;
}

/** The batches Ansible makes of a play's hosts; undefined: the size is known when it runs. */
function inBatches(hosts: string[], serial: string | number | undefined): string[][] | undefined {
  if (serial === undefined) return [hosts];
  const [, n, share] = /^\s*(\d+)\s*(%?)\s*$/.exec(String(serial)) ?? [];
  if (n === undefined) return undefined;
  const size = share ? Math.floor((Number(n) * hosts.length) / 100) || 1 : Number(n);
  if (!size) return [hosts];
  return Array.from({ length: Math.ceil(hosts.length / size) }, (_, i) =>
    hosts.slice(i * size, (i + 1) * size),
  );
}

const JINJA = /\{\{|\{%/;
const PATTERN = /[*?![\]&~]/;

/** Text Ansible renders during a stub run: Jinja there can change what a step does. */
function jinjaText(doc: FlowDocument): Unsupported[] {
  const out: Unsupported[] = [];
  const walk = (nodes: FlowDocument['nodes'] = []) => {
    for (const n of nodes) {
      if (!n) continue;
      const defaults = Object.values(n.outputs ?? {}).map((f) => f?.default);
      if ([n.title, n.intent, ...defaults].some((t) => typeof t === 'string' && JINJA.test(t)))
        out.push({
          code: 'jinja-text',
          node: n.id,
          message: `"${n.title}" has Jinja in its title, intent or output defaults, which a stub run renders`,
        });
      walk(n.subflow?.nodes);
    }
  };
  walk(doc.nodes);
  return out;
}

/** What the generated scenario build does with this scenario, without running it. */
export function simulateRun(doc: FlowDocument, s: Omit<Scenario, 'expect' | 'name'>): Simulation {
  // Nodes and wires without IDs generate no plays (the run would be an empty playbook).
  if (idGaps(doc).length > 0)
    return { error: 'This flow was written by hand: Complete IDs first', needsAnsible: [] };
  const build = prepare(doc);
  const plan = build.plan;
  if (!build.ok || !plan)
    return { error: 'The flow does not generate: fix its errors first', needsAnsible: [] };
  const needs: Unsupported[] = jinjaText(doc);
  const targets = scenarioHosts(doc, { name: '', expect: {}, ...s });
  if (targets.some((h) => PATTERN.test(h)))
    needs.push({
      code: 'start-pattern',
      message: 'The hosts to run on include a pattern; the simulator reads host names',
    });
  const groupHosts = Object.values(s.groups ?? {}).flat();
  const inv: Inventory = {
    hosts: [...new Set([...targets, ...groupHosts])],
    groups: { afd_scenario: targets, ...(s.groups ?? {}) },
  };
  const startValue = plan.start ? s.inputs?.[plan.start] : undefined;
  const startPattern = Array.isArray(startValue) ? startValue.join(',') : String(startValue ?? '');
  const start = matchHosts(startPattern, inv) ?? targets;

  // Groups as Ansible keeps them (group_by), and the summary the events would give.
  const members = new Map<string, Set<string>>();
  const of = (group: string | undefined) =>
    group ? (members.get(group) ?? new Set<string>()) : new Set<string>();
  const nodes: RunSummary['nodes'] = {};
  const seen = new Set<string>();
  const failures: RunFailure[] = [];
  const problems: Record<Ulid, Record<string, RunProblem>> = {};
  const passedOver: Record<Ulid, string> = {};
  const add = (group: string | undefined, host: string) => {
    if (!group) return;
    const set = members.get(group) ?? new Set<string>();
    set.add(host);
    members.set(group, set);
    const route = build.routes[group];
    if (!route) return;
    const ports = nodes[route.node] ?? {};
    nodes[route.node] = ports;
    const list = ports[route.port] ?? [];
    ports[route.port] = list;
    if (!list.includes(host)) list.push(host);
  };
  const problem = (at: Ulid, host: string, p: RunProblem) => {
    const byHost = problems[at] ?? {};
    problems[at] = byHost;
    byHost[host] ??= p;
  };
  // A list that is no list is a file error (checkScenarios); it forces nothing here.
  const forced = (step: PlanStep, outcome: string) => {
    const list = (s.force?.[step.key] as Record<string, unknown> | undefined)?.[outcome];
    return new Set(Array.isArray(list) ? (list as string[]) : []);
  };
  /** AFD-504: forced on a host here; a step that runs once passes it on to all of them. */
  const forcedHere = (
    step: PlanStep & { kind: 'task' | 'target' },
    outcome: string,
    hosts: string[],
  ) => {
    const set = forced(step, outcome);
    const shared =
      step.once && (step.once.failure || outcome === 'unreachable' || outcome === 'unchanged');
    if (!shared || !hosts.some((h) => set.has(h))) return set;
    if (step.serial || step.attribute !== step.node)
      needs.push({
        code: 'run-once-batches',
        node: step.node,
        message: `${step.label} runs once per batch: which hosts share its result is Ansible's`,
      });
    return new Set(hosts);
  };
  const keyOf = (step: PlanStep) => step.key.split('/').at(-1) as string;
  /** Every host of a play fails without rescue: Ansible stops the playbook there. */
  const abort = (step: PlanStep, hosts: string[], task: string, msg: (h: string) => string) => {
    for (const h of hosts) {
      failures.push({ host: h, node: step.attribute, task, msg: msg(h) });
      problem(step.attribute, h, { task, status: 'failed', msg: msg(h) });
    }
  };

  /** AFD-560: a host a playbook step failed is out of the run: no later play has it. */
  const lost = new Set<string>();
  const lose = (step: PlanStep, h: string, msg: string) => {
    abort(step, [h], `[${keyOf(step)}] TODO`, () => msg);
    lost.add(h);
  };

  let aborted = false;
  // AFD-460: an end stopped the run: the plays after it take no host.
  let stoppedAll: RunSummary['stoppedAll'];
  for (const step of plan.steps) {
    if (stoppedAll) break;
    const named = inv.hosts.filter((h) =>
      step.hosts.some((t) => ('start' in t ? start.includes(h) : of(t.group).has(h))),
    );
    const hosts = named.filter((h) => !lost.has(h));
    if (hosts.length === 0) continue;
    const first = new Set(hosts.filter((h) => !seen.has(h)));
    for (const h of hosts) seen.add(h);
    const p = step.ports;
    switch (step.kind) {
      case 'task': {
        if (step.playbook) {
          const failing = new Set(
            (['failed', 'timeout', 'unreachable'] as const)
              .filter((o) => o === 'failed' || p[o])
              .flatMap((o) => [...forced(step, o)]),
          );
          for (const h of hosts)
            if (failing.has(h)) lose(step, h, step.todo);
            else add(p.ok_hosts, h);
          // Ansible ends the run when a play loses every host it names.
          aborted = named.every((h) => failing.has(h)) && hosts.length === named.length;
          break;
        }
        const timedOut = forcedHere(step, 'timeout', hosts);
        const failing = new Set([
          ...forcedHere(step, 'failed', hosts),
          ...(p.timeout ? timedOut : []),
        ]);
        const unreachable = forcedHere(step, 'unreachable', hosts);
        const unchanged = forcedHere(step, 'unchanged', hosts);
        // AFD-144: what max_fail_percentage counts: the hosts this step fails, unreachable included.
        const { limit = 100, handled = false, serial, perBatch } = step.maxFail ?? {};
        const batches = inBatches(hosts, serial);
        if (!batches || (serial !== undefined && hosts.length < named.length))
          needs.push({
            code: 'serial-max-fail',
            node: step.node,
            message: `${step.label} has max_fail_percentage and serial ${serial}: which hosts are in a batch is Ansible's`,
          });
        // AFD-562: batch by batch: past the limit the ones behind do not start the work.
        const worked: string[] = [];
        let failedHere = 0;
        let total = named.length;
        let over = false;
        let lastBatch = 0;
        for (const batch of batches ?? [hosts]) {
          if (over) break;
          worked.push(...batch);
          lastBatch = batch.length;
          const n = batch.filter((h) => failing.has(h) || (p.unreachable && unreachable.has(h)));
          failedHere = perBatch ? n.length : failedHere + n.length;
          if (perBatch) total = batch.length;
          over = failedHere * 100 > limit * total;
        }
        const works = new Set(worked);
        const gone = handled ? [] : hosts.filter((h) => !works.has(h));
        for (const h of gone) if (first.has(h)) seen.delete(h);
        const share = perBatch
          ? `Too many hosts of a batch`
          : `${failedHere} of ${named.length} hosts`;
        // AFD-562: past the limit the hosts it did not fail take the failure route too.
        const all = `[${keyOf(step)}] max_fail_percentage ${limit} exceeded`;
        for (const h of hosts) {
          if (!works.has(h) && !handled) continue;
          if (works.has(h) && failing.has(h)) {
            problem(step.attribute, h, {
              task: `[${keyOf(step)}] TODO`,
              status: 'failed',
              msg: step.todo,
            });
            add(p.timeout && timedOut.has(h) ? p.timeout : p.failed_hosts, h);
          } else if (works.has(h) && p.unreachable && unreachable.has(h)) {
            add(p.unreachable, h);
          } else if (over && handled) {
            problem(step.attribute, h, {
              task: all,
              status: 'failed',
              msg: `${share} failed at [${keyOf(step)}], more than max_fail_percentage ${limit} allows: every host of the step goes on as failed`,
            });
            add(p.failed_hosts, h);
          } else if (p.unchanged && unchanged.has(h)) add(p.unchanged, h);
          else add(p.ok_hosts, h);
          if (p.always) add(p.always, h);
        }
        if (over && !handled) {
          abort(
            step,
            // The batches before are through the step; Ansible fails the hosts of this one.
            worked.slice(worked.length - lastBatch),
            all,
            () =>
              `Flow stopped at [${keyOf(step)}]: ${failedHere} of ${total} hosts${perBatch ? ' of the batch' : ''} failed`,
          );
          aborted = true;
        }
        break;
      }
      case 'decision': {
        const no = forced(step, 'false');
        for (const h of hosts) add(no.has(h) ? p.false : p.true, h);
        break;
      }
      case 'approval': {
        const pick = s.approvals?.[step.key] ?? 'approved';
        const allowed = ['approved', ...['rejected', 'timeout'].filter((x) => p[x])];
        if (!allowed.includes(pick)) {
          abort(
            step,
            hosts,
            `[${keyOf(step)}] afd_approvals outcome`,
            () => `afd_approvals['${step.key}'] must be one of ${allowed.join(', ')}`,
          );
          aborted = true;
          break;
        }
        const rejected = forced(step, 'rejected');
        const timedOut = forced(step, 'timeout');
        for (const h of hosts) {
          const port =
            p.rejected && pick === 'rejected'
              ? 'rejected'
              : p.timeout && pick === 'timeout'
                ? 'timeout'
                : p.rejected && rejected.has(h)
                  ? 'rejected'
                  : p.timeout && timedOut.has(h)
                    ? 'timeout'
                    : 'approved';
          add(p[port], h);
        }
        break;
      }
      case 'parallel':
        for (const [port, group] of Object.entries(p))
          if (port.startsWith('branch_')) for (const h of hosts) add(group, h);
        break;
      case 'join':
        for (const h of hosts) {
          const all =
            step.mode === 'any' ||
            step.needs.every(
              ({ took, any }) =>
                (took && !took.some((g) => of(g).has(h))) || any.some((g) => of(g).has(h)),
            );
          if (all) add(p.ok_hosts, h);
          else if (p.failed_hosts) add(p.failed_hosts, h);
        }
        break;
      case 'gate': {
        const resolved = resolvePattern(step.pattern, s.inputs ?? {});
        const matched = resolved === undefined ? undefined : matchHosts(resolved, inv);
        if (!matched)
          needs.push({
            code: 'target-pattern',
            node: step.node,
            message: `${step.label} runs on ${step.pattern}, a pattern the simulator cannot read`,
          });
        // A scenario has no limit: what it does not name is not in its inventory.
        if (matched && !matched.length)
          passedOver[step.node] = `Passed over: ${resolved} matches no host in the inventory`;
        for (const h of hosts) {
          if (!matched || matched.length) add(step.inside, h);
          else for (const group of Object.values(p)) add(group, h);
        }
        break;
      }
      case 'enter': {
        const resolved = resolvePattern(step.pattern, s.inputs ?? {});
        const matched = resolved === undefined ? undefined : matchHosts(resolved, inv);
        if (!matched)
          needs.push({
            code: 'target-pattern',
            node: step.node,
            message: `${step.label} runs on ${step.pattern}, a pattern the simulator cannot read`,
          });
        const target = (matched ?? []).filter((h) => !step.within || of(step.within).has(h));
        const none = !!matched && !target.length;
        if (none && step.optional)
          passedOver[step.node] = matched.length
            ? `Passed over: the hosts of ${resolved} are left out of this run`
            : `Passed over: ${resolved} matches no host in the inventory`;
        const go = target.filter((h) => !lost.has(h) && !step.before.some((g) => of(g).has(h)));
        for (const h of hosts) {
          add(none ? p.empty : step.arriving, h);
          if (none) add(p.always, h);
          else if (go.length < target.length) add(step.short, h);
        }
        for (const h of go) {
          seen.add(h);
          add(step.inside, h);
        }
        break;
      }
      case 'leave': {
        const inside = [...of(step.inside)];
        const failed = inside.filter((h) => lost.has(h) || step.bad.some((g) => of(g).has(h)));
        const all =
          failed.length > 0 &&
          (step.mode === 'job' || (failed.length === inside.length && !of(step.short).size));
        for (const h of hosts) {
          if (failed.includes(h)) add(step.failed, h);
          if (!of(step.arriving).has(h)) continue;
          add(all || failed.includes(h) ? p.failed_hosts : p.ok_hosts, h);
          add(p.always, h);
        }
        break;
      }
      case 'target': {
        const resolved = resolvePattern(step.pattern, s.inputs ?? {});
        const matched = resolved === undefined ? undefined : matchHosts(resolved, inv);
        if (!matched)
          needs.push({
            code: 'target-pattern',
            node: step.node,
            message: `${step.label} runs on ${step.pattern}, a pattern the simulator cannot read`,
          });
        const target = matched ?? [];
        const late = forcedHere(step, 'timeout', target);
        const failing = new Set([
          ...forcedHere(step, 'failed', target),
          ...(p.timeout ? late : []),
        ]);
        const done = new Set<string>();
        let timedOut = 0;
        for (const t of target) {
          seen.add(t);
          if (lost.has(t)) continue;
          if (step.playbook && failing.has(t)) lose(step, t, step.todo);
          else if (!failing.has(t)) done.add(t);
          else {
            problem(step.attribute, t, {
              task: `[${keyOf(step)}] TODO`,
              status: 'failed',
              msg: step.todo,
            });
            if (p.timeout && late.has(t)) timedOut++;
          }
        }
        if (step.playbook && target.length > 0 && target.every((t) => failing.has(t))) {
          aborted = true;
          break;
        }
        const missed = target.length - done.size;
        const failed =
          target.length === 0 ||
          (step.maxFail !== undefined ? missed * 100 > step.maxFail * target.length : missed > 0);
        const group = failed
          ? p.timeout && timedOut > 0
            ? p.timeout
            : p.failed_hosts
          : p.ok_hosts;
        for (const h of hosts) {
          if (lost.has(h)) continue;
          add(group, h);
          if (p.always) add(p.always, h);
        }
        break;
      }
    }
    if (aborted) break;
    for (const [port, end] of Object.entries(step.stops ?? {})) {
      if (stoppedAll || !hosts.some((h) => of(p[port]).has(h))) continue;
      stoppedAll = { node: end };
      // Ansible takes a rolling level batch by batch: the hosts of later batches never start.
      if (step.attribute !== step.node || step.serial)
        needs.push({
          code: 'stop-in-batches',
          node: step.node,
          message: `${step.label} can stop the run while hosts go in batches: which hosts had started is Ansible's`,
        });
    }
  }

  const outcome: Record<string, string> = {};
  if (!aborted)
    for (const entry of plan.outcome)
      for (const g of entry.groups) for (const h of of(g)) outcome[h] ??= entry.msg;

  const sorted: RunSummary['nodes'] = {};
  for (const [node, ports] of Object.entries(nodes))
    sorted[node] = Object.fromEntries(
      Object.entries(ports).map(([port, list]) => [port, [...list].sort()]),
    );
  return {
    summary: {
      nodes: sorted,
      outcome,
      failures,
      unreachable: [],
      hosts: [...seen].sort(),
      stoppedEarly: aborted && failures.length > 0,
      ...(Object.keys(passedOver).length ? { passedOver } : {}),
      ...(stoppedAll ? { stoppedAll } : {}),
      timings: {},
      problems,
    },
    needsAnsible: dedupe(needs),
    groups: Object.fromEntries(
      [...members].map(([g, set]) => [g, inv.hosts.filter((h) => set.has(h))]),
    ),
  };
}

function dedupe(list: Unsupported[]): Unsupported[] {
  const keys = new Set<string>();
  return list.filter((u) => {
    const k = `${u.code}|${u.node ?? ''}`;
    if (keys.has(k)) return false;
    keys.add(k);
    return true;
  });
}

/** A scenario judged on the simulation: pass or fail as the Ansible stub run would say. */
export function simulateScenario(doc: FlowDocument, s: Scenario): ScenarioResult {
  // AFD-504: a scenario with mistakes in it (no hosts, nothing expected) proves nothing.
  const wrong = scenarioError(doc, { scenarios: [s] }, 0);
  const sim = simulateRun(doc, s);
  return {
    ...judge(doc, s, sim.summary, wrong ?? sim.error),
    engine: 'simulated',
    ...(sim.needsAnsible.length ? { needsAnsible: sim.needsAnsible } : {}),
  };
}
