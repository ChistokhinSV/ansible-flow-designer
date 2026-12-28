// AFD-489: what an "all" join waits for. A host continues when every branch it took delivered it.
// Wires are not branches: ok_hosts and unchanged of one step, or a decision's false and the step
// behind its true, are alternatives, and a host only ever arrives by one of them. Two wires are
// owed together only where the host was sent two ways at once: by a parallel node, or by a step
// whose `always` port goes on beside its result. So the rule asks, for each such fork on the way,
// one wire per way out of it that can lead to the join.
// The generator writes this rule and the simulator runs it; validation asks (with a small decision
// diagram over the outcomes of the steps) whether any host can pass at all.
import { bubbles, type LevelTaken, levelTaken, portKey, unreachableBubbles } from './bubbling';
import { disabledBy } from './disabled';
import { type FlowModel, ROOT } from './model';
import { isFailPort, mainOutputs, portsFor } from './ports';
import type { Edge, FlowNode, Ulid } from './types';

/** One thing an "all" join asks of a host. */
export interface JoinNeed {
  /** Only hosts that reached this node (a fork not every arriving host went through) owe it. */
  took?: Ulid;
  /** The host must have arrived by one of these wires. */
  wires: Edge[];
}

interface Way {
  port: string;
  /** Hosts never leave by it: the binding cannot route there. */
  dead: boolean;
}

/** The flow's wires with the subflow frames taken away: each step, and where its ports lead. */
export class FlowPaths {
  private readonly taken = new Map<string, LevelTaken>();
  private readonly out = new Map<string, Edge[]>();
  private readonly asked = new Map<Ulid, JoinNeed[]>();
  private readonly onward = new Map<Ulid, Edge[]>();
  private forked?: { node: FlowNode; ways: Edge[][] }[];
  /** `alive`: which ports can carry hosts (left out: all of them). */
  constructor(
    private readonly model: FlowModel,
    private readonly alive: (node: FlowNode, port: string) => boolean = () => true,
  ) {
    for (const level of model.levels.values()) {
      this.taken.set(
        level.id,
        levelTaken(level.edges, level.parent ? model.nodes.get(level.parent)?.node : undefined),
      );
      for (const e of level.edges) {
        if (!e?.from || !e.to || (e.to.port ?? 'in') !== 'in') continue;
        if (model.nodes.get(e.from.node)?.level !== level.id) continue;
        if (model.nodes.get(e.to.node)?.level !== level.id) continue;
        const key = portKey(e.from.node, e.from.port);
        this.out.set(key, [...(this.out.get(key) ?? []), e]);
      }
    }
  }

  node(id: Ulid): FlowNode | undefined {
    return this.model.nodes.get(id)?.node;
  }

  /** The node, or a subflow around it, is disabled. */
  off(id: Ulid): boolean {
    return !!disabledBy(this.model, id);
  }

  /** The steps hosts run on: not a subflow with steps inside, whose steps stand for it. */
  steps(): FlowNode[] {
    return [...this.model.nodes.values()]
      .map((e) => e.node)
      .filter((n) => this.enter(n.id) === n.id);
  }

  /** Where hosts sent to a node start: a subflow's entry step, else the node. */
  enter(id: Ulid, depth = 0): Ulid | undefined {
    const node = this.node(id);
    if (!node || depth > 32) return undefined;
    if (node.type !== 'subflow' || !node.subflow?.nodes?.length || disabledBy(this.model, id))
      return id;
    const entry = node.subflow.boundary?.in;
    return entry && this.model.nodes.get(entry)?.level === id
      ? this.enter(entry, depth + 1)
      : undefined;
  }

