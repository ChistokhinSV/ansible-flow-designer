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
import { purposeOf } from '../flow/format';
import { isFailPort } from '../flow/ports';
import type { FlowDocument, FlowNode, Ulid } from '../flow/types';
import type { RunProblem, RunSummary } from './events';
import { REDACTED } from './redact';

export type HostOutcomeKind =
  /** It went well and a task changed it (in a check run: would change it). */
  | 'changed'
  | 'not changed'
  /** It went well; the run does not say what changed (a run recorded before the designer did). */
  | 'went well'
  | 'failed'
  | 'unreachable'
  /** The run ended before the host reached an end (stopped, or stopped early). */
  | 'stopped'
  /** One of the run's hosts (`options.hosts`) the run never got to. */
  | 'not reached';

export interface HostOutcome {
  name: string;
  outcome: HostOutcomeKind;
  /** It went well: changed, not changed, went well, or failed and put back by a rollback. */
  ok: boolean;
  /** Where it went wrong (or, for a stopped host, the step it stopped at). */
  step?: { id: Ulid; key: string; title: string };
  /**
   * AFS-362: a stopped host's place against its `step`, in the words the run's header uses:
   * `before` the step it had not finished, `after` the step a failure pause was stopped at (it ran
   * it), `at` an approval it waited at. `outcomeText` says it.
   */
  stoppedWhere?: 'before' | 'after' | 'at';
  /**
   * A rollback step put it back as it was (`outcome` is then `failed`; `ok` is true only when the
   * rollback led to an end that did not fail).
   */
  putBack: boolean;
  /** It had a failure a wired fail port took on to an end that did not fail. */
  handled?: true;
  /** The first failed task's message for the host, masked and cut. */
  error?: string;
}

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
  /** A rollback step let it go by a port that is not a failure. */
  const rolledBack = (host: string) =>
    rollbacks.some((r) => left(r, host, (port) => !isFailPort(port)));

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
  for (const host of Object.keys(s.outcome)) {
    const p = unrouted(host) ?? first(host);
    wrong(host, p, { node: p ? undefined : notLetOn(host) });
  }

  const ended = s.stoppedEarly || !!options.stopped;
  const ends = ended ? atEnds(doc, s, s.hosts) : undefined;
  const changed = s.changed ? new Set(Object.values(s.changed).flat()) : undefined;
  for (const host of s.hosts) {
    if (out.has(host)) continue;
    if (ended) {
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
      if (!ends?.good.has(host)) {
        const at = s.running ?? options.stoppedAt;
        const step = stepOf(at);
        const where = !step
          ? undefined
          : steps.get(at as Ulid)?.node.type === 'approval'
            ? 'at'
            : options.stoppedAfter
              ? 'after'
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
            : 'not changed',
      ok: true,
      ...(step ? { step } : {}),
      putBack,
      ...(p ? { handled: true as const } : {}),
      ...(error ? { error } : {}),
    });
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
