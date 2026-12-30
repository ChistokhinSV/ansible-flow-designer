// AFD-397 (server ADR-0040 §5, D10): how each host of a run ended, in one word, from the flow and
// the run's summary: changed, not changed, failed, unreachable, stopped or not reached; where it
// went wrong (the earliest failing step; inside a subflow the inner step, except in a rolling
// subflow, which is one play); the first error in plain words, masked and cut; and whether a
// rollback put it back as it was.
//
// "Put back as it was" is said when the host passed a step whose purpose is rollback
// (`purpose: rollback`, format 1 `handler: rollback`) and left it by a port that is not a failure:
// the flow says what a rollback is, nothing is guessed. The product owner chose (2026-11-29) to say
// it whatever end the host reaches, because the standard Rollback pattern goes on to a Failed end:
// such a host stays failed (`ok` false) and the run still fails, but it reads "put back". Only a
// host a rollback took to an end that did not fail counts as going well (`ok`), as Ansible Flow
// Server's host sets count it (its ADR-0038). Its run page and the run view say these.
//
// AFD-459: "put back as it was" promised more than a run knows: a rollback step that did not fail
// says nothing about the device. So each host also carries the end of the flow it reached (with
// the end's result label) and, when a rollback ran for it, its recovery: verified only when it
// then passed a step marked `verifies_recovery`, failed when it failed one, not verified
// otherwise. `putBack` and `ok` keep their meaning for those who read them; `outcomeCounts` and
// `recoveryText` are the words to show.
import { effectiveTargets } from '../engine/targets';
import { purposeOf } from '../flow/format';
import { modelOf } from '../flow/model';
import { isFailPort } from '../flow/ports';
import type { FlowDocument, FlowNode, Ulid } from '../flow/types';
import type { RunProblem, RunSummary } from './events';
import { REDACTED } from './redact';
import { lastOf, readWork } from './work';

export type HostOutcomeKind =
  /** It went well and a task changed it (in a check run: would change it). */
  | 'changed'
  | 'not changed'
  /**
   * It went well; the run does not say what changed (a run recorded before the designer did, or a
   * check run that skipped a task for it).
   */
  | 'went well'
  | 'failed'
  | 'unreachable'
  /** The run ended before the host reached an end (stopped, or stopped early). */
  | 'stopped'
  /** One of the run's hosts (`options.hosts`) the run never got to. */
  | 'not reached';

/**
 * AFD-473: every host outcome code, in order: the codes of Ansible Flow Server's 2.0 API (its
 * contract fixture `outcomes.json` lists the same). A code is added here, never renamed or removed.
 */
export const HOST_OUTCOME_KINDS = [
  'changed',
  'not changed',
  'went well',
  'failed',
  'unreachable',
  'stopped',
  'not reached',
] as const satisfies readonly HostOutcomeKind[];
// Each kind is listed: a kind added to the type and not here fails to compile.
type Unlisted = Exclude<HostOutcomeKind, (typeof HOST_OUTCOME_KINDS)[number]>;
const _everyKindListed: [Unlisted] extends [never] ? true : never = true;
void _everyKindListed;

export interface HostOutcome {
  name: string;
  outcome: HostOutcomeKind;
  /** It went well: changed, not changed, went well, or failed and put back by a rollback. */
  ok: boolean;
  /** Where it went wrong (or, for a stopped host, the step it stopped at). */
  step?: { id: Ulid; key: string; title: string };
  /**
   * AFS-362: a stopped host's place against its `step`, in the words the run's header uses:
   * `before` a step it had not started (or, in an older run, not finished), `after` the step a failure pause was stopped at (it ran
   * it), `at` an approval it waited at. AFD-494: `in` the step it had started when the run was cut
   * off. `outcomeText` says it.
   */
  stoppedWhere?: 'before' | 'after' | 'at' | 'in';
  /**
   * A rollback step put it back as it was (`outcome` is then `failed`; `ok` is true only when the
   * rollback led to an end that did not fail).
   */
  putBack: boolean;
  /** It had a failure a wired fail port took on to an end that did not fail. */
  handled?: true;
  /**
   * AFD-459: the end of the flow it reached (a top-level end; a subflow's end is an exit), with
   * the word a count shows for it: the end's result label, or its title. AFD-493: when its
   * parallel branches reached different ends, a failed one counts before the others; a host that
   * failed in one branch and reached only ends that did not fail in others has none. AFD-559: a host
   * that only a step's own target names has the one good end the run's hosts came to.
   */
  end?: HostEnd;
  /** AFD-493: every end it reached, in the flow's order, when `end` alone does not say it. */
  ends?: HostEnd[];
  /**
   * AFD-459: a rollback step ran for it: a task of one ran there, failed or was cut off (AFD-488:
   * not one that was skipped for the host). Wider than `putBack`, which a failed rollback does not
   * set.
   */
  rolledBack?: true;
  /** AFD-459: set when `rolledBack`: what is known of the device afterwards. */
  recovery?: Recovery;
  /** The first failed task's message for the host, masked and cut. */
  error?: string;
}

