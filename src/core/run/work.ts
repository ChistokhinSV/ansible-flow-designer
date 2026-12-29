// AFD-483, 484, 487, 488, 497: what a run proves about each step on each host. One reading of the
// run for every word said of a host afterwards (effect, recovery, rollback ran), so none of them
// can claim more than the run showed.
//
// The rules:
//   a step WORKED on a host    a task of its own ran there. Routing, a stub's TODO, a skipped task
//                              and the result of a run_once task on another host are no work.
//   a step was CUT OFF         the host started it, and it never got to its end there.
//   a check VERIFIES a host    it worked there, got to its end, no task of it failed (an ignored or
//                              rescued failure is one), and it started after the last change (or
//                              rollback) ended there. When the order is not known, it verifies nothing.
//   a check's OWN CHANGE       is a change like any other (AFD-509): the check verifies the host only
//                              when a later task of it looked at the host and changed nothing. A
//                              command never says whether it changed anything: when it is all the
//                              check did on the host, the author's mark says it is the check;
//                              beside other tasks only `changed_when` or a later look can tell.
//                              What a task did or saw on another machine (a report written on the
//                              controller) is neither a change of the host nor a look at it: a
//                              check with such a task has to have looked at the host as well. Nor
//                              do a ping and a plain wait look at anything: a check of nothing
//                              else verifies no change (AFD-518). It does verify a recovery, where
//                              the host answering again is what there is to see.
//   a step may have CHANGED it a task of it ran there that reported a change, failed, lost the
//                              host, or belongs to a module whose report proves nothing (shell, a
//                              change decided by changed_when); or the step was cut off. A task
//                              left running in the background has no end until async_status sees it,
//                              and one that ran over its timeout has none: it may still be going.
//
// The summarizer (events.ts) records this per host as the run goes (`RunSummary.work`). A summary
// without it (an older run, or one put together by hand) is read from the ports the hosts left by
// and the flow, and what that cannot prove is not claimed.
import { workTargets } from '../engine/targets';
import { type FlowModel, modelOf } from '../flow/model';
import { isFailPort } from '../flow/ports';
import type { FlowDocument, FlowNode, ImplBinding, Ulid } from '../flow/types';
import type { RunSummary } from './events';
import { impactOf } from './impact';

/** What the hosts of a group have in common at one step. */
export interface WorkGroup {
  hosts: string[];
  /** Where the step starts and ends for them in the run's order (a counter, not a time). */
  first: number;
  last: number;
  /** A task of the step ran there and did not fail. */
  did?: true;
  /** A task of it failed or lost the host, also when the failure was ignored or rescued. */
  bad?: true;
  /** A task of it ran that may have changed the host. */
  trace?: true;
  /** Such a task ran for real, in a check run. */
  real?: true;
  /** The host got to the step's end (it was routed on, or the step passed it by). */
  done?: true;
  /** The host started the step and did not get to its end. */
  cut?: true;
  /** A task of it was left running (in the background, or at its timeout), and nothing saw it end. */
  going?: true;
  /**
   * AFD-509: a task that may have changed the host, and no later task of the step looked at it.
   * `command`: it is a module that cannot say whether it changed anything. `away`: it worked on
   * another machine, and nothing of the step looked at the host yet.
   */
  open?: 'changed' | 'command' | 'away';
  /** A task of the step looked at the host and changed nothing. */
  looked?: true;
  /** How many of its tasks worked on the host itself (an assert or a set_fact does not). */
  acts?: number;
  /** AFD-518: a task of it pinged or waited, and none read the host's facts; or one did. */
  touch?: 'waited' | 'read';
}

export interface RunWork {
  /**
   * The events say everything this reads (when a host starts a step, what a report leaves out). A
   * run read without them (AWX, an older callback) leaves more unknown.
   */
  told?: true;
  /** AFD-509: the groups say `open`, `looked` and `acts`; a run kept from before does not. */
  looks?: true;
  /** R5T5-1: `done` is said at a step's end only; a run kept from before may say it at its start. */
  ends?: true;
  /** Per step; `''` holds the work no step can be named for. */
  steps: Record<Ulid, WorkGroup[]>;
}

