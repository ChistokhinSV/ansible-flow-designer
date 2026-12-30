// Option A code generation (handoff 05, ADR-0003, ADR-0009): one playbook per flow level, one play
// per node, host sets routed between plays with group_by, and a final outcome play that fails the
// hosts left on open ports or failed end nodes (no host ever fails inside a node play).

import { readBackslashes } from '../flow/backslashes';
import {
  bubbles,
  type LevelTaken,
  levelTaken,
  portKey,
  unreachableBubbles,
} from '../flow/bubbling';
import { DisabledStepError, withoutDisabled } from '../flow/bypass';
import {
  capturedOutputs,
  captureTaskName,
  groupPart,
  outputVar,
  registerName,
} from '../flow/dataNames';
import { enclosing } from '../flow/dataRefs';
import { portAccepted } from '../flow/decisions';
import { limitIsHandled, limitPerBatch } from '../flow/failLimit';
import { flowOutputExpr } from '../flow/flowOutputs';
import { privilegeOf } from '../flow/inherit';
import { conditionExpr, conditionMayBeText, unwrapped } from '../flow/jinja';
import { FlowPaths, runsPlaybook } from '../flow/joins';
import { isIncludeTasks, othersWait, runsHiddenTasks } from '../flow/lastHosts';
import { localFileOf } from '../flow/localFiles';
import { buildModel, type FlowModel, type Level, ROOT } from '../flow/model';
import { notifiersOf, reportsChange } from '../flow/notify';
import { ownWay } from '../flow/ownWay';
import { isFailPort, legalPorts, portsFor } from '../flow/ports';
import { rollingObstacles } from '../flow/rolling';
import { scriptParams } from '../flow/script';
import { planSegments, type Segment } from '../flow/segments';
import type { Edge, FlowDocument, FlowNode, Ulid } from '../flow/types';
import type { Finding } from '../flow/validate';
import { STOP_MARK } from '../run/events';
import { plainText } from '../view/markdown';
import {
  bindingTask,
  inputVars,
  jinjaValue,
  runOnceFailure,
  runsOnce,
  scriptOutput,
  scriptOutputCheck,
  sharesRunOnceFailure,
  sourceExpr,
  stubFacts,
} from './binding';
import { recordInputsTask } from './recordInputs';
import { mayBeEmpty, workTargets } from './targets';
import type {
  Engine,
  GeneratedFile,
  GenerateOptions,
  GenerateResult,
  HostTerm,
  PlanStep,
  PlayRange,
  Route,
  RunPlan,
  SegmentFile,
} from './types';
import { checksum, jinjaLiteral, timeoutValue } from './util';
import {
  Comment,
  comment,
  commentLine,
  flow,
  type Out,
  type OutMap,
  oneLine,
  writeBlock,
} from './yamlWriter';

export const CHECKSUM_PREFIX = '# Checksum: ';
/**
 * AFD-460: the group an end that stops the run puts every host in. A play that starts afterwards
 * excludes it, so it takes no host; a rolling play, whose hosts were fixed when it started, tests
 * it before each step. The outcome play does not exclude it: every host is still recorded.
 */
export const STOP_GROUP = 'afd_stop_all';
const STOPPED = `groups['${STOP_GROUP}'] | default([]) | length > 0`;
const GOING = `groups['${STOP_GROUP}'] | default([]) | length == 0`;

/**
 * The run's hosts in the order the flow was given them. A routing group holds its hosts in the
 * order the forks answered group_by, and a play runs its hosts in the order of its pattern: a
 * run_once task or a serial batch then began with another host by chance.
 */
export const ORDER_GROUP = 'afd_order';

interface LevelCtx {
  level: Level;
  /** Keys of the enclosing subflow nodes, outermost first. */
  path: string[];
  file: string;
  /** Host pattern of a start node (root) or of the subflow's entry (inner levels). */
  entry: string;
  parent?: { node: FlowNode; ctx: LevelCtx };
}

/** Every line break YAML (1.1 and 1.2) knows: a Note's text is split on all of them (AFD-66). */
const LINE_BREAK = /\r\n|[\r\n\u0085\u2028\u2029]/;

interface Chunk {
  node?: Ulid;
  lines: string[];
}

interface OutcomeEntry {
  order: number;
  groups: string[];
  name: string;
  msg: string;
}

/** A segment build: the segment and the whole flow's outcome (failed only in leaf segments). */
interface SegmentRun {
  seg: Segment;
  /** Routing groups carried past its gate, and those the segment before carried (branchGroups). */
  carry: string[];
  restore: string[];
  /** Subflows without a level file, as the whole flow's build found them. */
  bare: ReadonlySet<Ulid>;
  outcome: OutcomeEntry[];
}

/** What is asked of max_fail_percentage, as Jinja: `over`, at the end of the step's play. */
interface FailLimit {
  limit: number;
  /** The group of the hosts the step failed. */
  failedHere: string;
  count: string;
  over: string;
  /** Hosts it is a share of, where those are not all of the step (AFD-562). */
  total?: string;
  /** The group of the hosts the step started on, where its own count misses the lost ones. */
  started?: string;
  /** The same with the lost hosts, asked in the play of the next batch or after the step. */
  all?: string;
  totalAll?: string;
  overAll?: string;
  /** Per batch: the last one, asked after the step. */
  last?: { count: string; total: string; over: string };
}

class Generator {
  private readonly model: FlowModel;
  private readonly findings: Finding[] = [];
  private readonly routes: Record<string, Route> = {};
  private readonly outcome: OutcomeEntry[] = [];
  private readonly targets = new Map<string, string>();
  private readonly takenOf = new Map<Level, LevelTaken>();
  private readonly files: { ctx: LevelCtx; chunks: Chunk[] }[] = [];
  private order = 0;
  private todo = false;
  /** Approvals a local run passes unless afd_approvals says otherwise (AFD-21). */
  private approvals: string[] = [];
  /** Work nodes that run on an inventory_target (AFD-14). */
  private readonly overrides: Map<Ulid, string>;
  /** AFD-562: the groups of hosts that failed in subflows whose target's hosts go their own way. */
  private readonly failedInPlays: { group: string; node: FlowNode; ctx: LevelCtx }[] = [];
  /** Where the outcome and the list above stood when a subflow with such hosts began. */
  private readonly begun = new Map<Ulid, { outcome: number; plays: number }>();
  private paths?: FlowPaths;
  /** AFD-114: the plays of a scenario build, as the simulator runs them. */
  private readonly steps: PlanStep[] = [];
  private startInput?: string;
  /** The rolling subflow whose play the steps are blocks of (AFD-55): events land on it. */
  private rollingSub?: Ulid;
  /** Subflows whose hosts reach no step in them: their level would be an empty playbook. */
  readonly bare = new Set<Ulid>();
  /** The routing groups each top-level step reads, with those of the steps inside it. */
  private readonly reads = new Map<Ulid, Set<string>>();
  /** AFD-460: the flow has an end that stops the run: only then do plays carry the test. */
  private readonly stops: boolean;
  /** AFD-560: group names two steps would share: each then takes a name of its own. */
  private readonly clashes: Set<string>;
  /** Steps whose work depends on which host comes first; empty: the code keeps no order. */
  private readonly ordered: ReadonlySet<Ulid>;

  constructor(
    private readonly doc: FlowDocument,
    private readonly opts: GenerateOptions,
    private readonly segment?: SegmentRun,
    /** The gates that hold hosts back from a top-level step: its level file knows them. */
    private readonly holds?: ReadonlyMap<Ulid, string[]>,
  ) {
    this.model = buildModel(doc);
    this.overrides = workTargets(this.model);
    this.stops = [...this.model.nodes.values()].some((n) => stopsRun(n.node));
    this.clashes = this.sharedNames();
    this.ordered = this.orderedSteps();
  }

  /** The steps that need the order, but those the start leads to: they run on its own pattern. */
  private orderedSteps(): Set<Ulid> {
    const first = new Set<Ulid>();
    const root = this.model.levels.get(ROOT);
    const start = root?.nodes.find((n) => n?.type === 'start')?.id;
    for (const e of root?.edges ?? []) {
      if (!start || e?.from?.node !== start) continue;
      for (let at: Ulid | undefined = e.to?.node; at && !first.has(at); ) {
        const node: FlowNode | undefined = this.model.nodes.get(at)?.node;
        // Hosts of its own are not in the order of the start pattern.
        if (node && ownWay(node)) break;
        first.add(at);
        at = node?.subflow?.boundary?.in;
      }
    }
    const out = new Set<Ulid>();
    // A stub does nothing the order could change, but which hosts share a batch decides its limit.
    const matters = this.opts.stubAll
      ? ({ settings: s }: FlowNode) =>
          s?.serial !== undefined && (s.max_fail_percentage ?? 100) < 100
      : hostOrderMatters;
    for (const { node } of this.model.nodes.values())
      if (matters(node) && !first.has(node.id) && !this.overrides.has(node.id)) out.add(node.id);
    return out;
  }

  /**
   * A play's hosts: without those of a run an end stopped (AFD-460), and for a step that needs it
   * in the run's order. The groups stay in the pattern beside the order, and the last term keeps
   * only their hosts, so the play has the same hosts whatever ORDER_GROUP holds. `not`: those that
   * wait at an approval this step must not overtake. `keep`: localhost is in the play too, never
   * beside the order, whose last term would take it out again.
   */
  private pattern(
    hosts: string,
    { node, not = [], keep = false }: { node?: Ulid; not?: readonly string[]; keep?: boolean } = {},
  ): Out {
    const terms = [
      ...(this.orderedTerms(hosts, node) ?? [hosts]),
      ...(keep ? [KEEPER] : []),
      ...not,
    ];
    if (this.stops) terms.push(`!${STOP_GROUP}`);
    return terms.length > 1 ? flow(terms) : hosts;
  }

  private orderedTerms(hosts: string, node?: Ulid): string[] | undefined {
    if (this.ordered.size === 0) return undefined;
    // The order play empties `ungrouped`, which may be what the start names.
    if (hosts.startsWith('{{')) return [ORDER_GROUP, hosts];
    if (!node || !this.ordered.has(node)) return undefined;
    const groups = hosts.split(':').filter(Boolean);
    const level = this.model.nodes.get(node)?.level;
    const own = level && enclosing(this.model, level).find((n) => ownWay(n));
    return [
      own ? this.partOf(own, 'target_order') : ORDER_GROUP,
      ...groups,
      groups.length === 1 ? `&${groups[0]}` : `&~^(${groups.join('|')})$`,
    ];
  }

  /** Keeps the order of the hosts the run was given, before anything routes them. */
  private orderPlay(): Chunk[] {
    const start = this.startPattern();
    if (this.ordered.size === 0 || !start) return [];
    const own = this.ownOrders();
    return [
      {
        lines: writeBlock(
          [
            {
              name: `[${this.doc.flow.key}] Order of the hosts`,
              hosts: start,
              gather_facts: false,
              tags: flow([`flow_${this.doc.flow.id}`, 'always']),
              tasks: [
                {
                  name: 'keep the order of the hosts for steps that run once or in batches',
                  'ansible.builtin.add_host': { name: '{{ item }}', groups: ORDER_GROUP },
                  loop: '{{ ansible_play_hosts_all }}',
                  loop_control: { label: '{{ item }}' },
                  changed_when: false,
                  // Nothing of the first host may stop the run here: without the order the
                  // plays still have the same hosts.
                  ignore_errors: true,
                  vars: { ansible_connection: 'local' },
                },
                // A play on hosts of its own has them in the order of its own pattern.
                ...own.map((node) => ({
                  name: `[${node.key}] keep the order of its own hosts`,
                  'ansible.builtin.add_host': {
                    name: '{{ item }}',
                    groups: this.partOf(node, 'target_order'),
                  },
                  loop: "{{ query('ansible.builtin.inventory_hostnames', afd_target_pattern) }}",
                  loop_control: { label: '{{ item }}' },
                  changed_when: false,
                  ignore_errors: true,
                  vars: {
                    ansible_connection: 'local',
                    ...this.ownPattern(node),
                  },
                })),
              ],
            },
          ],
          0,
        ),
      },
    ];
  }

  /** The top-level step a node is, or is inside. */
  private topOf(ctx: LevelCtx, id: Ulid): Ulid {
    let top = id;
    for (let at = ctx.parent; at; at = at.ctx.parent) top = at.node.id;
    return top;
  }

  /**
   * The hosts a step leaves out while they wait at an approval (flow/segments). In a segment's own
   * plays; a level file is shared by every segment, so there it is always said: the group is only
   * filled in the segment that ends at the approval.
   */
  private held(ctx: LevelCtx, node: FlowNode): string[] {
    const top = this.topOf(ctx, node.id);
    const seg = this.segment?.seg;
    const gate = seg?.gate && seg.held?.has(top) ? this.model.nodes.get(seg.gate)?.node.key : '';
    const gates = seg ? (gate ? [gate] : []) : ctx.parent ? (this.holds?.get(top) ?? []) : [];
    return gates.map((key) => `!${this.group([], key, 'held')}`);
  }

  private readsOf(ctx: LevelCtx, id: Ulid, groups: string[]): void {
    const top = this.topOf(ctx, id);
    const set = this.reads.get(top) ?? new Set();
    for (const g of groups.flatMap((h) => h.split(':'))) if (/^flow_\w+$/.test(g)) set.add(g);
    this.reads.set(top, set);
  }

  /**
   * What the steps after a gate read that was routed before it: the ways its waiting hosts came by
   * their other branches. Asked of the whole flow's build, which knows every route.
   */
  branchGroups(seg: Segment | undefined): string[] {
    const { after, gate } = seg ?? {};
    if (!after || !gate) return [];
    const made = (group: string) => {
      const by = this.routes[group]?.node;
      const top = by && this.topLevel(by);
      return !!top && top !== gate && !after.has(top);
    };
    return [...new Set([...after].flatMap((id) => [...(this.reads.get(id) ?? [])]))]
      .filter(made)
      .sort();
  }

  private topLevel(id: Ulid): Ulid {
    const level = this.model.nodes.get(id)?.level;
    return !level || level === ROOT ? id : this.topLevel(level);
  }

  /**
   * AFD-460: after a step, what stops the run when one of its ports leads to an end that stops it
   * and a host took that port: every host of the inventory joins STOP_GROUP (add_host runs once
   * and reaches hosts outside the play). Placed right after the step, so nothing between it and
   * the end's place in the file starts. Each entry: the port's group, and the task.
   */
  private stopTasks(ctx: LevelCtx, node: FlowNode, edges: Edge[]) {
    const out: { end: FlowNode; port: string; group: string; mark: OutMap; task: OutMap }[] = [];
    if (!this.stops) return out;
    for (const port of portsFor(node)) {
      if (port.direction !== 'out') continue;
      const end = this.stopEnd(ctx, node, port.name, edges);
      if (!end) continue;
      out.push({
        end,
        port: port.name,
        group: this.target(ctx, node, port.name),
        // Before the stop, while the run still goes: once stopped, a second end says nothing.
        mark: {
          name: `[${end.key}] the run stops here`,
          'ansible.builtin.group_by': { key: `${STOP_MARK}${end.id}` },
          when: GOING,
        },
        task: {
          name: `[${end.key}] stop the run for every host`,
          'ansible.builtin.add_host': { name: '{{ item }}', groups: STOP_GROUP },
          loop: "{{ groups['all'] }}",
          loop_control: { label: '{{ item }}' },
          when: GOING,
        },
      });
    }
    return out;
  }

  /**
   * The end that stops the run which a port leads to: by a wire on its level, or, as its hosts
   * do, out of its subflow (a named exit, or bubbling) and on from the subflow's port. Inside a
   * rolling subflow this is what stops the batches still to come.
   */
  private stopEnd(
    ctx: LevelCtx,
    node: FlowNode,
    port: string,
    edges: readonly (Edge | null | undefined)[] = ctx.level.edges,
  ): FlowNode | undefined {
    const wire = edges.find((e) => e?.from?.node === node.id && e.from.port === port);
    if (wire) {
      const end = this.model.nodes.get(wire.to?.node)?.node;
      return stopsRun(end) ? end : undefined;
    }
    const parent = ctx.parent;
    // Behind a subflow with hosts of its own the hosts that arrived there go on, not these.
    if (!parent || ownWay(parent.node)) return undefined;
    const exported = Object.entries(parent.node.subflow?.boundary?.outputs ?? {}).find(([, refs]) =>
      (refs ?? []).some((r) => r?.node === node.id && r.port === port),
    );
    if (exported) return this.stopEnd(parent.ctx, parent.node, exported[0]);
    return bubbles(parent.node, node.id, port, this.taken(ctx))
      ? this.stopEnd(parent.ctx, parent.node, port)
      : undefined;
  }

  /** The same as plays of their own, on the hosts that took the port. */
  private stopPlays(ctx: LevelCtx, node: FlowNode, edges: Edge[]): string[] {
    const stops = this.stopTasks(ctx, node, edges);
    if (!stops.length) return [];
    return writeBlock(
      stops.map(({ end, group, mark, task }) => ({
        name: `[${end.key}] ${jinjaLiteral(oneLine(end.title))}: stop the run`,
        hosts: group,
        gather_facts: false,
        tags: flow([`node_${end.id}`]),
        vars: { flow_node_id: end.id },
        tasks: [mark, task],
      })),
      0,
    );
  }

  /** become and become_user for a node's play (AFD-52: inherited from subflows in format 2). */
  private privilege(node: FlowNode): { become?: true; become_user?: string } {
    const p = privilegeOf(this.model, node);
    return {
      ...(p.become ? { become: true as const } : {}),
      ...(p.become_user ? { become_user: p.become_user } : {}),
    };
  }