  /** The wires a port's hosts go on by, also where the port leaves its subflow. */
  wires(id: Ulid, port: string, implicit = false): Edge[] {
    const own = implicit ? undefined : this.out.get(portKey(id, port));
    if (own) return own;
    const level = this.model.nodes.get(id)?.level;
    const parent = level && level !== ROOT ? this.node(level) : undefined;
    if (!level || !parent) return [];
    if (implicit) return unreachableBubbles(parent) ? this.wires(parent.id, port) : [];
    const exit = Object.entries(parent.subflow?.boundary?.outputs ?? {}).find(([, refs]) =>
      (refs ?? []).some((r) => r?.node === id && r.port === port),
    );
    if (exit) return this.wires(parent.id, exit[0]);
    const taken = this.taken.get(level) as LevelTaken;
    return bubbles(parent, id, port, taken) ? this.wires(parent.id, port) : [];
  }

  /** The ways a host is sent at once; of the ports in one of them it takes exactly one. */
  ways(node: FlowNode): Way[][] {
    if (disabledBy(this.model, node.id)) {
      // It is taken out, and the path closes where it goes on by one main output (flow/heal).
      const main = mainOutputs(node).filter((p) => this.wires(node.id, p).length > 0);
      return main.length === 1 ? [[{ port: main[0] as string, dead: false }]] : [];
    }
    const ports = portsFor(node).filter((p) => p.direction === 'out' && p.name !== 'cancelled');
    const way = (port: string): Way => ({ port, dead: !this.alive(node, port) });
    if (node.type === 'parallel') return ports.map((p) => [way(p.name)]);
    const always = ports.some((p) => p.name === 'always');
    const result = ports.filter((p) => p.name !== 'always').map((p) => way(p.name));
    return [...(always ? [[way('always')]] : []), result];
  }

  /** The wires a way's hosts go on by, the hidden ones included. */
  wiresOf(node: FlowNode, way: Way[]): Edge[] {
    return [...way.flatMap((w) => this.wires(node.id, w.port)), ...this.hidden(node, way)];
  }

  /** Where a module's unreachable hosts go when the step has no `unreachable` port (bubbling). */
  hidden(node: FlowNode, way: Way[]): Edge[] {
    const module = node.impl?.kind === 'module' || node.impl?.kind === 'script';
    if (!module || !node.impl?.ref || !this.alive(node, 'unreachable')) return [];
    if (!way.some((w) => w.port === 'failed_hosts') || way.some((w) => w.port === 'unreachable'))
      return [];
    return this.wires(node.id, 'unreachable', true);
  }

  start(): FlowNode | undefined {
    return this.model.levels.get(ROOT)?.nodes.find((n) => n?.type === 'start');
  }

  /** The first step that does something (a task, an approval) behind these wires. */
  workBehind(wires: Edge[]): FlowNode | undefined {
    const seen = new Set<Ulid>();
    const queue = [...wires];
    for (let e = queue.shift(); e; e = queue.shift()) {
      const at = this.enter(e.to.node);
      if (!at || seen.has(at)) continue;
      seen.add(at);
      const node = this.node(at) as FlowNode;
      if (!this.off(at) && ['task', 'subflow', 'approval'].includes(node.type)) return node;
      queue.push(...this.onwards(at));
    }
    return undefined;
  }

  /** The wires into a node, in document order. */
  into(id: Ulid): Edge[] {
    const level = this.model.levels.get(this.model.nodes.get(id)?.level ?? '');
    return (level?.edges ?? []).filter(
      (e) =>
        e?.from &&
        e.to?.node === id &&
        (e.to.port ?? 'in') === 'in' &&
        this.model.nodes.get(e.from.node)?.level === level?.id,
    );
  }

  /** The wires into `join` that hosts sent along `from` can arrive by, without passing `avoid`. */
  private reach(join: Ulid, from: Edge[], avoid?: Ulid): Set<Edge> {
    const hits = new Set<Edge>();
    const seen = new Set<Ulid>();
    const queue = [...from];
    for (let e = queue.pop(); e; e = queue.pop()) {
      if (e.to.node === join) {
        hits.add(e);
        continue;
      }
      const at = this.enter(e.to.node);
      if (!at || at === join || at === avoid || seen.has(at)) continue;
      seen.add(at);
      queue.push(...this.onwards(at));
    }
    return hits;
  }

