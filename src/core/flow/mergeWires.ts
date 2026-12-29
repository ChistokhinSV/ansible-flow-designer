// The wires of a three-way merge when a side moved steps between levels (grouped them into
// a subflow, or dissolved one). A step is the same step on any level, so its wire is the same wire:
// it leaves the subflow by one of its ports and enters it at its first step. Each side's wires are
// written here as they run through the levels of the merged flow; then all three versions speak of
// the same ports and are compared port by port. `lostWires` is the last look at the result: a wire
// that is in no version's sense in it is named, never dropped unsaid.
import { hasPort, levelTaken, portKey, untakenFailPorts } from './bubbling';
import type { Flat, FlatEdge, FlatNode } from './merge';
import { ROOT } from './model';
import { isExitName, isFailPort, isPortLegal, mainOutputs } from './ports';
import type { BoundaryExit, FlowNode, PortRef, Ulid } from './types';

type Nodes = ReadonlyMap<Ulid, FlatNode>;

/** Where a port leads in the merged flow's levels. */
export type Way =
  | { kind: 'wire'; to: Ulid; port: string; id: Ulid; from: FlatEdge; own: boolean }
  | { kind: 'exit'; exit: string; reason?: string }
  /** Hosts would enter a subflow at two steps: no place for this wire. */
  | { kind: 'dead'; where: string };

/** A wire that would enter `sub` at another step than its first. */
export interface Clash {
  sub: Ulid;
  from: PortRef;
  to: Ulid;
}

export interface SideWires {
  ways: Map<string, Way[]>;
  /** Ports whose wire led to something that is not in the merged flow. */
  gone: Set<string>;
  /** The first step of each subflow, as far as this side says one. */
  entries: Map<Ulid, Ulid>;
  goneEntries: Set<Ulid>;
  clashes: Clash[];
  /** Every wire and exit as its two ends, for the comparison of the next side with the base. */
  ends: Set<string>;
  /** Those of `ends` that have no place. */
  dead: Set<string>;
  /** Fail ports that leave by themselves, as `ends`: the same way written out is no change. */
  implied: Set<string>;
  /** Ports whose wire led to a removed step and goes on past it. */
  past: Map<string, Ulid>;
  /** Where a port's hosts end up, as in `ends`. */
  where: Map<string, string>;
}

export const splitKey = (key: string): PortRef => {
  const at = key.indexOf('|');
  return { node: key.slice(0, at), port: key.slice(at + 1) };
};

/** A flat node as the port functions read one. */
export const asNode = (n: FlatNode): FlowNode =>
  ({
    ...n.own,
    ...(n.body ? { subflow: n.body.boundary ? { boundary: n.body.boundary } : {} } : {}),
  }) as FlowNode;

/** The levels around `id`, its own first. */
export function levelsUp(nodes: Nodes, id: Ulid): string[] {
  const out: string[] = [];
  for (let at = nodes.get(id)?.level; at !== undefined && !out.includes(at); ) {
    out.push(at);
    at = at === ROOT ? undefined : nodes.get(at)?.level;
  }
  return out;
}

const within = (nodes: Nodes, id: Ulid, sub: Ulid) => levelsUp(nodes, id).includes(sub);

/** The subflow port an inner port leaves by when nothing else says one, as Extract picks it. */
const exitPort = (port: string) =>
  isPortLegal({ type: 'subflow' }, port) ? port : isFailPort(port) ? 'failed_hosts' : 'ok_hosts';

interface Run {
  from: PortRef;
  /** The step the wire ends at, or the exit (`subflow.port`) it leaves by. */
  to: { node: Ulid; port: string } | { sub: Ulid; exit: string; reason?: string };
  /** The same for two versions when hosts end up at the same step. */
  where: string;
  edge?: FlatEdge;
  id?: Ulid;
  /** The removed step the wire led to, where it goes on past it. */
  past?: Ulid;
  /** Not written: a fail port nothing takes leaves by the subflow's port of its name. */
  bubbles: boolean;
  still: boolean;
}

/** Where hosts go on that a removed step would have taken: to a step, or out of its subflow. */
export type Healed = ReadonlyMap<Ulid, Onward>;
type Onward = { node: Ulid } | { sub: Ulid; exit: string };