  run(): GenerateResult {
    const root = this.model.levels.get(ROOT);
    const start = this.startPattern();
    if (!root || !start) return this.result(false);
    const ctx: LevelCtx = { level: root, path: [], file: `${this.doc.flow.key}.yml`, entry: start };
    if (!this.level(ctx)) return this.result(false);
    this.files[0]?.chunks.unshift(...this.orderPlay());
    const outcome = this.outcomePlay();
    if (outcome) this.files[0]?.chunks.push({ lines: outcome });
    return this.result(true);
  }

  /** What the outcome play of the whole flow fails (segment builds reuse it). */
  outcomeEntries(): OutcomeEntry[] {
    return this.outcomes();
  }

  // ---- AWX segments (AFD-11, ADR-0016) ---------------------------------------------------------

  /**
   * One segment's root playbook: restore the carried host sets (continuations), the segment's top-
   * level plays (subflow levels are the shared level files), then either carry the hosts waiting
   * at the gate and those bound for the outcome to the next segment, or, in a leaf, the outcome.
   */
  segmentRun(): GenerateResult {
    const { seg, outcome } = this.segment as SegmentRun;
    const root = this.model.levels.get(ROOT);
    const start = this.startPattern();
    if (!root || !start) return this.result(false);
    const ctx: LevelCtx = {
      level: root,
      path: [],
      file: `${this.doc.flow.key}.seg_${seg.name}.yml`,
      entry: start,
    };
    if (seg.finish) this.files.push({ ctx, chunks: [] });
    else if (!this.level(ctx)) return this.result(false);
    const chunks = this.files[0]?.chunks ?? [];
    chunks.unshift(...this.prelude(ctx, seg));
    // Segments never fail hosts themselves: the whole flow's outcome runs in the leaves.
    this.outcome.length = 0;
    this.outcome.push(...outcome);
    if (seg.gate) {
      const values = this.carryValues(start);
      chunks.push({ lines: writeBlock([...(values ? [values] : []), this.carry(seg.gate)], 0) });
    } else {
      const play = this.outcomePlay();
      if (play) chunks.push({ lines: play });
    }
    return this.result(true);
  }

  private prelude(ctx: LevelCtx, seg: Segment): Chunk[] {
    if (!seg.entry && !seg.finish) return this.orderPlay();
    const tag = flow([`flow_${this.doc.flow.id}`]);
    const restored = this.segment?.restore ?? [];
    const out: Chunk[] = [
      {
        lines: writeBlock(
          [
            {
              name: `[${this.doc.flow.key}] Segment ${seg.name}: restore host sets`,
              hosts: 'localhost',
              gather_facts: false,
              tags: tag,
              tasks: [
                // Without them the joins after the approval would let the wrong hosts on, unsaid.
                ...(restored.length
                  ? [
                      {
                        name: 'only with the branches of the hosts that waited',
                        'ansible.builtin.fail': {
                          msg: 'The segment before this one was generated by an older version: start the run again',
                        },
                        when: `${JSON.stringify(restored)} | difference((afd_hostsets | default({})) | list) | length > 0`,
                      },
                    ]
                  : []),
                {
                  name: 'restore the host sets the previous segment carried',
                  'ansible.builtin.add_host': { name: '{{ item.1 }}', groups: '{{ item.0.key }}' },
                  loop: "{{ (afd_hostsets | default({})) | dict2items | subelements('value') }}",
                  loop_control: { label: '{{ item.0.key }}: {{ item.1 }}' },
                },
                ...(seg.finish
                  ? [
                      {
                        name: 'only after an approval no host reached',
                        'ansible.builtin.fail': {
                          msg: 'A segment before this one did not finish: see its AWX job',
                        },
                        when: 'not (afd_gate_empty | default(false) | bool)',
                      },
                    ]
                  : []),
              ],
            },
          ],
          0,
        ),
      },
    ];
    const restore = this.restoreValues();
    if (restore) out.push({ lines: writeBlock([restore], 0) });
    const gate = seg.entry ? this.model.nodes.get(seg.entry.approval)?.node : undefined;
    if (gate && seg.entry) {
      const port = seg.entry.outcome;
      const waiting = this.group([], gate.key, 'waiting');
      // AFD-272: AWX cannot tell a timeout from a rejection, so its rejected segment takes both;
      // a runner that can (runSegments) says which with afd_gate_outcome, and the hosts take the
      // timeout port when the approval has one.
      const timeout =
        port === 'rejected' && portsFor(gate).some((p) => p.name === 'timeout')
          ? [
              {
                test: "(afd_gate_outcome | default('rejected')) == 'timeout'",
                group: this.target(ctx, gate, 'timeout'),
                port: 'timeout',
              },
            ]
          : [];
      out.push({
        node: gate.id,
        lines: writeBlock(
          [
            {
              // The route suffix maps AWX events back to the approval node.
              name: `[${gate.key}] ${jinjaLiteral(oneLine(gate.title))}: route`,
              // The group by its name: its hosts joined would be read as patterns again.
              hosts: `{{ '${waiting}' if groups['${waiting}'] | default([]) else 'afd_no_hosts' }}`,
              gather_facts: false,
              tags: flow([`node_${gate.id}`]),
              vars: { flow_node_id: gate.id },
              tasks: [choose(gate, timeout, { group: this.target(ctx, gate, port), port })],
            },
          ],
          0,
        ),
      });
    }
    return out;
  }

  /**
   * AFD-420: the variables that hold step outputs something reads (a step input, a flow output).
   * A segment is its own ansible-playbook run, so a value a host got before an approval is gone
   * after it unless it is carried; a step after the approval then failed on an undefined name.
   * An output read by a path (a register's `.stdout`) carries its whole variable.
   */
  private carriedVars(): string[] {
    const names = new Set<string>();
    const take = (expr: string | undefined) => {
      const name = expr?.match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
      if (name) names.add(name);
    };
    for (const { node, level } of this.model.nodes.values())
      for (const field of Object.values(node.inputs ?? {})) {
        const from = field?.from?.trim();
        const src = from ? sourceExpr(this.model, node, level, from) : undefined;
        if (src?.host) take(src.expr);
      }
    for (const field of Object.values(this.doc.flow.outputs ?? {}))
      take(flowOutputExpr(this.model, field?.from));
    return [...names].sort();
  }

  /**
   * The results a handler step asks "did it change": without them one behind an approval would be
   * skipped, unsaid, for what ran before it. Only that answer is carried.
   */
  private carriedChanges(): string[] {
    const nodes = this.model.levels.get(ROOT)?.nodes ?? [];
    const names = nodes
      .filter((n) => n?.notified)
      .flatMap((n) => notifiersOf(n, nodes).filter(reportsChange))
      .map((n) => registerName(n, n.impl ?? undefined));
    const whole = this.carriedVars();
    return [...new Set(names)].filter((n) => !whole.includes(n)).sort();
  }

  /** AFD-420: each host's step outputs as set_stats data (afd_carried) for the next segment. */
  private carryValues(start: string): OutMap | undefined {
    const vars = this.carriedVars();
    const changes = this.carriedChanges();
    if (!vars.length && !changes.length) return undefined;
    // One expression, as for the flow's outputs: the host's name is a key inside it. Only what a
    // host never got is left out: a null is a value, and is null after the approval too (AFD-560).
    const values = `{} | combine(${[
      ...vars.map((n) => `{'${n}': ${n}} if ${n} is defined else {}`),
      ...changes.map((n) => `{'${n}': {'changed': true}} if ${n} | default({}) is changed else {}`),
    ].join(', ')})`;
    return {
      name: `[${this.doc.flow.key}] Segment ${this.segment?.seg.name}: carry step outputs`,
      hosts:
        this.ordered.size || this.ownWays().length
          ? flow([...(this.ordered.size ? [ORDER_GROUP] : []), start, ...this.ownHosts()])
          : start,
      gather_facts: false,
      tags: flow([`flow_${this.doc.flow.id}`]),
      tasks: [
        {
          name: 'carry the step outputs of each host past the approval',
          'ansible.builtin.set_stats': {
            data: { afd_carried: `{{ { inventory_hostname: (${values}) } }}` },
            per_host: false,
            aggregate: true,
          },
        },
        ...(vars.length ? [carryExact(vars)] : []),
      ],
    };
  }

  /** AFD-420: the carried step outputs back as each host's facts, before the segment's plays. */
  private restoreValues(): OutMap | undefined {
    const changes = this.carriedChanges();
    const names = [...this.carriedVars(), ...changes];
    if (!names.length) return undefined;
    const mine = '(afd_carried | default({}))[inventory_hostname] | default({})';
    const exact = `(${mine}).afd_exact | default({})`;
    return {
      name: `[${this.doc.flow.key}] Segment ${this.segment?.seg.name}: restore step outputs`,
      hosts:
        "{{ (afd_carried | default({})) | list | join(',') ~ ',' if afd_carried | default({}) else 'afd_no_hosts' }}",
      gather_facts: false,
      tags: flow([`flow_${this.doc.flow.id}`]),
      tasks: names.map((n) => ({
        name: `restore ${n}`,
        'ansible.builtin.set_fact': {
          [n]: changes.includes(n)
            ? `{{ (${mine})['${n}'] }}`
            : `{{ (${exact})['${n}'] | from_yaml if '${n}' in (${exact}) else (${mine})['${n}'] }}`,
        },
        when: `'${n}' in (${mine})`,
      })),
    };
  }

  /** set_stats for the next segment, then stop this job when nobody waits at the gate. */
  private carry(gateId: Ulid): OutMap {
    const gate = this.model.nodes.get(gateId)?.node as FlowNode;
    const waiting = this.group([], gate.key, 'waiting');
    const groups = [
      ...new Set([
        ...this.outcome.flatMap((e) => e.groups),
        waiting,
        ...(this.ordered.size ? [ORDER_GROUP] : []),
        ...this.ownOrders().map((n) => this.partOf(n, 'target_order')),
        ...this.ownHosts(),
      ]),
    ];
    // Only of the hosts that wait: the others have been through those steps.
    const branches = (this.segment?.carry ?? []).filter((g) => !groups.includes(g));
    const waits = `groups['${waiting}'] | default([])`;
    const nobody = `groups['${waiting}'] | default([]) | length == 0`;
    // AFD-460: a stopped run asks nobody, also when hosts wait at the gate: it only finishes.
    const empty = this.stops ? `(${nobody}) or (${STOPPED})` : nobody;
    return {
      name: `[${this.doc.flow.key}] Segment ${this.segment?.seg.name}: carry host sets`,
      hosts: 'localhost',
      gather_facts: false,
      tags: flow([`flow_${this.doc.flow.id}`]),
      tasks: [
        {
          name: 'carry the hosts waiting for approval and those bound for the outcome',
          'ansible.builtin.set_stats': {
            data: {
              afd_hostsets: Object.fromEntries([
                ...groups.map((g) => [g, `{{ groups['${g}'] | default([]) }}`]),
                ...branches.map((g) => [
                  g,
                  `{{ groups['${g}'] | default([]) | intersect(${waits}) }}`,
                ]),
              ]),
              afd_gate_empty: `{{ ${empty} }}`,
              ...(this.stops ? { afd_stopped_all: `{{ ${STOPPED} }}` } : {}),
            },
            per_host: false,
            aggregate: false,
          },
        },
        {
          name: `[${gate.key}] end the segment when no host waits at ${jinjaLiteral(oneLine(gate.title))}`,
          'ansible.builtin.fail': {
            msg: this.stops
              ? `{{ 'The run was stopped: nobody is asked at' if ${STOPPED} else 'No host reached' }} [${gate.key}] ${jinjaLiteral(oneLine(gate.title))}: the approval is skipped and the flow finishes`
              : `No host reached [${gate.key}] ${jinjaLiteral(oneLine(gate.title))}: the approval is skipped and the flow finishes`,
          },
          when: empty,
        },
      ],
    };
  }

  // ---- inputs and routing -------------------------------------------------------------------

  /** The flow input that seeds start (decision 23): `targets: true`, else the first host_list. */
  private startPattern(): string | undefined {
    const inputs = Object.entries(this.doc.flow?.inputs ?? {});
    const hostLists = inputs.filter(([, f]) => f?.type === 'host_list');
    const chosen = hostLists.find(([, f]) => f.targets) ?? hostLists[0];
    if (!chosen) {
      this.finding('codegen-no-targets', 'error', 'The flow needs a host_list input to target', [
        'flow',
        'inputs',
      ]);
      return undefined;
    }
    // A list from the run inputs, or the comma-separated text an AWX survey answers (AFD-59).
    const name = chosen[0];
    this.startInput = name;
    // A lone device goes with a comma after it: Ansible cuts a text without one at its blanks and
    // colons, and "core 01" then ran on the group core.
    const whole = `${name}[0] | string in groups['all'] or ' ' in ${name}[0] | string | trim`;
    return `{{ ${name} if ${name} is string else ${name} | join(',') ~ (',' if ${name} | length == 1 and (${whole}) else '') }}`;
  }

  /** What takes the ports of the level's steps, once per level. */
  private taken(ctx: LevelCtx): LevelTaken {
    let taken = this.takenOf.get(ctx.level);
    if (!taken) {
      taken = levelTaken(ctx.level.edges, ctx.parent?.node);
      this.takenOf.set(ctx.level, taken);
    }
    return taken;
  }

  private group(path: string[], key: string, port: string): string {
    const step = `flow_${[...path, key].map(groupPart).join('__')}`;
    const name = `${step}_${groupPart(port)}`;
    // The port stays last: the debugger reads it there.
    return this.clashes?.has(name)
      ? `${step}_${checksum([...path, key].join('/')).slice(-6)}_${groupPart(port)}`
      : name;
  }

