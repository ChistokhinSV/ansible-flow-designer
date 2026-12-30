// Approval segments for AWX workflows (AFD-11, ADR-0016) and runners that wait for a person
// between segments (runSegments, AFD-272). AWX approvals decide for a whole job,
// so a flow with top-level approvals runs in AWX as playbook segments with approval nodes between
// them. The first segment holds everything reachable from start without passing an approval; an
// approval that ends a segment (its gate) continues in `<key>-approved` (what its approved port
// reaches) and `<key>-rejected` (rejected and timeout, which AWX cannot tell apart). A node that
// is reachable on both sides of an approval is in both segments: every producer and consumer of a
// routing group sits in one segment, so only the hosts waiting at the gate and the hosts bound for
// the outcome cross segments. `finish` runs the outcome when no host reached a gate.
// A parallel (or a step's `always` port) before the gate sends a host two ways at once: while it
// waits, its other branch can bring it to a step that the approval leads to as well (a join). That
// step holds the hosts that wait: it runs for them after the decision, with the routing groups of
// the other branch carried over, and before it only for the hosts that do not wait.
import { enclosing } from './dataRefs';
import { FlowPaths } from './joins';
import { type FlowModel, ROOT } from './model';
import type { Edge, FlowNode, Ulid } from './types';

export interface Segment {
  /** File and AWX name part: `start`, `<approval>-approved`, `<approval>-rejected`, `finish`. */
  name: string;
  /** Top-level nodes whose plays this segment runs (its gate included). */
  nodes: Set<Ulid>;
  /** How it starts: from start (undefined), or from an approval's outcome. */
  entry?: { approval: Ulid; outcome: 'approved' | 'rejected' };
  /** The approval that ends it; its hosts wait there for AWX. */
  gate?: Ulid;
  parent?: string;
  /** Steps on both sides of the gate that a waiting host can reach by another branch. */
  held?: Set<Ulid>;
  /**
   * What the gate leads to, where a host can wait and be on another branch: the gate then comes
   * after everything else, so a host the other branch lost is not asked for.
   */
  after?: Set<Ulid>;
  /** The segment that only runs the outcome, after an empty gate. */
  finish?: boolean;
}

export interface SegmentProblem {
  node?: Ulid;
  message: string;
}

export interface SegmentPlan {
  segments: Segment[];
  problems: SegmentProblem[];
}

/** More segments than this is not a workflow anyone reviews. */
export const MAX_SEGMENTS = 32;

/** A step whose work is done once for all the hosts that arrive: on a target of its own, or `run_once`. */
function worksOnce(model: FlowModel, id: Ulid): 'inventory_target' | 'run_once' | undefined {
  const { node, level } = model.nodes.get(id) ?? {};
  if (!node || !level || (node.type !== 'task' && node.type !== 'subflow')) return undefined;
  if (node.subflow?.nodes?.length) return undefined;
  if ([node, ...enclosing(model, level)].some((n) => n.settings?.inventory_target?.trim()))
    return 'inventory_target';
  const once = (node.impl?.keywords as Record<string, unknown> | undefined)?.run_once;
  return once === undefined || once === false ? undefined : 'run_once';
}

/**
 * AFD-560: steps that work once for all their hosts, and are on both sides of an approval: the run
 * is two runs there, and each does the work for the hosts that come to it. Holding everybody back
 * until the decision would stop hosts the approval is not about, so it is said instead.
 */
export function oncePerPart(
  model: FlowModel,
  plan: SegmentPlan | undefined,
): { node: FlowNode; gate: FlowNode; by: 'inventory_target' | 'run_once' }[] {
  if (!plan || plan.problems.length) return [];
  const byName = new Map(plan.segments.map((s) => [s.name, s]));
  const at = (id: Ulid): Ulid => {
    const level = model.nodes.get(id)?.level;
    return !level || level === ROOT ? id : at(level);
  };
  const out = new Map<Ulid, ReturnType<typeof oncePerPart>[number]>();
  for (const [id, { node }] of model.nodes) {
    const by = worksOnce(model, id);
    if (!by) continue;
    const top = at(id);
    for (const seg of plan.segments)
      for (
        let up = byName.get(seg.parent ?? '');
        up && seg.nodes.has(top) && !out.has(id);
        up = byName.get(up.parent ?? '')
      ) {
        const gate = up.gate && model.nodes.get(up.gate)?.node;
        if (gate && up.nodes.has(top)) out.set(id, { node, gate, by });
      }
  }
  return [...out.values()];
}