/**
 * The steps `side` removed and closed the gap of: a wire the other version leads to one goes on
 * where the step went on.
 */
export function healedBy(base: Flat, side: Flat): Map<Ulid, Onward> {
  const out = new Map<Ulid, Onward>();
  if ([...base.nodes.keys()].every((id) => side.nodes.has(id))) return out;
  const [was, now] = [new Version(base, base.nodes), new Version(side, side.nodes)];
  for (const e of base.edges.values()) {
    const gone = e.edge.to.node;
    if (side.nodes.has(gone) || !base.nodes.has(gone) || out.has(gone)) continue;
    const next = now.goesTo(e.edge.from);
    if (!next) continue;
    let at: Onward | undefined = { node: gone };
    const seen = new Set<Ulid>();
    while (at && 'node' in at && !side.nodes.has(at.node)) {
      const n = base.nodes.get(at.node);
      if (!n || seen.has(at.node)) break;
      seen.add(at.node);
      const ways: Onward[] = mainOutputs(n.own).flatMap((port) => {
        const way = was.goesTo({ node: n.own.id, port });
        return way ? [way] : [];
      });
      at = ways.length === 1 ? ways[0] : undefined;
    }
    if (at && JSON.stringify(at) === JSON.stringify(next)) for (const id of seen) out.set(id, at);
  }
  return out;
}

/** Whether hosts that reach `from` can come to `step` in this version. */
export function reaches(flat: Flat, from: Ulid, step: Ulid): boolean {
  const next = new Map<string, string[]>();
  const link = (a: string, z: string) => next.set(a, [...(next.get(a) ?? []), z]);
  for (const { edge } of flat.edges.values()) link(edge.from.node, edge.to.node);
  for (const [id, n] of flat.nodes) {
    if (n.body?.boundary?.in) link(id, n.body.boundary.in);
    for (const refs of Object.values(n.body?.boundary?.outputs ?? {}))
      for (const r of refs ?? []) link(r.node, id);
  }
  const seen = new Set<string>([from]);
  for (const id of seen) for (const z of next.get(id) ?? []) seen.add(z);
  return seen.has(step);
}

/** One version of the flow, read against the steps and levels of the merged one. */
export class Version {
  private readonly out = new Map<string, FlatEdge[]>();
  private readonly inner = new Map<string, Ulid[]>();
  private readonly takes = new Map<string, ReturnType<typeof levelTaken>>();

  constructor(
    readonly flat: Flat,
    private readonly merged: Nodes,
    private readonly healed: Healed = new Map(),
  ) {
    const byLevel = new Map<string, FlatEdge['edge'][]>();
    for (const e of flat.edges.values()) {
      const key = portKey(e.edge.from.node, e.edge.from.port);
      this.out.set(key, [...(this.out.get(key) ?? []), e]);
      const list = byLevel.get(e.level) ?? [];
      byLevel.set(e.level, list);
      list.push(e.edge);
    }
    for (const [id, n] of flat.nodes) {
      const list = this.inner.get(n.level) ?? [];
      this.inner.set(n.level, list);
      list.push(id);
      if (n.body) this.takes.set(id, levelTaken(byLevel.get(id) ?? [], asNode(n)));
    }
  }

  /** Where a port's wire or exit goes, on its own level. */
  goesTo(ref: PortRef): Onward | undefined {
    const e = this.out.get(portKey(ref.node, ref.port))?.[0];
    if (e) return { node: e.edge.to.node };
    const sub = this.flat.nodes.get(ref.node)?.level;
    const exit = sub && this.flat.nodes.has(sub) ? this.exitsOf(sub, ref)[0] : undefined;
    return sub && exit ? { sub, exit } : undefined;
  }

