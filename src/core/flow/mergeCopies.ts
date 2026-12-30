// AFD-561: copies of shared subflows in a three-way merge. What a copy does comes from its source as
// one thing, so it is merged as one: its steps field by field would mix two versions, or keep both
// sides' steps when each side's Update gave them IDs of its own. Before the merge proper:
// - both sides have the same version: one side's IDs are given to the other, and the merge sees one
//   copy (an own edit inside it is merged as any other);
// - each side has another version (or one unlinked it, or edited inside): one conflict, and the side
//   chosen is the copy in all three texts. What the place gives the copy (title, wires, settings,
//   where inputs come from) is still merged by its fields.
import type { MergeConflict, MergeSide } from './merge';
import { sideWords } from './mergeWords';
import { namedExits } from './ports';
import { isAsShared } from './refs';
import { canonical, withoutAnnotations } from './semantic';
import type { Contract, Edge, FlowDocument, FlowNode, SubflowBody, Ulid } from './types';

const text = (v: unknown) => JSON.stringify(canonical(v ?? null));
const same = (a: unknown, b: unknown) => text(a) === text(b);

type Body = Pick<SubflowBody, 'nodes' | 'edges' | 'annotations'>;
interface Placed {
  node: FlowNode;
  level: Ulid | undefined;
  body: Body;
}

function placedNodes(doc: FlowDocument): Map<Ulid, Placed> {
  const out = new Map<Ulid, Placed>();
  const walk = (body: Body, level?: Ulid) => {
    for (const node of body.nodes ?? []) {
      if (!node?.id) continue;
      out.set(node.id, { node, level, body });
      if (node.subflow) walk(node.subflow, node.id);
    }
  };
  walk(doc);
  return out;
}

/** The steps and contract of a copy, without what the place that uses it gives it. */
const contentOf = (n: FlowNode) => ({
  subflow: withoutAnnotations(n.subflow),
  outputs: n.outputs ?? {},
  inputs: Object.fromEntries(
    Object.entries(n.inputs ?? {}).map(([name, { from: _f, default: _d, ...rest }]) => [
      name,
      rest,
    ]),
  ),
});

/** From the IDs inside `from` to those of the same steps (by key path), wires and notes in `to`. */
export function sameParts(
  from: Partial<SubflowBody>,
  to: Partial<SubflowBody>,
  ids = new Map<string, string>(),
) {
  for (const n of from.nodes ?? []) {
    const twins = (to.nodes ?? []).filter((x) => x.key === n.key);
    const twin = twins[0];
    if (!twin || twins.length > 1) continue;
    ids.set(n.id, twin.id);
    if (n.subflow && twin.subflow) sameParts(n.subflow, twin.subflow, ids);
  }
  const wire = (e: Edge, map: boolean) => {
    const id = (x: string) => (map ? (ids.get(x) ?? x) : x);
    return `${id(e.from.node)}.${e.from.port}>${id(e.to.node)}.${e.to.port}`;
  };
  for (const e of from.edges ?? []) {
    const twin = (to.edges ?? []).find((x) => wire(x, false) === wire(e, true));
    if (twin) ids.set(e.id, twin.id);
  }
  for (const [i, a] of (from.annotations ?? []).entries()) {
    const twin = to.annotations?.[i];
    if (twin && twin.text === a.text) ids.set(a.id, twin.id);
  }
  return ids;
}

/** `value` with IDs renamed wherever they stand, as a value or as a key (a layout). */
function renamed<T>(value: T, ids: ReadonlyMap<string, string>): T {
  const go = (v: unknown): unknown => {
    if (typeof v === 'string') return ids.get(v) ?? v;
    if (Array.isArray(v)) return v.map(go);
    if (v === null || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [ids.get(k) ?? k, go(x)]));
  };
  return go(value) as T;
}

/** The other side's copy content put into `node`; what this flow gives the copy stays. */
function takeCopy(node: FlowNode, from: FlowNode): void {
  const set = <K extends keyof FlowNode>(key: K, value: FlowNode[K]) => {
    if (value === undefined) delete node[key];
    else node[key] = structuredClone(value);
  };
  const inputs: Contract = {};
  for (const [name, field] of Object.entries(from.inputs ?? {})) {
    const here = node.inputs?.[name];
    const { from: source, ...rest } = structuredClone(field);
    const kept = here ? here.from : source;
    inputs[name] = { ...rest, ...(kept !== undefined ? { from: kept } : {}) };
  }
  set('ref', from.ref);
  set('subflow', from.subflow);
  set('outputs', from.outputs);
  set('inputs', from.inputs && inputs);
}