  /**
   * AFD-560: `-` and `_` are one character in a group name, so step `x` (its `target_timeout`) and
   * step `x-target` (its `timeout`) would fill one group, and each host of it take both ways.
   */
  private sharedNames(): Set<string> {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const { node, level } of this.model.nodes.values()) {
      const path = enclosing(this.model, level)
        .reverse()
        .map((n) => n.key);
      const settings = node.settings ?? {};
      const parts = new Set(portsFor(node).flatMap((p) => (p.direction === 'out' ? p.name : [])));
      if (this.overrides.has(node.id))
        for (const p of [
          'arriving',
          'target_here',
          'target_done',
          'target_failed',
          'target_timeout',
        ])
          parts.add(p);
      if (mayBeEmpty(node)) parts.add('arrived').add('target_in_run');
      if (ownWay(node))
        for (const p of [
          'arrived',
          'arriving',
          'target_in_run',
          'target_short',
          'target_through',
          'target_out',
          'target_failed',
          'target_order',
        ])
          parts.add(p);
      if (node.type === 'approval') parts.add('waiting').add('held');
      if (node.type === 'decision') parts.add('condition_error');
      if (node.type === 'task' || node.impl?.ref) {
        parts.add('unreachable').add('ended').add('took');
        if (settings.tags?.length) parts.add('started').add('left');
      }
      if (settings.rolling !== undefined) parts.add('through').add('unreached');
      if (settings.max_fail_percentage !== undefined)
        parts.add('failed_here').add('started').add('over_limit');
      if (limitIsHandled(this.model, node)) parts.add('passed').add('passed_same').add('held_back');
      for (const part of parts) {
        const name = this.group(path, node.key, part);
        (seen.has(name) ? twice : seen).add(name);
      }
    }
    return twice;
  }

  /**
   * Group a node's output port routes into: its own group when wired (or open), the parent's port
   * group when the port leaves a subflow level through its boundary or bubbles up (ADR-0004).
   * An open fail port is recorded for the outcome play.
   */
  private target(ctx: LevelCtx, node: FlowNode, port: string): string {
    const memo = `${node.id}|${port}`;
    const known = this.targets.get(memo);
    if (known) return known;
    const own = this.group(ctx.path, node.key, port);
    let target = own;
    const taken = this.taken(ctx);
    const wired = taken.wired.has(portKey(node.id, port));
    const parent = ctx.parent;
    let out = port;
    if (!wired && parent) {
      const exported = Object.entries(parent.node.subflow?.boundary?.outputs ?? {}).find(
        ([, refs]) => (refs ?? []).some((r) => r?.node === node.id && r.port === port),
      );
      if (exported) out = exported[0];
      if (exported) target = this.leave(parent, out);
      else if (bubbles(parent.node, node.id, port, taken)) target = this.leave(parent, port);
    }
    if (target === own) {
      this.routes[own] = { node: node.id, port };
      if (!wired && isFailPort(port)) this.openPort(node, port, own);
    } else {
      const route = this.routes[target];
      if (route) {
        // The subflow's own way up, when its port leaves its level too.
        const above = parent?.node.id ?? '';
        const up = route.ways?.[above]?.find((w) => w[0]?.port === out) ?? route.via?.[above] ?? [];
        const way = [{ node: node.id, port }, ...up];
        const had = route.via?.[node.id];
        if (had)
          route.ways = {
            ...route.ways,
            [node.id]: [...(route.ways?.[node.id] ?? [had]), way],
          };
        route.via = { ...route.via, [node.id]: way };
      }
    }
    this.targets.set(memo, target);
    return target;
  }

  /** The group of the hosts that leave a subflow by one of its ports. */
  private leave(parent: { node: FlowNode; ctx: LevelCtx }, port: string): string {
    if (!ownWay(parent.node)) return this.target(parent.ctx, parent.node, port);
    // Its target's hosts end there: `exitPlay` sends on the hosts that arrived.
    const part = isFailPort(port) ? 'target_out' : 'target_through';
    const group = this.group(parent.ctx.path, parent.node.key, part);
    this.routes[group] ??= { node: parent.node.id, port: part };
    return group;
  }

  private openPort(node: FlowNode, port: string, group: string): void {
    const decision = portAccepted(this.doc, node.id, port);
    const where = `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`;
    this.outcome.push({
      order: this.order,
      groups: [group],
      name: decision ? `[${node.key}] ${port} open on purpose` : `[${node.key}] ${port} is open`,
      msg: decision
        ? `Stopped at ${where}: ${port} open on purpose (${jinjaLiteral(oneLine(decision.reason ?? 'no reason'))})`
        : `Stopped at ${where}: ${port} is not wired`,
    });
  }

  private sources(ctx: LevelCtx, node: FlowNode, edges: Edge[]): string[] {
    const out: string[] = [];
    for (const e of edges) {
      if (e.to.node !== node.id || e.to.port !== 'in') continue;
      const from = this.model.nodes.get(e.from.node)?.node;
      if (!from) continue;
      // A continuation segment starts at its approval, not at the flow targets.
      if (from.type === 'start' && this.segment?.seg.entry && !ctx.parent) continue;
      out.push(from.type === 'start' ? ctx.entry : this.target(ctx, from, e.from.port));
    }
    if (ctx.parent && ctx.parent.node.subflow?.boundary?.in === node.id) out.push(ctx.entry);
    this.readsOf(ctx, node.id, out);
    // AFD-560: the hosts of every group came from the start pattern, so it alone names them all. It
    // cannot be joined to a group: Ansible splits text with a comma on commas only (`h1,h2:group`
    // loses h2), and a pattern of only exclusions stops meaning "all but".
    const start = out.find((h) => h.startsWith('{{'));
    return start ? [start] : [...new Set(out)];
  }

  // ---- levels ----------------------------------------------------------------------------------

  private level(ctx: LevelCtx): boolean {
    const nodes = ctx.level.nodes.filter((n): n is FlowNode => !!n && typeof n === 'object');
    const ids = new Set(nodes.map((n) => n.id));
    const edges = ctx.level.edges.filter(
      (e): e is Edge => !!e?.from && !!e.to && ids.has(e.from.node) && ids.has(e.to.node),
    );
    const order = topoOrder(nodes, edges);
    if (!order) {
      const where = ctx.parent ? `level [${ctx.parent.node.key}]` : 'top level';
      this.finding('codegen-cycle', 'error', `The ${where} has a cycle; plays need an order`, []);
      return false;
    }
    const file = { ctx, chunks: [] as Chunk[] };
    this.files.push(file);
    // The gate and what it leads to come last where a waiting host can be on another branch.
    const { after, gate } = (!ctx.parent && this.segment?.seg) || {};
    const last = (n: FlowNode) => (n.id === gate ? 1 : after?.has(n.id) ? 2 : 0);
    if (after) order.sort((a, b) => last(a) - last(b));
    for (const node of order) {
      this.order++;
      if (this.segment && !ctx.parent && !this.segment.seg.nodes.has(node.id)) continue;
      if (node.type === 'start') continue;
      if (node.type === 'end') {
        const summary = this.endSummary(ctx, node, edges);
        if (summary) file.chunks.push({ node: node.id, lines: writeBlock([summary], 0) });
        this.endNode(ctx, node, edges);
        continue;
      }
      const hosts = this.sources(ctx, node, edges);
      if (hosts.length === 0) {
        this.finding(
          'codegen-no-input',
          'warning',
          `Nothing leads to "${node.title}": no play is generated for it`,
          this.model.nodes.get(node.id)?.path ?? [],
          node.id,
        );
        continue;
      }
      if (node.type === 'subflow' && (node.subflow?.nodes?.length ?? 0) > 0) {
        // Its steps stop the run themselves, where their ports leave it (stopEnd).
        if (!this.subflowLevel(ctx, node, hosts, file.chunks)) return false;
        continue;
      }
      // Its own target or an enclosing subflow's; decisions, approvals, parallels and joins
      // always run on the arriving hosts.
      const over = this.overrides.get(node.id);
      if (over) {
        // A blank line between the node's plays; a comment stays with the play it describes.
        const gate = mayBeEmpty(node) ? this.targetGate(ctx, node, hosts) : [];
        const at = gate.length ? [this.insideOf(ctx, node)] : hosts;
        const plays = [...gate, ...this.overridePlays(ctx, node, at, over)];
        file.chunks.push({
          node: node.id,
          lines: plays.flatMap((p, i) => [
            ...(i > 0 && !(plays[i - 1] instanceof Comment) ? [''] : []),
            ...writeBlock([p], 0),
          ]),
        });
        this.stopAfter(file.chunks, ctx, node, edges);
        continue;
      }
      if (node.impl?.kind === 'playbook' && node.impl.ref && !this.opts.stubAll) {
        file.chunks.push({ node: node.id, lines: this.playbookNode(ctx, node, hosts) });
        this.stopAfter(file.chunks, ctx, node, edges);
        continue;
      }
      const keep = this.keeps(node, hosts);
      const at = { node: node.id, not: this.held(ctx, node), keep };
      const play = this.play(ctx, node, hosts, edges, keep);
      play.tasks = [...this.keeping(node, hosts, keep), ...(play.tasks as Out[])];
      const more = [
        ...this.limitPlays(ctx, node, hosts),
        this.endedPlay(ctx, node, hosts, keep, [this.endedTasks(ctx, node, edges)]),
      ];
      file.chunks.push({
        node: node.id,
        lines: [
          ...writeBlock([{ ...play, hosts: this.pattern(play.hosts as string, at) }], 0),
          ...more.flatMap((p) => (p ? ['', ...writeBlock([p], 0)] : [])),
        ],
      });
      this.stopAfter(file.chunks, ctx, node, edges);
    }
    return true;
  }

  /** Whether the step runs a role or a task file for real (not as a stub). */
  private hidden(node: FlowNode): boolean {
    return !this.opts.stubAll && runsHiddenTasks(node.impl);
  }

  /**
   * AFD-560: whether localhost joins the step's play so that it never loses every host (`keeper`):
   * where other hosts wait for a later step. Not with batches, whose size it would change, nor
   * with a max_fail_percentage that means the run to stop.
   */
  private keeps(node: FlowNode, hosts: string[]): boolean {
    const limit = node.settings?.max_fail_percentage;
    return (
      this.hidden(node) &&
      // Nor for a step that runs once or reads the play's hosts (and all batches).
      !hostOrderMatters(node) &&
      (limit === undefined || limit >= 100 || limitIsHandled(this.model, node)) &&
      // On the start pattern every host of the run is in the play: nobody waits elsewhere.
      !hosts.some((h) => h.startsWith('{{')) &&
      othersWait(this.model, node.id)
    );
  }

  private keeping(node: FlowNode, hosts: string[], keep: boolean): Out[] {
    const here = hosts.flatMap((h) => h.split(':')).map((g) => `(groups['${g}'] | default([]))`);
    return keep ? [keeper(node, here.join(' + '))] : [];
  }

  /**
   * AFD-560: the hosts a role or task file ended itself (`meta: end_host`, end_play, end_batch)
   * took no port: they stop in the outcome play, by name. Where no step follows there is nothing
   * they miss, and they go on to the end. AFD-560: in a subflow whose target's hosts go their own way
   * they have left that play, or that job, without a failure, as in the playbook: a group for the run
   * view, and the later plays have them. `arrived`: in a rolling play, who came to the step.
   */
  private endedTasks(ctx: LevelCtx, node: FlowNode, edges: Edge[], arrived?: string): Out[] {
    if (!this.hidden(node)) return [];
    const next = edges.find((e) => e.from.node === node.id && e.from.port === 'ok_hosts');
    const last = next ? this.model.nodes.get(next.to.node)?.node.type === 'end' : !ctx.parent;
    const { always, ...ports } = this.routedPorts(node);
    const took = this.tookGroup(ctx, node);
    const taken = (took ? [took] : [...new Set(Object.values(ports))]).map(
      (g) => `groups['${g}'] | default([])`,
    );
    // Not in ansible_play_hosts: an unreachable host (`goOnLate` lets it into the play again).
    const when = allOf(
      arrived,
      'inventory_hostname in ansible_play_hosts',
      `inventory_hostname not in (${taken.join(' + ')})`,
    );
    let group = this.target(ctx, node, 'ok_hosts');
    if (!last) {
      group = this.group(ctx.path, node.key, 'ended');
      this.routes[group] = { node: node.id, port: 'ended' };
      // AFD-560: by its own tag the step can be left out, and its hosts then took no port either.
      const tagged = !!node.settings?.tags?.length;
      const own = this.inOwnWay(node);
      if (tagged || !own)
        this.outcome.push({
          order: this.order,
          groups: [group],
          name: `[${node.key}] ended by its own code`,
          msg: `Stopped at [${node.key}] ${jinjaLiteral(oneLine(node.title))}: its own code ended the host there (meta end_host, end_play or end_batch)${tagged ? ', or --skip-tags left the step out' : ''}, so no later step ran for it`,
        });
      if (tagged && own) {
        const left = this.group(ctx.path, node.key, 'left');
        this.routes[left] = { node: node.id, port: 'ended' };
        const began = `groups['${this.group(ctx.path, node.key, 'started')}'] | default([])`;
        group = `{{ '${left}' if inventory_hostname in ${began} else '${group}' }}`;
      }
    }
    return [
      ...(always ? [{ ...route(node, 'always', always), when }] : []),
      { ...route(node, last ? 'ok_hosts' : 'ended', group), when },
    ];
  }

  /** Whether a step is in a subflow whose target's hosts go their own way. */
  private inOwnWay(node: FlowNode): boolean {
    const level = this.model.nodes.get(node.id)?.level;
    return !!level && enclosing(this.model, level).some((n) => ownWay(n));
  }

  /**
   * AFD-560: the group that says a host came through a role or task file step, where the groups of
   * its ports cannot: a port that leaves the subflow fills the subflow's group, and a host on two
   * branches at once (a parallel, an `always` port) may be in it by the other one.
   */
  private tookGroup(ctx: LevelCtx, node: FlowNode): string | undefined {
    if (!ctx.parent || !this.hidden(node)) return undefined;
    const leaves = Object.entries(this.routedPorts(node)).some(
      ([port, group]) => port !== 'always' && group !== this.group(ctx.path, node.key, port),
    );
    const twoWays = [...this.model.nodes.values()].some(
      ({ node: n }) =>
        n.type === 'parallel' || (n.id !== node.id && portsFor(n).some((p) => p.name === 'always')),
    );
    return leaves && twoWays ? this.group(ctx.path, node.key, 'took') : undefined;
  }

  /**
   * AFD-559: `meta: end_play` in a role ends a rolling play for every host: the batches to come
   * never start, and a host of this batch that was elsewhere in the subflow goes no further. Who
   * is not at the play's last task, and was not at the step that ended it, stops by name too.
   */
  private unreached(ctx: LevelCtx, sub: FlowNode, blocks: Out[], ended: Out[]): Out[] {
    const up = ctx.path.slice(0, -1);
    const through = this.group(up, sub.key, 'through');
    const group = this.group(up, sub.key, 'unreached');
    const by = { 'ansible.builtin.group_by': { key: through } };
    blocks.push({ name: `[${sub.key}] keep that the host came through`, ...by });
    this.routes[group] = { node: sub.id, port: 'unreached' };
    this.outcome.push({
      order: this.order,
      groups: [group],
      name: `[${sub.key}] stopped before its end`,
      msg: `Stopped in [${sub.key}] ${jinjaLiteral(oneLine(sub.title))}: the code of a step in it ended the play for others too (meta end_play or end_batch), so the steps left there did not run for this host`,
    });
    const known = ended.map((t) => (t as Record<string, OutMap>)['ansible.builtin.group_by']?.key);
    const taken = [through, ...new Set(known)].map((g) => `groups['${g}'] | default([])`);
    const when = allOf(
      'inventory_hostname in ansible_play_hosts',
      `inventory_hostname not in (${taken.join(' + ')})`,
    );
    return [{ ...route(sub, 'unreached', group), when }];
  }

  /** The play behind a step (or a rolling subflow) for the hosts its code ended. */
  private endedPlay(
    ctx: LevelCtx,
    node: FlowNode,
    hosts: string[],
    keep: boolean,
    tasks: Out[][],
  ): OutMap | undefined {
    const all = tasks.flat();
    if (!all.length) return undefined;
    // Not behind a rolling subflow, whose steps each say theirs in the play itself.
    if (!node.subflow?.nodes?.length)
      all.unshift(
        goOnLate(node, [...ctx.path, node.key].join('/')),
        ...this.keeping(node, hosts, keep),
      );
    return {
      name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}: hosts its code ended`,
      hosts: this.pattern(hosts.join(':'), { not: this.held(ctx, node), keep }),
      gather_facts: false,
      tags: flow([`node_${node.id}`]),
      vars: { flow_node_id: node.id },
      tasks: all,
    };
  }

  /** What is asked of max_fail_percentage: the hosts the step failed, and whether they are too many. */
  private limitOf(ctx: LevelCtx, node: FlowNode): FailLimit | undefined {
    const limit = node.settings?.max_fail_percentage;
    if (typeof limit !== 'number') return undefined;
    const failedHere = this.group(ctx.path, node.key, 'failed_here');
    const count = `groups['${failedHere}'] | default([]) | length`;
    if (limitPerBatch(node)) return this.batchLimit(ctx, node, limit, failedHere);
    const over = (n: string) => `(${n}) * 100 > ${limit} * (ansible_play_hosts_all | length)`;
    if (!this.hidden(node) || limit >= 100) return { limit, failedHere, count, over: over(count) };
    // AFD-560: a host lost in the middle of a role leaves the play at once, so no task of its own
    // can count it: it started the step and is no longer in the play. Not where that play itself
    // ends: a host the role ended is out of it as well, but not of the next batch or play.
    const started = this.group(ctx.path, node.key, 'started');
    const all = `(groups['${failedHere}'] | default([])) | union((groups['${started}'] | default([])) | difference(ansible_play_hosts)) | length`;
    return { limit, failedHere, started, count, over: over(count), all, overAll: over(all) };
  }

  /**
   * AFD-562: the same with the share of each batch for itself. What a batch lost inside a role is
   * known behind it (AFD-560), and by then the play has other hosts: each host keeps who was in the
   * batch with it. `overAll` judges the batch before, `overLast` the last one.
   */
  private batchLimit(ctx: LevelCtx, node: FlowNode, limit: number, failedHere: string): FailLimit {
    const failed = `groups['${failedHere}'] | default([])`;
    const judge = (hosts: string, batch: string) => ({
      count: `(${hosts}) | intersect(${batch}) | length`,
      total: `${batch} | length`,
      over: `((${hosts}) | intersect(${batch}) | length) * 100 > ${limit} * (${batch} | length)`,
    });
    const now = judge(failed, this.hidden(node) ? 'afd_batch' : 'ansible_play_batch');
    const base = { limit, failedHere, ...now };
    if (limit >= 100 || (!this.hidden(node) && !limitIsHandled(this.model, node))) return base;
    const started = this.group(ctx.path, node.key, 'started');
    const began = `(groups['${started}'] | default([]))`;
    const lost = this.hidden(node)
      ? `(${failed}) | union(${began} | difference(ansible_play_hosts))`
      : failed;
    const batchOf = (hosts: string) =>
      `(${hosts} | map('extract', hostvars, 'afd_batch') | list | last | default([]))`;
    // Not difference(): it goes through a set, and the last of the list was then any host.
    const before = judge(lost, batchOf(`${began} | reject('in', ansible_play_batch)`));
    const last = judge(lost, batchOf(began));
    return {
      ...base,
      started,
      all: before.count,
      totalAll: before.total,
      overAll: before.over,
      last,
    };
  }

  /**
   * AFD-562: past max_fail_percentage the whole step has failed. Where its failure is handled, the
   * hosts it did not fail wait for the count (all batches included) and then take the same way as
   * the failed ones; Ansible does so with any_errors_fatal around a rescue. In a play of its own,
   * so that a retry of the failed hosts at a pause is counted.
   */
  private limitPlays(ctx: LevelCtx, node: FlowNode, hosts: string[]): OutMap[] {
    const asked = this.limitOf(ctx, node);
    if (!asked || runsPlaybook(node)) return [];
    const base = {
      name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}: route`,
      hosts: this.pattern(hosts.join(':'), { not: this.held(ctx, node) }),
      gather_facts: false,
      tags: flow([`node_${node.id}`]),
      vars: { flow_node_id: node.id },
    };
    if (!limitIsHandled(this.model, node))
      return asked.started ? this.limitStopPlays(ctx, node, base, asked) : [];
    const own = (part: string) => `groups['${this.group(ctx.path, node.key, part)}'] | default([])`;
    const enabled = new Set(portsFor(node).map((p) => p.name));
    const same = enabled.has('unchanged');
    const batches = node.settings?.serial !== undefined;
    const waiting = [
      own('passed'),
      ...(same ? [own('passed_same')] : []),
      ...(batches ? [own('held_back')] : []),
    ];
    const isHeld = `inventory_hostname in ${own('held_back')}`;
    const always: Out[] =
      batches && enabled.has('always')
        ? [{ ...route(node, 'always', this.target(ctx, node, 'always')), when: isHeld }]
        : [];
    const over = asked.last
      ? `${own('held_back')} | length > 0 or ${asked.last.over}`
      : (asked.overAll ?? asked.over);
    const failed = asked.last
      ? 'Too many hosts of a batch'
      : `{{ ${asked.all ?? asked.count} }} of {{ ansible_play_hosts_all | length }} hosts`;
    return [
      {
        ...base,
        tasks: [
          {
            name: `[${node.key}] route the hosts it did not fail`,
            when: `inventory_hostname in ${waiting.length > 1 ? waiting.map((g) => `(${g})`).join(' + ') : waiting[0]}`,
            block: [
              {
                name: `[${node.key}] max_fail_percentage ${asked.limit} exceeded`,
                'ansible.builtin.fail': {
                  msg: `${failed} failed at [${node.key}], more than max_fail_percentage ${asked.limit} allows: every host of the step goes on as failed`,
                },
                when: batches ? `(${over}) or ${isHeld}` : over,
              },
              choose(
                node,
                same
                  ? [
                      {
                        test: `inventory_hostname in ${own('passed_same')}`,
                        group: this.target(ctx, node, 'unchanged'),
                        port: 'unchanged',
                      },
                    ]
                  : [],
                { group: this.target(ctx, node, 'ok_hosts'), port: 'ok_hosts' },
              ),
            ],
            rescue: [
              route(node, 'failed_hosts', this.target(ctx, node, 'failed_hosts')),
              failureRecord(node, [...ctx.path, node.key].join('/')),
              ...always,
            ],
          },
        ],
      },
    ];
  }

  /** Past a limit whose failure leads nowhere the run stops for every host. */
  private limitStop(
    node: FlowNode,
    limit: number,
    over: string,
    count: string,
    batch?: string,
  ): OutMap {
    const of = batch
      ? `${batch} }} hosts of the batch`
      : 'ansible_play_hosts_all | length }} hosts';
    return {
      name: `[${node.key}] max_fail_percentage ${limit} exceeded`,
      'ansible.builtin.fail': {
        msg: `Flow stopped at [${node.key}]: {{ ${count} }} of {{ ${of} failed`,
      },
      when: over,
    };
  }

  /**
   * The same behind a role, with the hosts lost in it. Ansible ends the run when all hosts of a
   * play fail, so the hosts that are left stop in a play that the lost ones are not in.
   */
  private limitStopPlays(ctx: LevelCtx, node: FlowNode, base: OutMap, asked: FailLimit): OutMap[] {
    const left = this.group(ctx.path, node.key, 'over_limit');
    const started = `groups['${asked.started}']`;
    return [
      {
        ...base,
        tasks: [
          {
            name: `[${node.key}] count the hosts lost in it`,
            'ansible.builtin.group_by': { key: left },
            when: asked.last?.over ?? asked.overAll,
          },
        ],
      },
      {
        ...base,
        hosts: left,
        tasks: [
          {
            name: `[${node.key}] max_fail_percentage ${asked.limit} exceeded`,
            'ansible.builtin.fail': {
              msg: asked.last
                ? `Flow stopped at [${node.key}]: {{ ${asked.last.count} }} of {{ ${asked.last.total} }} hosts of the batch failed`
                : `Flow stopped at [${node.key}]: {{ (groups['${asked.failedHere}'] | default([])) | union(${started} | difference(ansible_play_hosts_all)) | length }} of {{ ${started} | length }} hosts failed`,
            },
          },
        ],
      },
    ];
  }

  private stopAfter(chunks: Chunk[], ctx: LevelCtx, node: FlowNode, edges: Edge[]): void {
    const lines = this.stopPlays(ctx, node, edges);
    if (lines.length) chunks.push({ lines });
  }

  private subflowLevel(ctx: LevelCtx, node: FlowNode, hosts: string[], chunks: Chunk[]): boolean {
    const level = this.model.levels.get(node.id);
    if (!level) return true;
    const path = [...ctx.path, node.key];
    const file = `${this.doc.flow.key}.${path.join('.')}.yml`;
    const chunk: Chunk = {
      node: node.id,
      lines: [
        commentLine(`[${node.key}] ${oneLine(node.title)}: subflow level, see ${file}`),
        ...writeBlock([{ import_playbook: file, tags: flow([`node_${node.id}`]) }], 0),
      ],
    };
    chunks.push(chunk);
    const nothing = [
      commentLine(`[${node.key}] ${oneLine(node.title)}: hosts reach no step in it and stop here`),
    ];
    // Ports of the subflow node itself: wired ones feed this level, open ones reach the outcome.
    for (const p of portsFor(node)) if (p.direction === 'out') this.target(ctx, node, p.name);
    // A segment imports the level file the whole-flow build writes.
    if (this.segment) {
      if (this.segment.bare.has(node.id)) chunk.lines = nothing;
      return true;
    }
    const rolling = node.settings?.rolling;
    const own = ownWay(node);
    const gated = rolling === undefined && (!!own || mayBeEmpty(node));
    if (own)
      this.begun.set(node.id, {
        outcome: this.outcome.length,
        plays: this.failedInPlays.length,
      });
    const gate = own
      ? this.enterPlays(ctx, node, hosts)
      : gated
        ? this.targetGate(ctx, node, hosts)
        : [];
    const entry = gated ? this.insideOf(ctx, node) : hosts.join(':');
    const inner: LevelCtx = { level, path, file, entry, parent: { node, ctx } };
    if (rolling === undefined) {
      const at = this.files.length;
      const ok = this.level(inner);
      // Ansible refuses a playbook without plays, and with it everything else of the flow.
      const plays = this.files[at]?.chunks.some((c) => c.lines.some((l) => l && l[0] !== '#'));
      if (ok && !plays) {
        this.files.splice(at, 1);
        this.bare.add(node.id);
        chunk.lines = nothing;
      }
      // In the level's own file, which the runs that wait at an approval import too.
      if (ok && plays && gated)
        this.files[at]?.chunks.unshift({
          lines: gate.flatMap((p, i) => [...(i ? [''] : []), ...writeBlock([p], 0)]),
        });
      if (ok && plays && own) {
        const edges = ctx.level.edges.filter((e): e is Edge => !!e?.from && !!e.to);
        const stops = this.stopPlays(ctx, node, edges);
        this.files[at]?.chunks.push(
          { lines: writeBlock([this.exitPlay(ctx, node)], 0) },
          ...(stops.length ? [{ lines: stops }] : []),
        );
      }
      return ok;
    }
    const obstacles = rollingObstacles(this.model, node).map((o) => `${o.node.title}: ${o.why}`);
    for (const n of level.nodes)
      if (n && this.overrides.has(n.id) && !obstacles.some((o) => o.startsWith(`${n.title}:`)))
        obstacles.push(`${n.title}: it runs on an inventory_target, in plays of its own`);
    if (obstacles.length === 0) return this.rollingLevel(inner, rolling);
    this.finding(
      'rolling-unsupported',
      'error',
      `"${node.title}" cannot roll (${obstacles.join('; ')}): its steps run play by play`,
      this.model.nodes.get(node.id)?.path ?? [],
      node.id,
    );
    return this.level(inner);
  }

  /**
   * A rolling subflow's level (AFD-55): one play with `serial`, so each batch of hosts goes through
   * every step before the next batch starts. Each step is a block for the hosts that arrived at it
   * (its routing groups, as the play-per-step level uses), with the vars, tags and privilege its
   * own play would have; its routing, rescue and captures are the same tasks.
   */
  private rollingLevel(ctx: LevelCtx, batch: string | number): boolean {
    const sub = ctx.parent?.node as FlowNode;
    const nodes = ctx.level.nodes.filter((n): n is FlowNode => !!n && typeof n === 'object');
    const ids = new Set(nodes.map((n) => n.id));
    const edges = ctx.level.edges.filter(
      (e): e is Edge => !!e?.from && !!e.to && ids.has(e.from.node) && ids.has(e.to.node),
    );
    const order = topoOrder(nodes, edges);
    if (!order) {
      this.finding(
        'codegen-cycle',
        'error',
        `The level [${sub.key}] has a cycle; plays need an order`,
        [],
      );
      return false;
    }
    const blocks: Out[] = [];
    const ended: Out[][] = [];
    this.rollingSub = sub.id;
    for (const node of order) {
      this.order++;
      if (node.type === 'start') continue;
      if (node.type === 'end') {
        this.endNode(ctx, node, edges);
        continue;
      }
      const hosts = this.sources(ctx, node, edges);
      if (hosts.length === 0) {
        this.finding(
          'codegen-no-input',
          'warning',
          `Nothing leads to "${node.title}": no play is generated for it`,
          this.model.nodes.get(node.id)?.path ?? [],
          node.id,
        );
        continue;
      }
      const play = this.play(ctx, node, hosts, edges);
      for (const t of this.noteLines(node.id)) blocks.push(comment(t));
      // Every host of the play enters at the entry; the others arrive through their groups.
      const groups = hosts.filter((h) => h !== ctx.entry);
      const arrived = hosts.includes(ctx.entry)
        ? undefined
        : `inventory_hostname in (${groups.map((g) => `groups['${g}'] | default([])`).join(' + ')})`;
      blocks.push({
        name: play.name,
        block: play.tasks,
        vars: play.vars,
        become: play.become,
        become_user: play.become_user,
        tags: play.tags,
        when: allOf(
          arrived,
          // AFD-460: the play's hosts were fixed when it started: each step asks again.
          this.stops ? GOING : undefined,
        ),
      });
      ended.push(
        this.endedTasks(ctx, node, edges, arrived).map((t) => ({
          ...(t as OutMap),
          vars: { flow_node_id: node.id },
        })),
      );
      for (const { end, group, mark, task } of this.stopTasks(ctx, node, edges)) {
        blocks.push({
          ...mark,
          when: `inventory_hostname in groups['${group}'] | default([]) and ${GOING}`,
          tags: flow([`node_${end.id}`]),
        });
        blocks.push({
          ...task,
          // The same for every host: add_host asks only the first one of the batch.
          when: `groups['${group}'] | default([]) | length > 0 and ${GOING}`,
          tags: flow([`node_${end.id}`]),
          vars: { flow_node_id: end.id },
        });
      }
    }
    this.rollingSub = undefined;
    if (ended.some((t) => t.length)) ended.push(this.unreached(ctx, sub, blocks, ended.flat()));
    const left = this.endedPlay(ctx, sub, [ctx.entry], false, ended);
    this.files.push({
      ctx,
      chunks: [
        {
          node: sub.id,
          lines: writeBlock(
            [
              {
                name: `[${sub.key}] ${jinjaLiteral(oneLine(sub.title))}: rolling, ${batch} at a time`,
                hosts: this.pattern(ctx.entry, { node: sub.id, not: this.held(ctx, sub) }),
                gather_facts: false,
                serial: batch,
                tags: flow([`node_${sub.id}`]),
                vars: { flow_node_id: sub.id },
                tasks: blocks,
              },
              ...(left ? [left] : []),
            ],
            0,
          ),
        },
      ],
    });
    return true;
  }

  private endNode(ctx: LevelCtx, node: FlowNode, edges: Edge[]): void {
    const routes = edges
      .filter((e) => e.to.node === node.id)
      .map((e) => {
        const from = this.model.nodes.get(e.from.node)?.node;
        return from && from.type !== 'start'
          ? { group: this.target(ctx, from, e.from.port), from, port: e.from.port }
          : undefined;
      })
      .filter((r): r is { group: string; from: FlowNode; port: string } => !!r?.group);
    if (node.outcome !== 'failed' || routes.length === 0) return;
    const name = `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`;
    const ended = `Ended at [${node.key}] ${jinjaLiteral(oneLine(node.title))} (outcome: failed)`;
    // AFD-343: hosts sent here by an approval's decision fail first with a message that says so:
    // a rejected run's output named only the failed end, as if a step had broken. Each host fails
    // at the first entry that holds it.
    for (const r of routes) {
      if (r.from.type !== 'approval' || (r.port !== 'rejected' && r.port !== 'timeout')) continue;
      if (routes.some((o) => o !== r && o.group === r.group)) continue;
      const at = `[${r.from.key}] ${jinjaLiteral(oneLine(r.from.title))}`;
      const said = r.port === 'rejected' ? `Rejected at ${at}` : `No decision in time at ${at}`;
      this.outcome.push({ order: this.order, groups: [r.group], name, msg: `${said}. ${ended}` });
    }
    this.outcome.push({
      order: this.order,
      groups: [...new Set(routes.map((r) => r.group))],
      name,
      msg: ended,
    });
  }

  // ---- inventory_target (AFD-14) -------------------------------------------------------------

  /** The group of the hosts that go into a step whose target may be empty (`targetGate`). */
  private insideOf(ctx: LevelCtx, node: FlowNode): string {
    return this.group(ctx.path, node.key, 'target_in_run');
  }

  /**
   * AFD-562: Ansible passes over a play none of whose hosts is in the run: a limit left them out, or
   * the inventory has none. Here the arriving hosts then leave by ok_hosts and no step runs. A
   * target whose hosts were lost earlier still counts: its work was due, so the step fails.
   */
  private targetGate(ctx: LevelCtx, node: FlowNode, hosts: string[]): Out[] {
    const target = node.settings?.inventory_target?.trim() as string;
    const title = `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`;
    const arrived = this.group(ctx.path, node.key, 'arrived');
    const inside = this.insideOf(ctx, node);
    const always = portsFor(node).some((p) => p.name === 'always');
    const ports = {
      ok_hosts: this.target(ctx, node, 'ok_hosts'),
      ...(always ? { always: this.target(ctx, node, 'always') } : {}),
    };
    const found = "query('ansible.builtin.inventory_hostnames', afd_target_pattern)";
    const none = `${found} | intersect(ansible_play_hosts_all) | length == 0`;
    const isHere = `inventory_hostname in groups['${arrived}']`;
    if (this.planning)
      this.steps.push({
        ...this.stepBase(ctx, node, hosts),
        kind: 'gate',
        ports,
        pattern: target,
        inside,
      });
    return [
      {
        name: `${title}: arriving hosts`,
        hosts: this.pattern(hosts.join(':'), { not: this.held(ctx, node) }),
        gather_facts: false,
        tags: flow([`node_${node.id}`]),
        vars: { flow_node_id: node.id },
        tasks: [{ name: `[${node.key}] arriving`, 'ansible.builtin.group_by': { key: arrived } }],
      },
      {
        name: `${title}: are its hosts in the run`,
        // By name: a pattern's exclusions would take hosts that arrived out too.
        hosts: `{{ (groups['${arrived}'] + ${found}) | unique | join(',') ~ ',' if groups['${arrived}'] | default([]) else 'afd_no_hosts' }}`,
        gather_facts: false,
        tags: flow([`node_${node.id}`]),
        vars: { flow_node_id: node.id, afd_target_pattern: target },
        tasks: [
          {
            name: `[${node.key}] target is not in the run`,
            'ansible.builtin.debug': {
              msg: `Passed over: {{ 'the hosts of ' ~ afd_target_pattern ~ ' are left out of this run' if ${found} else afd_target_pattern ~ ' matches no host in the inventory' }}`,
            },
            when: none,
            run_once: true,
          },
          {
            name: `[${node.key}] route the hosts that arrived`,
            'ansible.builtin.group_by': {
              key: `{{ '${ports.ok_hosts}' if ${none} else '${inside}' }}`,
            },
            when: isHere,
          },
          ...(ports.always
            ? [{ ...route(node, 'always', ports.always), when: `${isHere} and ${none}` }]
            : []),
        ],
      },
    ];
  }

  // ---- a subflow whose target's hosts go their own way (AFD-562, flow/ownWay) ---------------------

  /** Such subflows of the flow. */
  private ownWays(): FlowNode[] {
    return [...this.model.nodes.values()].flatMap(({ node }) => (ownWay(node) ? [node] : []));
  }

  /**
   * The pattern of such a subflow, as vars. The groups of the run's own routing take the hosts out
   * of `ungrouped`, so that is written as the hosts that no other group of the inventory has.
   */
  private ownPattern(node: FlowNode): OutMap {
    const target = node.settings?.inventory_target?.trim() as string;
    const name = /(^|[:,!&\s])ungrouped(?=$|[:,\s])/g;
    if (!name.test(target) || target.includes('{{')) return { afd_target_pattern: target };
    const grouped =
      "groups | dict2items | rejectattr('key', 'in', ['all', 'ungrouped']) | rejectattr('key', 'match', '(flow|afd)_') | map(attribute='value') | flatten";
    return {
      afd_target_name: target,
      afd_target_pattern: target.replace(
        name,
        (_, before) =>
          `${before}~^({{ groups['all'] | difference(${grouped}) | map('regex_escape') | join('|') }})$`,
      ),
    };
  }

  /** A group of a node, wherever it is in the flow. */
  private partOf(node: FlowNode, part: string): string {
    const level = this.model.nodes.get(node.id)?.level ?? ROOT;
    const path = enclosing(this.model, level).map((n) => n.key);
    return this.group(path.reverse(), node.key, part);
  }

  private ownHosts(): string[] {
    return this.ownWays().map((n) => this.partOf(n, 'target_in_run'));
  }

  /** Those with a step inside that needs the order of its hosts. */
  private ownOrders(): FlowNode[] {
    const out = new Set<FlowNode>();
    for (const id of this.ordered) {
      const level = this.model.nodes.get(id)?.level;
      const own = level && enclosing(this.model, level).find((n) => ownWay(n));
      if (own) out.add(own);
    }
    return [...out];
  }

  /**
   * The groups of hosts that failed before this subflow, for good: Ansible has such a host in no
   * later play of the playbook. A job is a run of its own, so what failed before it does not count.
   */
  private failedBefore(ctx: LevelCtx, node: FlowNode): string[] {
    if (ownWay(node) === 'job') return [];
    const out = new Set<string>();
    let since = { outcome: 0, plays: 0 };
    const levels = new Set<string>();
    for (let at: LevelCtx | undefined = ctx; at; at = at.parent?.ctx) {
      levels.add(at.level.id);
      for (const e of at.level.edges) {
        const from = this.model.nodes.get(e?.from?.node)?.node;
        const to = this.model.nodes.get(e?.to?.node)?.node;
        if (from && from.type !== 'start' && to?.type === 'end' && to.outcome === 'failed')
          out.add(this.target(at, from, e.from.port));
      }
      if (!at.parent) break;
      const mode = ownWay(at.parent.node);
      out.add(this.leave(at.parent, 'failed_hosts'));
      if (mode !== 'job') continue;
      since = this.begun.get(at.parent.node.id) ?? since;
      break;
    }
    for (const e of this.outcome.slice(since.outcome)) for (const g of e.groups) out.add(g);
    for (const f of this.failedInPlays.slice(since.plays)) {
      // Unless a step of the flow takes them on from there, such as a rollback.
      const wire = f.ctx.level.edges.find(
        (e) => e?.from?.node === f.node.id && e.from.port === 'failed_hosts',
      );
      const to = wire && this.model.nodes.get(wire.to?.node)?.node;
      if (!to || to.type === 'end' || !levels.has(f.ctx.level.id)) out.add(f.group);
    }
    return [...out];
  }

  /**
   * The hosts that arrive wait in `arriving`, and the target's hosts of this run that did not fail
   * before go in, by `target_in_run`. When the target has none in the run the hosts that arrive pass
   * over it (`target_optional`) or fail.
   */
  private enterPlays(ctx: LevelCtx, node: FlowNode, hosts: string[]): Out[] {
    const target = node.settings?.inventory_target?.trim() as string;
    const title = `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`;
    const own = (part: string) => this.group(ctx.path, node.key, part);
    const before = this.failedBefore(ctx, node);
    // In an AWX job with a limit the job's hosts are all there are.
    let job: string | undefined;
    for (let at: LevelCtx | undefined = ctx; at?.parent && !job; at = at.parent.ctx)
      if (ownWay(at.parent.node) === 'job') job = this.insideOf(at.parent.ctx, at.parent.node);
    const optional = mayBeEmpty(node);
    const empty = this.target(ctx, node, optional ? 'ok_hosts' : 'failed_hosts');
    const always = portsFor(node).some((p) => p.name === 'always')
      ? this.target(ctx, node, 'always')
      : undefined;
    if (this.planning)
      this.steps.push({
        ...this.stepBase(ctx, node, hosts),
        kind: 'enter',
        ports: { empty, ...(always ? { always } : {}) },
        pattern: target,
        optional,
        arriving: own('arriving'),
        inside: this.insideOf(ctx, node),
        short: own('target_short'),
        before,
        ...(job ? { within: job } : {}),
      });
    const found = "query('ansible.builtin.inventory_hostnames', afd_target_pattern)";
    const shown =
      'afd_target_name' in this.ownPattern(node) ? 'afd_target_name' : 'afd_target_pattern';
    const none = 'afd_target | length == 0';
    const isHere = `inventory_hostname in groups['${own('arrived')}']`;
    return [
      {
        name: `${title}: arriving hosts`,
        hosts: this.pattern(hosts.join(':'), { not: this.held(ctx, node) }),
        gather_facts: false,
        tags: flow([`node_${node.id}`]),
        vars: { flow_node_id: node.id },
        tasks: [
          { name: `[${node.key}] arriving`, 'ansible.builtin.group_by': { key: own('arrived') } },
        ],
      },
      {
        name: `${title}: its own hosts`,
        // By name: a pattern's exclusions would take hosts that arrived out too.
        hosts: `{{ (groups['${own('arrived')}'] + ${found}) | unique | join(',') ~ ',' if groups['${own('arrived')}'] | default([]) else 'afd_no_hosts' }}`,
        gather_facts: false,
        tags: flow([`node_${node.id}`]),
        vars: {
          flow_node_id: node.id,
          ...this.ownPattern(node),
          afd_target: `{{ ${found} | intersect(ansible_play_hosts_all)${job ? ` | intersect(groups['${job}'] | default([]))` : ''} }}`,
          afd_failed_before: before.length
            ? `{{ ${before.map((g) => `(groups['${g}'] | default([]))`).join(' + ')} }}`
            : [],
        },
        tasks: [
          {
            name: `[${node.key}] target ${optional ? 'is not in the run' : 'matched no host'}`,
            'ansible.builtin.debug': {
              msg: `${optional ? 'Passed over: ' : ''}{{ 'the hosts of ' ~ ${shown} ~ ' are left out of this run' if ${found} else ${shown} ~ ' matches no host in the inventory' }}`,
            },
            when: none,
            run_once: true,
          },
          {
            name: `[${node.key}] route the hosts that arrived`,
            'ansible.builtin.group_by': {
              key: `{{ '${empty}' if ${none} else '${own('arriving')}' }}`,
            },
            when: isHere,
          },
          ...(always ? [{ ...route(node, 'always', always), when: `${isHere} and ${none}` }] : []),
          {
            name: `[${node.key}] target hosts that failed before`,
            'ansible.builtin.group_by': { key: own('target_short') },
            when: `${isHere} and afd_target | difference(ansible_play_hosts | difference(afd_failed_before)) | length > 0`,
          },
          {
            name: `[${node.key}] target is here`,
            'ansible.builtin.group_by': { key: this.insideOf(ctx, node) },
            when: 'inventory_hostname in afd_target and inventory_hostname not in afd_failed_before',
          },
        ],
      },
    ];
  }

  /**
   * Behind the steps inside: the hosts that arrived go on. After a play not those that failed in
   * it, and none when all its hosts did: Ansible ends the playbook then (it counts those lost
   * earlier as left). After a job none when one failed. The target's other hosts end here.
   */
  private exitPlay(ctx: LevelCtx, node: FlowNode): OutMap {
    const own = (part: string) => this.group(ctx.path, node.key, part);
    const [inside, arriving, failed] = [
      this.insideOf(ctx, node),
      own('arriving'),
      own('target_failed'),
    ];
    const from = this.begun.get(node.id)?.outcome ?? 0;
    const bad = [
      ...new Set([own('target_out'), ...this.outcome.slice(from).flatMap((e) => e.groups)]),
    ];
    const job = ownWay(node) === 'job';
    const ports = {
      ok_hosts: this.target(ctx, node, 'ok_hosts'),
      failed_hosts: this.target(ctx, node, 'failed_hosts'),
      ...(portsFor(node).some((p) => p.name === 'always')
        ? { always: this.target(ctx, node, 'always') }
        : {}),
    };
    this.routes[failed] = { node: node.id, port: 'target_failed' };
    this.failedInPlays.push({ group: failed, node, ctx });
    if (this.planning)
      this.steps.push({
        ...this.stepBase(ctx, node, [arriving, inside]),
        kind: 'leave',
        ports,
        mode: job ? 'job' : 'play',
        arriving,
        inside,
        short: own('target_short'),
        bad,
        failed,
      });
    const all = `groups['${inside}'] | default([])`;
    const isHere = `inventory_hostname in groups['${arriving}'] | default([])`;
    const fails = job
      ? 'afd_target_failed | length > 0'
      : `inventory_hostname in afd_target_failed or (afd_target_failed | length > 0 and (${all}) | difference(afd_target_failed) | length == 0 and '${own('target_short')}' not in groups)`;
    return {
      name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}: route`,
      hosts: this.pattern(`${arriving}:${inside}`),
      gather_facts: false,
      tags: flow([`node_${node.id}`]),
      vars: {
        flow_node_id: node.id,
        // Those lost on the way, as unreachable in a role, are in no group.
        afd_target_failed: `{{ (${all}) | intersect(${bad.map((g) => `(groups['${g}'] | default([]))`).join(' + ')}) | union((${all}) | difference(ansible_play_hosts)) }}`,
      },
      tasks: [
        {
          name: `[${node.key}] target failed`,
          'ansible.builtin.group_by': { key: failed },
          when: 'inventory_hostname in afd_target_failed',
        },
        {
          name: `[${node.key}] failure from the target`,
          'ansible.builtin.set_fact': Object.fromEntries(
            FAILURE_FACTS.map((f) => [
              f,
              `{{ hostvars[afd_target_failed | first].${f} | default(none) }}`,
            ]),
          ),
          when: `${isHere} and inventory_hostname not in afd_target_failed and (${fails})`,
        },
        {
          name: `[${node.key}] route ok_hosts, failed_hosts`,
          'ansible.builtin.group_by': {
            key: `{{ '${ports.failed_hosts}' if ${fails} else '${ports.ok_hosts}' }}`,
          },
          when: isHere,
        },
        ...(ports.always ? [{ ...route(node, 'always', ports.always), when: isHere }] : []),
      ],
    };
  }

  /** The outcome, with the hosts that failed in a play of their own where its failed_hosts end. */
  private outcomes(): OutcomeEntry[] {
    return this.outcome.map((e) => {
      const more = this.failedInPlays
        .filter((f) => e.groups.includes(this.target(f.ctx, f.node, 'failed_hosts')))
        .map((f) => f.group)
        .filter((g) => !e.groups.includes(g));
      return more.length ? { ...e, groups: [...e.groups, ...more] } : e;
    });
  }

  /**
   * A node that runs on its inventory_target (AFD-14): the arriving hosts are marked, the binding
   * runs once on the target, and the arriving hosts leave together. They take ok_hosts when every
   * target host finished (or the failed share stays within max_fail_percentage), else failed_hosts
   * (timeout when a target host timed out and the port is enabled). A target that matches no host
   * fails them too: the work never ran.
   */
  private overridePlays(ctx: LevelCtx, node: FlowNode, hosts: string[], target: string): Out[] {
    const tag = `node_${node.id}`;
    // AFD-145: a play name is rendered too; Ansible stops the whole run on an undefined name.
    const title = `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`;
    const settings = node.settings ?? {};
    const own = (part: string) => this.group(ctx.path, node.key, part);
    const arrived = own('arriving');
    const done = own('target_done');
    const here = own('target_here');
    const timedOut = own('target_timeout');
    const failedOnTarget = own('target_failed');
    const enabled = new Set(portsFor(node).map((p) => p.name));
    const path = this.model.nodes.get(node.id)?.path ?? [];
    const impl = node.impl?.ref ? node.impl : undefined;
    const kind = this.opts.stubAll ? 'todo' : (impl?.kind ?? 'todo');
    const sim = this.opts.simulate && kind === 'todo';
    for (const p of portsFor(node)) if (p.direction === 'out') this.target(ctx, node, p.name);
    const never = ['unreachable', 'unchanged'].filter((p) => enabled.has(p));
    if (kind === 'playbook' && enabled.has('timeout')) never.push('timeout');
    if (never.length > 0)
      this.finding(
        'codegen-target-ports',
        'warning',
        `"${node.title}" runs on its inventory_target (${target}): arriving hosts never take ${never.join(', ')}`,
        path,
        node.id,
      );
    const timeoutPort = enabled.has('timeout') && kind !== 'playbook';
    const arriving = `{{ groups['${arrived}'] | default([]) }}`;
    const guard: OutMap = {
      name: `[${node.key}] no host arrived`,
      'ansible.builtin.meta': 'end_play',
      when: 'afd_arriving | length == 0',
    };
    // AFD-560: the target's hosts this run has, as Ansible counts them: without those a limit leaves
    // out, and with those lost before this step, for which the work was not done.
    const inRun: Out[] = [
      {
        name: `[${node.key}] target hosts of this run`,
        'ansible.builtin.set_fact': {
          afd_target_hosts:
            "{{ query('ansible.builtin.inventory_hostnames', afd_target_pattern) | intersect(ansible_play_hosts_all) }}",
        },
        vars: { afd_target_pattern: target },
      },
      { name: `[${node.key}] target is here`, 'ansible.builtin.group_by': { key: here } },
    ];
    const plays: Out[] = [
      {
        name: `${title}: arriving hosts`,
        hosts: this.pattern(hosts.join(':'), { not: this.held(ctx, node) }),
        gather_facts: false,
        tags: flow([tag]),
        vars: { flow_node_id: node.id },
        tasks: [{ name: `[${node.key}] arriving`, 'ansible.builtin.group_by': { key: arrived } }],
      },
    ];
    const inputs = inputVars(this.model, ctx.level.id, node, 'hostvars[afd_arriving | first]');

    if (kind === 'playbook') {
      const root = (this.opts.root ?? '../../..').replace(/\/+$/, '');
      const ref = (impl?.ref ?? '').replace(/^\.?\//, '');
      plays.push(
        comment(
          `${title}: playbook ${ref} on ${target}; its plays should target "{{ afd_hosts }}"`,
        ),
        {
          import_playbook: `${root}/${ref}`,
          vars: {
            afd_target_pattern: target,
            afd_arriving: arriving,
            afd_hosts: `{{ (afd_arriving | length > 0) | ternary(afd_target_pattern, 'afd_no_hosts') }}`,
            ...((impl?.params ?? {}) as OutMap),
            ...inputs,
          },
          tags: flow([tag]),
        },
        {
          // Hosts that failed inside the playbook left the run; the rest finished.
          name: `${title}: target done`,
          hosts: target,
          gather_facts: false,
          tags: flow([tag]),
          vars: { flow_node_id: node.id, afd_arriving: arriving },
          tasks: [
            guard,
            ...inRun,
            ...this.captures(node),
            { name: `[${node.key}] target done`, 'ansible.builtin.group_by': { key: done } },
          ],
        },
      );
    } else {
      const vars: OutMap = {
        flow_node_id: node.id,
        afd_arriving: arriving,
        ...this.repoRoot(node),
        ...inputs,
      };
      if (this.opts.simulate) {
        const key = [...ctx.path, node.key].join('/');
        vars.afd_sim = `{{ (afd_simulate | default({}))['${key}'] | default({}) }}`;
      }
      const timeout = timeoutValue(settings.timeout);
      const reg = registerName(node, impl);
      const hidden = this.hidden(node);
      // AFD-560: the arriving hosts wait for the result, also when the target loses every host.
      const keep = hidden && settings.serial === undefined && target !== KEEPER;
      const extra: Out[] = hidden ? [handlersNow(node)] : [];
      let body: OutMap;
      if (impl && kind !== 'todo') {
        body = bindingTask(node, impl, timeout);
        if (sharesRunOnceFailure(impl)) {
          body.ignore_errors = true;
          extra.push(runOnceFailure(node, reg));
        }
      } else {
        const facts = stubFacts(node);
        if (facts) extra.push(facts);
        this.todo = true;
        const failing = ['failed', ...(enabled.has('timeout') ? ['timeout'] : [])];
        body = {
          name: `[${node.key}] TODO`,
          'ansible.builtin.debug': {
            msg: `TODO: ${jinjaLiteral(oneLine(node.intent || node.title))}`,
          },
          failed_when: sim ? simOn(failing, sharesRunOnceFailure(impl)) : undefined,
        };
      }
      const finished: OutMap = {
        name: `[${node.key}] target done`,
        'ansible.builtin.group_by': {
          key:
            kind === 'module' || kind === 'script'
              ? `{{ '${failedOnTarget}' if (${reg}.unreachable | default(false)) else '${done}' }}`
              : done,
        },
      };
      const timedTest = sim
        ? simOn(['timeout'], sharesRunOnceFailure(impl))
        : '(ansible_failed_result.timedout | default(false))';
      plays.push({
        name: title,
        hosts: keep ? flow([target, KEEPER]) : target,
        gather_facts: false,
        serial: settings.serial,
        ...this.privilege(node),
        tags: flow([tag, ...(settings.tags ?? [])]),
        vars,
        tasks: [
          guard,
          ...(keep
            ? [
                {
                  ...keeper(
                    node,
                    "query('ansible.builtin.inventory_hostnames', afd_target_pattern)",
                  ),
                  vars: { afd_target_pattern: target },
                },
              ]
            : []),
          ...inRun,
          ...this.recordInputs(node),
          // AFD-560: the stub of a playbook step fails as the playbook does: nothing rescues it.
          ...(runsPlaybook(node)
            ? [body, ...extra, ...this.captures(node), finished]
            : [
                {
                  block: [body, ...extra, ...this.captures(node), finished],
                  rescue: [
                    {
                      name: `[${node.key}] target failed`,
                      'ansible.builtin.group_by': {
                        key: timeoutPort
                          ? `{{ '${timedOut}' if ${timedTest} else '${failedOnTarget}' }}`
                          : failedOnTarget,
                      },
                    },
                    failureRecord(
                      node,
                      [...ctx.path, node.key].join('/'),
                      kind !== 'todo' && sharesRunOnceFailure(impl) ? reg : undefined,
                    ),
                    ...(hidden ? [goOn(node, [...ctx.path, node.key].join('/'), keep)] : []),
                  ],
                },
              ]),
        ],
      });
    }

    // Route the arriving hosts on the target's result; outputs come from the first finished host.
    const limit = settings.max_fail_percentage;
    const failed =
      typeof limit === 'number'
        ? `afd_target | length == 0 or (afd_target_failed | length) * 100 > ${limit} * (afd_target | length)`
        : 'afd_target | length == 0 or afd_target_failed | length > 0';
    const failedGroup = this.target(ctx, node, 'failed_hosts');
    const failGroup = timeoutPort
      ? `('${this.target(ctx, node, 'timeout')}' if (groups['${timedOut}'] | default([]) | length > 0) else '${failedGroup}')`
      : `'${failedGroup}'`;
    const outputs = [
      ...new Set(
        Object.keys(node.outputs ?? {})
          .map((o) => outputVar(this.model, node, o).split(/[.[]/)[0] as string)
          .filter(Boolean),
      ),
    ];
    const failPorts = ['failed_hosts', ...(timeoutPort ? ['timeout'] : [])];
    const tasks: Out[] = [
      {
        name: `[${node.key}] target matched no host`,
        'ansible.builtin.debug': {
          msg: "inventory_target {{ afd_target_pattern }} {{ 'has no host left in this run (a limit leaves them out, or they were lost)' if query('ansible.builtin.inventory_hostnames', afd_target_pattern) else 'matched no host' }}: every arriving host takes failed_hosts",
        },
        when: 'afd_target | length == 0',
        run_once: true,
      },
      {
        name: `[${node.key}] target hosts that did not finish`,
        'ansible.builtin.debug': { msg: "{{ afd_target_failed | join(', ') }}" },
        when: 'afd_target_failed | length > 0',
        run_once: true,
      },
    ];
    // One per variable, only when the target host set it, as a step's captures (AFD-53): a stub
    // registers nothing, and an unguarded read failed every arriving host (found by AFD-114).
    for (const o of outputs)
      tasks.push({
        name: `[${node.key}] outputs from the target (${o})`,
        'ansible.builtin.set_fact': { [o]: `{{ hostvars[afd_target_done | first].${o} }}` },
        when: `afd_target_done | length > 0 and hostvars[afd_target_done | first].${o} is defined`,
      });
    // AFD-186: the arriving hosts take the target's failure, so the step on failed_hosts reads it.
    tasks.push({
      name: `[${node.key}] failure from the target`,
      'ansible.builtin.set_fact': Object.fromEntries(
        FAILURE_FACTS.map((f) => [
          f,
          `{{ hostvars[afd_target_failed | first].${f} | default(none) }}`,
        ]),
      ),
      when: 'afd_target_failed | length > 0',
    });
    tasks.push(...failPorts.flatMap((p) => this.portComment(ctx, node, p)), {
      name: `[${node.key}] route ${['ok_hosts', ...failPorts].join(', ')}`,
      'ansible.builtin.group_by': {
        key: `{{ ${failGroup} if (${failed}) else '${this.target(ctx, node, 'ok_hosts')}' }}`,
      },
    });
    if (enabled.has('always')) tasks.push(route(node, 'always', this.target(ctx, node, 'always')));
    plays.push({
      name: `${title}: route`,
      hosts: arrived,
      gather_facts: false,
      tags: flow([tag]),
      vars: {
        flow_node_id: node.id,
        afd_target_pattern: target,
        afd_target: `{{ hostvars[groups['${here}'] | first].afd_target_hosts if groups['${here}'] | default([]) else [] }}`,
        afd_target_done: `{{ groups['${done}'] | default([]) }}`,
        afd_target_failed: '{{ afd_target | difference(afd_target_done) }}',
      },
      tasks,
    });
    if (this.planning)
      this.steps.push({
        ...this.stepBase(ctx, node, hosts),
        kind: 'target',
        pattern: target,
        todo: `TODO: ${oneLine(node.intent || node.title)}`,
        ...(typeof limit === 'number' ? { maxFail: limit } : {}),
        ...(runsPlaybook(node) ? { playbook: true as const } : {}),
        ...(runsOnce(impl) ? { once: { failure: sharesRunOnceFailure(impl) } } : {}),
      });
    return plays;
  }

  // ---- the plan of a scenario build (AFD-114) ------------------------------------------------

  /** A scenario build (simulate, every step a stub) of the whole flow records its plan. */
  private get planning(): boolean {
    return !!this.opts.simulate && !!this.opts.stubAll && !this.segment;
  }

  /** The output ports of a node the generator routed, with their (resolved) groups. */
  private routedPorts(node: FlowNode): Record<string, string> {
    const out: Record<string, string> = {};
    const prefix = `${node.id}|`;
    for (const [memo, group] of this.targets)
      if (memo.startsWith(prefix)) out[memo.slice(prefix.length)] = group;
    return out;
  }

  private stepBase(ctx: LevelCtx, node: FlowNode, hosts: string[]) {
    const terms: HostTerm[] = hosts
      .flatMap((h) => h.split(':'))
      .filter(Boolean)
      .map((h) => (h.startsWith('{{') ? { start: true as const } : { group: h }));
    const stops = Object.fromEntries(
      this.stopTasks(
        ctx,
        node,
        ctx.level.edges.filter((e): e is Edge => !!e?.from && !!e.to),
      ).map((s) => [s.port, s.end.id]),
    );
    return {
      node: node.id,
      attribute: this.rollingSub ?? node.id,
      key: [...ctx.path, node.key].join('/'),
      label: `[${node.key}] ${oneLine(node.title)}`,
      hosts: terms,
      ports: this.routedPorts(node),
      serial: node.settings?.serial !== undefined,
      ...(Object.keys(stops).length ? { stops } : {}),
    };
  }

  private record(ctx: LevelCtx, node: FlowNode, hosts: string[], edges: Edge[]): void {
    if (!this.planning) return;
    const base = this.stepBase(ctx, node, hosts);
    switch (node.type) {
      case 'decision':
      case 'approval':
      case 'parallel':
        this.steps.push({ ...base, kind: node.type });
        return;
      case 'join': {
        const members: string[] = [];
        for (const e of edges) {
          const from = e.to.node === node.id ? this.model.nodes.get(e.from.node)?.node : undefined;
          const group =
            from && from.type !== 'start' && this.targets.get(`${from.id}|${e.from.port}`);
          if (group) members.push(group);
        }
        this.steps.push({
          ...base,
          kind: 'join',
          mode: node.join_mode === 'any' ? 'any' : 'all',
          members,
          needs: this.joinNeeds(ctx, node),
        });
        return;
      }
      default: {
        const limit = node.settings?.max_fail_percentage;
        const impl = node.impl?.ref ? node.impl : undefined;
        this.steps.push({
          ...base,
          kind: 'task',
          todo: `TODO: ${oneLine(node.intent || node.title)}`,
          // AFD-144: the hosts this step fails, as the generated code counts them.
          ...(typeof limit === 'number' && !runsPlaybook(node)
            ? {
                maxFail: {
                  limit,
                  ...(limitIsHandled(this.model, node) ? { handled: true as const } : {}),
                  ...(node.settings?.serial !== undefined ? { serial: node.settings.serial } : {}),
                  ...(limitPerBatch(node) ? { perBatch: true as const } : {}),
                },
              }
            : {}),
          ...(runsPlaybook(node) ? { playbook: true as const } : {}),
          ...(runsOnce(impl) ? { once: { failure: sharesRunOnceFailure(impl) } } : {}),
        });
      }
    }
  }

  // ---- plays -----------------------------------------------------------------------------------

  /**
   * A playbook binding: `import_playbook` cannot sit inside a play, so the node is the import (its
   * plays target `afd_hosts`, the hosts arriving here) and a play that routes the hosts still
   * active to ok_hosts. Hosts that fail inside the playbook stop there (ADR-0011).
   */
  private playbookNode(ctx: LevelCtx, node: FlowNode, hosts: string[]): string[] {
    const tag = `node_${node.id}`;
    const root = (this.opts.root ?? '../../..').replace(/\/+$/, '');
    const ref = (node.impl?.ref ?? '').replace(/^\.?\//, '');
    const pattern = hosts.join(':');
    const not = this.held(ctx, node);
    if (
      portsFor(node).some(
        (p) => p.name !== 'failed_hosts' && p.direction === 'out' && p.name !== 'ok_hosts',
      )
    )
      this.finding(
        'codegen-playbook-ports',
        'warning',
        `"${node.title}" runs a playbook: only ok_hosts can be routed, other ports stay empty`,
        this.model.nodes.get(node.id)?.path ?? [],
        node.id,
      );
    for (const p of portsFor(node)) if (p.direction === 'out') this.target(ctx, node, p.name);
    return [
      commentLine(
        `[${node.key}] ${oneLine(node.title)}: playbook ${oneLine(ref)}; its plays should target "{{ afd_hosts }}"`,
      ),
      ...writeBlock(
        [
          {
            import_playbook: `${root}/${ref}`,
            vars: {
              // The order play empties `ungrouped`, which may be what the start names.
              afd_hosts: [
                this.ordered.size && pattern.startsWith('{{') ? ORDER_GROUP : pattern,
                ...not,
              ].join(':'),
              ...((node.impl?.params ?? {}) as OutMap),
              ...inputVars(this.model, ctx.level.id, node),
            },
            // AFD-460: its plays name their own hosts: a stopped run skips their tasks.
            ...(this.stops ? { when: GOING } : {}),
            tags: flow([tag]),
          },
          {
            name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}: route`,
            hosts: this.pattern(pattern, { not }),
            gather_facts: false,
            tags: flow([tag]),
            tasks: [
              ...this.captures(node),
              route(node, 'ok_hosts', this.target(ctx, node, 'ok_hosts')),
            ],
          },
        ],
        0,
      ),
    ];
  }

  private play(
    ctx: LevelCtx,
    node: FlowNode,
    hosts: string[],
    edges: Edge[],
    keep = false,
  ): OutMap {
    const tag = `node_${node.id}`;
    const vars: OutMap = {
      flow_node_id: node.id,
      ...this.repoRoot(node),
      ...inputVars(this.model, ctx.level.id, node),
    };
    if (this.opts.simulate) {
      const key = [...ctx.path, node.key].join('/');
      vars.afd_sim = `{{ (afd_simulate | default({}))['${key}'] | default({}) }}`;
    }
    const settings = node.settings ?? {};
    let tasks: Out[];
    switch (node.type) {
      case 'decision':
        tasks = this.decisionTasks(ctx, node);
        break;
      case 'approval':
        tasks = [
          // Before the gate: a runner that waits for a person shows it with the question.
          ...this.summaryTasks(node),
          ...(this.segment?.seg.gate === node.id && !ctx.parent
            ? [
                {
                  name: `[${node.key}] wait for a decision`,
                  'ansible.builtin.group_by': { key: this.group([], node.key, 'waiting') },
                },
                ...(this.segment.seg.held?.size
                  ? [
                      {
                        name: `[${node.key}] hold the steps other branches lead to`,
                        'ansible.builtin.group_by': { key: this.group([], node.key, 'held') },
                      },
                    ]
                  : []),
              ]
            : this.approvalTasks(ctx, node, vars)),
        ];
        break;
      case 'parallel':
        tasks = legalPorts(node)
          .filter((p) => p.enabled && p.name.startsWith('branch_'))
          .map((p) => route(node, p.name, this.target(ctx, node, p.name)));
        break;
      case 'join':
        tasks = this.joinTasks(ctx, node, edges);
        break;
      default:
        tasks = this.taskTasks(ctx, node, keep);
    }
    this.record(ctx, node, hosts, edges);
    return {
      name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`,
      hosts: hosts.join(':'),
      gather_facts: false,
      serial: settings.serial,
      ...this.privilege(node),
      tags: flow([tag, ...(settings.tags ?? [])]),
      vars,
      tasks,
    };
  }

  /**
   * A step's outputs that are not its register, copied into its own variables for the hosts that
   * finished it (AFD-53), so another step setting the same fact cannot change what readers get. An
   * output the code did not set stays unset, and its reader fails as it would have.
   */
  private captures(node: FlowNode): Out[] {
    // AFD-275: a script step's outputs are the keys of the JSON object it printed.
    const script =
      node.impl?.kind === 'script' && node.impl.ref && !this.opts.stubAll
        ? registerName(node)
        : undefined;
    const controller = !!script && scriptParams(node.impl ?? {}).run_on === 'controller';
    const captures = capturedOutputs(this.model, node).map(([out, name]): Out => {
      const read = script
        ? scriptOutput(script, out, controller)
        : { value: `{{ ${out} }}`, when: `${out} is defined` };
      return {
        name: captureTaskName(node.key, out),
        'ansible.builtin.set_fact': { [name]: read.value },
        when: read.when,
      };
    });
    return script && captures.length
      ? [scriptOutputCheck(node.key, script, controller), ...captures]
      : captures;
  }

  /**
   * AFD-177: `afd_repo_root`, the repository as an absolute path, for a step whose code reads it
   * or runs files the flow cannot see (a task file, a role). playbook_dir is generated/ and Ansible
   * does not let a play change it; shared files use `{{ afd_repo_root | default(playbook_dir) }}`.
   */
  private repoRoot(node: FlowNode): OutMap {
    const impl = node.impl;
    // AFD-416: a scenario build runs no binding, so the binding leaves its code (and the
    // scenario key) as it was.
    if (!impl?.ref || impl.kind === 'playbook' || this.opts.stubAll) return {};
    const file = impl.kind === 'module' ? localFileOf(impl.ref, impl.params) : undefined;
    const reads =
      impl.kind === 'role' ||
      // AFD-275: a script is read from the repository by path.
      impl.kind === 'script' ||
      isIncludeTasks(impl.ref) ||
      // AFD-291: a relative file the step reads is written from the root.
      (!!file && !file.asWritten) ||
      JSON.stringify([impl.params ?? null, impl.keywords ?? null]).includes('afd_repo_root');
    if (!reads) return {};
    const root = (this.opts.root ?? '../../..').replace(/\/+$/, '');
    return { afd_repo_root: `{{ (playbook_dir ~ '/${root}') | ansible.builtin.realpath }}` };
  }

  /**
   * AFD-341: the values the step's inputs have for each host, recorded for the run view. Not in a
   * scenario build: a simulation's inputs say nothing about a real run.
   */
  private recordInputs(node: FlowNode): Out[] {
    if (this.opts.stubAll) return [];
    const task = recordInputsTask(this.model, node);
    return task ? [task] : [];
  }

  private taskTasks(ctx: LevelCtx, node: FlowNode, keep = false): Out[] {
    const enabled = new Set(portsFor(node).map((p) => p.name));
    const impl = node.impl?.ref ? node.impl : undefined;
    const kind =
      !this.opts.stubAll &&
      (impl?.kind === 'module' || impl?.kind === 'role' || impl?.kind === 'script')
        ? impl.kind
        : 'todo';
    const sim = this.opts.simulate && kind === 'todo';
    const timeout = timeoutValue(node.settings?.timeout);
    const reg = registerName(node, impl);
    const on = (port: string) => this.target(ctx, node, port);

    let body: OutMap;
    const hidden = this.hidden(node);
    const extra: Out[] = hidden ? [handlersNow(node)] : [];
    const runOnce = kind !== 'todo' && sharesRunOnceFailure(impl);
    if (kind !== 'todo' && impl) {
      body = bindingTask(node, impl, timeout);
      if (runOnce) {
        body.ignore_errors = true;
        extra.push(runOnceFailure(node, reg));
      }
      // AFD-292: a handler runs for the hosts on which a step notifying it changed something.
      if (node.notified) {
        const changed = notifiersOf(node, ctx.level.nodes)
          .filter(reportsChange)
          .map((n) => `(${registerName(n, n.impl ?? undefined)} | default({})) is changed`);
        const notified = changed.length ? changed.join(' or ') : 'false';
        const before = body.when;
        body.when =
          before === undefined
            ? notified
            : [...(Array.isArray(before) ? before : [before]), notified];
      }
    } else {
      const facts = stubFacts(node);
      if (facts) extra.push(facts);
      this.todo = true;
      const failing = ['failed', ...(enabled.has('timeout') ? ['timeout'] : [])];
      if (runsPlaybook(node) && enabled.has('unreachable')) failing.push('unreachable');
      body = {
        name: `[${node.key}] TODO`,
        'ansible.builtin.debug': {
          msg: `TODO: ${jinjaLiteral(oneLine(node.intent || node.title))}`,
        },
        failed_when: sim ? simOn(failing, sharesRunOnceFailure(impl)) : undefined,
      };
    }

    // ok_hosts, refined by unchanged (module results or simulation) and unreachable (module
    // results ignore unreachable so the host stays routable, ADR-0009).
    const okChoices: Choice[] = [];
    if (kind === 'module' || kind === 'script') {
      const group = enabled.has('unreachable')
        ? on('unreachable')
        : this.unreachableNotEnabled(ctx, node);
      okChoices.push({ test: `(${reg}.unreachable | default(false))`, group, port: 'unreachable' });
      // AFD-560: the result of an include is never "changed", whatever its tasks did.
      if (enabled.has('unchanged') && !hidden)
        okChoices.push({ test: `not ${reg}.changed`, group: on('unchanged'), port: 'unchanged' });
    } else if (sim) {
      for (const port of ['unreachable', 'unchanged'])
        if (enabled.has(port))
          okChoices.push({ test: simOn([port], runsOnce(impl)), group: on(port), port });
    }
    // AFD-562: they wait in groups of their own until the step's failures are counted (limitPlays).
    const asked = this.limitOf(ctx, node);
    const later = !!asked && limitIsHandled(this.model, node);
    const wait = (part: string) => this.group(ctx.path, node.key, part);
    on('ok_hosts');
    const okRoute = later
      ? {
          ...choose(
            node,
            okChoices.map((c) =>
              c.port === 'unchanged' ? { ...c, group: wait('passed_same') } : c,
            ),
            { group: wait('passed'), port: 'ok_hosts' },
          ),
          name: `[${node.key}] keep the hosts it did not fail until all are counted`,
        }
      : choose(node, okChoices, { group: on('ok_hosts'), port: 'ok_hosts' });

    const failChoices: Choice[] = [];
    if (enabled.has('timeout')) {
      // AFD-469: a shared run_once failure is the registered result, not the failed task's.
      const test = sim
        ? simOn(['timeout'], sharesRunOnceFailure(impl))
        : runOnce
          ? `(ansible_failed_result.timedout | default(false)) or (${reg}.timedout | default(false))`
          : '(ansible_failed_result.timedout | default(false))';
      failChoices.push({ test, group: on('timeout'), port: 'timeout' });
    }
    // AFD-144: max_fail_percentage counts the hosts this step failed, in a group of its own. The
    // port groups can be a parent subflow's, which already hold the hosts other steps failed.
    const failedHere = asked?.failedHere;
    const unreachableHere = okChoices.find((c) => c.port === 'unreachable');
    const counted: Out[] = failedHere
      ? [
          {
            name: `[${node.key}] count the failure`,
            'ansible.builtin.group_by': { key: failedHere },
          },
        ]
      : [];
    const rescue: Out[] = [
      ...['failed_hosts', ...failChoices.map((c) => c.port)].flatMap((p) =>
        this.portComment(ctx, node, p),
      ),
      ...counted,
      choose(node, failChoices, { group: on('failed_hosts'), port: 'failed_hosts' }),
      failureRecord(node, [...ctx.path, node.key].join('/'), runOnce ? reg : undefined),
      ...(hidden ? [goOn(node, [...ctx.path, node.key].join('/'), keep)] : []),
    ];
    const countUnreachable: Out[] =
      failedHere && unreachableHere
        ? [
            {
              name: `[${node.key}] count the unreachable`,
              'ansible.builtin.group_by': { key: failedHere },
              when: unreachableHere.test,
            },
          ]
        : [];
    // AFD-560: the stub of a playbook step fails as the playbook does: no rescue, only ok_hosts.
    if (runsPlaybook(node))
      return [body, ...extra, ...this.captures(node), route(node, 'ok_hosts', on('ok_hosts'))];
    const block: OutMap = {
      block: [body, ...extra, ...this.captures(node), okRoute, ...countUnreachable],
      rescue,
    };
    const took = this.tookGroup(ctx, node);
    const always: Out[] = [
      ...(enabled.has('always') ? [route(node, 'always', on('always'))] : []),
      ...(took
        ? [
            {
              name: `[${node.key}] keep that the host came through`,
              'ansible.builtin.group_by': { key: took },
            },
          ]
        : []),
    ];
    if (always.length) block.always = always;
    const tasks: Out[] = [...this.recordInputs(node), block];
    if (later && node.settings?.serial !== undefined) {
      // The batches behind too many failures do not start the work.
      const back = wait('held_back');
      tasks.unshift({
        name: `[${node.key}] keep this batch from the work after too many failures`,
        'ansible.builtin.group_by': { key: back },
        when: asked.last
          ? `groups['${back}'] | default([]) | length > 0 or ${asked.overAll}`
          : (asked.overAll ?? asked.over),
      });
      block.when = `inventory_hostname not in groups['${back}'] | default([])`;
    } else if (asked && !later) {
      tasks.push(this.limitStop(node, asked.limit, asked.over, asked.count, asked.total));
      // The batches before may have lost hosts.
      if (asked.overAll && node.settings?.serial !== undefined)
        tasks.unshift(
          this.limitStop(
            node,
            asked.limit,
            asked.overAll,
            asked.all ?? asked.count,
            asked.totalAll,
          ),
        );
    }
    // With a tag of its own the step may be left out: its hosts have not left the play then.
    const starts =
      asked?.started ??
      (this.hidden(node) && node.settings?.tags?.length && this.inOwnWay(node)
        ? this.group(ctx.path, node.key, 'started')
        : undefined);
    if (starts)
      tasks.unshift({
        name: `[${node.key}] count the hosts it starts on`,
        'ansible.builtin.group_by': { key: starts },
      });
    if (asked?.last)
      tasks.unshift({
        name: `[${node.key}] count the batch`,
        'ansible.builtin.set_fact': { afd_batch: '{{ ansible_play_batch }}' },
      });
    return tasks;
  }

  /**
   * Module hosts that turn unreachable on a node without the port: they bubble to an enclosing
   * subflow's `unreachable` when it has one, else they fail in the outcome play.
   */
  private unreachableNotEnabled(ctx: LevelCtx, node: FlowNode): string {
    const parent = ctx.parent;
    if (parent && unreachableBubbles(parent.node))
      return this.target(parent.ctx, parent.node, 'unreachable');
    const group = this.group(ctx.path, node.key, 'unreachable');
    if (!this.routes[group]) {
      this.routes[group] = { node: node.id, port: 'unreachable' };
      this.outcome.push({
        order: this.order,
        groups: [group],
        name: `[${node.key}] unreachable`,
        msg: `Stopped at [${node.key}] ${jinjaLiteral(oneLine(node.title))}: host unreachable (the unreachable port is not enabled)`,
      });
    }
    return group;
  }

  /** Comment in the rescue saying where an open, decided or bubbling fail port leads. */
  private portComment(ctx: LevelCtx, node: FlowNode, port: string): Out[] {
    const target = this.target(ctx, node, port);
    const own = this.group(ctx.path, node.key, port);
    if (target !== own) {
      const r = this.routes[target];
      const owner = r ? this.model.nodes.get(r.node)?.node : undefined;
      return owner ? [comment(`${port} leaves this level as [${owner.key}] ${r?.port}`)] : [];
    }
    if (this.taken(ctx).wired.has(portKey(node.id, port))) return [];
    const decided = !!portAccepted(this.doc, node.id, port);
    return [
      comment(
        decided
          ? `${port} is open on purpose: these hosts stop in the outcome play`
          : `${port} is open: these hosts fail in the outcome play`,
      ),
    ];
  }

  private decisionTasks(ctx: LevelCtx, node: FlowNode): Out[] {
    const yes = this.target(ctx, node, 'true');
    const no = this.target(ctx, node, 'false');
    const condition = node.condition?.trim();
    if (!condition || this.opts.stubAll) {
      this.todo = true;
      const choices = this.opts.simulate
        ? [{ test: simIn('false'), group: no, port: 'false' }]
        : [];
      const pick = choose(node, choices, { group: yes, port: 'true' });
      return [
        {
          name: `[${node.key}] TODO`,
          'ansible.builtin.debug': {
            msg: condition
              ? `Scenario: ${jinjaLiteral(oneLine(node.title))} takes true unless afd_simulate sends a host to false`
              : `TODO: ${jinjaLiteral(oneLine(node.title))} has no condition yet, so every host takes true`,
          },
        },
        pick,
      ];
    }
    const error = this.group(ctx.path, node.key, 'condition_error');
    this.routes[error] = { node: node.id, port: 'condition_error' };
    this.outcome.push({
      order: this.order,
      groups: [error],
      name: `[${node.key}] condition error`,
      msg: `Stopped at [${node.key}] ${jinjaLiteral(oneLine(node.title))}: the condition could not be evaluated`,
    });
    const braces = unwrapped(condition) !== undefined;
    const expr = braces ? conditionExpr(condition) : readBackslashes(conditionExpr(condition)).text;
    const choices = [{ test: `not (${expr})`, group: no, port: 'false' }];
    if (conditionMayBeText(condition)) {
      // The text of an INI inventory or a string input is true in Jinja whatever it says: a host
      // whose value reads as a no must not take true, nor does `when:` accept it.
      const text = this.group(ctx.path, node.key, 'condition_text');
      this.routes[text] = { node: node.id, port: 'condition_error' };
      const said = jinjaLiteral(oneLine(/\s/.test(expr) ? `(${expr})` : expr));
      this.outcome.push({
        order: this.order,
        groups: [text],
        name: `[${node.key}] the condition gave a text`,
        msg: `Stopped at [${node.key}] ${jinjaLiteral(oneLine(node.title))}: the condition gave the text of a no ("false", "no", "off", "n", "f" or "0"), not false. An INI inventory and a string input give text: write the condition as ${said} | bool`,
      });
      choices.unshift({
        test: `(${expr}) is string and (${expr}) | trim | lower in ${NO_WORDS}`,
        group: text,
        port: 'condition_error',
      });
    }
    return [
      {
        // Ansible doubles the backslashes of a string in `{{ }}`, and not in a `when:` or in `{% %}`
        // (AFD-560): there `'\n'` is a line break; what `'\b'` is, flow/backslashes says. A condition written in braces gets what it asks for.
        block: [
          choose(node, choices, { group: yes, port: 'true' }, expr.includes('\\') && !braces),
        ],
        rescue: [
          {
            name: `[${node.key}] condition could not be evaluated`,
            'ansible.builtin.group_by': { key: error },
          },
        ],
      },
    ];
  }

  private approvalTasks(ctx: LevelCtx, node: FlowNode, vars: OutMap): Out[] {
    const enabled = new Set(portsFor(node).map((p) => p.name));
    const ports = ['approved', ...['rejected', 'timeout'].filter((p) => enabled.has(p))];
    // A local run approves unless the extra var afd_approvals names another outcome for this
    // approval (AFD-21); AWX workflow runs wait in a real approval node (AFD-11).
    const key = [...ctx.path, node.key].join('/');
    this.approvals.push(key);
    vars.afd_approval = `{{ (afd_approvals | default({}))['${key}'] | default('approved') }}`;
    const pick = 'afd_approval';
    const choices: Choice[] = ports
      .slice(1)
      .map((port) => ({ test: `${pick} == '${port}'`, group: this.target(ctx, node, port), port }));
    if (this.opts.simulate) {
      for (const port of ['rejected', 'timeout'])
        if (enabled.has(port))
          choices.push({ test: simIn(port), group: this.target(ctx, node, port), port });
    }
    return [
      {
        name: `[${node.key}] local approval`,
        'ansible.builtin.debug': {
          msg: `${jinjaLiteral(oneLine(node.title))}: {{ afd_approval }} in this local run (afd_approvals chooses; AWX workflow runs wait in an approval node)`,
        },
        run_once: true,
      },
      {
        name: `[${node.key}] afd_approvals outcome`,
        'ansible.builtin.fail': {
          msg: `afd_approvals['${key}'] must be one of ${ports.join(', ')}`,
        },
        when: `${pick} not in [${ports.map((p) => `'${p}'`).join(', ')}]`,
      },
      choose(node, choices, { group: this.target(ctx, node, 'approved'), port: 'approved' }),
    ];
  }

  /**
   * AFD-439: an approval's or an end's summary, rendered once for the hosts that reached the step
   * and recorded with the run's stats (afd_summaries, by node id), as the flow's outputs are. The
   * template reads the node's inputs as the first host has them, `afd_hosts` (who is there),
   * `afd_each` (each host's inputs) and `hostvars`. A summary that cannot be rendered never fails
   * a host: the run goes on without it. AFD-466: an approval's message is rendered the same way,
   * into afd_messages.
   */
  private summaryTasks(node: FlowNode): Out[] {
    const summary = node.summary?.trim() ? node.summary : undefined;
    const message =
      node.type === 'approval' && node.approval?.message?.trim()
        ? node.approval.message
        : undefined;
    if ((!summary && !message) || this.opts.stubAll) return [];
    const inputs = Object.keys(node.inputs ?? {});
    const there = 'ansible_play_hosts';
    return [
      {
        name: `[${node.key}] summary: what each host has`,
        'ansible.builtin.set_fact': {
          // One expression: a templated dict keeps each value's type.
          afd_summary_in: `{{ {${inputs
            .map((n) => `${jinjaValue(n)}: (${n} | default(none))`)
            .join(', ')}} }}`,
        },
        ignore_errors: true,
      },
      {
        name: `[${node.key}] summary`,
        'ansible.builtin.set_stats': {
          data: {
            ...(summary ? { afd_summaries: { [node.id]: summary } } : {}),
            ...(message ? { afd_messages: { [node.id]: message } } : {}),
          },
          per_host: false,
          aggregate: true,
        },
        vars: {
          afd_hosts: `{{ ${there} }}`,
          afd_each: `{{ dict(${there} | zip(${there} | map('extract', hostvars, 'afd_summary_in'))) }}`,
        },
        run_once: true,
        ignore_errors: true,
      },
    ];
  }

  /** AFD-439: the play that renders a top-level end's summary for the hosts that end there. */
  private endSummary(ctx: LevelCtx, node: FlowNode, edges: Edge[]): OutMap | undefined {
    if (ctx.parent) return undefined;
    const tasks = this.summaryTasks(node);
    if (tasks.length === 0) return undefined;
    const groups = new Set<string>();
    for (const e of edges) {
      const from = e.to.node === node.id ? this.model.nodes.get(e.from.node)?.node : undefined;
      const group = from && from.type !== 'start' ? this.target(ctx, from, e.from.port) : '';
      if (group) groups.add(group);
    }
    if (groups.size === 0) return undefined;
    this.readsOf(ctx, node.id, [...groups]);
    const not = this.held(ctx, node);
    const hosts = [...groups].join(':');
    return {
      name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}: summary`,
      hosts: not.length ? flow([hosts, ...not]) : hosts,
      gather_facts: false,
      tags: flow([`node_${node.id}`]),
      vars: { flow_node_id: node.id, ...inputVars(this.model, ctx.level.id, node) },
      tasks,
    };
  }

  private joinTasks(ctx: LevelCtx, node: FlowNode, edges: Edge[]): Out[] {
    const ok = this.target(ctx, node, 'ok_hosts');
    if (node.join_mode === 'any') return [route(node, 'ok_hosts', ok)];
    for (const e of edges) {
      const from = e.to.node === node.id ? this.model.nodes.get(e.from.node)?.node : undefined;
      if (from && from.type !== 'start') this.target(ctx, from, e.from.port);
    }
    const inOne = (groups: string[]) =>
      groups.map((g) => `inventory_hostname in groups['${g}'] | default([])`).join(' or ');
    const needs = this.joinNeeds(ctx, node);
    const each = needs.map(({ took, any }) =>
      took
        ? `(not (${inOne(took)}) or ${inOne(any)})`
        : any.length > 1 && needs.length > 1
          ? `(${inOne(any)})`
          : inOne(any),
    );
    const all = each.join(' and ') || 'true';
    if (portsFor(node).some((p) => p.name === 'failed_hosts')) {
      const failed = this.target(ctx, node, 'failed_hosts');
      return [
        choose(node, [{ test: `not (${all})`, group: failed, port: 'failed_hosts' }], {
          group: ok,
          port: 'ok_hosts',
        }),
      ];
    }
    return [{ ...route(node, 'ok_hosts', ok), when: all }];
  }

  /**
   * AFD-489: what an "all" join asks of a host, as routing groups: one of `any` for each entry (the
   * hosts of a fork only, where not every arriving host went through it). One rule for the
   * generated code and the simulator's plan; the rule itself is flow/joins.
   */
  private joinNeeds(ctx: LevelCtx, node: FlowNode): { took?: string[]; any: string[] }[] {
    this.paths ??= new FlowPaths(this.model);
    const group = (e: Edge) =>
      this.target(ctx, this.model.nodes.get(e.from.node)?.node as FlowNode, e.from.port);
    const needs = this.paths.needs(node.id);
    if (needs.length === 0) {
      // Whoever arrives goes on: every one of them came by one of the wires. A join hosts enter
      // without a wire of their own (from the start, or as a subflow's entry) asks nothing.
      const into = this.paths.into(node.id);
      const free =
        ctx.parent?.node.subflow?.boundary?.in === node.id ||
        into.some((e) => this.model.nodes.get(e.from.node)?.node.type === 'start');
      return free || into.length === 0 ? [] : [{ any: [...new Set(into.map(group))] }];
    }
    return needs.map((n) => {
      const any = [...new Set(n.wires.map(group))];
      const took = n.took ? this.arrivalGroups(n.took) : undefined;
      this.readsOf(ctx, node.id, [...any, ...(took ?? [])]);
      return took ? { took, any } : { any };
    });
  }

  /** The groups whose hosts run on a node; undefined when it runs on every host of the flow. */
  private arrivalGroups(id: Ulid): string[] | undefined {
    const entry = this.model.nodes.get(id);
    const at = entry && this.model.levels.get(entry.level);
    if (!entry || !at) return undefined;
    const terms = this.sources(this.ctxOf(at), entry.node, at.edges).flatMap((h) => h.split(':'));
    return terms.some((h) => h.startsWith('{{')) ? undefined : [...new Set(terms.filter(Boolean))];
  }

  /** A level's context, from any other level: a join can wait for a fork inside a subflow. */
  private ctxOf(level: Level): LevelCtx {
    const root = this.files[0]?.ctx;
    const parent = level.parent ? this.model.nodes.get(level.parent) : undefined;
    const above = parent && this.model.levels.get(parent.level);
    if (!parent || !above) return root as LevelCtx;
    const ctx = this.ctxOf(above);
    const path = [...ctx.path, parent.node.key];
    return {
      level,
      path,
      file: `${this.doc.flow.key}.${path.join('.')}.yml`,
      entry:
        (ownWay(parent.node) || mayBeEmpty(parent.node)) &&
        parent.node.settings?.rolling === undefined
          ? this.insideOf(ctx, parent.node)
          : this.sources(ctx, parent.node, above.edges).join(':'),
      parent: { node: parent.node, ctx },
    };
  }

  // ---- outcome and files -------------------------------------------------------------------------

  /**
   * AFD-309: the flow's outputs, per host, as set_stats data the run records (afd_outputs). It
   * runs before the outcome play fails hosts, on every host the run targeted that is still there;
   * a host without a value gives none.
   */
  private outputsPlay(): string[] {
    const outputs = Object.entries(this.doc.flow.outputs ?? {})
      .map(([name, field]) => [name, flowOutputExpr(this.model, field?.from)] as const)
      .filter((o): o is readonly [string, string] => !!o[1]);
    const start = this.startPattern();
    if (outputs.length === 0 || !start) return [];
    // One expression: Ansible templates values, not keys, so the host's name is a key inside it.
    const values = `dict(${JSON.stringify(outputs.map(([n]) => n))} | zip([${outputs
      .map(([, expr]) => `(${expr}) | default(none)`)
      .join(', ')}])) | dict2items | rejectattr('value', 'none') | items2dict`;
    const value = `{{ { inventory_hostname: (${values}) } }}`;
    const play: OutMap = {
      name: `[${this.doc.flow.key}] Outputs`,
      hosts: this.ordered.size ? flow([ORDER_GROUP, start]) : start,
      gather_facts: false,
      tags: flow([`flow_${this.doc.flow.id}`]),
      tasks: [
        {
          name: "record the flow's outputs of each host",
          'ansible.builtin.set_stats': {
            data: { afd_outputs: value },
            per_host: false,
            aggregate: true,
          },
        },
      ],
    };
    return [
      "# The flow's outputs: what the run gives back, per host (AFD-309).",
      ...writeBlock([play], 0),
    ];
  }

  private outcomePlay(): string[] | undefined {
    const outputs = this.outputsPlay();
    if (this.outcome.length === 0) return outputs.length ? outputs : undefined;
    const entries = this.outcomes().sort((a, b) => a.order - b.order);
    const groups = [...new Set(entries.flatMap((e) => e.groups))];
    // AFS-208: the run summary fails these hosts too when Ansible leaves them out of this play.
    for (const e of entries)
      for (const g of e.groups) {
        const route = this.routes[g];
        if (route && route.fails === undefined) route.fails = e.msg;
      }
    const play: OutMap = {
      name: `[${this.doc.flow.key}] Outcome`,
      hosts: groups.join(':'),
      gather_facts: false,
      tags: flow([`flow_${this.doc.flow.id}`]),
      tasks: entries.map((e) => ({
        name: e.name,
        'ansible.builtin.fail': { msg: e.msg },
        when: e.groups
          .map((g) => `inventory_hostname in groups['${g}'] | default([])`)
          .join(' or '),
      })),
    };
    return [
      ...outputs,
      '# Hosts left on open ports or failed end nodes fail here, after every branch ran (ADR-0009).',
      ...writeBlock([play], 0),
    ];
  }

  /**
   * The Notes on a node as comment text (AFD-66): Markdown made plain, one line per line. Every
   * YAML line break is a split, so no text can end the comment and become code.
   */
  private noteLines(id: Ulid): string[] {
    const level = this.model.levels.get(this.model.nodes.get(id)?.level ?? '');
    const out: string[] = [];
    for (const a of level?.annotations ?? []) {
      if (!a || (a.kind ?? 'note') !== 'note' || a.on !== id) continue;
      const lines = plainText(String(a.text ?? ''))
        .split(LINE_BREAK)
        .map((l) => l.trimEnd())
        .filter((l, i, all) => l !== '' || (i > 0 && i < all.length - 1));
      lines.forEach((l, i) => {
        out.push(i === 0 ? `Note: ${l}` : `  ${l}`.trimEnd());
      });
    }
    return out;
  }

  private result(ok: boolean): GenerateResult {
    const eol = this.opts.eol ?? '\n';
    const files: GeneratedFile[] = [];
    const plays: Record<Ulid, PlayRange> = {};
    if (ok) {
      for (const { ctx, chunks } of this.files) {
        const header = this.header(ctx);
        const body: string[] = [];
        for (const chunk of chunks) {
          body.push('');
          // AFD-66: the Notes on the node, above its code (outside its play range).
          if (chunk.node) body.push(...this.noteLines(chunk.node).map(commentLine));
          const start = header.length + 1 + body.length;
          body.push(...chunk.lines);
          if (chunk.node)
            plays[chunk.node] = { file: ctx.file, start, end: start + chunk.lines.length };
        }
        const bodyText = body.map((l) => `${l}\n`).join('');
        const lines = [...header, `${CHECKSUM_PREFIX}${checksum(bodyText)}`, ...body];
        files.push({ name: ctx.file, text: lines.join(eol) + eol, level: ctx.level.id });
      }
    }
    const plan: RunPlan | undefined =
      ok && this.planning
        ? {
            ...(this.startInput ? { start: this.startInput } : {}),
            steps: this.steps,
            outcome: this.outcomes()
              .sort((a, b) => a.order - b.order)
              .map(({ groups, name, msg }) => ({ groups, name, msg })),
          }
        : undefined;
    return {
      ok,
      files,
      findings: this.findings,
      routes: this.routes,
      plays,
      ...(plan ? { plan } : {}),
    };
  }

  private header(ctx: LevelCtx): string[] {
    const f = this.doc.flow;
    const level = ctx.parent
      ? `, level [${ctx.parent.node.key}] ${oneLine(ctx.parent.node.title)}`
      : '';
    const lines = [
      commentLine(
        `GENERATED by Ansible Flow Designer from ../${oneLine(this.opts.source)} (flow ${oneLine(String(f.key))}, version ${oneLine(String(f.version))}${level}).`,
      ),
      '# Do not edit by hand: change the flow and save it. Option A engine (ADR-0009).',
    ];
    if (this.segment)
      lines.push(
        commentLine(
          `AWX workflow segment "${oneLine(this.segment.seg.name)}" (ADR-0016): the workflow runs it, with the host sets of the segment before it.`,
        ),
      );
    else if (!ctx.parent && this.todo)
      lines.push('# Unbound nodes run TODO messages: run with --check until every node is bound.');
    if (!this.segment && !ctx.parent && this.approvals.length > 0)
      lines.push(
        `# Local runs pass approvals ${this.approvals.map((k) => `[${k}]`).join(', ')} automatically; choose another outcome with -e '{"afd_approvals": {"${this.approvals[0]}": "rejected"}}'.`,
      );
    if (this.opts.simulate)
      lines.push('# SIMULATION build: afd_simulate sends chosen hosts down other ports.');
    if (this.opts.stubAll)
      lines.push('# SCENARIO build: every step runs as its stub; no binding runs (AFD-58).');
    return lines;
  }

  private finding(
    code: string,
    severity: Finding['severity'],
    message: string,
    path: Finding['path'],
    node?: Ulid,
  ): void {
    this.findings.push({ code, severity, message, path, node });
  }
}