  /** The inner ports hosts leave subflow `sub` by when they take its port. */
  private sources(sub: Ulid, port: string): (PortRef & { bubbles: boolean })[] {
    const n = this.flat.nodes.get(sub);
    const out = (n?.body?.boundary?.outputs?.[port] ?? []).map((r) => ({
      node: r.node,
      port: r.port,
      bubbles: false,
    }));
    const taken = this.takes.get(sub);
    if (isFailPort(port) && taken)
      for (const id of this.inner.get(sub) ?? [])
        if (untakenFailPorts(asNode(this.flat.nodes.get(id) as FlatNode), taken).includes(port))
          out.push({ node: id, port, bubbles: true });
    return out;
  }

  /** The step of the merged flow a wire to `id` ends at; undefined: it is gone. */
  target(id: Ulid, seen = new Set<Ulid>()): Ulid | undefined {
    if (seen.has(id)) return undefined;
    seen.add(id);
    const first = this.flat.nodes.get(id)?.body?.boundary?.in;
    if (!this.merged.has(id)) {
      const on = this.healed.get(id);
      const next = on ? 'node' in on && on.node : first;
      return next ? this.target(next, seen) : undefined;
    }
    if (!first) return id;
    // Its first step moved out of it meanwhile: the wire is for the step.
    const step = this.target(first, seen);
    return step && step !== id && !within(this.merged, step, id) ? step : id;
  }

  /** The step hosts really arrive at in this version. */
  private leaf(id: Ulid): Ulid {
    const seen = new Set<Ulid>();
    for (let at = id; ; ) {
      const next = this.flat.nodes.get(at)?.body?.boundary?.in;
      if (!next || seen.has(at) || !this.flat.nodes.has(next)) return at;
      seen.add(at);
      at = next;
    }
  }

  /** The ports of the merged flow that a wire from `ref` stands for. */
  fromAll(
    ref: PortRef,
    bubbles = false,
    seen = new Set<string>(),
  ): (PortRef & { bubbles: boolean })[] {
    const key = portKey(ref.node, ref.port);
    if (seen.has(key)) return [];
    seen.add(key);
    const here = this.merged.has(ref.node);
    const self = { node: ref.node, port: ref.port, bubbles };
    if (!this.flat.nodes.get(ref.node)?.body) return here ? [self] : [];
    const all = this.sources(ref.node, ref.port).flatMap((r) =>
      this.fromAll(r, bubbles || r.bubbles, seen),
    );
    if (!here) return all;
    const out = all.filter((r) => !within(this.merged, r.node, ref.node));
    return out.length && out.length === all.length ? out : [self, ...out];
  }

  /** Everything that leads somewhere in this version, with its ends in the merged flow. */
  runs(): { runs: Run[]; gone: Set<string> } {
    const runs: Run[] = [];
    const gone = new Set<string>();
    const level = (id: Ulid) => this.merged.get(id)?.level;
    for (const e of this.flat.edges.values()) {
      const to = this.target(e.edge.to.node);
      const on = this.healed.get(e.edge.to.node);
      const out = on && 'sub' in on && this.merged.has(on.sub) ? on : undefined;
      const past = on ? { past: e.edge.to.node } : {};
      const from = this.fromAll(e.edge.from);
      from.forEach((f, i) => {
        const from = { node: f.node, port: f.port };
        if (!to) {
          if (out && within(this.merged, f.node, out.sub))
            runs.push({
              from,
              to: out,
              where: `x:${out.sub}.${out.exit}`,
              bubbles: false,
              still: false,
              ...past,
            });
          else gone.add(portKey(f.node, f.port));
          return;
        }
        const same = f.node === e.edge.from.node && f.port === e.edge.from.port;
        runs.push({
          from,
          to: { node: to, port: to === e.edge.to.node ? e.edge.to.port : 'in' },
          where: `n:${this.leaf(to)}`,
          edge: e,
          ...(i === 0 ? { id: e.edge.id } : {}),
          bubbles: f.bubbles,
          still: same && to === e.edge.to.node && level(f.node) === level(to),
          ...past,
        });
      });
    }
    for (const [sub, n] of this.flat.nodes) {
      if (!n.body || !this.merged.has(sub)) continue;
      for (const [exit, refs] of Object.entries(n.body.boundary?.outputs ?? {}))
        for (const ref of refs ?? [])
          for (const f of this.fromAll(ref)) {
            if (!within(this.merged, f.node, sub)) continue;
            runs.push({
              from: { node: f.node, port: f.port },
              to: { sub, exit, ...(ref.reason ? { reason: ref.reason } : {}) },
              where: `x:${sub}.${exit}`,
              bubbles: f.bubbles,
              still: f.node === ref.node && level(f.node) === sub,
            });
          }
    }
    return { runs, gone };
  }