/**
 * AFD-459: after a rollback. `verified`: a step that verifies the recovery started after the last
 * rollback had ended, ran on the host and passed (`readWork`). `failed`: it failed one, or the
 * rollback itself failed. `not verified`: anything else, such as a check that was skipped, ran on
 * another host or ignored its failure, or a rollback that was cut off.
 */
export type Recovery = 'verified' | 'failed' | 'not verified';

export interface HostOutcomeOptions {
  /** Every host the run was for (its limit or inventory): those it never reached are listed. */
  hosts?: readonly string[];
  /** The run was stopped (cancelled), so hosts that did not reach an end stopped. */
  stopped?: boolean;
  /**
   * AFD-419: the step the run was stopped in (`RunView.stoppedAt`): a stopped host's step when the
   * summary names none running (a finished run's summary does not).
   */
  stoppedAt?: Ulid;
  /** AFS-362: the run was stopped at a failure pause, after the step (`step.stopped.after`). */
  stoppedAfter?: boolean;
  /** Values to mask in errors (`secretValues` of the run's secret inputs). */
  secrets?: readonly string[];
  /** Longest error before it is cut. Default 300. */
  errorLength?: number;
}

export interface HostEnd {
  id: Ulid;
  key: string;
  title: string;
  label: string;
  failed: boolean;
}

interface Indexed {
  node: FlowNode;
  /** The rolling subflow the step runs in (its outermost one): a pause point and a step there. */
  rolling?: Ulid;
}

function index(nodes: readonly FlowNode[], rolling?: Ulid, out = new Map<Ulid, Indexed>()) {
  for (const n of nodes) {
    out.set(n.id, { node: n, ...(rolling ? { rolling } : {}) });
    const inner = rolling ?? (n.subflow && n.settings?.rolling ? n.id : undefined);
    if (n.subflow?.nodes) index(n.subflow.nodes, inner, out);
  }
  return out;
}

/** The hosts at one of the flow's top-level ends, by the wires into each, and whether it fails. */
function atEnds(doc: FlowDocument, s: RunSummary, all: readonly string[]) {
  const type = new Map(doc.nodes.map((n) => [n.id, n]));
  const good = new Set<string>();
  const bad = new Map<string, Ulid>();
  for (const e of doc.edges) {
    const end = type.get(e.to.node);
    if (end?.type !== 'end') continue;
    const from = type.get(e.from.node);
    const hosts = from?.type === 'start' ? all : (s.nodes[e.from.node]?.[e.from.port] ?? []);
    for (const h of hosts) {
      if (end.outcome === 'failed') bad.set(h, end.id);
      else good.add(h);
    }
  }
  return { good, bad };
}

/** Every level of the flow: the top one and each subflow's. */
function* levels(
  level: Pick<FlowDocument, 'nodes' | 'edges'>,
): Generator<Pick<FlowDocument, 'nodes' | 'edges'>> {
  yield level;
  for (const n of level.nodes ?? [])
    if (n?.subflow?.nodes) yield* levels(n.subflow as Pick<FlowDocument, 'nodes' | 'edges'>);
}

/** AFD-459: the top-level ends each host reached, by the wires into the flow's ends. */
function endsReached(doc: FlowDocument, s: RunSummary) {
  const byId = new Map(doc.nodes.map((n) => [n.id, n]));
  const out = new Map<string, HostEnd[]>();
  for (const e of doc.edges) {
    const end = byId.get(e.to.node);
    if (end?.type !== 'end') continue;
    const from = byId.get(e.from.node);
    const hosts = from?.type === 'start' ? s.hosts : (s.nodes[e.from.node]?.[e.from.port] ?? []);
    const title = end.title || end.key;
    for (const h of hosts) {
      const ends = out.get(h) ?? [];
      out.set(h, ends);
      if (!ends.some((x) => x.id === end.id))
        ends.push({
          id: end.id,
          key: end.key,
          title,
          label: end.result?.trim() || title,
          failed: end.outcome === 'failed',
        });
    }
  }
  const order = new Map(doc.nodes.map((n, i) => [n.id, i]));
  for (const ends of out.values())
    ends.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return out;
}