/** Ansible's own modules that change nothing on a device, by their short names. */
const HARMLESS = new Set([
  'add_host',
  'assert',
  'debug',
  'fail',
  // It writes only on the controller.
  'fetch',
  'gather_facts',
  'group_by',
  'import_role',
  'import_tasks',
  'include_role',
  'include_tasks',
  'include_vars',
  'meta',
  'pause',
  'set_fact',
  'set_stats',
  'setup',
  'slurp',
  'stat',
  'validate_argument_spec',
  'wait_for',
  'wait_for_connection',
]);
/** Those that are the frame of other tasks: running one is no work of a step. */
const FRAME = new Set([
  'add_host',
  'group_by',
  'import_role',
  'import_tasks',
  'include_role',
  'include_tasks',
  'include_vars',
  'meta',
  'set_stats',
]);

/** Those that say nothing of a device as it is now: they only wait, gather or judge what was read. */
const NO_LOOK = new Set([
  'assert',
  'async_status',
  'debug',
  'fail',
  'gather_facts',
  'pause',
  'ping',
  'set_fact',
  'setup',
  'validate_argument_spec',
  'wait_for_connection',
]);

const shortName = (ref: string) => ref.trim().split('.').at(-1) ?? '';
const builtin = (ref: string) => /^\s*((ansible\.(builtin|legacy)\.)?[a-z0-9_]+)\s*$/.test(ref);

/** AFD-518: what a task without a look did: it pinged or waited, or it read the host's facts. */
export const touchOf = (action: string): 'waited' | 'read' | undefined => {
  const name = shortName(action);
  if (name === 'win_ping') return 'waited';
  if (!builtin(action)) return undefined;
  if (['pause', 'ping', 'wait_for_connection'].includes(name)) return 'waited';
  return ['gather_facts', 'setup'].includes(name) ? 'read' : undefined;
};

export const isFrame = (action: string): boolean => builtin(action) && FRAME.has(shortName(action));

/** A task that only works for the playbook around it unless it is the step itself. */
export const isAside = (action: string): boolean =>
  builtin(action) && ['debug', 'set_fact'].includes(shortName(action));

/** A module that changes nothing on a device: Ansible's own, and any `_facts` or `_info` module. */
export const isHarmless = (action: string): boolean =>
  (builtin(action) && HARMLESS.has(shortName(action))) || /_(facts|info)$/.test(shortName(action));

/** A module that does what it is given: its "not changed" proves nothing. */
export const isOpaque = (action: string): boolean =>
  /^(raw|script|expect|uri|win_uri|psexec|telnet|command|shell)$|_(command|shell)$/.test(
    shortName(action),
  );

/**
 * Ansible's modules that work on the machine they run on and on nothing else: delegated, they say
 * nothing of the device. A command, uri, wait_for and the modules of a collection may reach it from
 * the controller, as those of most network devices do. By full name, or a short one of these.
 */
const HERE_ONLY = new Set([
  'apt',
  'apt_key',
  'apt_repository',
  'assemble',
  'blockinfile',
  'copy',
  'cron',
  'deb822_repository',
  'debconf',
  'dnf',
  'dnf5',
  'dpkg_selections',
  'fetch',
  'file',
  'find',
  'get_url',
  'getent',
  'git',
  'group',
  'hostname',
  'iptables',
  'known_hosts',
  'lineinfile',
  'mount_facts',
  'package',
  'package_facts',
  'pip',
  'reboot',
  'replace',
  'rpm_key',
  'service',
  'service_facts',
  'slurp',
  'stat',
  'subversion',
  'systemd',
  'systemd_service',
  'sysvinit',
  'tempfile',
  'template',
  'unarchive',
  'user',
  'yum',
  'yum_repository',
]);
export const isHereOnly = (action: string): boolean =>
  builtin(action) && HERE_ONLY.has(shortName(action));

