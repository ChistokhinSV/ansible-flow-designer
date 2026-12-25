// AFD-489: when AWX runs the nodes of a workflow, for its convergence "all". AWX runs such a node only
// when EVERY parent ran and took an edge to it; a parent that was not run keeps it from running for
// good. A flow's "all" join is about branches: a host goes on when every branch it took delivered
// it. The two agree where the parents run side by side, and differ where one parent excludes
// another. The import must never make a step run that AWX would not, so it asks here.
import { Arrivals, Conditions, FlowPaths } from '../flow/joins';
import { buildModel } from '../flow/model';
import type { Edge, FlowDocument, FlowNode } from '../flow/types';
import type { WorkflowNodeSource } from './workflow';

export type Result = 'ok' | 'fail';

export const edgeKey = (parent: string, result: Result, child: string) =>
  JSON.stringify([parent, result, child]);

/** When AWX runs each node, by identifier; undefined for a workflow that loops. */
function awxRuns(
  nodes: WorkflowNodeSource[],
  c: Conditions,
  ok: (n: WorkflowNodeSource) => number,
): Map<string, number> | undefined {
  const parents = new Map<string, WorkflowNodeSource[]>();
  for (const n of nodes)
    for (const child of new Set([...n.success, ...n.failure, ...n.always]))
      parents.set(child, [...(parents.get(child) ?? []), n]);
  const runs = new Map<string, number>();
  const open = new Set<string>();
  const run = (n: WorkflowNodeSource): number | undefined => {
    const known = runs.get(n.identifier);
    if (known !== undefined) return known;
    if (open.has(n.identifier)) return undefined;
    open.add(n.identifier);
    const from = parents.get(n.identifier) ?? [];
    let when: number = from.length === 0 || n.converge ? Conditions.always : Conditions.never;
    for (const p of from) {
      const ran = run(p);
      if (ran === undefined) return undefined;
      const edge = takes(p, n.identifier, 'ok') ? ok(p) : Conditions.never;
      const bad = takes(p, n.identifier, 'fail') ? c.not(ok(p)) : Conditions.never;
      const came = c.and(ran, c.or(edge, bad));
      when = n.converge ? c.and(when, came) : c.or(when, came);
    }
    open.delete(n.identifier);
    runs.set(n.identifier, when);
    return when;
  };
  for (const n of nodes) if (run(n) === undefined) return undefined;
  return runs;
}

const takes = (p: WorkflowNodeSource, child: string, result: Result) =>
  p.always.includes(child) || (result === 'ok' ? p.success : p.failure).includes(child);

/**
 * The edges into convergence "all" nodes that never run them in AWX (by `edgeKey`), because
 * another parent cannot have run then; and the nodes AWX never runs.
 */
export function idleEdges(nodes: WorkflowNodeSource[]): { edges: Set<string>; never: Set<string> } {
  const edges = new Set<string>();
  const never = new Set<string>();
  const out = { edges, never };
  if (!nodes.some((n) => n.converge)) return out;
  const known = new Set(nodes.map((n) => n.identifier));
  try {
    const c = new Conditions();
    const ok = new Map(nodes.map((n) => [n.identifier, c.question()]));
    const okOf = (n: WorkflowNodeSource) => ok.get(n.identifier) as number;
    const runs = awxRuns(nodes, c, okOf);
    if (!runs) return out;
    for (const n of nodes) if (runs.get(n.identifier) === Conditions.never) never.add(n.identifier);
    for (const p of nodes)
      for (const child of new Set([...p.success, ...p.failure, ...p.always])) {
        if (!known.has(child) || !nodes.find((n) => n.identifier === child)?.converge) continue;
        for (const result of ['ok', 'fail'] as const) {
          if (!takes(p, child, result)) continue;
          const came = result === 'ok' ? okOf(p) : c.not(okOf(p));
          if (c.and(runs.get(child) as number, came) === Conditions.never)
            edges.add(edgeKey(p.identifier, result, child));
        }
      }
  } catch {
    // Too large to follow: every edge stays, and runsMore says it could not be checked.
    return { edges: new Set(), never: new Set() };
  }
  return out;
}

/**
 * The first convergence "all" node the flow would run where AWX would not; `undefined` when there
 * is none, `'unknown'` when it cannot be told.
 */
export function runsMore(
  nodes: WorkflowNodeSource[],
  steps: ReadonlyMap<string, FlowNode>,
  level: { nodes: FlowNode[]; edges: Edge[] },
  entry: string | undefined,
): string | 'unknown' | undefined {
  if (!nodes.some((n) => n.converge)) return undefined;
  // A nested workflow is one node here, as it is for AWX: it went well or it failed.
  const flat = level.nodes.map((n) => {
    const { subflow, ...rest } = n;
    return subflow ? { ...rest, type: 'task' as const } : n;
  });
  const start = { id: 'start-of-level', key: 'start', type: 'start', title: 'Start' } as FlowNode;
  const doc = {
    schema_version: 1,
    flow: { id: 'x', key: 'x', version: 1 },
    nodes: entry ? [start, ...flat] : flat,
    edges: entry
      ? [
          ...level.edges,
          {
            id: 'entry-of-level',
            from: { node: start.id, port: 'ok_hosts' },
            to: { node: entry, port: 'in' },
          },
        ]
      : level.edges,
  } as unknown as FlowDocument;
  const flow = Arrivals.of(new FlowPaths(buildModel(doc)));
  if (!flow) return 'unknown';
  const c = flow.conditions;
  try {
    const runs = awxRuns(nodes, c, (n) => {
      const f = steps.get(n.identifier) as FlowNode;
      return flow.takes(f.id, f.type === 'approval' ? 'approved' : 'ok_hosts');
    });
    if (!runs) return 'unknown';
    const more = nodes.filter((n) => {
      const here = flow.at((steps.get(n.identifier) as FlowNode).id);
      return c.and(here, c.not(runs.get(n.identifier) as number)) !== Conditions.never;
    });
    // Its children run more only because it does: the one whose parents all agree is the cause.
    const wrong = new Set(more.map((n) => n.identifier));
    const cause = more.find(
      (n) =>
        n.converge &&
        !nodes.some(
          (p) =>
            wrong.has(p.identifier) &&
            [...p.success, ...p.failure, ...p.always].includes(n.identifier),
        ),
    );
    return cause?.identifier ?? (more.length ? 'unknown' : undefined);
  } catch {
    return 'unknown';
  }
}