  /** Where hosts that take a subflow's port go, as `Run.where` says it. */
  whereOf(sub: Ulid, port: string): string | undefined {
    const e = this.out.get(portKey(sub, port))?.[0];
    if (e) return `n:${this.leaf(e.edge.to.node)}`;
    const parent = this.flat.nodes.get(sub)?.level;
    const up = parent && this.flat.nodes.get(parent)?.body?.boundary?.outputs;
    for (const [exit, refs] of Object.entries(up || {}))
      if (refs?.some((r) => r.node === sub && r.port === port)) return `x:${parent}.${exit}`;
    return undefined;
  }

  /** The ports of `sub` that `ref` leaves by in this version. */
  exitsOf(sub: Ulid, ref: PortRef): string[] {
    return Object.entries(this.flat.nodes.get(sub)?.body?.boundary?.outputs ?? {})
      .filter(([, refs]) => refs?.some((r) => r.node === ref.node && r.port === ref.port))
      .map(([port]) => port);
  }
}

/**
 * The wires of `version` on the levels of `merged`: where a wire crosses into or out of a subflow
 * this version does not have, by the ports the other versions use for it, or by a free one.
 */
export function placeWires(
  version: Version,
  merged: Nodes,
  others: readonly Version[],
  base?: SideWires,
): SideWires {
  const { runs, gone } = version.runs();
  const side: SideWires = {
    ways: new Map(),
    gone,
    entries: new Map(),
    goneEntries: new Set(),
    clashes: [],
    ends: new Set(),
    dead: new Set(),
    implied: new Set(),
    past: new Map(),
    where: new Map(),
  };
  // What each subflow port is used for: one port, one destination.
  const used = new Map<string, string>();
  const levelOf = (id: Ulid) => merged.get(id)?.level as string;
  const put = (at: PortRef, way: Way, where: string) => {
    const key = portKey(at.node, at.port);
    const list = side.ways.get(key) ?? [];
    side.ways.set(key, list);
    if (!list.some((w) => sayWay(w) === sayWay(way))) list.push(way);
    side.where.set(key, where);
    if (merged.get(at.node)?.body) used.set(key, where);
  };
  /** Whether hosts can enter every subflow between `to` and `level` on the way to `to`. */
  const enter = (to: Ulid, level: string): Ulid | undefined => {
    const claims: [Ulid, Ulid][] = [];
    let at = to;
    for (; levelOf(at) !== level; at = levelOf(at)) claims.push([levelOf(at), at]);
    for (const [sub, step] of claims) {
      const first = side.entries.get(sub);
      if (first !== undefined && first !== step) return sub;
    }
    for (const [sub, step] of claims) side.entries.set(sub, step);
    return undefined;
  };

  for (const [sub, n] of version.flat.nodes) {
    const first = n.body?.boundary?.in;
    if (!first || !merged.get(sub)?.body) continue;
    const step = version.target(first);
    if (!step || step === sub || !within(merged, step, sub)) side.goneEntries.add(sub);
    else if (!enter(step, sub)) {
      let at = step;
      while (levelOf(at) !== sub) at = levelOf(at);
      side.entries.set(sub, at);
    }
  }

  const pick = (sub: Ulid, at: PortRef, where: string): string => {
    const free = (port: string) => {
      const had = used.get(portKey(sub, port));
      return had === undefined || had === where;
    };
    const having = others.filter((v) => v.flat.nodes.get(sub)?.body);
    for (const port of having.flatMap((v) => v.exitsOf(sub, at))) if (free(port)) return port;
    const plain = exitPort(at.port);
    const taken = (port: string) =>
      having.some((v) => {
        const had = v.whereOf(sub, port);
        return had !== undefined && had !== where;
      });
    if (free(plain) && !taken(plain)) return plain;
    const name = `${(merged.get(at.node)?.own.key ?? 'step').replaceAll('-', '_')}_${at.port}`;
    const named = isExitName(name) ? name : `exit_${name}`;
    for (let i = 1; ; i++) {
      const port = i === 1 ? named : `${named}_${i}`;
      if (free(port) && !taken(port)) return port;
    }
  };

  const place = (run: Run) => {
    const { from, to, where } = run;
    const stops = 'sub' in to ? [to.sub] : levelsUp(merged, to.node);
    const up = levelsUp(merged, from.node);
    const level = up.find((l) => stops.includes(l));
    if (level === undefined) return;
    const end = `${portKey(from.node, from.port)}>${where}`;
    if (run.bubbles) {
      side.implied.add(end);
      // It leaves by itself where every subflow around it has the port and the last one is wired.
      let at = from.node;
      let whole = levelOf(at) !== level;
      while (whole && levelOf(at) !== level) {
        at = levelOf(at);
        whole = hasPort(asNode(merged.get(at) as FlatNode), from.port);
      }
      if (whole && used.get(portKey(at, from.port)) === where) return;
    }
    side.ends.add(end);
    if (run.past) side.past.set(portKey(from.node, from.port), run.past);
    if (!('sub' in to)) {
      const sub = enter(to.node, level);
      if (sub) {
        put(from, { kind: 'dead', where }, where);
        side.dead.add(end);
        // As dead in the base: this side did nothing that the subflow stands in the way of.
        if (!base?.dead.has(end)) side.clashes.push({ sub, from, to: to.node });
        return;
      }
    }
    let at = from;
    while (levelOf(at.node) !== level) {
      const sub = levelOf(at.node);
      const exit = pick(sub, at, where);
      put(at, { kind: 'exit', exit }, where);
      at = { node: sub, port: exit };
      used.set(portKey(sub, exit), where);
    }
    if ('sub' in to)
      put(at, { kind: 'exit', exit: to.exit, ...(to.reason ? { reason: to.reason } : {}) }, where);
    else {
      let step = to.node;
      while (levelOf(step) !== level) step = levelOf(step);
      put(
        at,
        {
          kind: 'wire',
          to: step,
          port: step === to.node ? to.port : 'in',
          id: run.id ?? '',
          from: run.edge as FlatEdge,
          own: run.still,
        },
        where,
      );
    }
  };
  const first = (r: Run) =>
    r.still
      ? 0
      : r.bubbles
        ? 3
        : base?.ends.has(`${portKey(r.from.node, r.from.port)}>${r.where}`)
          ? 1
          : 2;
  for (const run of [...runs].sort((a, b) => first(a) - first(b))) place(run);
  return side;
}