/** Tasks that run on the controller alone: their result says nothing of the host. */
const ON_CONTROLLER = new Set([...FRAME, 'assert', 'debug', 'fail', 'pause', 'set_fact']);

/**
 * Whether a task's result shows that the host answered: it went well on the host itself, or a
 * command there ended with a code. `elsewhere`: the task worked on another machine.
 */
export function answersFrom(
  e: { status?: string; action?: string; rc?: unknown; on?: string; files?: boolean },
  elsewhere: boolean,
): boolean {
  const action = e.action ?? '';
  if (elsewhere || e.on || !action || (e.files && isHereOnly(action))) return false;
  if (builtin(action) && (ON_CONTROLLER.has(shortName(action)) || /validate_arg/.test(action)))
    return false;
  // Filters and tests of data, run on the controller under a module's name.
  if (/^ansible\.utils\.(?!cli_parse$)/.test(action)) return false;
  return e.status === 'ok' || (e.status === 'failed' && typeof e.rc === 'number');
}

/** AFD-509: a task that works on the device itself, to change it or to look at it. */
export const isOnDevice = (action: string): boolean =>
  !(
    (builtin(action) && (FRAME.has(shortName(action)) || NO_LOOK.has(shortName(action)))) ||
    shortName(action) === 'win_ping'
  );

/**
 * The tasks the generator puts around a step's own: `[key] route ok_hosts`, `[key] TODO`. The
 * step's own task is `[key] Title`.
 */
export const isGenerated = (task: string): boolean =>
  /^\[[^\]]*\] (TODO( outputs)?$|route |keep |count the |arriving$|no host arrived$|target |outputs from the target|failure from the target|check the script printed JSON$|the run-once result fails every host$|the run stops here$|the run goes on when |run the handlers it notified$|its failed hosts go on by their port$|stop the run for every host$|max_fail_percentage |record inputs$|condition could not be evaluated$)/.test(
    task,
  );

/**
 * R5T5-1: those that put a host in a group before the step's work: it is not through the step by
 * them, also where they were skipped. A host cut off in the work would else read as never touched.
 */
const STARTS =
  /^\[[^\]]*\] (keep this batch from the work |count the hosts it starts on$|target is here$)/;
/** A group_by of the generator that sends a host on, past the step's work. */
export const endsStep = (task: string): boolean => isGenerated(task) && !STARTS.test(task);

/** One step on one host, as the run shows it. */
export interface HostWork {
  id: Ulid;
  /** NaN when the run does not say: such a step is neither before nor after another. */
  first: number;
  last: number;
  /** It worked there, or was cut off there: the step ran for the host. */
  ran: boolean;
  did: boolean;
  bad: boolean;
  trace: boolean;
  real: boolean;
  done: boolean;
  cut: boolean;
  open?: 'changed' | 'command' | 'away';
  looked: boolean;
  acts: number;
  touch?: 'waited' | 'read';
  /** Read from the ports and the flow: the run did not record this step's work. */
  guessed: boolean;
}

/** The end of the last of these steps; NaN (after everything) when one of them has no place. */
export const lastOf = (steps: readonly HostWork[]): number =>
  steps.length ? Math.max(...steps.map((w) => w.last)) : Number.NEGATIVE_INFINITY;

const isRolling = (n: FlowNode) => !!n.subflow?.nodes?.length && n.settings?.rolling !== undefined;

const keywordsOf = (impl: ImplBinding) => (impl.keywords ?? {}) as Record<string, unknown>;

/** One command that shows something and writes it nowhere: the callback's SHOWS. */
const SHOWS = /^\s*(show|display)\s(?!.*\|\s*(redirect|append|tee|save|file)\b)[^\n;>]*$/i;