/** Kahn's algorithm; ties keep document order. Undefined when the level has a cycle. */
function topoOrder(nodes: FlowNode[], edges: Edge[]): FlowNode[] | undefined {
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const indegree = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of edges) indegree.set(e.to.node, (indegree.get(e.to.node) ?? 0) + 1);
  const ready = nodes.filter((n) => indegree.get(n.id) === 0);
  const out: FlowNode[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (index.get(a.id) ?? 0) - (index.get(b.id) ?? 0));
    const n = ready.shift() as FlowNode;
    out.push(n);
    for (const e of edges) {
      if (e.from.node !== n.id) continue;
      const left = (indegree.get(e.to.node) ?? 0) - 1;
      indegree.set(e.to.node, left);
      if (left === 0) ready.push(nodes[index.get(e.to.node) ?? 0] as FlowNode);
    }
  }
  return out.length === nodes.length ? out : undefined;
}

/**
 * Whether the scenario sends this host down one of the ports. AFD-504: a step that runs once has
 * one result, so an outcome forced on one of its hosts is all of theirs.
 */
function simOn(ports: string[], once: boolean): string {
  const listed = ports.map((p) => `afd_sim.${p} | default([])`);
  return once
    ? `(${listed.map((l) => `(${l})`).join(' + ')}) | intersect(ansible_play_batch) | length > 0`
    : `inventory_hostname in ${listed.join(' + ')}`;
}

