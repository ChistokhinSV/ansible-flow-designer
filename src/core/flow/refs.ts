// Reusable subflows (AFD-60): a subflow can be a copy of a subflow in another flow, pinned to that
// flow's version: `ref: {from: <path>#<key path>, version, design}`. The copy lives in this file,
// so the code, the runs and the reviews need nothing else; the host compares it with its source
// (newer version: Update), and `design` tells a copy edited here from the one that was copied.
import { modelOf } from './model';
import { canonical, withoutAnnotations } from './semantic';
import type { Edge, FlowDocument, FlowNode, SubflowBody, SubflowRef, Ulid } from './types';

/** AFD-295: the scheme of a subflow from an Ansible Flow Server library. */
export const LIBRARY_SCHEME = 'afs://';

/** `afs://<workspace>/<project>/<file>#<key path>`: a subflow of a server library. */
export const isLibraryRef = (from: string | undefined): boolean =>
  typeof from === 'string' && from.startsWith(LIBRARY_SCHEME);

/** The parts of a library source, or undefined when it is not one. */
export function parseLibraryRef(
  from: string,
): { workspace: string; project: string; file: string; key: string } | undefined {
  if (!isLibraryRef(from)) return undefined;
  const ref = parseRefFrom(from.slice(LIBRARY_SCHEME.length));
  if (!ref) return undefined;
  const [workspace, project, ...file] = ref.path.split('/');
  if (!workspace || !project || !file.length) return undefined;
  return { workspace, project, file: file.join('/'), key: ref.key };
}

/** `../shared/backup.flow.yaml#backup` → the file (relative to this flow's folder) and key path. */
export function parseRefFrom(from: string): { path: string; key: string } | undefined {
  const at = from.lastIndexOf('#');
  if (at <= 0 || at === from.length - 1) return undefined;
  return { path: from.slice(0, at), key: from.slice(at + 1) };
}

