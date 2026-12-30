// Reads the afd_events callback stream of a run and maps it back to flow nodes and ports through
// the routing groups of the generated code (AFD-4 acceptance 5; full Run mode is M7). AFD-81: line
// by line while the run goes (createSummarizer), with a partial summary for the canvas.
import type { Route } from '../engine/types';
import { isFailPort } from '../flow/ports';
import type { Ulid } from '../flow/types';
import { SECRET } from '../import/secrets';
import { parseExact, shownNumbers } from './exactNumbers';
import {
  answersFrom,
  endsStep,
  isAside,
  isFrame,
  isGenerated,
  isHarmless,
  isHereOnly,
  isOnDevice,
  isOpaque,
  type RunWork,
  touchOf,
  type WorkGroup,
} from './work';

export interface RunFailure {
  host: string;
  node?: Ulid;
  task: string;
  msg?: string;
}

export interface RunSummary {
  /** Per node, per port: the hosts that left through it. */
  nodes: Record<Ulid, Record<string, string[]>>;
  /**
   * AFD-353: per step inside a subflow, per port: the hosts that left through a port leading out
   * of its subflow (counted in `nodes` at the subflow's port). Apart from `nodes`, which says
   * where a host ended (scenarios read it so).
   */
  exits?: Record<Ulid, Record<string, string[]>>;
  /** Hosts the outcome play failed, with the reason (open port, failed end). */
  outcome: Record<string, string>;
  /** Failures that were not rescued into a port (the run stopped there or a host dropped out). */
  failures: RunFailure[];
  /** Hosts Ansible dropped as unreachable without a route (role nodes, ADR-0009). */
  unreachable: string[];
  hosts: string[];
  /** The outcome play never ran: the run stopped early (max_fail_percentage, an include error). */
  stoppedEarly: boolean;
  /** Per node: first and last event time (epoch seconds) of its plays (Run mode, M7). */
  timings?: Record<Ulid, { start: number; end: number }>;
  /**
   * AFS-205: per node, the seconds a step-by-step run waited before it (paused, between its play's
   * start and Step or Continue): inside `timings`, so a step's time leaves it out.
   */
  waited?: Record<Ulid, number>;
  /** Per node, per host: the first failed or unreachable result, rescued or not (Run mode, M7). */
  problems?: Record<Ulid, Record<string, RunProblem>>;
  /** A partial summary (AFD-81): the node whose play is running. */
  running?: Ulid;
  /** AFD-309: the flow's outputs, per host, as the run ended (hosts without values left out). */
  outputs?: Record<string, Record<string, unknown>>;
  /** AFD-309: the outputs were larger than a run keeps (OUTPUTS_MAX), and are left out. */
  outputsTooLarge?: boolean;
  /**
   * AFD-439: per approval or end node, its summary as the run rendered it (Markdown, HTML
   * allowed: whoever shows it sanitises it). Absent when no step with a summary was reached.
   */
  summaries?: Record<Ulid, string>;
  /** AFD-466: per approval node, its message as the run rendered it (Markdown, HTML allowed). */
  messages?: Record<Ulid, string>;
  /**
   * AFD-341: per node, per host, per input: the value the step had (the afd_events `inputs`
   * events). A run without any has none: the run did not record them.
   */
  inputs?: Record<Ulid, Record<string, Record<string, RecordedInput>>>;
  /** AFD-341: the run turned recording input values off (afd.run.recordInputs, AFS setting). */
  inputsOff?: boolean;
  /**
   * AFD-397: per node, the hosts a task of its plays changed (in a check run: would change),
   * routing left out. Present when the run's events say what changed (every afd_events callback
   * since 1.3), so a run where nothing changed has `{}`; absent from older runs.
   */
  changed?: Record<Ulid, string[]>;
  /**
   * AFD-459: per node, the hosts its own task was skipped for (a `when` that was false, a script
   * in a check run): they left by a port without the step doing its work. Known for a step that
   * is one task (the task carries the play's name); absent when no host was skipped.
   */
  skipped?: Record<Ulid, string[]>;
  /**
   * AFD-460: an end stopped the run for every host: the end. The hosts that had not ended then
   * went no further: they stopped before their next step.
   */
  stoppedAll?: { node: Ulid };
  /**
   * AFD-483: what each step did on each host, in the run's order: what the words about a host's
   * effect and recovery rest on (`readWork`). Absent from older runs.
   */
  work?: RunWork;
  /**
   * AFD-499: machines that are no hosts of the run, on which a task may have changed something
   * (`delegate_to` a server), by the name or address the task had, with the steps. Not the
   * controller (`localhost`). They are in no count. Absent when there are none, or in older runs.
   */
  others?: Record<string, Ulid[]>;
  /**
   * Hosts Ansible took out of the run because of another host (`any_errors_fatal`, a `run_once`
   * task that failed, a failure percentage): it reported nothing of them, and no later play ran
   * there. They did not go to their end. Absent when there are none, or in older runs.
   */
  dropped?: string[];
  /**
   * Per step with a target of its own: the target's hosts it failed on. The hosts that arrived
   * there leave by its fail port together; these are the ones it went wrong on.
   */
  targetFailed?: Record<Ulid, string[]>;
  /** Steps whose own target had no host in the run, with what the run said of it (AFD-560). */
  targetEmpty?: Record<Ulid, string>;
  /**
   * Steps and subflows passed over because none of their own target was in the run
   * (`target_optional`), with why. Their hosts went on; no work was done.
   */
  passedOver?: Record<Ulid, string>;
  /**
   * Per step, the hosts a check run skipped a task of it for (a command, a module that cannot
   * check): what a real run would change there is not known. Not a task its `when` left out.
   */
  unchecked?: Record<Ulid, string[]>;
}

/** AFD-341: one input's value for one host, as the callback recorded it. */
export interface RecordedInput {
  /** The value (as JSON). When `cut`, its JSON text, cut in the middle. */
  value?: unknown;
  /** Why there is no value: a secret (never recorded), not defined for the host, the run's limit. */
  missing?: 'secret' | 'undefined' | 'limit';
  /** The value was this many characters long as JSON; `value` is the cut text. */
  cut?: number;
}

/**
 * AFD-460: the group the hosts that reached an end that stops the run are put in, followed by the
 * end's id (the generator writes it): how a run's events say which end stopped it.
 */
export const STOP_MARK = 'afd_stopped_at_';

/** AFD-439: how long one rendered summary may be; a longer one is cut there. */
export const SUMMARY_MAX = 20_000;