function simIn(port: string): string {
  return `inventory_hostname in afd_sim.${port} | default([])`;
}

/** What the `bool` filter reads as false. */
const NO_WORDS = "['false', 'no', 'off', 'n', 'f', '0']";

interface Choice {
  test: string;
  group: string;
  port: string;
}

/** AFD-186: what a step's rescue keeps of a failure, as host facts later plays can read. */
const FAILURE_FACTS = ['afd_failed_result', 'afd_failed_task', 'afd_failed_node'] as const;

/** AFD-460: an end that stops the run for every host: only a failed end can. */
export const stopsRun = (node: FlowNode | undefined): boolean =>
  node?.type === 'end' && node.outcome === 'failed' && node.stops_run === true;

/**
 * Whether which host comes first changes what a step does: it runs once, in batches, or reads the
 * play's list of hosts. A role, a task file or a playbook that does so inside is not seen here: its
 * flow keeps the code it has.
 */
function hostOrderMatters(node: FlowNode): boolean {
  if (node.settings?.rolling !== undefined || node.settings?.serial !== undefined) return true;
  const impl = node.impl;
  if (!impl?.ref) return false;
  if (runsOnce(impl)) return true;
  return /\b(ansible_play_(hosts|hosts_all|batch)|play_hosts)\b/.test(
    JSON.stringify([impl.params ?? null, impl.keywords ?? null, node.inputs ?? null]),
  );
}