/** FNV-1a of what a copy is: its inner level and its contract. */
export function refDesign(node: Pick<FlowNode, 'subflow' | 'inputs' | 'outputs'>): string {
  const text = JSON.stringify(
    canonical({
      subflow: withoutAnnotations(node.subflow ?? {}),
      inputs: node.inputs ?? {},
      outputs: node.outputs ?? {},
    }),
  );
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

type Shared = Parameters<typeof refDesign>[0];

/** A subflow without what the place that uses it gives it: where each input comes from. */
function withoutSources<T extends Shared>(node: T): T {
  if (!Object.values(node.inputs ?? {}).some((f) => f?.from !== undefined)) return node;
  const inputs = Object.fromEntries(
    Object.entries(node.inputs ?? {}).map(([name, field]) => {
      const { from: _from, ...rest } = field;
      return [name, rest];
    }),
  );
  return { ...node, inputs };
}

/** Steps as a copy is made: a run here that passed them changed their status, not the copy. */
function untested<T extends Shared>(node: T): T {
  const steps = (body: SubflowBody): SubflowBody => ({
    ...body,
    ...(body.nodes
      ? {
          nodes: body.nodes.filter(Boolean).map(({ tested: _t, ...n }) => ({
            ...n,
            ...(n.status === 'tested' ? { status: 'implemented' as const } : {}),
            ...(n.subflow ? { subflow: steps(n.subflow) } : {}),
          })),
        }
      : {}),
  });
  return node.subflow ? { ...node, subflow: steps(node.subflow) } : node;
}

/** The fingerprint a shared copy is stamped with: its steps and contract, not its inputs' sources. */
export const sharedDesign = (node: Shared): string => refDesign(withoutSources(node));

/** Whether a copy still is what `design` was taken from (older designers hashed the sources too). */
export function isAsShared(node: Shared, design: string): boolean {
  return [node, untested(node)].some((n) => refDesign(n) === design || sharedDesign(n) === design);
}

/** Every subflow of a flow by key path (`a`, `a/b`), the pick list of shared subflows. */
export function subflowsOf(doc: FlowDocument): { path: string; node: FlowNode }[] {
  const out: { path: string; node: FlowNode }[] = [];
  const walk = (nodes: FlowNode[] | undefined, prefix: string) => {
    for (const n of nodes ?? []) {
      if (n?.type !== 'subflow' || !n.subflow?.nodes?.length) continue;
      const path = prefix ? `${prefix}/${n.key}` : n.key;
      out.push({ path, node: n });
      walk(n.subflow.nodes, path);
    }
  };
  walk(doc.nodes, '');
  return out;
}

/** The subflow a level belongs to that is a copy (itself or around it), for read-only levels. */
export function sharedAround(doc: FlowDocument, level: string): FlowNode | undefined {
  const model = modelOf(doc);
  for (let at = level; at !== 'root'; ) {
    const entry = model.nodes.get(at);
    if (!entry) return undefined;
    if (entry.node.ref) return entry.node;
    at = entry.level;
  }
  return undefined;
}

/**
 * A fresh copy of a subflow's inner level and contract: every inner node, wire and annotation gets
 * a new ID, wires, the boundary and inner layouts follow, tested evidence and decisions stay behind
 * (the copy has not run here). `mint` is given the source's ID of the thing it names.
 */
export function copySubflow(
  source: FlowNode,
  mint: (old?: string) => Ulid,
): Pick<FlowNode, 'subflow' | 'inputs' | 'outputs' | 'intent' | 'settings' | 'ports' | 'purpose'> {
  const ids = new Map<string, Ulid>();
  const idOf = (old: string) => {
    let id = ids.get(old);
    if (!id) {
      id = mint(old);
      ids.set(old, id);
    }
    return id;
  };
  const body = (b: SubflowBody | undefined): SubflowBody | undefined => {
    if (!b) return undefined;
    const nodes = (b.nodes ?? []).filter(Boolean).map(node);
    const edges = (b.edges ?? []).filter(Boolean).map(
      (e): Edge => ({
        id: mint(e.id),
        from: { node: idOf(e.from.node), port: e.from.port },
        to: { node: idOf(e.to.node), port: e.to.port },
      }),
    );
    const out: SubflowBody = { nodes };
    if (edges.length) out.edges = edges;
    // AFD-64: the level's annotations come along, tied ones to the copies of their nodes.
    const annotations = (b.annotations ?? []).filter(Boolean).map((a) => ({
      ...structuredClone(a),
      id: mint(a.id),
      ...(a.on ? { on: idOf(a.on) } : {}),
    }));
    if (annotations.length) out.annotations = annotations;
    if (b.layout)
      out.layout = Object.fromEntries(Object.entries(b.layout).map(([k, p]) => [idOf(k), p]));
    if (b.boundary)
      out.boundary = {
        ...(b.boundary.in ? { in: idOf(b.boundary.in) } : {}),
        ...(b.boundary.outputs
          ? {
              outputs: Object.fromEntries(
                Object.entries(b.boundary.outputs).map(([port, exits]) => [
                  port,
                  (exits ?? []).map((x) => ({ ...x, node: idOf(x.node) })),
                ]),
              ),
            }
          : {}),
      };
    return out;
  };
  const node = (n: FlowNode): FlowNode => {
    const { id, tested: _t, status, subflow, ...rest } = structuredClone(n);
    const copy: FlowNode = { id: idOf(id), ...rest };
    // Tested here needs a run here.
    if (status) copy.status = status === 'tested' ? 'implemented' : status;
    if (subflow) copy.subflow = body(subflow);
    return copy;
  };
  const out: ReturnType<typeof copySubflow> = { subflow: body(source.subflow) };
  for (const k of ['inputs', 'outputs', 'intent', 'settings', 'ports', 'purpose'] as const)
    if (source[k] !== undefined) (out as Record<string, unknown>)[k] = structuredClone(source[k]);
  return out;
}

/** The reference as the copy records it. */
export function refFor(
  from: string,
  version: number,
  copy: Parameters<typeof refDesign>[0],
  commit?: string,
): SubflowRef {
  return { from, version, design: sharedDesign(copy), ...(commit ? { commit } : {}) };
}