  private onwards(at: Ulid): Edge[] {
    let on = this.onward.get(at);
    if (!on) {
      const node = this.node(at) as FlowNode;
      on = this.ways(node).flatMap((way) => this.wiresOf(node, way));
      this.onward.set(at, on);
    }
    return on;
  }

  /** The same for many starts of one join: each step's answer is worked out once. */
  private reacher(join: Ulid): (from: Edge[]) => Set<Edge> {
    const known = new Map<Ulid, Set<Edge>>();
    const along = (from: Edge[]): Set<Edge> => {
      const hits = new Set<Edge>();
      for (const e of from) {
        if (e.to.node === join) hits.add(e);
        else {
          const at = this.enter(e.to.node);
          if (at && at !== join) for (const w of behind(at)) hits.add(w);
        }
      }
      return hits;
    };
    const behind = (at: Ulid): Set<Edge> => {
      let hits = known.get(at);
      if (!hits) {
        // Set first: a level with a cycle (an error of its own) ends here.
        known.set(at, new Set());
        hits = along(this.onwards(at));
        known.set(at, hits);
      }
      return hits;
    };
    return along;
  }

  /** The steps where a host is sent several ways at once and that hosts can arrive at. */
  private forks(): { node: FlowNode; ways: Edge[][] }[] {
    if (!this.forked) {
      const seen = new Set<Ulid>();
      const first = this.start();
      const queue = first ? this.wires(first.id, 'ok_hosts').map((e) => e.to.node) : [];
      for (let id = queue.pop(); id; id = queue.pop()) {
        const at = this.enter(id);
        if (!at || seen.has(at)) continue;
        seen.add(at);
        queue.push(...this.onwards(at).map((e) => e.to.node));
      }
      this.forked = [...seen]
        .map((id) => this.node(id) as FlowNode)
        .map((node) => ({ node, ways: this.ways(node).map((w) => this.wiresOf(node, w)) }))
        .filter((f) => f.ways.length > 1);
    }
    return this.forked;
  }

  /**
   * What a host that is at `step` can have reached besides, sent there by a fork before it, without
   * passing `step` itself. Undefined: no fork leads there, so a host at the step is nowhere else.
   */
  beside(step: Ulid): Set<Ulid> | undefined {
    let out: Set<Ulid> | undefined;
    for (const { ways } of this.forks()) {
      const behind = ways.map((way) => {
        const seen = new Set<Ulid>();
        const queue = [...way];
        for (let e = queue.pop(); e; e = queue.pop()) {
          const at = this.enter(e.to.node);
          if (!at || seen.has(at)) continue;
          seen.add(at);
          if (at !== step) queue.push(...this.onwards(at));
        }
        return seen;
      });
      for (const [i, one] of behind.entries()) {
        if (!one.has(step)) continue;
        out ??= new Set();
        for (const [j, other] of behind.entries())
          if (i !== j) for (const id of other) if (id !== step) out.add(id);
      }
    }
    return out;
  }

  /** What an "all" join asks of a host; empty: whoever arrives goes on. */
  needs(join: Ulid): JoinNeed[] {
    let needs = this.asked.get(join);
    if (!needs) {
      needs = this.work(join);
      this.asked.set(join, needs);
    }
    return needs;
  }