/** A module step that only reads, by its module or its arguments: it cannot change the device. */
function onlyReads(impl: ImplBinding): boolean {
  if (impl.kind !== 'module') return false;
  const name = shortName(impl.ref);
  if (/^(include|import)_(tasks|role)$/.test(name)) return false;
  if (isHarmless(impl.ref)) return true;
  const params = impl.params && typeof impl.params === 'object' ? impl.params : {};
  if (name === 'uri' || name === 'win_uri')
    return /^(GET|HEAD|OPTIONS)$/i.test(String(params.method ?? 'GET'));
  if (!name.endsWith('_command') || name === 'win_command') return false;
  const given = params.commands ?? params.command;
  const commands = Array.isArray(given) ? given : given === undefined ? [] : [given];
  return (
    commands.length > 0 &&
    commands.every((c) => {
      const text = c && typeof c === 'object' ? (c as { command?: unknown }).command : c;
      return typeof text === 'string' && SHOWS.test(text);
    })
  );
}

/** A wait_for with nothing to wait for: a pause. */
function onlyWaits(impl: ImplBinding): boolean {
  if (impl.kind !== 'module' || shortName(impl.ref) !== 'wait_for') return false;
  const params = (impl.params ?? {}) as Record<string, unknown>;
  return !params.port && !params.path;
}

/** AFD-518: what a step of one task did when it neither looked nor changed anything. */
const touchIn = (impl: ImplBinding | null | undefined) =>
  impl?.kind !== 'module' ? undefined : onlyWaits(impl) ? 'waited' : touchOf(impl.ref);

/** A step whose tasks the flow does not show: what they do is only in the run. */
const hidesTasks = (impl: ImplBinding) =>
  impl.kind === 'role' ||
  impl.kind === 'playbook' ||
  (impl.kind === 'module' && /^(include|import)_(tasks|role)$/.test(shortName(impl.ref)));

/** AFD-509: whether these parts of a check leave a change of its own that it did not look at. */
function leavesChange(parts: readonly HostWork[]): boolean {
  const acts = parts.reduce((sum, w) => sum + w.acts, 0);
  return parts.some(
    (w) =>
      !!w.open &&
      !(w.open === 'command' && acts === 1) &&
      !parts.some((p) => p.looked && (w.open === 'away' || p.first > w.last)),
  );
}

export interface WorkReader {
  /** The run recorded its work in full: a step without any never started for the host. */
  told: boolean;
  /** One step on one host; a subflow is the steps inside it together. Undefined: nothing there. */
  of(id: Ulid, host: string): HostWork | undefined;
  /** Everything that may have changed the host in this mode. */
  changes(host: string, mode: 'check' | 'real'): HostWork[];
  /** Whether a step under way there may change the host (a step a stop names). */
  mayAct(id: Ulid, mode: 'check' | 'real'): boolean;
  /**
   * Whether this check verifies the host, when it has to start after `since`. AFD-518: one that
   * only pinged or waited proves the host answers (`answers`), and nothing of a change on it.
   */
  verifies(id: Ulid, host: string, since: number, enough?: 'look' | 'answers'): boolean;
  /** The step and, for a subflow, those inside it. */
  within(id: Ulid): Ulid[];
}