/** How each host of a run ended: the run's hosts in order, then the ones it never reached. */
export function hostOutcomes(
  doc: FlowDocument,
  summary: RunSummary,
  options: HostOutcomeOptions = {},
): HostOutcome[] {
  const s = summary;
  const steps = index(doc.nodes);
  const max = options.errorLength ?? 300;
  const secrets = [...(options.secrets ?? [])].filter(Boolean).sort((a, b) => b.length - a.length);
  const words = (msg: string | undefined): string | undefined => {
    if (!msg) return undefined;
    let text = msg;
    for (const secret of secrets) text = text.split(secret).join(REDACTED);
    text = text.replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text || undefined;
  };
  const stepOf = (id: Ulid | undefined): HostOutcome['step'] => {
    const found = id ? steps.get(id) : undefined;
    if (!found) return undefined;
    const point = found.rolling ? steps.get(found.rolling)?.node : found.node;
    return point ? { id: point.id, key: point.key, title: point.title || point.key } : undefined;
  };
  const left = (node: string, host: string, ports = (p: string) => !!p) =>
    [s.nodes[node], s.exits?.[node]].some((byPort) =>
      Object.entries(byPort ?? {}).some(([port, list]) => ports(port) && list.includes(host)),
    );
  const byStart = ([a]: [string, unknown], [b]: [string, unknown]) =>
    (s.timings?.[a]?.start ?? 0) - (s.timings?.[b]?.start ?? 0);
  type Found = { node: Ulid; problem: RunProblem };
  const problemsOf = (host: string, unrouted: boolean): Found | undefined => {
    const found = Object.entries(s.problems ?? {})
      .filter(([node, byHost]) => byHost[host] && (!unrouted || !left(node, host)))
      .sort(byStart)[0];
    return found ? { node: found[0], problem: found[1][host] as RunProblem } : undefined;
  };
  const first = (host: string) => problemsOf(host, false);
  const unrouted = (host: string) => problemsOf(host, true);
  /** AFD-560: the step whose own code ended the host (`meta: end_host`). */
  const endedIn = (host: string): Ulid | undefined =>
    Object.entries(s.nodes).find(([, ports]) => ports.ended?.includes(host))?.[0];
  /** AFD-559: the rolling subflow whose play a step's code ended before the host was through. */
  const unreachedIn = (host: string): Ulid | undefined =>
    Object.entries(s.nodes).find(([, ports]) => ports.unreached?.includes(host))?.[0];
  /** The approval that did not let the host on (rejected or timed out), if one did. */
  const notLetOn = (host: string): Ulid | undefined =>
    Object.entries(s.nodes).find(
      ([node, ports]) =>
        steps.get(node)?.node.type === 'approval' &&
        (ports.rejected?.includes(host) || ports.timeout?.includes(host)),
    )?.[0];

  const rollbacks = [...steps.values()]
    .filter((i) => purposeOf(i.node) === 'rollback')
    .map((i) => i.node.id);
  const work = readWork(doc, s);
  /** A rollback step that did something for it let it go by a port that is not a failure. */
  const rolledBack = (host: string) =>
    rollbacks.some((r) => left(r, host, (port) => !isFailPort(port)) && work.of(r, host)?.ran);

  const verifiers = [...steps.values()]
    .filter((i) => i.node.verifies_recovery === true)
    .map((i) => i.node.id);
  const failedIn = (node: Ulid, host: string) =>
    left(node, host, isFailPort) || (!!s.problems?.[node]?.[host] && !left(node, host));
  /** AFD-459: what a rollback left known of the host; undefined when none ran for it. */
  const recoveryOf = (host: string): Recovery | undefined => {
    // AFD-488: a rollback skipped for the host did not run for it. AFD-483: one that was cut off
    // did, and nothing after it can have checked the host.
    const ran = rollbacks.flatMap((r) => {
      const w = work.of(r, host);
      return w?.ran ? [w] : [];
    });
    if (!ran.length) return undefined;
    if (ran.some((w) => failedIn(w.id, host))) return 'failed';
    // AFD-477: a check speaks for the device only after the LAST rollback that did its work on
    // it: a later rollback may undo what an earlier check saw.
    const since = lastOf(ran);
    const after = verifiers.filter((v) => (work.of(v, host)?.first ?? Number.NaN) > since);
    if (after.some((v) => failedIn(v, host))) return 'failed';
    // An older run whose rollback was a role does not say whether anything in it ran.
    const proven = ran.some((w) => !w.guessed || w.did);
    return proven && after.some((v) => work.verifies(v, host, since, 'answers'))
      ? 'verified'
      : 'not verified';
  };
  const endsOf = endsReached(doc, s);

  const out = new Map<string, HostOutcome>();
  const wrong = (host: string, p: Found | undefined, fallback: { node?: Ulid; msg?: string }) => {
    if (out.has(host)) return;
    // Ansible dropped it as unreachable, or the failure that ended it was UNREACHABLE.
    const unreachable = s.unreachable.includes(host) || p?.problem.status === 'unreachable';
    const step = stepOf(p?.node ?? fallback.node);
    const error = words(p?.problem.msg ?? fallback.msg);
    out.set(host, {
      name: host,
      outcome: unreachable ? 'unreachable' : 'failed',
      ok: false,
      ...(step ? { step } : {}),
      putBack: !unreachable && rolledBack(host),
      ...(error ? { error } : {}),
    });
  };
  for (const host of s.unreachable) wrong(host, first(host), {});
  for (const f of s.failures) {
    const own = f.node ? s.problems?.[f.node]?.[f.host] : undefined;
    wrong(f.host, f.node && own ? { node: f.node, problem: own } : first(f.host), f);
  }
  // A step with a target of its own went wrong on these: the flow sends on the hosts that arrived
  // there, not them. A host of the flow that is a target too is said by where the flow sent it.
  const targets = Object.entries(s.targetFailed ?? {}).sort(byStart);
  for (const [node, failed] of targets)
    for (const host of failed) {
      const problem = s.problems?.[node]?.[host];
      // Inside a subflow whose target's hosts go their own way, the step there has the problem.
      if (!endsOf.has(host)) wrong(host, problem ? { node, problem } : first(host), { node });
    }
  /** The step whose target failed, for a host that left it by a fail port with nothing done to it. */
  const byTarget = (host: string) => {
    const at = targets.find(([node]) => left(node, host, isFailPort));
    if (!at) {
      const none = Object.entries(s.targetEmpty ?? {}).find(([n]) => left(n, host, isFailPort));
      return none && { node: none[0], msg: none[1] };
    }
    const [node, failed] = at;
    const why = failed
      .map((h) => (s.problems?.[node]?.[h] ?? first(h)?.problem)?.msg)
      .find(Boolean);
    // AFS-571: a list a server took the controller out of: no "It failed on" and nothing after it.
    const on = failed.length ? `It failed on ${failed.join(', ')}` : 'It failed there';
    return { node, msg: `${on}${why ? `: ${why}` : ''}` };
  };
  for (const host of Object.keys(s.outcome)) {
    const ended = endedIn(host);
    const before = ended ? undefined : unreachedIn(host);
    const step = stepOf(before);
    if (before && step && !unrouted(host)) {
      const error = words(s.outcome[host]);
      out.set(host, {
        name: host,
        outcome: 'stopped',
        ok: false,
        step,
        stoppedWhere: work.of(before, host)?.ran ? 'in' : 'before',
        putBack: false,
        ...(error ? { error } : {}),
      });
      continue;
    }
    const p = ended ? undefined : (unrouted(host) ?? first(host));
    if (ended) wrong(host, undefined, { node: ended, msg: s.outcome[host] });
    else wrong(host, p, p ? {} : (byTarget(host) ?? { node: notLetOn(host) }));
  }

  // AFD-460: an end that stopped the run: its other hosts stopped before their next step.
  const ended = s.stoppedEarly || !!options.stopped || !!s.stoppedAll;
  /** The step a host was bound for when the run stopped: where a port it left by leads. */
  const boundFor = (host: string): Ulid | undefined => {
    for (const level of levels(doc))
      for (const e of level.edges ?? []) {
        if (!e?.from || !e.to || !s.nodes[e.from.node]?.[e.from.port]?.includes(host)) continue;
        const to = steps.get(e.to.node)?.node;
        if (
          to &&
          to.type !== 'end' &&
          !to.disabled &&
          !left(to.id, host) &&
          !s.problems?.[to.id]?.[host]
        )
          return to.id;
      }
    return undefined;
  };
  const ends = ended ? atEnds(doc, s, s.hosts) : undefined;
  // Ansible gave up on them with another host, and went on without them or ended.
  const dropped = new Set(s.dropped);
  const unchecked = new Set(Object.values(s.unchecked ?? {}).flat());
  const changed = s.changed ? new Set(Object.values(s.changed).flat()) : undefined;
  for (const host of s.hosts) {
    if (out.has(host)) continue;
    if (ended || dropped.has(host)) {
      const p = unrouted(host);
      if (p) {
        wrong(host, p, {});
        continue;
      }
      const failedEnd = ends?.bad.get(host);
      if (failedEnd) {
        wrong(host, undefined, { node: failedEnd });
        continue;
      }
      // AFD-493: at an end by one parallel branch, with steps of another still before it: it did
      // not go well, the run ended first.
      const atGood = ends?.good.has(host);
      const bound = s.stoppedAll || atGood ? boundFor(host) : undefined;
      if (!atGood || bound) {
        // The step the host had started, when the run does not name the one it was stopped in.
        const cutIn = [...steps.keys()].find((id) => work.of(id, host)?.cut);
        const at =
          (s.stoppedAll ? bound : undefined) ??
          s.running ??
          options.stoppedAt ??
          (work.told ? cutIn : undefined) ??
          bound ??
          // AFD-560: a run that ended by itself: the step it never got to, a rollback above all.
          (s.stoppedEarly && !options.stopped ? boundFor(host) : undefined);
        const step = stepOf(at);
        const w = at && work.told ? work.of(at, host) : undefined;
        const where = !step
          ? undefined
          : steps.get(at as Ulid)?.node.type === 'approval'
            ? 'at'
            : options.stoppedAfter
              ? 'after'
              : // Its work done, it may still wait there for the others (max_fail_percentage).
                w?.cut || (w?.ran && !left(at as Ulid, host))
                ? 'in'
                : 'before';
        out.set(host, {
          name: host,
          outcome: 'stopped',
          ok: false,
          ...(step ? { step } : {}),
          ...(where ? { stoppedWhere: where } : {}),
          putBack: false,
        });
        continue;
      }
    }
    const p = first(host);
    const putBack = !!p && rolledBack(host);
    const step = p ? stepOf(p.node) : undefined;
    const error = words(p?.problem.msg);
    out.set(host, {
      name: host,
      outcome: putBack
        ? 'failed'
        : !changed
          ? 'went well'
          : changed.has(host)
            ? 'changed'
            : // What a check skipped may change it: a run that did not look does not say so.
              unchecked.has(host)
              ? 'went well'
              : 'not changed',
      ok: true,
      ...(step ? { step } : {}),
      putBack,
      ...(p ? { handled: true as const } : {}),
      ...(error ? { error } : {}),
    });
  }
  // AFD-559: a host a step's own target names is on no way to an end. Its work done, it counts at the
  // end the run came to, when there is one that did not fail.
  const good = new Map(
    [...endsOf.values()].flat().flatMap((e) => (e.failed ? [] : [[e.id, e] as const])),
  );
  const own = [...effectiveTargets(modelOf(doc)).keys()];
  for (const h of out.values()) {
    const reached = endsOf.get(h.name);
    if (!reached && h.ok && good.size === 1 && own.some((id) => work.of(id, h.name)?.ran))
      h.end = [...good.values()][0];
    if (reached && h.outcome !== 'stopped') {
      // A host that failed is never counted at an end that did not fail (AFD-493).
      const end = reached.find((e) => e.failed) ?? (h.ok ? reached.at(-1) : undefined);
      if (end) h.end = end;
      if (!end || reached.length > 1) h.ends = reached;
    }
    const recovery = h.outcome === 'unreachable' ? undefined : recoveryOf(h.name);
    if (recovery) {
      h.rolledBack = true;
      // A run that did not record its hosts' work names the step it was stopped in: a rollback
      // under way there is after any check.
      const cut =
        !work.told && h.outcome === 'stopped' && !!h.step && rollbacks.includes(h.step.id);
      h.recovery = cut && recovery === 'verified' ? 'not verified' : recovery;
    }
  }
  const list = s.hosts.map((h) => out.get(h)).filter((h): h is HostOutcome => !!h);
  // Hosts named only by a failure or the outcome (a run that ended before their first result).
  for (const [name, h] of out) if (!s.hosts.includes(name)) list.push(h);
  for (const name of options.hosts ?? [])
    if (!out.has(name) && !s.hosts.includes(name))
      list.push({ name, outcome: 'not reached', ok: false, putBack: false });
  return list;
}