const sayWay = (w: Way) =>
  w.kind === 'wire' ? `${w.to}.${w.port}` : w.kind === 'exit' ? `x:${w.exit}` : `dead:${w.where}`;

/** What a port does in a version, to compare versions by. */
export const sayWays = (ways: readonly Way[] | undefined) =>
  (ways ?? []).map(sayWay).sort().join(' ');

/**
 * Steps only one version has that stand between steps the other version put into its subflow: they
 * belong inside it too. Gives the subflow of `subs` each goes into.
 */
export function between(
  version: Version,
  merged: Nodes,
  base: Nodes,
  subs: readonly Ulid[],
): Map<Ulid, Ulid> {
  const out = new Map<Ulid, Ulid>();
  if (!subs.length) return out;
  const wires = version
    .runs()
    .runs.flatMap((r) => ('sub' in r.to ? [] : [[r.from.node, r.to.node] as const]));
  for (const sub of subs) {
    const level = merged.get(sub)?.level;
    const own = (id: Ulid) =>
      !base.has(id) &&
      !out.has(id) &&
      version.flat.nodes.has(id) &&
      merged.get(id)?.level === level &&
      merged.get(id)?.own.type !== 'end';
    const inside = (id: Ulid) => within(merged, id, sub);
    const reach = (pairs: readonly (readonly [Ulid, Ulid])[]) => {
      const seen = new Set<Ulid>();
      for (let grew = true; grew; ) {
        grew = false;
        for (const [a, z] of pairs)
          if (!seen.has(z) && own(z) && (inside(a) || seen.has(a))) {
            seen.add(z);
            grew = true;
          }
      }
      return seen;
    };
    const after = reach(wires);
    const before = reach(wires.map(([a, z]) => [z, a] as const));
    for (const id of after) if (before.has(id)) out.set(id, sub);
  }
  return out;
}