export function readWork(doc: FlowDocument, summary: RunSummary): WorkReader {
  const model: FlowModel = modelOf(doc);
  const impact = impactOf(doc);
  const ids = (steps: { id: Ulid }[]) => new Set(steps.map((s) => s.id));
  const unknown = ids(impact.unknown);
  const forReal = ids(impact.runsInCheck);
  const targets = workTargets(model);
  const told = !!summary.work?.told;
  const recorded = new Map<Ulid, Map<string, WorkGroup>>();
  for (const [id, groups] of Object.entries(summary.work?.steps ?? {})) {
    const byHost = new Map<string, WorkGroup>();
    for (const g of groups) for (const h of g.hosts) byHost.set(h, g);
    recorded.set(id, byHost);
  }

  const left = (id: Ulid, host: string, port: (p: string) => boolean = () => true) =>
    [summary.nodes[id], summary.exits?.[id]].some((byPort) =>
      Object.entries(byPort ?? {}).some(([p, hosts]) => port(p) && hosts.includes(host)),
    );
  const nodeOf = (id: Ulid) => model.nodes.get(id)?.node;

  /**
   * What a step's work left on the host unseen, for a run whose events do not say it: from the
   * flow, and whether the step reported a change (AFD-509).
   */
  const leftBy = (
    impl: ImplBinding | null | undefined,
    reported: boolean,
    trace: boolean,
  ): Pick<HostWork, 'open' | 'looked' | 'acts' | 'touch'> => {
    if (!impl) return { looked: false, acts: 0 };
    const touch = touchIn(impl);
    if (touch) return { looked: false, acts: 0, touch };
    const acts = 1;
    // A step that works elsewhere looked at nothing here; where it changed something, it may be
    // the device itself by another name.
    const keywords = keywordsOf(impl);
    if (
      impl.kind === 'module' &&
      isHereOnly(impl.ref) &&
      ('delegate_to' in keywords || 'connection' in keywords)
    )
      return { open: trace ? 'changed' : 'away', looked: false, acts };
    const seen = {
      looked: impl.kind !== 'module' || (isOnDevice(impl.ref) && !onlyWaits(impl)),
      acts,
    };
    if (hidesTasks(impl)) return trace ? { open: 'changed', looked: false, acts } : seen;
    if (onlyReads(impl)) return seen;
    const decided = 'changed_when' in keywordsOf(impl);
    const command = impl.kind === 'script' || isOpaque(impl.ref);
    if (command && !decided) return { open: 'command', looked: false, acts };
    // A module that can tell and was not let: what it did is not known.
    return reported || (decided && !command) ? { open: 'changed', looked: false, acts } : seen;
  };

  /** A step the run did not record the work of, from the ports and the flow. */
  const guess = (id: Ulid, node: FlowNode, host: string): HostWork | undefined => {
    const out = left(id, host);
    const failed =
      left(id, host, isFailPort) ||
      !!summary.problems?.[id]?.[host] ||
      (summary.failures ?? []).some((f) => f.node === id && f.host === host);
    if (!out && !failed) return undefined;
    const skipped = !failed && !!summary.skipped?.[id]?.includes(host);
    const impl = node.impl;
    const keywords = impl ? keywordsOf(impl) : {};
    // A step known by what the flow says of it: one task, whose failure is seen, on each host.
    const plain =
      !!impl &&
      !hidesTasks(impl) &&
      !targets.has(id) &&
      !('run_once' in keywords) &&
      !('ignore_errors' in keywords);
    const says =
      !!impl &&
      !hidesTasks(impl) &&
      !unknown.has(id) &&
      !('changed_when' in keywords) &&
      !isOpaque(impl.ref);
    // Beside recorded work, a step known only by its ports ran in another segment of the run:
    // `changed` may not speak for it.
    const changed = !summary.changed || !!summary.work || !!summary.changed[id]?.includes(host);
    const trace = !!impl && !skipped && !onlyReads(impl) && (failed || changed || !says);
    // Times and the recorded order do not compare: beside recorded steps, its place is not known.
    const start = summary.work ? undefined : summary.timings?.[id]?.start;
    const going = Number(keywords.async ?? 0) !== 0 && Number(keywords.poll) === 0;
    return {
      id,
      first: start ?? Number.NaN,
      last: going ? Number.POSITIVE_INFINITY : (start ?? Number.NaN),
      ran: !skipped,
      did: !skipped && !failed && plain,
      bad: failed,
      trace,
      real: trace && (forReal.has(id) || unknown.has(id) || (!!impl && hidesTasks(impl))),
      done: out,
      cut: false,
      ...(skipped ? { looked: false, acts: 0 } : leftBy(impl, changed, trace)),
      ...(going ? { open: 'changed' } : {}),
      guessed: true,
    };
  };

  /** Whether the step reported a change; in a rolling subflow the run says it of the subflow. */
  const reportedAt = (id: Ulid | undefined, host: string): boolean => {
    if (!summary.changed || !id) return !summary.changed;
    const up = model.levels.get(model.nodes.get(id)?.level ?? '')?.parent;
    return !!summary.changed[id]?.includes(host) || reportedAt(up, host);
  };

  /** What a recorded step left unseen: its own events say it, or the flow where they cannot. */
  const leftAt = (id: Ulid, host: string, g: WorkGroup) => {
    if (g.going) return { open: 'changed' as const, looked: false, acts: g.acts ?? 1 };
    const impl = nodeOf(id)?.impl;
    const plain = !!impl && !hidesTasks(impl);
    // A task of a role that hides its changed_when is known only where the events say so.
    if (summary.work?.looks && (told || !plain))
      return {
        open: g.open,
        looked: !!g.looked,
        acts: g.acts ?? 0,
        touch: g.touch ?? (plain && (g.did || g.bad) ? touchIn(impl) : undefined),
      };
    if (!g.did && !g.bad) return { looked: false, acts: 0 };
    return leftBy(impl, reportedAt(id, host), !!g.trace);
  };

  /**
   * R5T5-1: a run kept from before `ends`: a host that nothing sent on from a step with a limit, or
   * with a target nobody left, may have been cut off in it.
   */
  const early = (id: Ulid, host: string): boolean =>
    !summary.work?.ends &&
    ((nodeOf(id)?.settings?.max_fail_percentage !== undefined && !left(id, host)) ||
      (targets.has(id) && !summary.nodes[id] && !summary.exits?.[id]));

  const recordedAt = (id: Ulid, host: string): HostWork | undefined => {
    const kept = recorded.get(id)?.get(host);
    if (!kept) return undefined;
    const g =
      kept.done && early(id, host) ? { ...kept, done: undefined, cut: true as const } : kept;
    return {
      id,
      first: g.first,
      // Nothing starts after a change that may still be going.
      last: g.going ? Number.POSITIVE_INFINITY : g.last,
      ran: !!(g.did || g.bad || g.cut),
      did: !!g.did,
      bad: !!g.bad,
      trace: !!g.trace,
      real: !!g.real,
      done: !!g.done,
      cut: !!g.cut,
      ...leftAt(id, host, g),
      guessed: false,
    };
  };

  const mayAct = (id: Ulid, mode: 'check' | 'real'): boolean => {
    const node = nodeOf(id);
    if (!node || node.disabled) return false;
    if (node.subflow?.nodes?.length) return node.subflow.nodes.some((n) => mayAct(n.id, mode));
    const impl = node.impl;
    if (!impl || onlyReads(impl)) return false;
    return mode === 'real' || forReal.has(id) || unknown.has(id) || hidesTasks(impl);
  };

  /** The play of a rolling subflow as one: work in it that no inner step can be named for. */
  const rollingAt = (id: Ulid, host: string): HostWork | undefined => {
    const own = recordedAt(id, host);
    if (own) return own;
    if (told || recorded.get(id)?.size) return undefined;
    const timing = summary.timings?.[id];
    const problem = !!summary.problems?.[id]?.[host];
    const out = left(id, host);
    // The batches a stopped run got to are not known: every host may have been in one.
    if (!out && !problem && !timing) return undefined;
    const start = summary.work ? undefined : timing?.start;
    return {
      id,
      first: start ?? Number.NaN,
      last: start ?? Number.NaN,
      ran: true,
      did: false,
      bad: problem,
      trace: mayAct(id, 'real'),
      real: mayAct(id, 'check'),
      done: out,
      cut: !out,
      ...(mayAct(id, 'real') ? { open: 'changed' as const } : {}),
      looked: false,
      acts: 0,
      guessed: true,
    };
  };

  const within = (id: Ulid): Ulid[] => {
    const inner = nodeOf(id)?.subflow?.nodes ?? [];
    return [id, ...inner.flatMap((n) => within(n.id))];
  };

  /** A step without steps inside. */
  const leaf = (id: Ulid, host: string): HostWork | undefined => {
    const node = nodeOf(id);
    if (!node || node.disabled || node.type !== 'task') return undefined;
    const w = recordedAt(id, host) ?? guess(id, node, host);
    // AFD-513: Ansible gives up on a task at its timeout, and the device may go on with it.
    if (w && left(id, host, (p) => p === 'timeout')) w.last = Number.POSITIVE_INFINITY;
    return w;
  };

  const of = (id: Ulid, host: string): HostWork | undefined => {
    const node = nodeOf(id);
    if (!node?.subflow?.nodes?.length) return leaf(id, host);
    const all: HostWork[] = [];
    for (const inner of within(id)) {
      const n = nodeOf(inner);
      const w = n && isRolling(n) ? rollingAt(inner, host) : leaf(inner, host);
      if (w) all.push(w);
    }
    const parts = all.filter((w) => w.ran);
    if (!parts.length) return undefined;
    const some = (is: (w: HostWork) => boolean) => parts.some(is);
    return {
      id,
      first: Math.min(...parts.map((w) => w.first)),
      last: lastOf(parts),
      ran: true,
      did: some((w) => w.did),
      bad: some((w) => w.bad),
      trace: some((w) => w.trace),
      real: some((w) => w.real),
      done: left(id, host) && parts.every((w) => w.done),
      cut: some((w) => w.cut),
      ...(leavesChange(parts) ? { open: 'changed' } : {}),
      looked: some((w) => w.looked),
      acts: parts.reduce((sum, w) => sum + w.acts, 0),
      touch: some((w) => w.touch === 'read')
        ? 'read'
        : some((w) => w.touch === 'waited')
          ? 'waited'
          : undefined,
      guessed: some((w) => w.guessed),
    };
  };

  const changes = (host: string, mode: 'check' | 'real'): HostWork[] => {
    const out: HostWork[] = [];
    const unnamed = recordedAt('', host);
    if (unnamed && (mode === 'real' ? unnamed.trace : unnamed.real)) out.push(unnamed);
    for (const [id, { node }] of model.nodes) {
      if (node.disabled) continue;
      const w = isRolling(node)
        ? rollingAt(id, host)
        : node.subflow?.nodes?.length
          ? undefined
          : leaf(id, host);
      if (!w?.ran) continue;
      // In a check, a step that runs for real, or whose effect no one knows, counts as in a real run.
      const asReal = mode === 'real' || forReal.has(id) || unknown.has(id);
      const opaque = unknown.has(id) && !(node.impl && onlyReads(node.impl));
      if (
        (asReal ? w.trace || (opaque && (w.did || w.bad)) : w.real) ||
        (w.cut && mayAct(id, mode))
      )
        out.push(w);
    }
    return out;
  };

  const verifies: WorkReader['verifies'] = (id, host, since, enough = 'look') => {
    const node = nodeOf(id);
    const w = node && !node.disabled ? of(id, host) : undefined;
    if (!w?.did || w.bad || w.cut || !w.done) return false;
    // AFD-509: what the check itself did last is not checked by it.
    if (leavesChange([w])) return false;
    if (enough === 'look' && w.touch === 'waited' && !w.looked && !w.acts) return false;
    // It left by a port that is not a failure. A host the step only worked on (its own target)
    // leaves by none.
    if (left(id, host) && !left(id, host, (p) => !isFailPort(p))) return false;
    // NaN on either side is false: an order that is not known verifies nothing.
    return w.first > since;
  };

  return { told, of, changes, mayAct, verifies, within };
}