/** Undefined when the flow has no approvals; problems when AWX cannot run it as a workflow. */
export function planSegments(model: FlowModel): SegmentPlan | undefined {
  const root = model.levels.get(ROOT);
  if (!root) return undefined;
  const nodes = root.nodes.filter((n): n is FlowNode => !!n && typeof n === 'object');
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const problems: SegmentProblem[] = [];
  for (const { node, level } of model.nodes.values())
    if (node.type === 'approval' && level !== ROOT)
      problems.push({
        node: node.id,
        message: `"${node.title}" is inside a subflow: runs that wait for a person (AWX workflows, Ansible Flow Server) split at top-level approvals only`,
      });
  const gates = nodes.filter((n) => n.type === 'approval');
  if (gates.length === 0 && problems.length === 0) return undefined;
  if (gates.length === 0) return { segments: [], problems };

  const out = new Map<Ulid, Edge[]>();
  for (const e of root.edges)
    if (e?.from?.node && byId.has(e.to?.node))
      out.set(e.from.node, [...(out.get(e.from.node) ?? []), e]);
  /** Nodes reached from these ports, stopping at approvals (which are included). */
  const reach = (ports: { node: Ulid; port: string }[]): Set<Ulid> => {
    const set = new Set<Ulid>();
    const stack = ports.flatMap((p) =>
      (out.get(p.node) ?? []).filter((e) => e.from.port === p.port).map((e) => e.to.node),
    );
    while (stack.length > 0) {
      const id = stack.pop() as Ulid;
      if (set.has(id)) continue;
      set.add(id);
      if (byId.get(id)?.type === 'approval') continue;
      for (const e of out.get(id) ?? []) stack.push(e.to.node);
    }
    return set;
  };

  const paths = new FlowPaths(model);
  const top = (id: Ulid): Ulid => {
    const level = model.nodes.get(id)?.level;
    return !level || level === ROOT ? id : top(level);
  };
  /** Everything a gate leads to, past other approvals too. */
  const behind = (gate: Ulid): Set<Ulid> => {
    const set = new Set<Ulid>();
    const stack = [gate];
    for (let id = stack.pop(); id; id = stack.pop())
      for (const e of out.get(id) ?? [])
        if (!set.has(e.to.node)) {
          set.add(e.to.node);
          stack.push(e.to.node);
        }
    return set;
  };

  const segments: Segment[] = [];
  const visit = (name: string, members: Set<Ulid>, entry?: Segment['entry'], parent?: string) => {
    if (segments.length >= MAX_SEGMENTS) return;
    // In document order, so plans and messages are stable.
    const waiting = nodes
      .filter((n) => n.type === 'approval' && members.has(n.id))
      .map((n) => n.id);
    if (waiting.length > 1)
      problems.push({
        node: waiting[0],
        message: `${waiting.map((id) => `"${byId.get(id)?.title}"`).join(' and ')} can wait for approval at the same time: a run that waits for a person (AWX workflow, Ansible Flow Server) waits at one approval at a time`,
      });
    const seg: Segment = { name, nodes: members, entry, parent, gate: waiting[0] };
    segments.push(seg);
    const gate = waiting.length === 1 ? byId.get(waiting[0] as Ulid) : undefined;
    if (!gate) return;
    const beside = paths.beside(gate.id);
    if (beside) {
      const after = behind(gate.id);
      seg.after = after;
      seg.held = new Set([...beside].map(top).filter((id) => members.has(id) && after.has(id)));
    }
    const go = (ports: string[]) =>
      new Set([
        ...reach(ports.map((port) => ({ node: gate.id, port }))),
        // They run whatever the decision is: the other branch leads to them by itself.
        ...(seg.held ?? []),
      ]);
    const base = name === 'start' ? '' : `${name}_`;
    visit(
      `${base}${gate.key}-approved`,
      go(['approved']),
      {
        approval: gate.id,
        outcome: 'approved',
      },
      name,
    );
    visit(
      `${base}${gate.key}-rejected`,
      go(['rejected', 'timeout']),
      { approval: gate.id, outcome: 'rejected' },
      name,
    );
  };
  const start = nodes.find((n) => n.type === 'start');
  visit('start', start ? reach([{ node: start.id, port: 'ok_hosts' }]) : new Set());
  if (segments.length >= MAX_SEGMENTS)
    problems.push({
      message: `The approvals split the flow into more than ${MAX_SEGMENTS} segments`,
    });
  segments.push({ name: 'finish', nodes: new Set(), finish: true });
  return { segments, problems };
}
