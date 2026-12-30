// AFD-283: a three-way merge of a flow, by the nodes' IDs rather than the YAML's lines. Two people
// change one flow apart (two clones, a push through the server, a live session whose branch moved
// on); what they changed in different places comes together on its own, and what they changed in
// the same place is a conflict with both sides named. Pure: the merge driver, the designer and
// the server call it with the three versions and the choices made so far.
//
// The flow is taken apart into its nodes, wires and Notes with the level each is on, so a step
// one side moved into a subflow is still the same step. Fields are merged one by one (records a
// few levels deep: a step's settings, inputs, its binding's parameters); a value both sides
// changed differently is a conflict, kept as "ours" until someone chooses. Positions never
// conflict: ours wins. Rules a merge could break on its own are conflicts too: a step one side
// removed and the other changed or wired, and two wires on one output port. A wire keeps its step
// when the other side moved the step to another level (mergeWires.ts).
import { kindOf, nextAnnotationKey } from './annotations';
import { inheritedSettings } from './clipboard';
import { stableId, withIds } from './completeIds';
import { CURRENT_FORMAT, formatOf } from './format';
import { settleCopies } from './mergeCopies';
import { inOneFormat } from './mergeFormat';
import {
  between,
  type Clash,
  exitsInOrder,
  healedBy,
  levelsUp,
  lostWires,
  mainLineCut,
  placeWires,
  reaches,
  sayWays,
  splitKey,
  Version,
  type Way,
} from './mergeWires';
import { sideWords } from './mergeWords';
import { ROOT } from './model';
import { isFailPort, isPortLegal, optionalPortNames } from './ports';
import { canonical, nodeDesigns } from './semantic';
import { hasStatus, lowest } from './status';
import type {
  Annotation,
  BoundaryExit,
  Decision,
  Edge,
  FlowDocument,
  FlowHeader,
  FlowNode,
  NodeSettings,
  Position,
  SubflowBody,
  Ulid,
} from './types';

export type MergeSide = 'ours' | 'theirs';

export interface MergeConflict {
  /** Stable across merges of the same versions: choices are given by it. */
  id: string;
  kind: 'value' | 'removed' | 'wire' | 'format';
  /** Where and what, in words: "Say hello: settings.timeout". */
  label: string;
  node?: Ulid;
  annotation?: Ulid;
  edge?: Ulid;
  /** The field, dotted (`settings.timeout`); absent for a whole step, wire or the format. */
  field?: string;
  base?: unknown;
  ours?: unknown;
  theirs?: unknown;
}

export interface FlowMerge {
  /** The merged flow, each conflict as its choice says (ours until chosen). */
  doc: FlowDocument;
  conflicts: MergeConflict[];
  /**
   * Wires a side has that found no place in the merged flow and that no conflict is about,
   * in words. Never save such a merge without a person: their hosts would stop there.
   */
  unplaced: string[];
  /** Steps that were tested on a side, and are not as they are now, by title (AFD-561). */
  retest?: string[];
}

/**
 * AFD-561: tested says that this very step ran. A step tested on one side and changed on the other
 * is a third one, which nobody ran: implemented again. A subflow is as far as its steps.
 */
function testedAsMerged(doc: FlowDocument, sides: FlowDocument[]): string[] {
  const ran = new Set<string>();
  const add = (nodes: FlowNode[] | undefined, designs: Record<Ulid, string>) => {
    for (const n of nodes ?? []) {
      if (n.status === 'tested') ran.add(`${n.id}|${designs[n.id]}`);
      add(n.subflow?.nodes, designs);
    }
  };
  for (const side of sides) add(side.nodes, nodeDesigns(side));
  const designs = nodeDesigns(doc);
  const again = new Set<Ulid>();
  const titles: string[] = [];
  const settle = (nodes: FlowNode[]): FlowNode[] =>
    nodes.map((n) => {
      const inner = n.subflow?.nodes && settle(n.subflow.nodes);
      const node = inner ? { ...n, subflow: { ...n.subflow, nodes: inner } } : n;
      if (n.status !== 'tested') return node;
      const steps = inner?.filter(hasStatus) ?? [];
      const status = ran.has(`${n.id}|${designs[n.id]}`)
        ? 'tested'
        : steps.length
          ? lowest(steps.map((s) => s.status ?? 'draft'))
          : 'implemented';
      if (status === 'tested') return node;
      again.add(n.id);
      if (!steps.length) titles.push(n.title ?? n.key ?? n.id);
      const { tested: _tested, ...rest } = node;
      return { ...rest, status };
    });
  doc.nodes = settle(doc.nodes ?? []);
  // Format 1 keeps the reason among the decisions.
  if (again.size && doc.decisions)
    doc.decisions = doc.decisions.filter(
      (d) =>
        !(
          d?.kind === 'finding_accepted' &&
          again.has(d.finding.split('|')[1] ?? '') &&
          d.finding.startsWith('status:tested|')
        ),
    );
  return titles;
}

// --- taking a flow apart

export interface FlatNode {
  level: string;
  /** The node without its inner level. */
  own: Omit<FlowNode, 'subflow'>;
  /** Present for a subflow: its boundary, and which keys its body had (kept as they were). */
  body?: { boundary?: SubflowBody['boundary']; keys: string[] };
  position?: Position;
  /** The position is kept in the subflow's own `layout`, not in the flow's (which holds any level). */
  inner?: boolean;
}
export interface FlatEdge {
  level: string;
  edge: Edge;
}
interface FlatAnnotation {
  level: string;
  annotation: Annotation;
}
export interface Flat {
  doc: FlowDocument;
  nodes: Map<Ulid, FlatNode>;
  edges: Map<Ulid, FlatEdge>;
  annotations: Map<Ulid, FlatAnnotation>;
  /** Which optional keys the top level had (kept as they were). */
  rootKeys: string[];
}

function flatten(doc: FlowDocument): Flat {
  const flat: Flat = {
    doc,
    nodes: new Map(),
    edges: new Map(),
    annotations: new Map(),
    rootKeys: ['annotations', 'layout', 'decisions'].filter((k) => k in doc),
  };
  const visit = (
    level: string,
    nodes: FlowNode[] | undefined,
    edges: Edge[] | undefined,
    annotations: Annotation[] | undefined,
    layout: Record<string, Position> | undefined,
  ) => {
    for (const node of nodes ?? []) {
      if (!node?.id) continue;
      const { subflow, ...own } = node;
      const inner = level !== ROOT && !!layout?.[node.id];
      const position = inner ? layout[node.id] : doc.layout?.[node.id];
      flat.nodes.set(node.id, {
        level,
        own,
        ...(subflow
          ? {
              body: {
                ...(subflow.boundary ? { boundary: subflow.boundary } : {}),
                keys: Object.keys(subflow),
              },
            }
          : {}),
        ...(position ? { position } : {}),
        ...(inner ? { inner } : {}),
      });
      if (subflow)
        visit(node.id, subflow.nodes, subflow.edges, subflow.annotations, subflow.layout);
    }
    for (const edge of edges ?? []) if (edge?.id) flat.edges.set(edge.id, { level, edge });
    for (const a of annotations ?? [])
      if (a?.id) flat.annotations.set(a.id, { level, annotation: a });
  };
  visit(ROOT, doc.nodes, doc.edges, doc.annotations, doc.layout);
  return flat;
}