/**
 * AFD-560: what is carried goes through JSON, whose keys are all text and which has no dates: a map
 * of VLAN numbers came back with other keys, and `20 in vlans` was false. Such values go as YAML
 * beside it, `afd_exact`, so that a run in which either part is of an earlier version still goes on.
 * They are told by how Python writes them: a key without quotes, a date, bytes. Inside a text the
 * same signs do no harm. YAML has no time of day: that text is refused where it is read.
 */
function carryExact(vars: string[]): OutMap {
  const typed = (n: string) =>
    `{'${n}': '[a time of day cannot be carried past an approval' if ${n} | string is search('datetime[.]time[(]|^[0-9]+:') else ${n} | to_yaml(sort_keys=false)}`;
  return {
    name: 'carry as YAML what JSON would change: keys that are no text, and dates',
    'ansible.builtin.set_stats': {
      data: { afd_carried: "{{ { inventory_hostname: {'afd_exact': afd_exact} } }}" },
      per_host: false,
      aggregate: true,
    },
    vars: {
      afd_unlike_json:
        '(datetime[.]|[{ ](-?[0-9][^ ,]*|-?inf|nan|True|False|None): |(^|[{[ (])b[\'"]|^[0-9]+[-:])',
      afd_exact: `{{ {} | combine(${vars
        .map(
          (n) =>
            `${typed(n)} if ${n} | default('') is not string and ${n} | string is search(afd_unlike_json) else {}`,
        )
        .join(', ')}) }}`,
    },
    when: 'afd_exact | length > 0',
  };
}