/**
 * AFS-362: a host's outcome in words, without its name: "failed at Apply config", "stopped before
 * Hold the host", "changed". A stopped host says where as the run's header does ("3 stopped before
 * the end (before Hold the host)"), so the host list and the header agree.
 */
export function outcomeText(h: Pick<HostOutcome, 'outcome' | 'step' | 'stoppedWhere'>): string {
  if (!h.step) return h.outcome;
  if (h.outcome === 'failed') return `failed at ${h.step.title}`;
  if (h.outcome === 'stopped') return `stopped ${h.stoppedWhere ?? 'before'} ${h.step.title}`;
  return h.outcome;
}

/**
 * AFD-460: one sentence for a run an end stopped for every host: the end, and how many hosts were
 * still going. Undefined when no end stopped it.
 */
export function stopAllText(
  doc: FlowDocument,
  summary: RunSummary,
  outcomes: HostOutcome[],
): string | undefined {
  const at = summary.stoppedAll?.node;
  if (!at) return undefined;
  const end = index(doc.nodes).get(at)?.node;
  const left = outcomes.filter((h) => h.outcome === 'stopped').length;
  const who =
    left === 0
      ? 'no host was still going'
      : `${left} ${left === 1 ? 'host was' : 'hosts were'} still going and went no further`;
  return `${end?.title || end?.key || 'An end'} stopped the run for every host: ${who}.`;
}