// --- merging values

const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

class Merger {
  readonly conflicts: MergeConflict[] = [];
  constructor(private readonly choices: Record<string, MergeSide>) {}

  pick(id: string): MergeSide {
    return this.choices[id] ?? 'ours';
  }

  conflict(c: MergeConflict): MergeSide {
    this.conflicts.push(c);
    return this.pick(c.id);
  }

  /**
   * One value, three ways. Records are merged key by key `depth` levels down; a value both sides
   * changed differently is a conflict named by `id` (`<owner>:<field>`).
   */
  value(
    base: unknown,
    ours: unknown,
    theirs: unknown,
    at: { id: string; label: string; field: string; owner: Partial<MergeConflict> },
    depth: number,
  ): unknown {
    if (same(ours, theirs)) return ours;
    if (same(base, ours)) return theirs;
    if (same(base, theirs)) return ours;
    if (depth > 0 && isRecord(ours) && isRecord(theirs) && (base === undefined || isRecord(base))) {
      const out: Record<string, unknown> = {};
      for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
        const v = this.value(
          (base as Record<string, unknown> | undefined)?.[key],
          ours[key],
          theirs[key],
          {
            ...at,
            id: `${at.id}.${key}`,
            field: at.field ? `${at.field}.${key}` : key,
          },
          depth - 1,
        );
        if (v !== undefined) out[key] = v;
      }
      return out;
    }
    const side = this.conflict({
      ...at.owner,
      id: at.id,
      kind: 'value',
      label: at.field ? `${at.label}: ${fieldWords(at.field)}` : at.label,
      ...(at.field ? { field: at.field } : {}),
      base,
      ours,
      theirs,
    });
    return side === 'ours' ? ours : theirs;
  }

  /** The fields of a record, each merged on its own (`depth` levels down inside each). */
  fields(
    base: Record<string, unknown> | undefined,
    ours: Record<string, unknown>,
    theirs: Record<string, unknown>,
    at: { id: string; label: string; owner: Partial<MergeConflict> },
    depth: number,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      const v = this.value(
        base?.[key],
        ours[key],
        theirs[key],
        { ...at, id: `${at.id}:${key}`, field: key },
        depth,
      );
      if (v !== undefined) out[key] = v;
    }
    return out;
  }
}

/**
 * AFS-232: a field as the Properties panel names it ("What it does", not `intent`); a field
 * inside one keeps its path after it: "Binding (params.msg)". `field` itself stays the raw path.
 */
const FIELD_WORDS: Record<string, string> = {
  title: 'Title',
  intent: 'What it does',
  key: 'Key',
  status: 'Status',
  disabled: 'Switched off',
  tested: 'Tested',
  impl: 'Binding',
  undo: 'Undo binding',
  inputs: 'Inputs',
  outputs: 'Outputs',
  settings: 'Settings',
  condition: 'Condition',
  outcome: 'Outcome',
  summary: 'Summary',
  approval: 'Approval',
  'approval.approvers': 'Approvers',
  'approval.message': 'Message',
  'approval.notify': 'Notify',
  notify: 'Notifies',
  notified: 'Listens to',
  branches: 'Branches',
  join_mode: 'Join',
  ports: 'Ports',
  accepted: 'Accepted findings',
  name: 'Name',
  goal: 'Goal',
  owner: 'Owner',
  version: 'Version',
  text: 'Text',
};

export function fieldWords(field: string): string {
  const whole = FIELD_WORDS[field];
  if (whole) return whole;
  const parts = field.split('.');
  for (let i = parts.length - 1; i > 0; i--) {
    const head = FIELD_WORDS[parts.slice(0, i).join('.')];
    if (head) return `${head} (${parts.slice(i).join('.')})`;
  }
  return field;
}

/** A position, or another value that never conflicts: the side that moved it, else ours. */
function quiet<T>(base: T | undefined, ours: T | undefined, theirs: T | undefined): T | undefined {
  return same(base, ours) ? theirs : ours;
}

/** A list that is a set, three ways: what a side added is in, what a side took out is out. */
function mergeSets<T extends string>(
  base: readonly T[] | undefined,
  ours: readonly T[] | undefined,
  theirs: readonly T[] | undefined,
): T[] | undefined {
  if (same(ours, theirs)) return ours && [...ours];
  const kept = (x: T, side?: readonly T[]) => side?.includes(x) || !base?.includes(x);
  const out = [...new Set([...(ours ?? []), ...(theirs ?? [])])].filter(
    (x) => kept(x, ours) && kept(x, theirs),
  );
  return out.length || quiet(!!base, !!ours, !!theirs) ? out : undefined;
}

/**
 * `side` with the steps in `ids`, which it removed and which stay, as the base has them: their
 * wires, and what it did to close the gap, are taken back.
 */