/** The conditions that are set, joined with `and`; undefined when none is. */
function allOf(...tests: (string | undefined)[]): string | undefined {
  const set = tests.filter((t): t is string => !!t);
  return set.length > 1 ? set.map((t) => `(${t})`).join(' and ') : set[0];
}

/**
 * The failure as host facts (AFD-186): every step is its own play, so the step its failed_hosts
 * lead to cannot see ansible_failed_result. Written after the routing, and never fails the rescue.
 */
function failureRecord(node: FlowNode, keyPath: string, shared?: string): OutMap {
  // AFD-469: after a shared run_once failure, the failure is the step's own result (its rc and
  // stderr), not the task that passed it on to each host.
  const result = shared
    ? `{{ ${shared} if (${shared} | default({})) is failed else (ansible_failed_result | default({})) }}`
    : '{{ ansible_failed_result | default({}) }}';
  return {
    name: `[${node.key}] keep the failure`,
    'ansible.builtin.set_fact': {
      afd_failed_result: result,
      afd_failed_task: "{{ ansible_failed_task.name | default('') }}",
      afd_failed_node: keyPath,
    },
    ignore_errors: true,
  };
}

/** The host that keeps a play from losing all of its hosts: Ansible always has it. */
const KEEPER = 'localhost';

/**
 * AFD-560: Ansible ends the run when every host of a play is lost, and an unreachable host takes no
 * rescue. localhost is in the play and leaves it before the step's work, so it takes part in
 * nothing, and the play still has not lost all its hosts. `here`: the step's own hosts, one of
 * which it may be.
 */