  private work(join: Ulid): JoinNeed[] {
    const into = this.into(join);
    const level = this.model.nodes.get(join)?.level;
    const parent = level && level !== ROOT ? this.node(level) : undefined;
    const first = this.start();
    // Hosts that come straight from the start, or into a subflow by it, have no branch behind them.
    if (into.length < 2 || !first || parent?.subflow?.boundary?.in === join) return [];
    if (into.some((e) => e.from.node === first.id)) return [];
    const begin = this.wires(first.id, 'ok_hosts');
    const all = this.reach(join, begin);
    const owed: { took: Ulid; wires: Set<Edge> }[] = [];
    const reach = this.reacher(join);
    for (const { node, ways } of this.forks()) {
      const each = ways.map(reach).filter((r) => r.size > 0);
      if (each.length < 2) continue;
      for (const wires of each) if (wires.size < all.size) owed.push({ took: node.id, wires });
    }
    // A fork every arriving host went through needs no question: every wire is behind it, or
    // every wire of something the host owes anyway.
    const around = new Map<Ulid, Set<Edge>>();
    const behind = (wires: Set<Edge>, fork: Ulid) => {
      let without = around.get(fork);
      if (!without) {
        without = this.reach(join, begin, fork);
        around.set(fork, without);
      }
      return [...wires].every((w) => !without.has(w));
    };
    const always: Set<Edge>[] = [];
    let open = owed;
    for (let grown = true; grown; ) {
      grown = false;
      open = open.filter((o) => {
        if (![all, ...always].some((w) => behind(w, o.took))) return true;
        always.push(o.wires);
        grown = true;
        return false;
      });
    }
    const within = (a: Set<Edge>, b: Set<Edge>) => [...a].every((w) => b.has(w));
    const kept = always.filter(
      (w, i) => !always.some((o, j) => i !== j && within(o, w) && (o.size < w.size || j < i)),
    );
    const some = open.filter(
      (o, i) =>
        !kept.some((w) => within(w, o.wires)) &&
        !open.some(
          (p, j) =>
            i !== j &&
            p.took === o.took &&
            within(p.wires, o.wires) &&
            (p.wires.size < o.wires.size || j < i),
        ),
    );
    const list = (wires: Set<Edge>) => into.filter((e) => wires.has(e));
    return [
      ...kept.map((w) => ({ wires: list(w) })),
      ...some.map((o) => ({ took: o.took, wires: list(o.wires) })),
    ].sort((a, b) => into.indexOf(a.wires[0] as Edge) - into.indexOf(b.wires[0] as Edge));
  }
}

/** A condition over step outcomes became too large to follow: the question stays open. */
class TooLarge extends Error {}

/** Conditions as reduced ordered decision diagrams: equal conditions are the same number. */
export class Conditions {
  static readonly never = 0;
  static readonly always = 1;
  private readonly at: number[] = [Infinity, Infinity];
  private readonly low: number[] = [0, 1];
  private readonly high: number[] = [0, 1];
  private readonly made = new Map<string, number>();
  private readonly ands = new Map<string, number>();
  private readonly nots = new Map<number, number>();
  private count = 0;

  /** `limit`: how many parts the conditions may have together before it gives up. */
  constructor(private readonly limit = 40_000) {}

  private make(v: number, low: number, high: number): number {
    if (low === high) return low;
    const key = `${v},${low},${high}`;
    const known = this.made.get(key);
    if (known !== undefined) return known;
    if (this.at.length > this.limit) throw new TooLarge();
    this.at.push(v);
    this.low.push(low);
    this.high.push(high);
    this.made.set(key, this.at.length - 1);
    return this.at.length - 1;
  }

  /** A new open question: yes or no. */
  question(): number {
    return this.make(this.count++, 0, 1);
  }

  not(a: number): number {
    if (a < 2) return 1 - a;
    let r = this.nots.get(a);
    if (r === undefined) {
      r = this.make(
        this.at[a] as number,
        this.not(this.low[a] as number),
        this.not(this.high[a] as number),
      );
      this.nots.set(a, r);
    }
    return r;
  }