function withBack(base: Flat, side: Flat, ids: ReadonlySet<Ulid>): Flat {
  if (!ids.size) return side;
  const nodes = new Map(side.nodes);
  const edges = new Map(side.edges);
  const free = (node: Ulid, port: string) => {
    for (const [id, e] of edges)
      if (e.edge.from.node === node && e.edge.from.port === port) edges.delete(id);
  };
  for (const id of ids) nodes.set(id, base.nodes.get(id) as FlatNode);
  // The subflows that were around them say how they were wired.
  for (const id of ids)
    for (const at of levelsUp(base.nodes, id))
      if (at !== ROOT && !nodes.has(at)) nodes.set(at, base.nodes.get(at) as FlatNode);
  const again = new Set([...nodes.keys()].filter((id) => !side.nodes.has(id)));
  const wires: FlatEdge[] = [];
  for (const e of base.edges.values())
    if ((again.has(e.edge.from.node) || again.has(e.edge.to.node)) && nodes.has(e.edge.from.node))
      wires.push(e);
  // What the side wrote out when it dissolved a subflow leaves by the subflow's ports again; what
  // it wired elsewhere since stays its own.
  const own = new Map<Ulid, FlatNode>();
  for (const sub of again) {
    const n = nodes.get(sub) as FlatNode;
    if (!n.body?.boundary) continue;
    const leadsTo = (port: string) =>
      wires.find((e) => e.edge.from.node === sub && e.edge.from.port === port)?.edge.to.node;
    const outputs = Object.fromEntries(
      Object.entries(n.body.boundary.outputs ?? {}).map(([port, refs]) => [port, refs ?? []]),
    );
    for (const [id, e] of edges) {
      const { from, to } = e.edge;
      if (base.nodes.get(from.node)?.level !== sub || base.nodes.get(to.node)?.level === sub)
        continue;
      const exit = Object.keys(outputs).find((port) =>
        outputs[port]?.some((x) => x.node === from.node && x.port === from.port),
      );
      const port = exit ?? (isFailPort(from.port) ? from.port : undefined);
      if (port && leadsTo(port) === to.node) {
        edges.delete(id);
        // It left by itself: said here, as in this side it does not stand in the subflow.
        if (!exit) outputs[port] = [...(outputs[port] ?? []), { node: from.node, port: from.port }];
      } else if (exit)
        outputs[exit] = (outputs[exit] ?? []).filter(
          (x) => x.node !== from.node || x.port !== from.port,
        );
    }
    own.set(sub, { ...n, body: { ...n.body, boundary: { ...n.body.boundary, outputs } } });
  }
  for (const [sub, n] of own) nodes.set(sub, n);
  for (const e of wires) free(e.edge.from.node, e.edge.from.port);
  /** Whether a step other than the one of `of` leaves by a port too: by a subflow's, several can. */
  const shared = (port: FlatEdge['edge']['from'], of: FlatEdge['edge']['from']): boolean => {
    const body = nodes.get(port.node)?.body;
    if (!body) return port.node !== of.node || port.port !== of.port;
    return (body.boundary?.outputs?.[port.port] ?? []).some(
      (r) => nodes.get(r.node)?.level === port.node && shared(r, of),
    );
  };
  for (const e of wires) {
    // A subflow the side made took over the wire of a step in it, ID and all: both are wires now,
    // where the subflow's port is another step's too.
    const taken = edges.get(e.edge.id);
    if (taken && shared(taken.edge.from, e.edge.from)) {
      const id = stableId(`wire|${taken.edge.from.node}.${taken.edge.from.port}|${e.edge.id}`);
      edges.set(id, { ...taken, edge: { ...taken.edge, id } });
    }
    edges.set(e.edge.id, e);
  }
  const healed = (r: { node: Ulid; port: string }) =>
    wires.some((e) => e.edge.from.node === r.node && e.edge.from.port === r.port);
  for (const [id, n] of nodes) {
    const was = base.nodes.get(id)?.body?.boundary;
    if (!n.body || !was || again.has(id)) continue;
    const outputs: Record<string, BoundaryExit[]> = {};
    for (const port of new Set([
      ...Object.keys(n.body.boundary?.outputs ?? {}),
      ...Object.keys(was.outputs ?? {}),
    ])) {
      const refs = [
        ...(n.body.boundary?.outputs?.[port] ?? []).filter((r) => !healed(r)),
        ...(was.outputs?.[port] ?? []).filter((r) => again.has(r.node)),
      ];
      if (refs.length) outputs[port] = refs;
    }
    const first = was.in && again.has(was.in) ? was.in : n.body.boundary?.in;
    nodes.set(id, {
      ...n,
      body: { ...n.body, boundary: { ...(first ? { in: first } : {}), outputs } },
    });
  }
  return { ...side, nodes, edges };
}

// --- the merge

/**
 * Merges what `ours` and `theirs` changed since `base`. `choices` settle conflicts by id (ours
 * when not given). Flows without IDs are matched by the IDs their keys give (Complete IDs). Where
 * one side is in an earlier format, it is upgraded first, and so is the base (mergeFormat.ts).
 */