function keeper(node: FlowNode, here: string): OutMap {
  return {
    name: `[${node.key}] the run goes on when the step loses all its hosts`,
    'ansible.builtin.meta': 'end_host',
    when: `inventory_hostname == '${KEEPER}' and '${KEEPER}' not in (${here})`,
  };
}

/** AFD-560: handlers run at a play's end otherwise, when the host has long taken ok_hosts. */
function handlersNow(node: FlowNode): OutMap {
  return {
    name: `[${node.key}] run the handlers it notified`,
    'ansible.builtin.meta': 'flush_handlers',
  };
}

/**
 * AFD-560: after a failed include (or a failure any_errors_fatal shares) Ansible runs the rescue
 * and still keeps the host out of every later play, so its fail port led nowhere. This takes that
 * back, for the hosts of this play at once: not while one of them is unreachable, whose tasks
 * would go on where the connection was lost.
 */
function goOn(node: FlowNode, keyPath: string, keep = false): OutMap {
  return {
    name: `[${node.key}] its failed hosts go on by their port`,
    'ansible.builtin.meta': 'clear_host_errors',
    when: `${gone(keep)} | reject('equalto', '${keyPath}') | list | length == 0`,
  };
}

/** The step each host failed at that is out of the play; the keeper left it without a failure. */
const gone = (keep: boolean) =>
  `ansible_play_hosts_all | difference(ansible_play_hosts${keep ? ` + ['${KEEPER}']` : ''}) | map('extract', hostvars) | map(attribute='afd_failed_node', default='')`;

/**
 * The same in the play behind the step, for hosts `goOn` left out because another one was
 * unreachable: here no work is left for that one, and it is in no group a later play runs on.
 */
function goOnLate(node: FlowNode, keyPath: string): OutMap {
  return { ...goOn(node, keyPath), when: `'${keyPath}' in (${gone(false)} | list)` };
}

function route(node: FlowNode, port: string, group: string): OutMap {
  return { name: `[${node.key}] route ${port}`, 'ansible.builtin.group_by': { key: group } };
}

/**
 * A group_by whose key picks the first matching choice, else the fallback port's group; with
 * `statement`, by `{% if %}`, which reads the tests as a `when:` does.
 */
function choose(
  node: FlowNode,
  choices: Choice[],
  fallback: { group: string; port: string },
  statement = false,
): OutMap {
  if (choices.length === 0) return route(node, fallback.port, fallback.group);
  const expr = statement
    ? choices.map((c, i) => `{% ${i ? 'elif' : 'if'} ${c.test} %}${c.group}`).join('')
    : choices.reduceRight(
        (rest, c) => `'${c.group}' if ${c.test} else ${rest}`,
        `'${fallback.group}'`,
      );
  const ports = [fallback.port, ...choices.map((c) => c.port)];
  return {
    name: `[${node.key}] route ${[...new Set(ports)].join(', ')}`,
    'ansible.builtin.group_by': {
      key: statement ? `${expr}{% else %}${fallback.group}{% endif %}` : `{{ ${expr} }}`,
    },
  };
}

export const optionA: Engine = {
  id: 'option-a',
  generate: (asWritten, options) => {
    // AFD-242: disabled nodes are not generated; the path closes over them (flow/bypass).
    let doc: FlowDocument;
    try {
      doc = withoutDisabled(asWritten);
    } catch (e) {
      if (!(e instanceof DisabledStepError)) throw e;
      const finding: Finding = {
        code: 'disabled-not-removed',
        severity: 'error',
        message: e.message,
        path: [],
        node: e.node.id,
      };
      return { ok: false, files: [], findings: [finding], routes: {}, plays: {} };
    }
    const plan = planSegments(buildModel(doc));
    const holds = new Map<Ulid, string[]>();
    for (const seg of plan?.problems.length ? [] : (plan?.segments ?? []))
      for (const id of seg.held ?? []) {
        const key = doc.nodes.find((n) => n?.id === seg.gate)?.key as string;
        const known = holds.get(id) ?? [];
        if (!known.includes(key)) holds.set(id, [...known, key]);
      }
    const whole = new Generator(doc, options, undefined, holds);
    const result = whole.run();
    if (!result.ok) return result;
    if (!plan) return result;
    if (plan.problems.length > 0 || plan.segments.length === 0)
      return {
        ...result,
        findings: [
          ...result.findings,
          ...plan.problems.map((p) => ({
            code: 'codegen-segments',
            severity: 'warning' as const,
            message: `${p.message}; local and skeleton runs approve automatically`,
            path: [],
            node: p.node,
          })),
        ],
      };
    const outcome = whole.outcomeEntries();
    const files = [...result.files];
    const segments: SegmentFile[] = [];
    for (const seg of plan.segments) {
      const from = plan.segments.find((s) => s.name === seg.parent);
      const r = new Generator(doc, options, {
        seg,
        outcome,
        carry: whole.branchGroups(seg),
        restore: whole.branchGroups(from),
        bare: whole.bare,
      }).segmentRun();
      const file = r.files[0];
      if (!r.ok || !file) return { ...result, findings: [...result.findings, ...r.findings] };
      files.push(file);
      segments.push({
        name: seg.name,
        file: file.name,
        gate: seg.gate,
        entry: seg.entry,
        parent: seg.parent,
        finish: seg.finish,
        ...(seg.gate ? { held: [...(seg.held ?? [])] } : {}),
      });
    }
    return { ...result, files, segments };
  },
};