// --- the last look

interface Trace {
  /**
   * What hosts that take the port meet: the subflows they enter, then the step they arrive at;
   * nothing when the way ends at a subflow port no wire takes on.
   */
  meets: Ulid[];
  /** The subflow ports they pass on the way. */
  by: Set<string>;
  /** The subflows they leave by themselves: by a fail port nothing in the subflow is tied to. */
  self: Ulid[];
}

/** Where every port of a version leads, through all levels. */
function traces(flat: Flat): { keys: Set<string>; get: (key: string) => Trace | undefined } {
  const v = new Version(flat, flat.nodes);
  const wires = new Map<string, FlatEdge>();
  for (const e of flat.edges.values()) {
    const key = portKey(e.edge.from.node, e.edge.from.port);
    if (!wires.has(key)) wires.set(key, e);
  }
  const follow = (key: string): Trace | undefined => {
    const by = new Set<string>();
    const self: Ulid[] = [];
    for (let at = key; ; ) {
      const e = wires.get(at);
      if (e) {
        const meets: Ulid[] = [];
        for (let id: Ulid | undefined = e.edge.to.node; id && !meets.includes(id); ) {
          if (!flat.nodes.has(id)) break;
          meets.push(id);
          id = flat.nodes.get(id)?.body?.boundary?.in;
        }
        return meets.length ? { meets, by, self } : undefined;
      }
      const ref = splitKey(at);
      const sub = flat.nodes.get(ref.node)?.level;
      const parent = sub && flat.nodes.get(sub);
      if (!sub || !parent) return by.size ? { meets: [], by, self } : undefined;
      const tied = v.exitsOf(sub, ref)[0];
      const exit =
        tied ?? (isFailPort(ref.port) && hasPort(asNode(parent), ref.port) ? ref.port : undefined);
      if (!exit || by.has(portKey(sub, exit))) return by.size ? { meets: [], by, self } : undefined;
      if (!tied) self.push(sub);
      at = portKey(sub, exit);
      by.add(at);
    }
  };
  const keys = new Set(wires.keys());
  for (const n of flat.nodes.values())
    for (const refs of Object.values(n.body?.boundary?.outputs ?? {}))
      for (const r of refs ?? []) keys.add(portKey(r.node, r.port));
  return { keys, get: follow };
}

/** A wire of a version that the merged flow does not have. */
export interface LostWire {
  from: PortRef;
  to: Ulid;
  side: 'ours' | 'theirs' | 'both';
}

/**
 * The wires a side added or changed, or that neither side removed, that lead elsewhere or nowhere
 * in `merged`. `asked`: the steps the merge's questions are about; what those decide is not lost.
 */