  and(a: number, b: number): number {
    if (a === 0 || b === 0) return 0;
    if (a === 1 || a === b) return b;
    if (b === 1) return a;
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    const known = this.ands.get(key);
    if (known !== undefined) return known;
    const v = Math.min(this.at[a] as number, this.at[b] as number);
    const side = (x: number, s: number[]) => (this.at[x] === v ? (s[x] as number) : x);
    const r = this.make(
      v,
      this.and(side(a, this.low), side(b, this.low)),
      this.and(side(a, this.high), side(b, this.high)),
    );
    this.ands.set(key, r);
    return r;
  }

  or(a: number, b: number): number {
    return this.not(this.and(this.not(a), this.not(b)));
  }

  /** `count` outcomes of which exactly one happens. */
  outcomes(count: number): number[] {
    const out: number[] = [];
    let rest = 1;
    for (let i = 0; i < count - 1; i++) {
      const q = this.question();
      out.push(this.and(rest, q));
      rest = this.and(rest, this.not(q));
    }
    if (count > 0) out.push(rest);
    return out;
  }
}

/** When a host arrives at each step, and when a join lets it on, over every outcome of the steps. */
export class Arrivals {
  readonly conditions: Conditions;
  private readonly arrive = new Map<Ulid, number>();
  private readonly through = new Map<Ulid, number>();
  private readonly along = new Map<Edge, number>();
  private readonly taken = new Map<string, number>();

  private constructor(
    readonly paths: FlowPaths,
    limit?: number,
  ) {
    this.conditions = new Conditions(limit);
  }

  /** Undefined when the level has a cycle, or the conditions become too large to follow. */
  static of(paths: FlowPaths, limit?: number): Arrivals | undefined {
    const a = new Arrivals(paths, limit);
    try {
      return a.run() ? a : undefined;
    } catch (e) {
      if (e instanceof TooLarge) return undefined;
      throw e;
    }
  }

  at(id: Ulid): number {
    return this.arrive.get(id) ?? 0;
  }

  /** When a host leaves a join by ok_hosts. */
  passes(join: Ulid): number {
    return this.through.get(join) ?? 0;
  }

  /** When a host that is on a step takes this port of it. */
  takes(id: Ulid, port: string): number {
    return this.taken.get(portKey(id, port)) ?? 0;
  }

  on(wire: Edge): number {
    return this.along.get(wire) ?? 0;
  }

  private run(): boolean {
    const { paths } = this;
    const steps = paths.steps();
    const start = paths.start();
    if (!start) return false;
    // Kahn's order over the steps, by the wires between them.
    const next = new Map<Ulid, Ulid[]>();
    const waiting = new Map<Ulid, number>(steps.map((s) => [s.id, 0]));
    for (const s of steps) {
      const to = paths
        .ways(s)
        .flatMap((w) => paths.wiresOf(s, w))
        .map((e) => paths.enter(e.to.node))
        .filter((id): id is Ulid => !!id);
      next.set(s.id, to);
      for (const id of to) waiting.set(id, (waiting.get(id) ?? 0) + 1);
    }
    const ready = steps.filter((s) => waiting.get(s.id) === 0);
    let done = 0;
    this.arrive.set(start.id, 1);
    for (let s = ready.shift(); s; s = ready.shift()) {
      done++;
      this.leave(s);
      for (const id of next.get(s.id) ?? []) {
        const left = (waiting.get(id) ?? 0) - 1;
        waiting.set(id, left);
        const node = left === 0 ? paths.node(id) : undefined;
        if (node) ready.push(node);
      }
    }
    return done === steps.length;
  }