/**
 * AFD-439: the summaries a playbook recorded (set_stats `afd_summaries`: node id -> text), from
 * its stats' custom data. A runner that reads a segment's stats itself uses it too. A value
 * Ansible turned into something else than text (a template that renders a number, a list) is
 * given as its JSON; a blank one is left out.
 */
export function recordedSummaries(
  custom: unknown,
  /** AFD-466: `afd_messages`, the approvals' rendered messages. */
  key: 'afd_summaries' | 'afd_messages' = 'afd_summaries',
): Record<Ulid, string> {
  const said = (custom as Record<string, unknown> | null | undefined)?.[key];
  const out: Record<Ulid, string> = {};
  if (!said || typeof said !== 'object' || Array.isArray(said)) return out;
  for (const [node, value] of Object.entries(said)) {
    const text = (typeof value === 'string' ? value : (JSON.stringify(value) ?? '')).trim();
    if (text) out[node] = text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}…` : text;
  }
  return out;
}

/** AFD-309: how large the flow's outputs of one run may be, as JSON. */
export const OUTPUTS_MAX = 256 * 1024;

export interface RunProblem {
  task: string;
  status: 'failed' | 'unreachable';
  msg?: string;
}

interface Event {
  event?: string;
  status?: string;
  host?: string;
  task?: string;
  node?: string | null;
  name?: string;
  group?: string;
  added?: { host?: string; groups?: string[] | string };
  msg?: string;
  out?: { msg?: string };
  ignored?: boolean;
  hosts?: Record<string, unknown>;
  ts?: number;
  /** set_stats data (per_host: false) of the run, on the stats event. */
  custom?: { afd_outputs?: unknown; afd_summaries?: unknown; afd_messages?: unknown };
  /** AFD-341: an inputs event's values; the start event's switch. */
  inputs?: Record<string, RecordedInput>;
  record_inputs?: boolean;
  /** A task's result changed the host (routing tasks never say). */
  changed?: boolean;
  action?: string;
  /** AFD-484: the step inside a rolling subflow's play the event is of. */
  step?: string;
  /** AFD-484: the steps a play that names none belongs to (a playbook step's own plays). */
  steps?: string[];
  /** AFD-483: on the start event: the events below are said whenever they hold. */
  tells?: number;
  /** AFD-487: changed_when decided `changed`; the task ran for real in a check; it only read. */
  changed_when?: boolean;
  real?: boolean;
  reads?: boolean;
  /** AFD-487: the other host the task was delegated to. */
  on?: string;
  /** AFD-509: that machine may be the host itself, or the task's own is not known. */
  unsure?: boolean;
  /** AFD-509: that machine may be any host of the run. */
  stray?: boolean;
  /** AFD-509: over a network connection: a task that works with files did so on the controller. */
  files?: boolean;
  /** AFD-509: on a `same` event: its hosts may be one machine, which nobody can tell. */
  maybe?: boolean;
  /** AFD-509: on a `same` event: that machine is the controller. */
  here?: boolean;
  /** AFD-509: a wait_for that only passes time. */
  waits?: boolean;
  /** AFD-509: `check_mode: true` on the task: in a real run it only told what it would change. */
  shown?: boolean;
  /** AFD-483: the task was left running, in the background (its job, where the result names it) or at
   * its timeout. */
  going?: string | true;
  /** AFD-483: the background job an async_status saw end. */
  ended?: string;
  /** A failure that ends the play for every host of it; `limit`: when too many hosts failed. */
  fatal?: boolean | 'limit';
  /** The command's own code. */
  rc?: number;
  /** Skipped by a check run, which runs no command and no module that cannot check. */
  unchecked?: boolean;
}

/** A failure as it is put together: whose Ansible process and play it was in. */
interface Pending extends RunFailure {
  run: number;
  play: number;
  /** Stop at a failure pause: the host failed there, whatever Ansible counts. */
  held?: true;
}

/** The generated task that says how a target's host fared at a step with a target of its own. */
const TARGET_TASK = /^\[[^\]]*\] target (failed|done)$/;
const TARGET_FAILED = /_target_(failed|timeout)$/;
/** The one that says the target has no host in the run. */
const TARGET_EMPTY = /^\[[^\]]*\] target matched no host$/;
const PASSED_OVER = /^\[[^\]]*\] target is not in the run$/;

/** AFD-483: one step on one host, as it is put together. */
interface Work extends Omit<WorkGroup, 'hosts' | 'cut'> {
  entered?: true;
  /** A task of the step may have changed the host, also when a later one of it looked. */
  wrote?: true;
}

/** What a step may have done to a host it did not run on: when, and whether it was for real. */
interface Mark {
  first: number;
  last: number;
  real?: true;
  going: boolean;
}
const markOf = (w: Work, going: boolean): Mark => ({
  first: w.first,
  last: w.last,
  ...(w.real ? { real: true as const } : {}),
  going,
});
const bothMarks = (a: Mark | undefined, b: Mark | undefined): Mark | undefined =>
  a && b
    ? {
        first: Math.min(a.first, b.first),
        last: Math.max(a.last, b.last),
        ...(a.real || b.real ? { real: true as const } : {}),
        going: a.going || b.going,
      }
    : (a ?? b);
/**
 * AFD-559: the marks of many hosts as one, for each host without its own. Taken pair by pair, a
 * thousand hosts nobody can tell apart took seconds, twice a second.
 */
function marksWithout(list: readonly (readonly [host: string, mark: Mark])[]) {
  const after: (Mark | undefined)[] = [undefined];
  for (let i = list.length - 1; i >= 0; i--) after.push(bothMarks(after.at(-1), list[i]?.[1]));
  const total = after.at(-1);
  const without = new Map<string, Mark | undefined>();
  let before: Mark | undefined;
  for (const [i, [host, mark]] of list.entries()) {
    without.set(host, bothMarks(before, after[list.length - 1 - i]));
    before = bothMarks(before, mark);
  }
  return (host: string) => (without.has(host) ? without.get(host) : total);
}

/** AFD-341: an input as the run view keeps it; a name that looks secret never keeps a value. */
function recorded(name: string, r: unknown): RecordedInput {
  if (SECRET.test(name)) return { missing: 'secret' };
  if (!r || typeof r !== 'object') return { missing: 'undefined' };
  const { value, missing, cut } = r as RecordedInput;
  if (missing === 'secret' || missing === 'undefined' || missing === 'limit') return { missing };
  return typeof cut === 'number' ? { value, cut } : { value };
}

/** Summarizes a whole events.jsonl (a finished run). */
export function summarizeRun(text: string, routes: Record<string, Route>): RunSummary {
  const s = createSummarizer(routes);
  for (const line of text.split('\n')) s.push(line);
  return s.summary();
}

export interface Summarizer {
  /** One line of events.jsonl; blank and unreadable lines are skipped. */
  push(line: string): void;
  /**
   * The summary so far; it changes nothing pushed. `partial`: the run goes on, so a failure the
   * play may still rescue into a port is not counted yet (a full summary would call it lost), the
   * run has not stopped early, and the node of the running play is named.
   */
  summary(options?: { partial?: boolean }): RunSummary;
}

export function createSummarizer(routes: Record<string, Route>): Summarizer {
  const nodes: RunSummary['nodes'] = {};
  const outcome: Record<string, string> = {};
  let failures: Pending[] = [];
  const hosts = new Set<string>();
  const exits: NonNullable<RunSummary['exits']> = {};
  const put = (into: RunSummary['nodes'], route: Route, host: string) => {
    const ports = into[route.node] ?? {};
    into[route.node] = ports;
    const list = ports[route.port] ?? [];
    if (!list.includes(host)) list.push(host);
    ports[route.port] = list;
  };
  /** `at`: the node whose play routed the host (AFD-353: a step inside a subflow, on the way). */
  /** AFS-208: hosts in a group the outcome play fails, by group. */
  const failing = new Map<string, Set<string>>();
  /** ADR-0040 §7: where each step's play routed each host, so a Retry can take it back. */
  const placed: { at: string; host: string; group: string; out: Route[] }[] = [];
  /**
   * AFD-499: the ports a host left by on its way into the group. Where two of the step's lead
   * there, the task that routed it names its own; one that names both does not say the host passed.
   */
  const wayOut = (route: Route, step: string, host: string, task = ''): Route[] => {
    const ways = route.ways?.[step];
    if (!ways) return route.via?.[step] ?? [];
    const names = / route (.+)$/.exec(task)?.[1]?.split(', ') ?? [];
    const named = ways.filter((w) => names.includes(w[0]?.port ?? ''));
    const from = named.length && !lost.has(host) ? named : ways;
    return from.find((w) => isFailPort(w[0]?.port ?? '')) ?? from[0] ?? [];
  };
  /** `step`: the step of a rolling subflow's play that routed it (its play is the subflow's). */
  const add = (
    group: string,
    host: string,
    at: string | null | undefined,
    step?: string,
    task?: string,
  ) => {
    const route = routes[group];
    if (!route) return;
    put(nodes, route, host);
    if (route.fails !== undefined) failing.set(group, (failing.get(group) ?? new Set()).add(host));
    if (!at) return;
    const out = wayOut(route, step ?? at, host, task);
    for (const r of out) put(exits, r, host);
    placed.push({ at, host, group, out });
  };
  const take = (into: RunSummary['nodes'], route: Route, host: string) => {
    const list = into[route.node]?.[route.port];
    if (!list) return;
    const i = list.indexOf(host);
    if (i >= 0) list.splice(i, 1);
    // A port no host left by is not one: no "0 hosts" wire.
    const ports = into[route.node];
    if (ports && list.length === 0) delete ports[route.port];
    if (ports && Object.keys(ports).length === 0) delete into[route.node];
  };
  /** A retry event: the step's results for these hosts are forgotten (its next attempt counts). */
  const forget = (node: string, again: string[]) => {
    for (let i = placed.length - 1; i >= 0; i--) {
      const p = placed[i] as (typeof placed)[number];
      if (p.at !== node || !again.includes(p.host)) continue;
      placed.splice(i, 1);
      const route = routes[p.group];
      if (!route) continue;
      take(nodes, route, p.host);
      for (const r of p.out) take(exits, r, p.host);
      failing.get(p.group)?.delete(p.host);
    }
    turn++;
    for (const h of again) {
      // What the attempt left on the host stays; whether the step passed, the next one says.
      const w = work.get(node)?.get(h);
      if (w) {
        w.first = turn;
        w.last = turn;
        delete w.did;
        delete w.looked;
        delete w.acts;
        delete w.touch;
        if (w.open === 'command') delete w.open;
        delete w.bad;
        delete w.done;
      }
      delete problems[node]?.[h];
      lost.delete(h);
      targetFailed[node]?.delete(h);
    }
    pending = pending.filter((f) => !(again.includes(f.host) && (f.node ?? playNode) === node));
  };
  /**
   * AFD-379: Stop at a failure pause (a stopped event `after` the step, its `failed` hosts). The
   * step's rescue had already sent them out by its fail port; the run ends there instead, so they
   * failed at the step: not routed (a failure of it), not failed at the flow's end. The hosts
   * that passed keep their port: they ran the step, and stopped after it.
   */
  const stopAfter = (node: string, held: string[]) => {
    for (let i = placed.length - 1; i >= 0; i--) {
      const p = placed[i] as (typeof placed)[number];
      if (p.at !== node || !held.includes(p.host)) continue;
      placed.splice(i, 1);
      const route = routes[p.group];
      if (!route) continue;
      take(nodes, route, p.host);
      for (const r of p.out) take(exits, r, p.host);
      failing.get(p.group)?.delete(p.host);
    }
    for (const h of held) {
      pending = pending.filter((f) => !(f.host === h && (f.node ?? playNode) === node));
      if (failures.some((f) => f.host === h && f.node === node)) continue;
      const problem = problems[node]?.[h];
      failures.push({
        host: h,
        node,
        task: problem?.task ?? '',
        ...(problem?.msg ? { msg: problem.msg } : {}),
        run,
        play,
        held: true,
      });
    }
  };
  const timings: Record<Ulid, { start: number; end: number }> = {};
  const waited: Record<Ulid, number> = {};
  let pausedSince: { node: string; ts: number } | undefined;
  const problems: Record<Ulid, Record<string, RunProblem>> = {};
  let playNode: string | null = null;
  let playName = '';
  const skipped: Record<Ulid, Set<string>> = {};
  let stoppedAll: RunSummary['stoppedAll'];
  let finished = false;
  let outputs: RunSummary['outputs'];
  let outputsTooLarge = false;
  let summaries: RunSummary['summaries'];
  let messages: RunSummary['messages'];
  const inputs: NonNullable<RunSummary['inputs']> = {};
  let inputsOff = false;
  /** AFD-397: undefined until a result says whether it changed its host. */
  let changed: Record<Ulid, Set<string>> | undefined;
  /** AFD-483: per step, per host. `turn` counts the plays, and the steps inside a rolling one. */
  const work = new Map<string, Map<string, Work>>();
  let turn = 0;
  let turnOf = '';
  let playSteps: string[] = [];
  /** Every segment so far said it tells all (one start event each). */
  let told: boolean | undefined;
  /** AFD-509: and on which machine each task worked. */
  let places: boolean | undefined;
  const worked = (step: string, host: string): Work => {
    const byHost = work.get(step) ?? new Map<string, Work>();
    work.set(step, byHost);
    const w = byHost.get(host) ?? { first: turn, last: turn };
    w.last = turn;
    byHost.set(host, w);
    return w;
  };
  /** The step an event is of; the steps, when only the play's tags say (a playbook's plays). */
  const stepsOf = (e: Event): string[] => {
    const one = e.step ?? e.node ?? playNode;
    const steps = one ? [one] : playSteps.length ? playSteps : [''];
    if (steps[0] !== turnOf) turn++;
    turnOf = steps[0] as string;
    return steps;
  };
  /** AFD-509: the names one machine has, and those that may be one machine's, each by one of them. */
  const same = new Map<string, string>();
  const near = new Map<string, string>();
  /** The names of one device. Not of the controller: hosts managed over an API are all there. */
  const twins = new Map<string, string>();
  const rootOf = (names: Map<string, string>, host: string): string => {
    let at = host;
    for (let up = names.get(at); up !== undefined; up = names.get(at)) at = up;
    return at;
  };
  const join = (names: Map<string, string>, a: string, b: string) => {
    const [x, y] = [rootOf(names, a), rootOf(names, b)];
    if (x !== y) names.set(y, x);
  };
  const isSame = (a: string, b: string) => rootOf(same, a) === rootOf(same, b);
  /** AFD-516: hosts of which nobody can tell which machine they are, and pairs that may be one. */
  const blind = new Set<string>();
  const alike = new Map<string, Set<string>>();
  /** Two names that may be one machine because one cannot be told. The controller knows itself. */
  const unseen = (a: string, b: string): boolean =>
    (blind.has(a) || blind.has(b)) && a !== b && a !== 'localhost' && b !== 'localhost';
  /** The machine a task worked on may be its host, and may be another one. */
  const isUnsure = (e: Event, host: string): boolean =>
    !!e.unsure ||
    (!!e.on &&
      !isSame(e.on, host) &&
      // Events that do not say which names one machine has: only the controller is told apart.
      (rootOf(near, e.on) === rootOf(near, host) ||
        unseen(e.on, host) ||
        (!places && e.on !== 'localhost')));
  /** A task that worked on another machine, and can have done nothing to its host. */
  const elsewhere = (e: Event, host: string): boolean =>
    !!e.on && !isSame(e.on, host) && !isUnsure(e, host) && isHereOnly(e.action ?? '');
  /** What tasks did on other machines than their host's: `by` is the host, `on` the machine. */
  const marks = new Map<string, { on: string; by: string; w: Work }>();
  const marked = (on: string, by: string): Work => {
    const key = JSON.stringify([on, by]);
    const w = marks.get(key)?.w ?? { first: turn, last: turn };
    w.last = turn;
    marks.set(key, { on, by, w });
    return w;
  };
  /** AFD-499: the machines of those marks, with the steps that went there. */
  const wentTo = new Map<string, Set<string>>();
  /** Those that are no host of the run, under any name. */
  const others = (): RunSummary['others'] => {
    const known = new Set([...hosts, 'localhost'].map((h) => rootOf(same, h)));
    const out = [...wentTo].filter(([on]) => !known.has(rootOf(same, on)));
    return out.length
      ? Object.fromEntries(out.map(([on, steps]) => [on, [...steps].filter(Boolean)]))
      : undefined;
  };
  /** The marks on the hosts they are about, beside what plays of no step did there. */
  const loose = (): Map<string, { w: Work; going: boolean }> => {
    const out = new Map<string, { w: Work; going: boolean }>();
    const add = (host: string, w: Work, going = !!jobs.get(w)?.size) => {
      const had = out.get(host);
      if (!had) out.set(host, { w: { ...w }, going });
      else {
        had.w.first = Math.min(had.w.first, w.first);
        had.w.last = Math.max(had.w.last, w.last);
        for (const k of ['did', 'bad', 'trace', 'real', 'done', 'entered'] as const)
          if (w[k]) had.w[k] = true;
        had.w.open ??= w.open;
        had.going ||= going;
      }
    };
    for (const [host, w] of work.get('') ?? []) add(host, w);
    const hosts = new Set([...work.values()].flatMap((byHost) => [...byHost.keys()]));
    const leave = (host: string, m: Mark | undefined) => {
      if (m) add(host, { first: m.first, last: m.last, trace: true, real: m.real }, m.going);
    };
    const isGoing = (w: Work) => !!jobs.get(w)?.size;
    const byMachine = new Map<string, [string, Mark][]>();
    for (const { on, by, w } of marks.values()) {
      const list = byMachine.get(on) ?? [];
      byMachine.set(on, list);
      list.push([by, markOf(w, isGoing(w))]);
    }
    for (const [on, list] of byMachine) {
      const known = !on || hosts.has(on);
      if (!known) for (const [, m] of list) leave(on, m);
      // Without a word on the machine, a name that is no host of the run may be any of them.
      const any = !on || (!places && !known && on !== 'localhost');
      const from = marksWithout(list);
      const root = rootOf(near, on);
      for (const host of hosts)
        if (any || rootOf(near, host) === root || unseen(host, on)) leave(host, from(host));
    }
    if (!twins.size && !blind.size && !alike.size) return out;
    // What a device did under one of its names it did under the others. AFD-516: also where two
    // names only may be one device.
    const named = new Map<string, string[]>();
    if (twins.size)
      for (const host of hosts) {
        const root = rootOf(twins, host);
        named.set(root, [...(named.get(root) ?? []), host]);
      }
    // One command, which each of them ran in the same step: its own says the same of it. A check
    // of all the hosts at once would undo itself otherwise.
    const lone = (w: Work | undefined) => w?.open === 'command' && w.acts === 1 && !isGoing(w);
    for (const byHost of work.values()) {
      const wrote = [...byHost].filter(([, w]) => w.wrote);
      for (const [host, w] of twins.size || alike.size ? wrote : [])
        for (const other of [
          ...(named.get(rootOf(twins, host)) ?? []),
          ...(alike.get(host) ?? []),
        ]) {
          if (other === host || !hosts.has(other)) continue;
          const own = byHost.get(other);
          if (lone(w) && lone(own) && (own?.last ?? 0) >= w.last) continue;
          leave(other, markOf(w, isGoing(w)));
        }
      if (!blind.size || !wrote.length) continue;
      /** The marks of these hosts on another; a lone command counts where one's own was before. */
      const marksOf = (of: typeof wrote) => {
        const all = of.map(([host, w]) => [host, markOf(w, isGoing(w))] as const);
        const more = marksWithout(all.filter((_, i) => !lone(of[i]?.[1])));
        const alone = all.filter((_, i) => lone(of[i]?.[1])).sort((a, b) => b[1].last - a[1].last);
        const upTo: Mark[] = [];
        for (const [, m] of alone) upTo.push(bothMarks(upTo.at(-1), m) as Mark);
        const from = marksWithout(alone);
        return (host: string): Mark | undefined => {
          const own = byHost.get(host);
          if (!lone(own)) return bothMarks(more(host), from(host));
          let [low, high] = [0, alone.length];
          while (low < high) {
            const mid = (low + high) >> 1;
            if ((alone[mid]?.[1].last ?? 0) > (own?.last ?? 0)) low = mid + 1;
            else high = mid;
          }
          return bothMarks(more(host), upTo[low - 1]);
        };
      };
      const devices = wrote.filter(([host]) => host !== 'localhost');
      const ofAny = marksOf(devices);
      const ofBlind = marksOf(devices.filter(([host]) => blind.has(host)));
      for (const host of hosts)
        if (host !== 'localhost') leave(host, (blind.has(host) ? ofAny : ofBlind)(host));
    }
    return out;
  };
  /**
   * AFD-509: whether the step's last change on the host was looked at by a later task of it. Its
   * answer: the task itself leaves no change of its own.
   */
  const sees = (w: Work, e: Event, host: string, generated: boolean, trace: boolean): boolean => {
    const action = e.action ?? '';
    // AFD-518: facts Ansible gathers at a play's start are no look of the check's own.
    const touch = e.waits ? 'waited' : touchOf(action);
    if (!generated && touch === 'waited') w.touch ??= 'waited';
    else if (touch && e.task !== 'Gathering Facts' && (!e.on || isSame(e.on, host)))
      w.touch = 'read';
    if (generated || !isOnDevice(action) || e.waits) return true;
    if (elsewhere(e, host) || (isUnsure(e, host) && !trace && isHereOnly(action))) {
      if (!w.looked) w.open ??= 'away';
      return true;
    }
    w.acts = (w.acts ?? 0) + 1;
    // Events that do not say where a task ran leave it open whose files this one looked at.
    if (!trace && !places && isHereOnly(action)) return true;
    // A module that can do anything proves nothing by its report. changed_when is its author's
    // word on it, while on a module that can tell it only hides what the module said.
    const command = isOpaque(action);
    const said = command ? !!e.changed_when : !e.changed_when && !!told;
    if (!trace || (e.status === 'ok' && e.changed === false && said)) {
      if (e.going) return true;
      w.looked = true;
      delete w.open;
      return true;
    }
    w.wrote = true;
    if (w.open !== 'changed') w.open = command && !said ? 'command' : 'changed';
    return false;
  };
  /** AFD-483: what a task's result says the step did on the host. */
  const note = (said: Event, host: string) => {
    const action = said.action ?? '';
    const e: Event =
      said.files && isHereOnly(action)
        ? { ...said, on: 'localhost', unsure: undefined, stray: undefined }
        : said;
    const task = e.task ?? '';
    const generated = isGenerated(task);
    // Its own report leaves out a change: it did something else than it can tell, or the events
    // do not say what was left out.
    const hides = !e.reads && (isOpaque(action) || e.changed_when || !told);
    const trace =
      e.status !== 'skipped' &&
      !(e.shown && e.status === 'ok') &&
      !e.group &&
      !e.added &&
      // The generator's own tasks are all harmless modules. Their names are not asked here: a
      // step a person titled "keep the old config" reads like one of them.
      !isHarmless(action) &&
      (e.status !== 'ok' || e.changed !== false || !!hides);
    const here = trace && !elsewhere(e, host);
    for (const step of stepsOf(e)) {
      const w = worked(step, host);
      // Routed on, or passed by (a rolling subflow's step the host never arrived at). A group the
      // playbook of a step makes for itself is not the step's end.
      if (
        (e.group && routes[e.group]) ||
        (endsStep(task) && (e.group || (e.status === 'skipped' && /(^|\.)group_by$/.test(action))))
      )
        w.done = true;
      if (e.status === 'skipped' || e.group || e.added) continue;
      const own = task === playName || task.startsWith('[');
      if (e.status === 'ok') {
        if (!generated && !isFrame(action) && (own || !isAside(action))) w.did = true;
      } else w.bad = true;
      if (here) w.trace = true;
      const clean = sees(w, e, host, generated, trace);
      if (here && e.going) jobs.set(w, (jobs.get(w) ?? new Map()).set(e.going, clean));
      // Without a word on it, an inner task of a check may have run for real (check_mode: false).
      if (here && (e.real || (!told && !own))) w.real = true;
    }
    // AFD-487: a task delegated to another host of the run leaves its mark there, by whatever
    // name; one that went to a machine nobody knows leaves it on every host.
    const there = trace ? [...(e.on && e.on !== host ? [e.on] : []), ...(e.stray ? [''] : [])] : [];
    for (const on of there) {
      const w = marked(on, host);
      w.trace = true;
      if (on) wentTo.set(on, new Set([...(wentTo.get(on) ?? []), ...stepsOf(e)]));
      if (e.real) w.real = true;
      if (e.going) jobs.set(w, (jobs.get(w) ?? new Map()).set(e.going, false));
    }
    if (e.ended) {
      for (const h of new Set([host, e.on ?? host])) jobEnded(h, e.ended);
      for (const { w } of marks.values()) if (jobs.get(w)?.delete(e.ended)) w.last = turn;
    }
  };
  const clock = (ts: number | undefined) => {
    if (!playNode || typeof ts !== 'number') return;
    const t = timings[playNode];
    if (!t) timings[playNode] = { start: ts, end: ts };
    else t.end = Math.max(t.end, ts);
  };
  let outcomePlay = false;
  let sawOutcome = false;
  // A failure inside a block is followed by its rescue routing the host, and an unreachable module
  // result by the route to `unreachable`; only those without a later route for the same host in
  // the same play were lost, unless Ansible itself says otherwise: a host it runs again in a later
  // play had its failure rescued or cleared, and so had one its last word counts no failure for.
  let pending: Pending[] = [];
  /**
   * The hosts nothing answered from since: in which play that was, and at which step. A task with
   * ignore_unreachable goes on (a reboot), so whether the host is lost is said by what comes after.
   */
  const lost = new Map<string, { play: number; at?: string }>();
  /** Which Ansible process (a segment each) and which play of the run the events are of. */
  let run = 0;
  let play = 0;
  /** The hosts of the running play, those a step's route sent on in it, and whether it was ended. */
  let inPlay = new Set<string>();
  let routed = new Set<string>();
  let fatal = false;
  /** The task a host failed at under a failure percentage: another task after it, and it held. */
  let limitAt: string | undefined;
  const dropped = new Set<string>();
  const targetFailed: Record<Ulid, Set<string>> = {};
  const targetEmpty: Record<Ulid, string> = {};
  const passedOver: Record<Ulid, string> = {};
  const unchecked: Record<Ulid, Set<string>> = {};
  /** The generator's own task put the host in a group: the flow sent it on. */
  const routing = (e: Event) => !!e.group && (!!routes[e.group] || isGenerated(e.task ?? ''));
  /** The hosts a play that was ended for all of them left behind, had it ended now. */
  const leftBehind = () =>
    fatal || limitAt !== undefined ? [...inPlay].filter((h) => !routed.has(h)) : [];
  const settle = () => {
    failures.push(...pending);
    pending = [];
    for (const h of leftBehind()) dropped.add(h);
    inPlay = new Set();
    routed = new Set();
    fatal = false;
    limitAt = undefined;
  };
  /** Ansible runs the host in this play: nothing before it had ended the run for it. */
  const alive = (host: string) => {
    inPlay.add(host);
    dropped.delete(host);
    failures = failures.filter((f) => f.host !== host || f.run !== run || f.held);
  };
  /** The host answered a task: what was lost is back, and a reboot that was waited for is no problem. */
  const answered = (host: string) => {
    const gone = lost.get(host);
    if (!gone) return;
    lost.delete(host);
    const byHost = gone.at ? problems[gone.at] : undefined;
    if (byHost?.[host]?.status !== 'unreachable') return;
    delete byHost[host];
    if (gone.at && Object.keys(byHost).length === 0) delete problems[gone.at];
  };
  /** Ansible's last word: how many failures of a host stood. */
  const lastWord = (stats: Record<string, unknown>) => {
    for (const [host, of] of Object.entries(stats)) {
      const said = (of ?? {}) as { failures?: number; rescued?: number };
      const rescued = said.rescued ?? 0;
      const mine = [...failures, ...pending].filter(
        (f) => f.host === host && f.run === run && !f.held,
      );
      // The first ones are those that were rescued: an unrescued one ends the host's play.
      const count = said.failures === 0 ? mine.length : Math.min(rescued, mine.length - 1);
      if (rescued > 0 && count > 0) {
        const off = new Set(mine.slice(0, count));
        failures = failures.filter((f) => !off.has(f));
        pending = pending.filter((f) => !off.has(f));
      }
    }
  };
  const push = (line: string) => {
    if (!line.trim()) return;
    let e: Event;
    try {
      // Values people read: as Ansible has them, 17.0 and not 17.
      e = (
        /"(?:custom|inputs)"/.test(line) ? shownNumbers(parseExact(line)) : JSON.parse(line)
      ) as Event;
    } catch {
      return;
    }
    if (e.event === 'start' && e.record_inputs === false) inputsOff = true;
    if (e.event === 'start') {
      told = told !== false && !!e.tells;
      places = places !== false && (e.tells ?? 0) >= 2;
      settle();
      run++;
    }
    if (e.event === 'same' && Array.isArray(e.hosts)) {
      const [a, b] = e.hosts.map(String) as [string, string];
      join(near, a, b);
      if (!e.maybe) join(same, a, b);
      if (!e.maybe && !e.here) join(twins, a, b);
    }
    if (e.event === 'blind' && e.host) blind.add(e.host);
    if (e.event === 'alike' && Array.isArray(e.hosts)) {
      const [a, b] = e.hosts.map(String) as [string, string];
      alike.set(a, (alike.get(a) ?? new Set()).add(b));
      alike.set(b, (alike.get(b) ?? new Set()).add(a));
    }
    // AFD-509: a loop's failed item, whose machine the loop's own result does not name.
    if (e.event === 'item' && e.host) note(e, e.host);
    // AFD-418: a host a step's play started on is a host of the run, also with no result yet.
    if (e.event === 'host' && e.host) {
      if (e.node || e.host !== 'localhost') hosts.add(e.host);
      alive(e.host);
      for (const step of stepsOf(e)) {
        const w = worked(step, e.host);
        w.entered = true;
        delete w.done;
      }
    }
    if (e.event === 'retry') {
      const again = (e as { hosts?: unknown }).hosts;
      if (typeof e.node === 'string' && Array.isArray(again)) forget(e.node, again.map(String));
      return;
    }
    // AFS-205: a step-by-step run's pause (ADR-0039) is time the step did not run.
    if (e.event === 'pause' && typeof e.node === 'string' && typeof e.ts === 'number') {
      pausedSince = { node: e.node, ts: e.ts };
      return;
    }
    if (e.event === 'stopped') {
      const held = (e as { failed?: unknown }).failed;
      if ((e as { after?: unknown }).after === true && typeof e.node === 'string')
        stopAfter(e.node, Array.isArray(held) ? held.map(String) : []);
    }
    if (e.event === 'resume' || e.event === 'stopped') {
      if (pausedSince && typeof e.ts === 'number')
        waited[pausedSince.node] =
          (waited[pausedSince.node] ?? 0) + Math.max(0, e.ts - pausedSince.ts);
      pausedSince = undefined;
      return;
    }
    if (e.event === 'inputs') {
      const at = e.node ?? playNode;
      if (!at || !e.host || !e.inputs || typeof e.inputs !== 'object') return;
      clock(e.ts);
      const byHost = inputs[at] ?? {};
      inputs[at] = byHost;
      byHost[e.host] = Object.fromEntries(
        Object.entries(e.inputs).map(([name, r]) => [name, recorded(name, r)]),
      );
      return;
    }
    if (e.event === 'stats') {
      finished = true;
      if (e.hosts && !Array.isArray(e.hosts)) lastWord(e.hosts);
      // AFD-309: the flow's outputs (set_stats afd_outputs); a segment that carries hosts has none.
      const recorded = e.custom?.afd_outputs;
      if (recorded && typeof recorded === 'object') {
        const text = JSON.stringify(recorded);
        if (text.length > OUTPUTS_MAX) outputsTooLarge = true;
        else outputs = JSON.parse(text) as RunSummary['outputs'];
      }
      const said = recordedSummaries(e.custom);
      if (Object.keys(said).length) summaries = { ...summaries, ...said };
      const asked = recordedSummaries(e.custom, 'afd_messages');
      if (Object.keys(asked).length) messages = { ...messages, ...asked };
    }
    if (e.event === 'play') {
      settle();
      play++;
      playNode = e.node ?? null;
      playName = e.name ?? '';
      playSteps = Array.isArray(e.steps) ? e.steps.map(String) : [];
      turn++;
      turnOf = playNode ?? playSteps[0] ?? '';
      clock(e.ts);
      outcomePlay = (e.name ?? '').endsWith('] Outcome');
      sawOutcome ||= outcomePlay;
      return;
    }
    if (e.event !== 'result' || !e.host) return;
    // A meta task is for the play: its one skipped result names whichever host is first, also the
    // localhost that only keeps a role step's play going (AFD-560).
    if (e.status === 'skipped' && /(^|\.)meta$/.test(e.action ?? '')) return;
    clock(e.ts);
    alive(e.host);
    if (!outcomePlay) note(e, e.host);
    if (limitAt !== undefined && (e.task ?? '') !== limitAt) limitAt = undefined;
    if (e.fatal === 'limit') limitAt = e.task ?? '';
    else if (e.fatal) fatal = true;
    if (answersFrom(e, elsewhere(e, e.host))) answered(e.host);
    // AFD-460: the mark an end that stops the run leaves on the hosts that reached it (skipped
    // when the run was stopped already). The group names the end: in a rolling play the event's
    // node is the subflow.
    if (e.status === 'ok' && typeof e.group === 'string' && e.group.startsWith(STOP_MARK))
      stoppedAll ??= { node: e.group.slice(STOP_MARK.length) as Ulid };
    // AFD-459: a step's own task has its play's name. Skipped for a host, the step did no work
    // for it, whatever port the host then leaves by; a later result of the task (a retry) undoes it.
    if (playNode && e.task && e.task === playName) {
      const hosts = skipped[playNode] ?? new Set<string>();
      skipped[playNode] = hosts;
      if (e.status === 'skipped') hosts.add(e.host);
      else hosts.delete(e.host);
    }
    // The generator's own plays run on localhost and name no node; a step's play on localhost
    // (Ansible's implicit localhost as the target, AFD-281) is a host of the run.
    if (e.host !== 'localhost' || (e.node ?? playNode)) hosts.add(e.host);
    if (e.status === 'ok' && e.group) {
      const port = routes[e.group]?.port;
      add(e.group, e.host, e.node ?? playNode, e.step, e.task);
      if (routing(e)) {
        routed.add(e.host);
        pending = pending.filter((f) => f.host !== e.host);
        const failed = TARGET_TASK.test(e.task ?? '') && TARGET_FAILED.test(e.group);
        const node = e.step ?? e.node ?? playNode;
        if (failed && node) {
          targetFailed[node] ??= new Set();
          targetFailed[node].add(e.host);
        }
        // The flow took the loss on by a fail port. Sent on as if it had gone well, the host is
        // still one that does not answer.
        else if (port && isFailPort(port)) lost.delete(e.host);
      }
    }
    if (e.status === 'ok' && e.added?.host) {
      const groups = Array.isArray(e.added.groups) ? e.added.groups : [e.added.groups ?? ''];

      for (const g of groups) add(g, e.added.host, e.node ?? playNode, e.step, e.task);
    }
    const at = e.node ?? playNode;
    if (at && e.status === 'ok' && e.out?.msg && TARGET_EMPTY.test(e.task ?? ''))
      targetEmpty[at] = e.out.msg;
    if (at && e.status === 'ok' && e.out?.msg && PASSED_OVER.test(e.task ?? ''))
      passedOver[at] = e.out.msg;
    if (e.status === 'unreachable') lost.set(e.host, { play, ...(at ? { at } : {}) });
    // A step of the flow, or the steps a playbook's play belongs to.
    const reads = isGenerated(e.task ?? '') || isFrame(e.action ?? '') || !!e.reads;
    if (e.unchecked && !reads && !isHarmless(e.action ?? ''))
      for (const step of e.step ? [e.step] : at ? [at] : playSteps) {
        unchecked[step] ??= new Set();
        unchecked[step].add(e.host);
      }
    if (typeof e.changed === 'boolean' && !outcomePlay) {
      changed ??= {};
      // The plays of a wrapped playbook name no step of their own, only those they belong to.
      for (const step of e.changed && e.status === 'ok' ? (at ? [at] : playSteps) : []) {
        const hosts = changed[step] ?? new Set<string>();
        changed[step] = hosts.add(e.host);
      }
    }
    if (
      at &&
      !outcomePlay &&
      (e.status === 'unreachable' || (e.status === 'failed' && !e.ignored))
    ) {
      const byHost = problems[at] ?? {};
      problems[at] = byHost;
      byHost[e.host] ??= { task: e.task ?? '', status: e.status, msg: e.msg };
    }
    if (e.status === 'failed' && !e.ignored) {
      if (outcomePlay) outcome[e.host] = e.msg ?? e.task ?? 'failed';
      else
        pending.push({
          host: e.host,
          node: e.node ?? undefined,
          task: e.task ?? '',
          msg: e.msg,
          run,
          play,
        });
    }
  };
  /** AFD-483: the background jobs nothing saw end yet, per step and host, and which only looked. */
  const jobs = new Map<Work, Map<string | true, boolean>>();
  const jobEnded = (host: string, job: string) => {
    for (const byHost of work.values()) {
      const w = byHost.get(host);
      const left = w && jobs.get(w);
      // It ended some time before this: what starts later starts after it.
      const clean = left?.get(job);
      if (w && left?.delete(job)) {
        w.last = turn;
        // What looked at the host while the job went on did not see all it did.
        if (clean) w.looked = true;
        else if (w.open !== 'command') w.open = 'changed';
      }
    }
  };
  /** The work with the hosts that fared alike together: a run has many hosts and few ways. */
  const grouped = (): RunWork => {
    const steps: RunWork['steps'] = {};
    const other = loose();
    const all = new Map([
      ...[...work].map(
        ([step, byHost]) =>
          [
            step,
            new Map([...byHost].map(([h, w]) => [h, { w, going: !!jobs.get(w)?.size }])),
          ] as const,
      ),
      ...(other.size ? [['', other] as const] : []),
    ]);
    for (const [step, byHost] of all) {
      const groups = new Map<string, WorkGroup>();
      for (const [host, of] of [...byHost].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const { entered, wrote: _wrote, ...w } = of.w;
        const { going } = of;
        const cut = entered && !w.done;
        const key = [
          w.first,
          w.last,
          w.did,
          w.bad,
          w.trace,
          w.real,
          w.done,
          cut,
          going,
          w.open,
          w.looked,
          w.acts,
          w.touch,
        ].join();
        const group = groups.get(key);
        if (group) group.hosts.push(host);
        else
          groups.set(key, {
            hosts: [host],
            ...w,
            ...(cut ? { cut: true as const } : {}),
            ...(going ? { going: true as const } : {}),
          });
      }
      steps[step] = [...groups.values()];
    }
    return { ...(told ? { told: true as const } : {}), looks: true, ends: true, steps };
  };
  const summary = ({ partial = false }: { partial?: boolean } = {}): RunSummary => {
    // Copies: the summarizer goes on taking lines after a partial summary.
    const done = (partial ? failures : [...failures, ...pending]).map(
      ({ run: _run, play: _play, held: _held, ...f }) => f,
    );
    // AFS-208: a finished run failed the hosts its outcome play fails, also those Ansible left out
    // of that play (an include error a rescue routed keeps the host failed: no later play runs on
    // it, the play's fail never reports it, and Ansible ends with 0). Not in a run that stopped
    // early (max_fail_percentage): its hosts failed where it stopped, not at the outcome.
    const failed = { ...outcome };
    if (!partial && finished && (sawOutcome || done.length === 0))
      for (const [group, held] of failing)
        for (const h of held) failed[h] ??= routes[group]?.fails || 'failed';
    // While the run goes, a host may still be routed or answer again in the running play.
    const gone = new Set([...lost].filter(([, l]) => !partial || l.play < play).map(([h]) => h));
    const behind = new Set([...dropped, ...(partial ? [] : leftBehind())]);
    const byStep = (from: Record<Ulid, Set<string>>) =>
      Object.fromEntries(
        Object.entries(from)
          .filter(([, h]) => h.size)
          .map(([k, h]) => [k, [...h].sort()]),
      );
    // AFD-560: the flow has an outcome play and the run ended without it: a play lost every host as
    // unreachable, whatever the other hosts still had before them. A segment that carries its hosts
    // to the next one leaves that play to the last.
    const cutOff =
      !partial &&
      finished &&
      !sawOutcome &&
      gone.size > 0 &&
      !playName.endsWith(': carry host sets') &&
      Object.values(routes).some((r) => r.fails !== undefined);
    const sorted = (from: RunSummary['nodes']) => {
      const byNode: RunSummary['nodes'] = {};
      for (const [node, ports] of Object.entries(from))
        byNode[node] = Object.fromEntries(
          Object.entries(ports).map(([port, list]) => [port, [...list].sort()]),
        );
      return byNode;
    };
    return {
      nodes: sorted(nodes),
      ...(Object.keys(exits).length ? { exits: sorted(exits) } : {}),
      outcome: failed,
      failures: done,
      unreachable: [...gone].sort(),
      hosts: [...hosts].sort(),
      stoppedEarly:
        !partial &&
        !sawOutcome &&
        (done.length > 0 || cutOff || (gone.size > 0 && [...hosts].some((h) => !gone.has(h)))),
      timings: Object.fromEntries(Object.entries(timings).map(([k, t]) => [k, { ...t }])),
      ...(Object.keys(waited).length ? { waited: { ...waited } } : {}),
      problems: Object.fromEntries(
        Object.entries(problems).map(([k, byHost]) => [k, { ...byHost }]),
      ),
      ...(partial && playNode && !finished && !outcomePlay ? { running: playNode } : {}),
      ...(outputs ? { outputs } : {}),
      ...(outputsTooLarge ? { outputsTooLarge: true } : {}),
      ...(summaries ? { summaries } : {}),
      ...(messages ? { messages } : {}),
      ...(Object.keys(inputs).length
        ? {
            inputs: Object.fromEntries(
              Object.entries(inputs).map(([k, byHost]) => [k, { ...byHost }]),
            ),
          }
        : {}),
      ...(inputsOff ? { inputsOff: true } : {}),
      ...(stoppedAll ? { stoppedAll } : {}),
      ...(work.size ? { work: grouped() } : {}),
      ...(wentTo.size && others() ? { others: others() } : {}),
      ...(behind.size ? { dropped: [...behind].sort() } : {}),
      ...(Object.keys(targetEmpty).length ? { targetEmpty } : {}),
      ...(Object.keys(passedOver).length ? { passedOver } : {}),
      ...(Object.values(targetFailed).some((h) => h.size)
        ? { targetFailed: byStep(targetFailed) }
        : {}),
      ...(Object.values(unchecked).some((h) => h.size) ? { unchecked: byStep(unchecked) } : {}),
      ...(Object.values(skipped).some((h) => h.size) ? { skipped: byStep(skipped) } : {}),
      ...(changed
        ? {
            changed: Object.fromEntries(
              Object.entries(changed).map(([k, hosts]) => [k, [...hosts].sort()]),
            ),
          }
        : {}),
    };
  };
  return { push, summary };
}

/**
 * Complete lines from a growing file: `carry` is the part of the last chunk after its last line
 * break, kept until the next chunk ends it.
 */
export function splitLines(carry: string, chunk: string): { lines: string[]; carry: string } {
  const text = carry + chunk;
  const end = text.lastIndexOf('\n');
  if (end < 0) return { lines: [], carry: text };
  return { lines: text.slice(0, end).split('\n'), carry: text.slice(end + 1) };
}

/** A task's result for one host, as the per-host Output shows it (AFD-81). */
export interface OutputEntry {
  task: string;
  status: string;
  changed?: boolean;
  rc?: number;
  /** stdout, stderr and msg, each cut at 2000 characters by the callback. */
  out?: { stdout?: string; stderr?: string; msg?: string };
  /** The failure message (failed, unreachable). */
  msg?: string;
  /** A no_log task: the callback recorded no output. */
  censored?: boolean;
  /** One item of a loop. */
  item?: boolean;
}

/** The results one host had in one node's plays, routing tasks left out. */
export function hostOutput(text: string, node: Ulid, host: string): OutputEntry[] {
  const out: OutputEntry[] = [];
  let playNode: string | null = null;
  for (const line of text.split(String.fromCharCode(10))) {
    if (!line.trim()) continue;
    let e: Event & {
      changed?: boolean;
      out?: OutputEntry['out'];
      censored?: boolean;
      item?: boolean;
    };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.event === 'play') playNode = e.node ?? null;
    if (e.event !== 'result' || e.host !== host || (e.node ?? playNode) !== node) continue;
    if (e.group || e.added) continue;
    out.push({
      task: e.task ?? '',
      status: e.status ?? '',
      ...(e.changed !== undefined ? { changed: e.changed } : {}),
      ...(e.rc !== undefined ? { rc: e.rc } : {}),
      ...(e.out ? { out: e.out } : {}),
      ...(e.msg ? { msg: e.msg } : {}),
      ...(e.censored ? { censored: true } : {}),
      ...(e.item ? { item: true } : {}),
    });
  }
  return out;
}