export function mergeFlows(
  baseDoc: FlowDocument,
  oursDoc: FlowDocument,
  theirsDoc: FlowDocument,
  choices: Record<string, MergeSide> = {},
): FlowMerge {
  const m = new Merger(choices);
  const [oursFormat, theirsFormat] = [formatOf(oursDoc), formatOf(theirsDoc)];
  // A format this designer does not know, on one side: what it says may not be what is read here.
  if (oursFormat !== theirsFormat && Math.max(oursFormat, theirsFormat) > CURRENT_FORMAT) {
    const side = m.conflict({
      id: 'format',
      kind: 'format',
      label: `The flow's format: ${oursFormat} ${sideWords.ours}, ${theirsFormat} ${sideWords.theirs} (newer than this Ansible Flow Designer reads: update it first)`,
      ours: oursFormat,
      theirs: theirsFormat,
    });
    return {
      doc: side === 'ours' ? oursDoc : theirsDoc,
      conflicts: m.conflicts,
      unplaced: [],
    };
  }
  // AFD-572: one side upgraded, the other changed the flow as it was.
  const [b, o, t] = inOneFormat([baseDoc, oursDoc, theirsDoc])?.docs ?? [
    baseDoc,
    oursDoc,
    theirsDoc,
  ];
  const settled = settleCopies({ base: withIds(b), ours: withIds(o), theirs: withIds(t) }, (c) =>
    m.conflict(c),
  );
  const base = flatten(settled.base);
  const ours = flatten(settled.ours);
  const theirs = flatten(settled.theirs);
  const titleOf = (id: Ulid) =>
    (ours.nodes.get(id) ?? theirs.nodes.get(id) ?? base.nodes.get(id))?.own.title ?? id;

  // Which sections a body has is how it is written, not a change of its own.
  const sameBody = (a: FlatNode, b: FlatNode) =>
    !a.body === !b.body && same(a.body?.boundary, b.body?.boundary);

  // What a side did to a step, its wires, or anything inside it: a removal by the other side then
  // loses work and is a conflict.
  const touched = (side: Flat, id: Ulid, seen = new Set<Ulid>()): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    const now = side.nodes.get(id);
    const was = base.nodes.get(id);
    if (!now) return false;
    if (!was || !same(now.own, was.own) || now.level !== was.level || !sameBody(now, was))
      return true;
    for (const [eid, e] of side.edges)
      if ((e.edge.from.node === id || e.edge.to.node === id) && !same(e, base.edges.get(eid)))
        return true;
    for (const [aid, a] of side.annotations)
      if ((a.annotation.on === id || a.level === id) && !same(a, base.annotations.get(aid)))
        return true;
    for (const [cid, c] of side.nodes) if (c.level === id && touched(side, cid, seen)) return true;
    return false;
  };

  // --- levels. A step is on the level of the side that moved it.

  // A subflow a side dissolved: gone there, while steps of it live on.
  const dissolvedBy = (side: Flat, id: Ulid) =>
    !!base.nodes.get(id)?.body &&
    !side.nodes.has(id) &&
    [...base.nodes.keys()].some((c) => side.nodes.has(c) && levelsUp(base.nodes, c).includes(id));
  // A step whose subflow was dissolved has not moved: it is where the subflow was.
  const levelIn = (side: Flat, id: Ulid): string | undefined => {
    const now = side.nodes.get(id)?.level;
    const was = base.nodes.get(id)?.level;
    if (now === undefined || was === undefined || was === ROOT || side.nodes.has(was)) return now;
    let at = was;
    while (at !== ROOT && !side.nodes.has(at)) at = base.nodes.get(at)?.level ?? ROOT;
    return now === at ? was : now;
  };
  const grouped = (side: Flat) =>
    [...side.nodes].filter(([id, n]) => n.body && !base.nodes.has(id)).map(([id]) => id);
  const wasIn = (side: Flat, level: string) =>
    [...side.nodes].filter(([, n]) => n.level === level).map(([id]) => id);
  // Steps each side moved to another level: one question for all that went the same two ways.
  const contested = new Map<Ulid, { ids: Ulid[]; o: string; t: string }>();
  const pairs = new Map<string, { ids: Ulid[]; o: string; t: string }>();
  for (const id of ours.nodes.keys()) {
    const [b, o, t] = [base.nodes.get(id)?.level, levelIn(ours, id), levelIn(theirs, id)];
    if (o === undefined || t === undefined || o === t || o === b || t === b) continue;
    const pair = pairs.get(`${o}>${t}`) ?? { ids: [], o, t };
    pairs.set(`${o}>${t}`, pair);
    pair.ids.push(id);
    contested.set(id, pair);
  }
  const moved = new Map<Ulid, string>();
  for (const { ids, o, t } of pairs.values()) {
    if (base.nodes.has(o) || base.nodes.has(t) || o === ROOT || t === ROOT) continue;
    if (levelIn(ours, o) !== levelIn(theirs, t)) continue;
    const [inOurs, inTheirs] = [
      wasIn(ours, o).filter((id) => theirs.nodes.has(id)),
      wasIn(theirs, t).filter((id) => ours.nodes.has(id)),
    ];
    // One side's group holds all of the other's and more: that one goes inside it.
    const inner = inTheirs.length === ids.length ? t : inOurs.length === ids.length ? o : undefined;
    if (!inner || inOurs.length === inTheirs.length) continue;
    moved.set(inner, inner === t ? o : t);
    for (const id of ids) moved.set(id, inner);
  }
  const placeWords = (level: string) =>
    level === ROOT ? 'on the top level' : `in the subflow "${titleOf(level)}"`;
  // What the questions are about: their wires are the person's choice.
  const asked = new Set<Ulid>();
  const levelOf = (id: Ulid): string => {
    const known = moved.get(id);
    if (known !== undefined) return known;
    const [b, o, t] = [base.nodes.get(id)?.level, levelIn(ours, id), levelIn(theirs, id)];
    let level = (o === t || t === undefined || t === b ? o : t) ?? t ?? b ?? ROOT;
    const pair = contested.get(id);
    if (pair) {
      const side = m.conflict({
        id: `node:${pair.ids[0]}:level`,
        kind: 'value',
        node: pair.ids[0],
        field: 'level',
        label: `${pair.ids.map(titleOf).join(', ')}: ${placeWords(pair.o)} ${sideWords.ours}, ${placeWords(pair.t)} ${sideWords.theirs}`,
        ours: placeWords(pair.o),
        theirs: placeWords(pair.t),
      });
      level = side === 'ours' ? pair.o : pair.t;
      for (const x of pair.ids) {
        moved.set(x, level);
        asked.add(x);
      }
    }
    moved.set(id, level);
    return level;
  };

  // Steps.
  // Ours's order; what only theirs has goes beside the one it follows there.
  const order = (key: 'nodes' | 'edges' | 'annotations') => {
    const out = [...ours[key].keys()];
    const last = new Map<string, Ulid>();
    for (const [id, item] of theirs[key]) {
      const before = last.get(item.level);
      last.set(item.level, id);
      if (ours[key].has(id)) continue;
      if (before !== undefined) out.splice(out.indexOf(before) + 1, 0, id);
      else {
        const at = out.findIndex((x) => theirs[key].get(x)?.level === item.level);
        out.splice(at < 0 ? out.length : at, 0, id);
      }
    }
    return [...new Set([...out, ...base[key].keys()])];
  };
  const nodes = new Map<Ulid, FlatNode>();
  // What stands inside a subflow one side removed goes or stays with it: one conflict, one answer
  // (the subflow's own, as something inside it changed).
  const removed = new Map<Ulid, boolean>();
  /** Steps a side removed that stay by the person's answer: their wires stay as well. */
  const back = { ours: new Set<Ulid>(), theirs: new Set<Ulid>() };
  /** Subflows that are not in the result while their steps are. */
  const dissolved = new Set<Ulid>();
  for (const id of order('nodes')) {
    const b = base.nodes.get(id);
    const o = ours.nodes.get(id);
    const t = theirs.nodes.get(id);
    if (!o && !t) continue;
    if (b && (!o || !t)) {
      // One side removed it: gone, unless the other side changed it meanwhile.
      const kept = (o ?? t) as FlatNode;
      const stay = () => {
        nodes.set(id, kept);
        back[o ? 'theirs' : 'ours'].add(id);
      };
      const goesWith = removed.get(kept.level);
      if (goesWith !== undefined) {
        removed.set(id, goesWith);
        if (goesWith) stay();
        continue;
      }
      // Dissolved: its steps are on the level around it, and so is what the other side put in it.
      const apart = dissolvedBy(o ? theirs : ours, id);
      if (apart) dissolved.add(id);
      else removed.set(id, false);
      if (apart ? same(kept.own, b.own) : !touched(o ? ours : theirs, id)) continue;
      const added = apart
        ? []
        : [...(o ? ours : theirs).nodes.keys()].filter(
            (x) =>
              !base.nodes.has(x) && levelsUp((o ? ours : theirs).nodes, x).includes(id as string),
          );
      const verb = apart ? 'dissolved' : 'removed';
      const side = m.conflict({
        id: `node:${id}`,
        kind: 'removed',
        node: id,
        label: `${titleOf(id)}: ${verb} ${sideWords[o ? 'theirs' : 'ours']}, changed ${sideWords[o ? 'ours' : 'theirs']}${added.length ? ` (${added.map(titleOf).join(', ')} added in it)` : ''}`,
        ours: o ? 'changed' : verb,
        theirs: o ? verb : 'changed',
      });
      asked.add(id);
      if ((side === 'ours') !== !!o) continue;
      dissolved.delete(id);
      if (!apart) removed.set(id, true);
      stay();
      continue;
    }
    if (!o || !t) {
      nodes.set(id, (o ?? t) as FlatNode);
      continue;
    }
    const owner = { node: id };
    const label = titleOf(id);
    // Ports are a set: each side can have shown another one.
    const { ports: po, ...oo } = o.own;
    const { ports: pt, ...to } = t.own;
    const { ports: pb, ...bo } = b?.own ?? {};
    const own = m.fields(
      b && (bo as Record<string, unknown>),
      oo as Record<string, unknown>,
      to as Record<string, unknown>,
      { id: `node:${id}`, label, owner },
      3,
    ) as FlatNode['own'];
    const ports = mergeSets(pb, po, pt);
    if (ports) own.ports = ports;
    const hasBody = m.value(
      !!b?.body,
      !!o.body,
      !!t.body,
      { id: `node:${id}:subflow`, label, field: 'subflow', owner },
      0,
    );
    let body: FlatNode['body'];
    if (hasBody) {
      // An empty section stays as a three-way change of the key itself, as on the top level: an
      // Undo wrote `edges: []` into a subflow that had none, and the Undo before it was refused.
      const has = (n: FlatNode | undefined, key: string) => !!n?.body?.keys.includes(key);
      const keys = new Set([...(o.body?.keys ?? []), ...(t.body?.keys ?? [])]);
      body = {
        keys: [...keys].filter((k) => (has(o, k) === has(b, k) ? has(t, k) : has(o, k))),
      };
    }
    const position = quiet(b?.position, o.position, t.position);
    nodes.set(id, {
      level: ROOT,
      own,
      ...(body ? { body } : {}),
      ...(position ? { position } : {}),
      ...(o.inner || t.inner ? { inner: true } : {}),
    });
  }
  /** The level a step stands on: the nearest one around it that is still there; undefined: none. */
  const standsOn = (id: Ulid): string | undefined => {
    for (let at = levelOf(id); ; at = levelOf(at)) {
      if (at === ROOT) return at;
      if (nodes.has(at)) return nodes.get(at)?.body ? at : undefined;
      if (removed.has(at)) return undefined;
    }
  };
  const settleLevels = () => {
    for (let again = true; again; ) {
      again = false;
      for (const [id, n] of nodes) {
        const level = standsOn(id);
        // A step whose subflow is gone goes with it.
        if (level === undefined) {
          nodes.delete(id);
          again = true;
        } else if (n.level !== level) nodes.set(id, { ...n, level });
      }
      // A new subflow whose steps all went elsewhere is nothing.
      for (const side of [ours, theirs])
        for (const id of grouped(side))
          if (
            nodes.has(id) &&
            wasIn(side, id).length &&
            ![...nodes.values()].some((n) => n.level === id)
          ) {
            nodes.delete(id);
            dissolved.add(id);
            again = true;
          }
    }
  };

  // --- wires: each side's as they run through the merged levels, compared port by port.

  // A step that stays by an answer is wired as it was in the version that removed it.
  const read = [
    base,
    withBack(base, ours, back.ours),
    withBack(base, theirs, back.theirs),
  ] as const;
  const healed = new Map([...healedBy(base, ours), ...healedBy(base, theirs)]);
  const keepGroup = new Set<Ulid>();
  const place = () => {
    settleLevels();
    const [rb, ro, rt] = read.map((f) => new Version(f, nodes, healed)) as [
      Version,
      Version,
      Version,
    ];
    let pulled = false;
    // The other side's new subflows, and one this side dissolved that stays by an answer.
    for (const [version, other, side] of [
      [ro, theirs, 'ours'],
      [rt, ours, 'theirs'],
    ] as const)
      for (const [id, sub] of between(version, nodes, base.nodes, [
        ...grouped(other).filter((g) => !version.flat.nodes.has(g)),
        ...back[side],
      ])) {
        moved.set(id, sub);
        pulled = true;
      }
    if (pulled) settleLevels();
    const b = placeWires(rb, nodes, [ro, rt]);
    return { b, o: placeWires(ro, nodes, [rt, rb], b), t: placeWires(rt, nodes, [ro, rb], b) };
  };
  let wires = place();
  // Hosts can enter a subflow at one step only: the wire or the subflow, a person says which.
  for (;;) {
    const open = (c: Clash) =>
      nodes.has(c.sub) &&
      !base.nodes.has(c.sub) &&
      !keepGroup.has(c.sub) &&
      ours.nodes.has(c.sub) !== theirs.nodes.has(c.sub);
    const all = [...wires.o.clashes, ...wires.t.clashes].filter(open);
    const sub = all[0]?.sub;
    if (!sub) break;
    const mine = ours.nodes.has(sub);
    const names = [
      ...new Set(
        all
          .filter((c) => c.sub === sub)
          .map((c) => `${titleOf(c.from.node)} (${c.from.port}) to ${titleOf(c.to)}`),
      ),
    ].join(', ');
    const [keep, without] = [
      `the subflow, without the wire ${names}`,
      `the wire ${names}, without the subflow`,
    ];
    const side = m.conflict({
      id: `group:${sub}`,
      kind: 'wire',
      node: sub,
      label: `The subflow "${titleOf(sub)}", made ${sideWords[mine ? 'ours' : 'theirs']}, has one way in, and the wire ${names} goes to another step in it`,
      ours: mine ? keep : without,
      theirs: mine ? without : keep,
    });
    asked.add(sub);
    if ((side === 'ours') === mine) keepGroup.add(sub);
    else {
      nodes.delete(sub);
      dissolved.add(sub);
    }
    wires = place();
  }

  /** The way of one port, three ways; `ask` when both sides changed it. */
  const choose = <T>(
    val: { b: string; o: string; t: string },
    lost: { b: boolean; o: boolean; t: boolean },
    sides: { o: T; t: T },
    ask: () => MergeSide,
  ): T => {
    if (val.o === val.t) return sides.o;
    // What a side wired to is not in the result: the other side's wire stands.
    if (lost.o !== lost.t) return lost.o ? sides.t : sides.o;
    if (val.o === val.b) return sides.t;
    if (val.t === val.b) return sides.o;
    // Its step was removed, and one side has wired the port on.
    if (lost.b && (!val.o || !val.t)) return val.o ? sides.o : sides.t;
    return ask() === 'ours' ? sides.o : sides.t;
  };
  const wayWords = (key: string, ways: readonly Way[] | undefined) => {
    const { node } = splitKey(key);
    const parent = nodes.get(node)?.level ?? ROOT;
    return (
      (ways ?? [])
        .map((w) =>
          w.kind === 'wire'
            ? titleOf(w.to)
            : w.kind === 'exit'
              ? `the ${w.exit} port of ${titleOf(parent)}`
              : '',
        )
        .filter(Boolean)
        .join(', ') || 'nothing'
    );
  };
  // New steps that only this wire leads to.
  const onlyBy = (side: typeof wires.o, ways: readonly Way[] | undefined) => {
    const all = [...side.ways.values()].flat();
    return (ways ?? []).flatMap((w) =>
      w.kind === 'wire' &&
      !base.nodes.has(w.to) &&
      all.filter((x) => x.kind === 'wire' && x.to === w.to).length === 1
        ? [w.to]
        : [],
    );
  };
  const chosen = new Map<string, Way[]>();
  // Ports of a subflow one side made come last, the inner ones first: they stand for the ports in it.
  const depth = (key: string) => {
    const { node } = splitKey(key);
    return base.nodes.has(node) || !nodes.get(node)?.body ? 0 : 1 / levelsUp(nodes, node).length;
  };
  const allKeys = [...new Set([...wires.o.ways.keys(), ...wires.t.ways.keys()])]
    .map((key) => ({ key, at: depth(key) }))
    .sort((x, y) => x.at - y.at);
  /** Whether hosts take such a port from a step that did not in the base: its wire is a new one. */
  const newlyFed = (key: string) => {
    const { node, port } = splitKey(key);
    return [...chosen].some(
      ([from, ways]) =>
        nodes.get(splitKey(from).node)?.level === node &&
        ways.some((w) => w.kind === 'exit' && w.exit === port) &&
        !wires.b.ways.get(from)?.some((w) => w.kind === 'exit' && w.exit === port),
    );
  };
  for (const { key, at: late } of allKeys) {
    const [b, o, t] = [wires.b.ways.get(key), wires.o.ways.get(key), wires.t.ways.get(key)];
    const at = splitKey(key);
    const isLost = (side: typeof wires.o, ways?: Way[]) =>
      ways ? ways.every((w) => w.kind === 'dead') : side.gone.has(key);
    const val = { b: sayWays(b), o: sayWays(o), t: sayWays(t) };
    // Dissolving writes out a fail port that left by itself: no change of where hosts go.
    if (!val.b)
      for (const s of ['o', 't'] as const)
        if (wires.b.implied.has(`${key}>${wires[s].where.get(key)}`)) val.b = val[s];
    // One side removed the step this led to and closed the gap; the other wired the port away from
    // it or cut it. (Put a step in before it, and the two go together.)
    const past = wires.b.past.get(key);
    if (past !== undefined && val.b && (val.o === val.b) !== (val.t === val.b)) {
      const [ways, flat] = val.o === val.b ? [t, theirs] : [o, ours];
      if (!ways?.some((w) => w.kind === 'exit' || (w.kind === 'wire' && reaches(flat, w.to, past))))
        val.b = `past:${past}`;
    }
    // The other side cut the wire of the step that left by it, and another step leaves by it now.
    if (late && val.b && !val.o !== !val.t && newlyFed(key)) val.b = '';
    const ways = choose(
      val,
      { b: isLost(wires.b, b), o: isLost(wires.o, o), t: isLost(wires.t, t) },
      { o, t },
      () => {
        const [here, there] = [wayWords(key, o), wayWords(key, t)];
        const [newHere, newThere] = [onlyBy(wires.o, o), onlyBy(wires.t, t)];
        const without = (ids: Ulid[], side: string) =>
          ids.length ? `; no other wire leads to ${ids.map(titleOf).join(', ')} (${side})` : '';
        asked.add(at.node);
        return m.conflict({
          id: `port:${at.node}.${at.port}`,
          kind: 'wire',
          node: at.node,
          label: `${titleOf(at.node)}: port ${at.port} wired to ${here} ${sideWords.ours}, to ${there} ${sideWords.theirs}${without(newHere, sideWords.ours)}${without(newThere, sideWords.theirs)}`,
          field: `ports.${at.port}`,
          ours: here,
          theirs: there,
        });
      },
    )?.filter((w) => w.kind !== 'dead');
    if (ways?.length)
      chosen.set(
        key,
        ways.map((w) => {
          if (w.kind !== 'exit') return w;
          const reasonIn = (list?: Way[]) =>
            list?.flatMap((x) => (x.kind === 'exit' && x.exit === w.exit ? [x.reason] : []))[0];
          const reason = quiet(reasonIn(b), reasonIn(o), reasonIn(t)) ?? w.reason;
          return { kind: 'exit', exit: w.exit, ...(reason ? { reason } : {}) };
        }),
      );
  }

  // A named port of a subflow that nothing inside leaves by has no wire either.
  for (let again = true; again; ) {
    again = false;
    const fed = new Set(
      [...chosen].flatMap(([key, ways]) => {
        const level = nodes.get(splitKey(key).node)?.level;
        return ways.flatMap((w) => (w.kind === 'exit' ? [`${level}|${w.exit}`] : []));
      }),
    );
    for (const key of chosen.keys()) {
      const { node, port } = splitKey(key);
      const n = nodes.get(node);
      const written = [base, ours, theirs].some(
        (f) => f.nodes.get(node)?.body?.boundary?.outputs?.[port],
      );
      if (!n?.body || fed.has(key) || written || isPortLegal(n.own, port)) continue;
      chosen.delete(key);
      again = true;
    }
  }

  const found = new Map<Ulid, FlatEdge>();
  const exits = new Map<Ulid, Map<string, BoundaryExit[]>>();
  for (const [key, ways] of chosen) {
    const from = splitKey(key);
    const level = nodes.get(from.node)?.level;
    if (level === undefined) continue;
    for (const w of ways) {
      if (w.kind === 'exit') {
        const ports = exits.get(level) ?? new Map<string, BoundaryExit[]>();
        exits.set(level, ports);
        ports.set(w.exit, [
          ...(ports.get(w.exit) ?? []),
          { ...from, ...(w.reason ? { reason: w.reason } : {}) },
        ]);
      } else if (w.kind === 'wire') {
        // The wire's ID as a side has it, the wire itself before one that stood for it.
        const twins = [wires.o, wires.t, wires.b].flatMap((s) =>
          (s.ways.get(key) ?? []).flatMap((x) =>
            x.kind === 'wire' && x.to === w.to && x.port === w.port ? [x] : [],
          ),
        );
        const ids = [...twins.filter((x) => x.own), ...twins].map((x) => x.id).filter(Boolean);
        const id = ids.find((x) => !found.has(x)) ?? stableId(`wire|${key}|${w.to}`);
        found.set(id, {
          level,
          edge: { ...w.from.edge, id, from, to: { node: w.to, port: w.port } },
        });
      }
    }
  }
  const edges = new Map<Ulid, FlatEdge>();
  for (const id of [...order('edges'), ...found.keys()]) {
    const e = found.get(id);
    if (e) edges.set(id, e);
  }

  // From here the steps are written: the sides keep theirs.
  for (const [id, n] of nodes) nodes.set(id, { ...n });
  // The boundaries: what the wires leave by, and the step hosts enter at.
  for (const [id, n] of nodes) {
    if (!n.body) continue;
    const [b, o, t] = [wires.b, wires.o, wires.t].map((s) => s.entries.get(id));
    const [vals, gone] = [
      { b: b ?? '', o: o ?? b ?? t ?? '', t: t ?? b ?? o ?? '' },
      {
        b: !b,
        o: !o && wires.o.goneEntries.has(id),
        t: !t && wires.t.goneEntries.has(id),
      },
    ];
    const first = choose(vals, gone, { o: vals.o, t: vals.t }, () => {
      asked.add(id);
      return m.conflict({
        id: `node:${id}:boundary.in`,
        kind: 'value',
        node: id,
        field: 'boundary.in',
        label: `${titleOf(id)}: hosts enter it at ${titleOf(vals.o)} ${sideWords.ours}, at ${titleOf(vals.t)} ${sideWords.theirs}`,
        ours: titleOf(vals.o),
        theirs: titleOf(vals.t),
      });
    });
    const bounds = [ours, theirs, base].map((f) => f.nodes.get(id)?.body?.boundary);
    const lists = bounds.map((x) => x?.outputs);
    const outputs = exitsInOrder(exits.get(id) ?? new Map(), lists);
    // An empty list stays as it was written.
    for (const port of new Set(lists.slice(0, 2).flatMap((l) => Object.keys(l ?? {}))))
      if (!outputs[port] && lists.slice(0, 2).some((l) => l?.[port] && !l[port].length))
        outputs[port] = [];
    const some = Object.keys(outputs).length > 0 || lists.slice(0, 2).every((l) => l !== undefined);
    const { boundary: _was, ...rest } = n.body;
    n.body = {
      ...rest,
      ...(first || some || bounds[0] || bounds[1]
        ? { boundary: { ...(first ? { in: first } : {}), ...(some ? { outputs } : {}) } }
        : {}),
    };
  }
  // A port that is used is shown, where a version showed it or the subflow got it here.
  const show = (id: Ulid, port: string) => {
    const n = nodes.get(id);
    if (!n || n.own.ports?.includes(port) || !optionalPortNames(n.own.type).includes(port)) return;
    if (
      base.nodes.has(id) &&
      ![ours, theirs].some((f) => f.nodes.get(id)?.own.ports?.includes(port))
    )
      return;
    n.own = { ...n.own, ports: [...(n.own.ports ?? []), port] };
  };
  for (const key of chosen.keys()) show(splitKey(key).node, splitKey(key).port);
  for (const [sub, ports] of exits) for (const port of ports.keys()) show(sub, port);

  // What read through a subflow that is gone reads what it stood for.
  const keysNow = new Set([...nodes.values()].map((n) => n.own.key));
  for (const id of dissolved) {
    const holder = [ours, theirs].find((f) => f.nodes.has(id));
    const sub = holder?.nodes.get(id)?.own;
    if (!holder || !sub || nodes.has(id) || keysNow.has(sub.key)) continue;
    const given = base.nodes.has(id) ? inheritedSettings(ours.doc, [sub as FlowNode]) : {};
    for (const [at, n] of nodes) {
      const inside = levelsUp(holder.nodes, at).includes(id);
      const own = { ...n.own };
      for (const side of ['inputs', 'outputs'] as const) {
        if (!own[side]) continue;
        own[side] = Object.fromEntries(
          Object.entries(own[side]).map(([name, field]) => {
            const [head, out = '', ...more] = (field?.from ?? '').split('.');
            const up = head === sub.key && sub[inside ? 'inputs' : 'outputs']?.[out]?.from;
            return [name, up ? { ...field, from: [up, ...more].join('.') } : field];
          }),
        );
      }
      // The steps the other side put into it take what it gave its steps.
      if (inside && !base.nodes.has(at) && holder.nodes.get(at)?.level === id) {
        if (sub.disabled && base.nodes.has(id)) own.disabled = true;
        if (Object.keys(given).length && (own.type === 'task' || own.type === 'subflow'))
          own.settings = { ...given, ...own.settings } as NodeSettings;
      }
      n.own = own;
    }
  }

  // Notes, Sections and Text.
  const annotations = new Map<Ulid, FlatAnnotation>();
  const keysOn = (level: string) =>
    [...annotations.values()].flatMap((a) => (a.level === level ? [a.annotation.key] : []));
  const PLACE = ['x', 'y', 'width', 'height'];
  for (const id of order('annotations')) {
    const b = base.annotations.get(id);
    const o = ours.annotations.get(id);
    const t = theirs.annotations.get(id);
    if (!o && !t) continue;
    if (b && (!o || !t)) {
      const kept = (o ?? t) as FlatAnnotation;
      const goesWith = removed.get(kept.level);
      if (goesWith) annotations.set(id, kept);
      if (goesWith !== undefined || same(kept, b)) continue;
      const side = m.conflict({
        id: `note:${id}`,
        kind: 'removed',
        annotation: id,
        label: `The note "${kept.annotation.text.split('\n')[0]}": removed ${sideWords[o ? 'theirs' : 'ours']}, changed ${sideWords[o ? 'ours' : 'theirs']}`,
        ours: o ? 'changed' : 'removed',
        theirs: o ? 'removed' : 'changed',
      });
      if ((side === 'ours') === !!o) annotations.set(id, kept);
      continue;
    }
    if (!o || !t) {
      annotations.set(id, (o ?? t) as FlatAnnotation);
      continue;
    }
    const strip = (a?: Annotation) =>
      a && Object.fromEntries(Object.entries(a).filter(([k]) => !PLACE.includes(k)));
    const label = `The note "${o.annotation.text.split('\n')[0]}"`;
    const fields = m.fields(
      strip(b?.annotation),
      strip(o.annotation) as Record<string, unknown>,
      strip(t.annotation) as Record<string, unknown>,
      { id: `note:${id}`, label, owner: { annotation: id } },
      1,
    );
    const place: Record<string, unknown> = {};
    for (const k of PLACE) {
      const v = quiet(
        (b?.annotation as unknown as Record<string, unknown> | undefined)?.[k],
        (o.annotation as unknown as Record<string, unknown>)[k],
        (t.annotation as unknown as Record<string, unknown>)[k],
      );
      if (v !== undefined) place[k] = v;
    }
    const level = quiet(b?.level, o.level, t.level) ?? o.level;
    annotations.set(id, { level, annotation: { ...fields, ...place } as unknown as Annotation });
  }
  const keys = new Map<string, Set<string>>();
  for (const [id, a] of annotations) {
    // It goes with the step it is on, and out of a subflow that is no more.
    let on = a.annotation.on;
    while (on && !nodes.has(on) && dissolved.has(on))
      on = (ours.nodes.get(on) ?? theirs.nodes.get(on))?.body?.boundary?.in;
    let level = on ? nodes.get(on)?.level : a.level;
    while (!on && level && !nodes.has(level) && dissolved.has(level)) level = levelOf(level);
    if (!level || (a.annotation.on && !on) || (level !== ROOT && !nodes.get(level)?.body)) {
      annotations.delete(id);
      continue;
    }
    // Each side can have given another note this key on this level.
    const taken = keys.get(level) ?? new Set<string>();
    keys.set(level, taken);
    let { key } = a.annotation;
    if (key && taken.has(key))
      key = nextAnnotationKey([...taken, ...keysOn(level)], kindOf(a.annotation));
    if (key) taken.add(key);
    annotations.set(id, {
      level,
      annotation: { ...a.annotation, ...(key ? { key } : {}), ...(on ? { on } : {}) },
    });
  }

  // The flow itself: its fields; its version moves on when both sides moved it.
  const { version: vb, ...hb } = base.doc.flow;
  const { version: vo, ...ho } = ours.doc.flow;
  const { version: vt, ...ht } = theirs.doc.flow;
  const header = m.fields(
    hb as Record<string, unknown>,
    ho as Record<string, unknown>,
    ht as Record<string, unknown>,
    { id: 'flow', label: 'The flow', owner: {} },
    2,
  ) as Omit<FlowHeader, 'version'>;
  const version = vo === vt ? vo : vo === vb ? vt : vt === vb ? vo : Math.max(vo, vt) + 1;

  // Decisions: a set; what a side added is in, what a side took out is out.
  const ident = (d: Decision) => JSON.stringify(canonical(d));
  const baseDecisions = new Set((base.doc.decisions ?? []).map(ident));
  const theirsDecisions = new Set((theirs.doc.decisions ?? []).map(ident));
  const decisions = [
    ...(ours.doc.decisions ?? []).filter(
      (d) => !baseDecisions.has(ident(d)) || theirsDecisions.has(ident(d)),
    ),
    ...(theirs.doc.decisions ?? []).filter(
      (d) =>
        !baseDecisions.has(ident(d)) &&
        !(ours.doc.decisions ?? []).some((x) => ident(x) === ident(d)),
    ),
  ];

  // Put it back together, level by level, in ours's order with theirs's new parts after.
  const placed: Record<string, Position> = {};
  const level = (id: string) => {
    const levelNodes: FlowNode[] = [];
    const layout: Record<string, Position> = {};
    for (const [nid, n] of nodes) {
      if (n.level !== id) continue;
      const node = { ...n.own } as FlowNode;
      if (n.body) {
        const inner = level(nid);
        const keys = new Set(n.body.keys);
        const body: SubflowBody = { nodes: inner.nodes };
        if (inner.edges.length || keys.has('edges')) body.edges = inner.edges;
        if (inner.annotations.length || keys.has('annotations'))
          body.annotations = inner.annotations;
        if (Object.keys(inner.layout).length || keys.has('layout')) body.layout = inner.layout;
        if (n.body.boundary) body.boundary = n.body.boundary;
        node.subflow = body;
      }
      levelNodes.push(node);
      if (n.position) (n.inner && id !== ROOT ? layout : placed)[nid] = n.position;
    }
    return {
      nodes: levelNodes,
      edges: [...edges.values()].filter((e) => e.level === id).map((e) => e.edge),
      annotations: [...annotations.values()].filter((a) => a.level === id).map((a) => a.annotation),
      layout,
    };
  };
  const top = level(ROOT);
  // An empty section stays only when the merge keeps it: as a three-way change of the key itself
  // (the side that added or removed it wins). AFS-203: Ansible Flow Server's Undo of a first move
  // merged the edit's result, the draft and the text before it, and kept `layout: {}`, which the
  // next move could not write several positions into.
  const has = (flat: { rootKeys: string[] }, key: string) => flat.rootKeys.includes(key);
  const kept = (key: string) =>
    has(ours, key) === has(base, key) ? has(theirs, key) : has(ours, key);
  const sections = new Set(['annotations', 'layout', 'decisions'].filter(kept));
  const doc: FlowDocument = {
    schema_version: o.schema_version,
    flow: { ...header, version } as FlowHeader,
    nodes: top.nodes,
    edges: top.edges,
    ...(top.annotations.length || sections.has('annotations')
      ? { annotations: top.annotations }
      : {}),
    ...(Object.keys(placed).length || sections.has('layout') ? { layout: placed } : {}),
    ...(decisions.length || sections.has('decisions') ? { decisions } : {}),
  };
  const retest = testedAsMerged(doc, [settled.ours, settled.theirs]);
  const result = flatten(doc);
  const unplaced = lostWires({ base, ours: read[1], theirs: read[2] }, result, asked, healed).map(
    ({ from, to, side }) =>
      `the wire from ${titleOf(from.node)} (${from.port}) to ${titleOf(to)}${side === 'both' ? '' : `, made ${sideWords[side]},`} has no place in the merged flow`,
  );
  if (!unplaced.length && mainLineCut(ours, theirs, result))
    unplaced.push('the main line no longer reaches an end step in the merged flow');
  // The step a note is on, by its title.
  const onStep = (id: unknown) => (typeof id === 'string' ? titleOf(id) : id);
  const conflicts = m.conflicts.map((c) =>
    c.annotation && c.field === 'on'
      ? { ...c, base: onStep(c.base), ours: onStep(c.ours), theirs: onStep(c.theirs) }
      : c,
  );
  return { doc, conflicts, unplaced, ...(retest.length ? { retest } : {}) };
}