  private leave(node: FlowNode): void {
    const { paths, conditions: c } = this;
    const here = this.at(node.id);
    const send = (wires: Edge[], when: number) => {
      for (const e of wires) {
        this.along.set(e, c.or(this.on(e), when));
        const to = paths.enter(e.to.node);
        if (to) this.arrive.set(to, c.or(this.at(to), when));
      }
    };
    if (node.type === 'join') {
      let pass = here;
      if (node.join_mode !== 'any')
        for (const need of paths.needs(node.id)) {
          const by = need.wires.reduce((sum, e) => c.or(sum, this.on(e)), 0);
          pass = c.and(pass, need.took ? c.or(c.not(this.at(need.took)), by) : by);
        }
      this.through.set(node.id, pass);
      send(paths.wires(node.id, 'ok_hosts'), pass);
      send(paths.wires(node.id, 'failed_hosts'), c.and(here, c.not(pass)));
      return;
    }
    for (const way of paths.ways(node)) {
      const live = way.filter((w) => !w.dead);
      const hidden = paths.hidden(node, way);
      const each = c.outcomes(live.length + (hidden.length ? 1 : 0));
      for (const [i, w] of live.entries()) {
        this.taken.set(portKey(node.id, w.port), each[i] as number);
        send(paths.wires(node.id, w.port), c.and(here, each[i] as number));
      }
      if (hidden.length) send(hidden, c.and(here, each[live.length] as number));
    }
  }
}

/** What to say about the "all" joins of a flow before it runs. */
export interface JoinProblem {
  join: FlowNode;
  /** `never`: no host can pass. `holds`: hosts no step failed can wait there for good, unsaid. */
  kind: 'never' | 'holds';
  /** The wires of one branch that cannot deliver a host (`never`). */
  wires: Edge[];
  /** Only hosts a step failed come to it (`never`): nothing is missing while all goes well. */
  onlyFailed?: boolean;
}

/** The steps whose work goes to an inventory_target: their own, or a subflow's around them. */
function onTarget(model: FlowModel): Set<Ulid> {
  const targets = new Set<Ulid>();
  for (const [id, { node, level }] of model.nodes) {
    if (node.subflow?.nodes?.length) continue;
    for (let at: { node: FlowNode; level: string } | undefined = { node, level }; at; ) {
      if (at.node.settings?.inventory_target?.trim()) targets.add(id);
      at = at.level === ROOT ? undefined : model.nodes.get(at.level);
    }
  }
  return targets;
}

/** R2T7-2: a step whose binding is a playbook (Ansible imports it whole). */
export const runsPlaybook = (node: FlowNode | undefined): boolean =>
  node?.impl?.kind === 'playbook' && !!node.impl.ref && !node.subflow?.nodes?.length;

/** Whether a port of a step can carry hosts, by what the generated code does. */
export function portCarries(model: FlowModel): (node: FlowNode, port: string) => boolean {
  return routable(onTarget(model));
}

/** R2T7-2: a port of a playbook step that never carries a host, with what waits behind it. */
export interface DeadPort {
  node: FlowNode;
  port: string;
  /** The wires it leads to, also where it leaves its subflow. */
  wires: Edge[];
  /** A step behind those wires: it never runs for these hosts. */
  behind?: FlowNode;
}

/**
 * The wired ports of playbook steps no host ever takes: a host that fails or is lost inside a
 * playbook is out of the run, and Ansible does not say which hosts it changed.
 */
export function deadPlaybookPorts(model: FlowModel): DeadPort[] {
  const steps = [...model.nodes.values()]
    .map((e) => e.node)
    .filter((n) => runsPlaybook(n) && !disabledBy(model, n.id));
  if (steps.length === 0) return [];
  const can = portCarries(model);
  const paths = new FlowPaths(model);
  const out: DeadPort[] = [];
  for (const node of steps)
    for (const { name: port, direction } of portsFor(node)) {
      // `cancelled` was never built for any step, and has a problem of its own.
      if (direction !== 'out' || port === 'cancelled' || can(node, port)) continue;
      const wires = paths.wires(node.id, port);
      if (wires.length === 0) continue;
      const behind = paths.workBehind(wires);
      out.push({ node, port, wires, ...(behind ? { behind } : {}) });
    }
  return out;
}