/** AFD-459: "rollback ran · recovery not verified": what a rollback left known, or undefined. */
export function recoveryText(h: Pick<HostOutcome, 'recovery'>): string | undefined {
  return h.recovery ? `rollback ran · recovery ${h.recovery}` : undefined;
}

export interface OutcomeCount {
  /** `end:<id>` for an end of the flow, else the fixed word. */
  key: string;
  /** The word shown: an end's result label or title, or the fixed word. */
  label: string;
  hosts: string[];
}

/**
 * AFD-459: the run's hosts counted once each by where they ended, so the counts add up to the
 * total ("5 devices: 2 upgraded · 1 rolled back · 2 skipped"). A host a rollback ran for is
 * "rolled back", also when it then reached a failed end: the end stays in its row; one whose
 * rollback failed, or that failed the check of its recovery, is "recovery failed" (AFD-559). The others are
 * counted by the end of the flow they reached (keyed by the end, shown by its label), and a host
 * without one by a fixed word: unreachable, stopped, not reached, failed, or unknown (it went
 * well and the run does not say where). Ends first, in the flow's order, then the fixed words.
 */
export function outcomeCounts(doc: FlowDocument, outcomes: readonly HostOutcome[]): OutcomeCount[] {
  const counts = new Map<string, OutcomeCount>();
  const add = (key: string, label: string, host: string) => {
    const c = counts.get(key) ?? { key, label, hosts: [] };
    counts.set(key, c);
    c.hosts.push(host);
  };
  for (const h of outcomes) {
    if (h.outcome === 'unreachable' || h.outcome === 'stopped' || h.outcome === 'not reached')
      add(h.outcome, h.outcome, h.name);
    else if (h.recovery === 'failed') add('recovery failed', 'recovery failed', h.name);
    else if (h.rolledBack) add('rolled back', 'rolled back', h.name);
    else if (h.end) add(`end:${h.end.id}`, h.end.label, h.name);
    else if (h.outcome === 'failed') add('failed', 'failed', h.name);
    else add('unknown', 'unknown', h.name);
  }
  const order = [
    ...doc.nodes.filter((n) => n.type === 'end').map((n) => `end:${n.id}`),
    'rolled back',
    'recovery failed',
    'failed',
    'unreachable',
    'stopped',
    'not reached',
    'unknown',
  ];
  return order.map((k) => counts.get(k)).filter((c): c is OutcomeCount => !!c);
}

/** AFD-459: the counts in a line: "5 hosts: 2 upgraded · 1 rolled back · 2 skipped". */
export function outcomeCountsText(counts: readonly OutcomeCount[], noun = 'host'): string {
  const total = counts.reduce((n, c) => n + c.hosts.length, 0);
  const parts = counts.map((c) => `${c.hosts.length} ${c.label}`);
  return `${total} ${noun}${total === 1 ? '' : 's'}${parts.length ? `: ${parts.join(' · ')}` : ''}`;
}