const versionWords = (n: FlowNode, other: FlowNode) => {
  if (!n.ref) return 'unlinked';
  const commit = n.ref.version === other.ref?.version && n.ref.commit?.slice(0, 7);
  return `version ${n.ref.version}${commit ? ` (commit ${commit})` : ''}${isAsShared(n, n.ref.design) ? '' : ' with changes of its own'}`;
};

/**
 * The three flows with each copy of a shared subflow brought to one side where both changed it.
 * `decide` lists a conflict and says which side was chosen.
 */
export function settleCopies(
  flows: { base: FlowDocument; ours: FlowDocument; theirs: FlowDocument },
  decide: (c: MergeConflict) => MergeSide,
): typeof flows {
  const has = (d: FlowDocument) => [...placedNodes(d).values()].some((p) => p.node.ref);
  if (!has(flows.ours) && !has(flows.theirs)) return flows;
  let { base, ours, theirs } = structuredClone(flows);
  const settled = new Set<Ulid>();
  for (const id of placedNodes(ours).keys()) {
    const at = [base, ours, theirs].map((d) => placedNodes(d));
    const [b, o, t] = at.map((m) => m.get(id)) as [Placed?, Placed?, Placed?];
    if (!b || !o || !t || !(o.node.ref || t.node.ref)) continue;
    // Inside a copy that is settled as a whole.
    let around = o.level;
    while (around && !settled.has(around)) around = at[1]?.get(around)?.level;
    if (around) continue;

    const pin = ({ node: { ref } }: Placed) =>
      ref && { from: ref.from, version: ref.version, commit: ref.commit };
    const [was, mine, other] = [b, o, t].map((p) => contentOf(p.node));
    const both = !same(was, mine) && !same(was, other);
    if (same(pin(o), pin(t))) {
      if (same(pin(b), pin(o)) || !o.node.subflow || !t.node.subflow) continue;
      const ids = sameParts(o.node.subflow, t.node.subflow);
      const design = t.node.ref?.design;
      ours = renamed(ours, ids);
      const now = placedNodes(ours).get(id)?.node as FlowNode;
      // One source, now one set of IDs: one fingerprint. The untouched copy is what an edit inside
      // the other is a change of.
      if (now.ref && design) now.ref.design = design;
      const plain = [t.node, now].find((n) => design && isAsShared(n, design));
      if (plain) takeCopy(b.node, plain);
      settled.add(id);
      continue;
    }
    if (!both && (same(pin(b), pin(o)) || same(pin(b), pin(t)))) continue;

    settled.add(id);
    const [here, there] = [versionWords(o.node, t.node), versionWords(t.node, o.node)];
    const side = decide({
      id: `node:${id}:ref`,
      kind: 'value',
      node: id,
      field: 'ref',
      label: `${o.node.title}: its shared subflow is ${here} ${sideWords.ours}, ${there} ${sideWords.theirs}`,
      base: versionWords(b.node, o.node),
      ours: here,
      theirs: there,
    });
    const [won, lost] = side === 'ours' ? [o, t] : [t, o];
    // Ports and wording follow the chosen side only where all three differ (as Update left them).
    for (const key of ['ports', 'intent'] as const)
      if (!same(o.node[key], t.node[key]) && !same(b.node[key], o.node[key]))
        if (!same(b.node[key], t.node[key]))
          for (const p of [b, lost]) {
            if (won.node[key] === undefined) delete p.node[key];
            else Object.assign(p.node, { [key]: structuredClone(won.node[key]) });
          }
    // A wire leaves by an exit only one version has: it comes and goes with that version.
    const [exits, gone] = [won, lost].map((p) => new Set(namedExits(p.node)));
    const leaves = (e: Edge, ports?: Set<string>, not?: Set<string>) =>
      e?.from?.node === id && !!ports?.has(e.from.port) && !not?.has(e.from.port);
    const wires = (won.body.edges ?? []).filter((e) => leaves(e, exits, gone));
    for (const p of [b, lost])
      if (
        wires.length ||
        p.body.edges?.some((e) => leaves(e, gone, exits) || leaves(e, exits, gone))
      )
        p.body.edges = [
          ...(p.body.edges ?? []).filter((e) => !leaves(e, gone, exits) && !leaves(e, exits, gone)),
          ...structuredClone(wires),
        ];
    for (const p of [b, lost]) takeCopy(p.node, won.node);
  }
  return { base, ours, theirs };
}