/** A port the binding of a step can never send hosts to, by what the generated code does. */
function routable(targets: ReadonlySet<Ulid>) {
  return (node: FlowNode, port: string): boolean => {
    if (node.type !== 'task' && node.type !== 'subflow') return true;
    const playbook = node.impl?.kind === 'playbook' && !!node.impl.ref;
    // On an inventory_target the arriving hosts take the target's result as one (ADR-0009).
    if (targets.has(node.id))
      return port !== 'unreachable' && port !== 'unchanged' && !(playbook && port === 'timeout');
    // Hosts that fail inside a playbook stop there (ADR-0011).
    return !playbook || port === 'ok_hosts';
  };
}

/** The wires some host can come by, following only ports that carry hosts and joins that let on. */
function liveWires(paths: FlowPaths, needs: (join: Ulid) => JoinNeed[]): Set<Edge> {
  const live = new Set<Edge>();
  const start = paths.start();
  const queue = start ? [...paths.wires(start.id, 'ok_hosts')] : [];
  const waiting = new Set<Ulid>();
  const arrived = new Set<Ulid>();
  const go = (id: Ulid) => {
    const node = paths.node(id) as FlowNode;
    if (node.type === 'join' && !paths.off(id)) {
      queue.push(...paths.wires(id, 'failed_hosts'));
      const open = (n: JoinNeed) => n.took || n.wires.some((w) => live.has(w));
      if (node.join_mode !== 'any' && !needs(id).every(open)) {
        waiting.add(id);
        return;
      }
      waiting.delete(id);
      queue.push(...paths.wires(id, 'ok_hosts'));
      return;
    }
    for (const way of paths.ways(node)) {
      for (const w of way) if (!w.dead) queue.push(...paths.wires(id, w.port));
      queue.push(...paths.hidden(node, way));
    }
  };
  for (let e = queue.pop(); e; e = queue.pop()) {
    if (live.has(e)) continue;
    live.add(e);
    const at = paths.enter(e.to.node);
    if (at && !arrived.has(at)) {
      arrived.add(at);
      go(at);
    } else if (at && waiting.has(at)) go(at);
  }
  return live;
}

export function joinProblems(model: FlowModel): JoinProblem[] {
  const joins = [...model.nodes.values()]
    .map((e) => e.node)
    .filter((n) => n.type === 'join' && n.join_mode !== 'any' && !disabledBy(model, n.id));
  if (joins.length === 0) return [];
  const can = portCarries(model);
  const paths = new FlowPaths(model, can);
  const live = liveWires(paths, (id) => paths.needs(id));
  const well = new FlowPaths(model, (n, p) => can(n, p) && !isFailPort(p));
  let liveWell: Set<Edge> | undefined;
  const out: JoinProblem[] = [];
  const never = new Set<Ulid>();
  for (const join of joins) {
    const needs = paths.needs(join.id);
    if (!paths.into(join.id).some((w) => live.has(w))) continue;
    // A fork only some hosts take can hold those; the join still lets the others on.
    const empty = needs.find((n) => !n.took && !n.wires.some((w) => live.has(w)));
    if (!empty) continue;
    never.add(join.id);
    liveWell ??= liveWires(well, (id) => well.needs(id));
    const onlyFailed = !well.into(join.id).some((w) => liveWell?.has(w));
    out.push({ join, kind: 'never', wires: empty.wires, ...(onlyFailed ? { onlyFailed } : {}) });
  }
  // Only what happens while nothing fails. On a flow too tangled to follow this quickly (it runs on
  // every edit) the warning is left out.
  const quiet = joins.filter(
    (j) => !never.has(j.id) && !portsFor(j).some((p) => p.name === 'failed_hosts'),
  );
  const good = quiet.length ? Arrivals.of(well, 3_000) : undefined;
  for (const join of good ? quiet : []) {
    const c = (good as Arrivals).conditions;
    const held = c.and((good as Arrivals).at(join.id), c.not((good as Arrivals).passes(join.id)));
    if (held !== Conditions.never) out.push({ join, kind: 'holds', wires: [] });
  }
  return out;
}