export function lostWires(
  versions: { base: Flat; ours: Flat; theirs: Flat },
  merged: Flat,
  asked: ReadonlySet<Ulid>,
  healed: Healed,
): LostWire[] {
  const read = [versions.base, versions.ours, versions.theirs, merged].map(traces);
  const { base, ours, theirs } = versions;
  const flats = [base, ours, theirs, merged];
  const same = (x?: Trace, y?: Trace) =>
    x?.meets.length ? x.meets.some((id) => y?.meets.includes(id)) : !y?.meets.length;
  const isAsked = (id: Ulid) =>
    asked.has(id) || flats.some((f) => levelsUp(f.nodes, id).some((l) => asked.has(l)));
  const out: LostWire[] = [];
  for (const key of new Set(read.flatMap((x) => [...x.keys]))) {
    const from = splitKey(key);
    const node = merged.nodes.get(from.node);
    // A port of a subflow only one side has stands for its steps' ports, which are looked at.
    if (!node || (node.body && !base.nodes.has(from.node))) continue;
    const [wb, wo, wt, wm] = read.map((x) => x.get(key));
    const has = (f: Flat) => f.nodes.has(from.node);
    // Past a subflow port every version knows, a change is that port's own.
    const shares = (x?: Trace, y?: Trace) =>
      [...(x?.by ?? [])].some((p) => y?.by.has(p) && base.nodes.has(splitKey(p).node));
    const closed = (w?: Trace) =>
      !!wm?.meets.length &&
      wb?.meets.some((id) => {
        const on = healed.get(id);
        return (
          on && ('node' in on ? w?.meets.includes(on.node) : w?.by.has(portKey(on.sub, on.exit)))
        );
      });
    // An open fail port a side put into a subflow leaves with the subflow's: nobody wired it.
    const byItself = (w?: Trace) => !wb && !!w?.self.some((id) => !base.nodes.has(id));
    const changed = (f: Flat, w?: Trace) =>
      has(f) && !byItself(w) && (!has(base) || !(same(w, wb) || shares(w, wb) || closed(w)));
    const [byOurs, byTheirs] = [changed(ours, wo), changed(theirs, wt)];
    const wanted: [Trace | undefined, LostWire['side']][] = byOurs
      ? byTheirs
        ? [
            [wo, same(wo, wt) ? 'both' : 'ours'],
            [wt, 'theirs'],
          ]
        : [[wo, 'ours']]
      : byTheirs
        ? [[wt, 'theirs']]
        : [[wb, 'both']];
    const fits = (w: Trace) =>
      same(w, wm) ||
      // Neither side moved the port itself, one moved the subflow port it leaves by.
      (!byOurs && !byTheirs && ((has(ours) && same(wo, wm)) || (has(theirs) && same(wt, wm)))) ||
      !w.meets.some((id) => merged.nodes.has(id)) ||
      shares(w, wm);
    const [way, side] = wanted.find(([w]) => w && !fits(w)) ?? [];
    if (!way || !side) continue;
    const to = way.meets.find((id) => merged.nodes.has(id)) as Ulid;
    if (isAsked(from.node) || way.meets.some(isAsked) || wm?.meets.some(isAsked)) continue;
    out.push({ from, to, side });
  }
  return out;
}

/**
 * Whether hosts that came from start to an end step by success ports in both sides no longer do:
 * an answer that keeps a part of each side can leave it so.
 */
export function mainLineCut(ours: Flat, theirs: Flat, merged: Flat): boolean {
  const whole = (flat: Flat) => {
    const { keys, get } = traces(flat);
    const ports = new Map<Ulid, string[]>();
    for (const key of keys) {
      const { node, port } = splitKey(key);
      if (!isFailPort(port)) ports.set(node, [...(ports.get(node) ?? []), key]);
    }
    const seen = new Set(
      [...flat.nodes].flatMap(([id, n]) =>
        n.own.type === 'start' && n.level === ROOT ? [id] : [],
      ),
    );
    for (const id of seen) {
      if (flat.nodes.get(id)?.own.type === 'end') return true;
      for (const key of ports.get(id) ?? []) {
        const step = get(key)?.meets.at(-1);
        if (step) seen.add(step);
      }
    }
    return false;
  };
  return !whole(merged) && whole(ours) && whole(theirs);
}

/** The exits of a subflow in the order its versions list them. */
export function exitsInOrder(
  exits: Map<string, BoundaryExit[]>,
  lists: readonly (Record<string, BoundaryExit[]> | undefined)[],
): Record<string, BoundaryExit[]> {
  const out: Record<string, BoundaryExit[]> = {};
  const ports = new Set([...lists.flatMap((l) => Object.keys(l ?? {})), ...exits.keys()]);
  for (const port of ports) {
    const refs = exits.get(port);
    if (!refs?.length) continue;
    const order = lists.flatMap((l) => (l?.[port] ?? []).map((r) => portKey(r.node, r.port)));
    const rank = (r: BoundaryExit) => {
      const i = order.indexOf(portKey(r.node, r.port));
      return i < 0 ? order.length : i;
    };
    out[port] = [...refs].sort((a, z) => rank(a) - rank(z));
  }
  return out;
}
