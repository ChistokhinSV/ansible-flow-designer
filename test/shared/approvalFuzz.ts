// Seeded random flows with one approval at a time inside parallels: a run in segments (AWX, Ansible
// Flow Server) must take every host the way the run in one playbook takes it. Blocks are nested as
// people draw them (a parallel and its join, a stage), and free ports go to any later step, so
// branches also meet without a join. Same seed, same flow.

import { buildModel } from '../../src/core/flow/model';
import { portsFor } from '../../src/core/flow/ports';
import { planSegments } from '../../src/core/flow/segments';
import type { FlowDocument, FlowNode } from '../../src/core/flow/types';
import type { Scenario } from '../../src/core/scenario/scenarios';
import { random } from './flowFuzz';

type Edge = NonNullable<FlowDocument['edges']>[number];
type Rng = ReturnType<typeof random>;
type Out = [node: FlowNode, port: string];
export type Decision = 'approved' | 'rejected' | 'timeout';

const OK = new Set(['ok_hosts', 'true', 'approved', 'always', 'unchanged']);

class Draw {
  private n = 0;
  gates = 0;
  constructor(
    readonly rng: Rng,
    private readonly seed: number,
  ) {}

  id() {
    const prefix = `01JA${String(this.seed % 100000).padStart(5, '0')}`;
    return `${prefix}${String(++this.n).padStart(26 - prefix.length, '0')}`;
  }

  node(type: string, kind: string, more: object = {}): FlowNode {
    const key = `${kind}${++this.n}`;
    return { id: this.id(), key, type, title: key, ...more } as FlowNode;
  }

  wire(level: Level, [from, port]: Out, to: FlowNode) {
    level.edges.push({
      id: this.id(),
      from: { node: from.id, port },
      to: { node: to.id, port: 'in' },
    } as Edge);
  }

  /** A run of blocks: what the first is entered by, and the ports the last leaves by. */
  run(level: Level, size: number, deep: number, gates: boolean, into: Out[]): Out[] {
    let open = into;
    for (let i = 0; i < size; i++) open = this.block(level, deep, gates, open);
    return open;
  }

  private add(level: Level, node: FlowNode, into: Out[]): FlowNode {
    level.nodes.push(node);
    for (const o of into) this.wire(level, o, node);
    return node;
  }

  private block(level: Level, deep: number, gates: boolean, into: Out[]): Out[] {
    const { rng } = this;
    const roll = rng.next();
    if (gates && this.gates < 2 && roll < (deep > 0 ? 0.35 : 0.08)) {
      this.gates++;
      const ports = rng.chance(0.4) ? { ports: ['timeout'] } : {};
      return [[this.add(level, this.node('approval', 'a', ports), into), 'approved']];
    }
    if (roll < 0.5 && deep < 3) {
      const fork = this.add(level, this.node('parallel', 'p', { branches: 2 }), into);
      const ends = ['branch_1', 'branch_2'].map((b) =>
        this.run(level, rng.int(1, 2), deep + 1, gates, [[fork, b]]),
      );
      // Now and then the branches meet at the next step without a join, or only one goes on.
      if (rng.chance(0.2)) return ends.flat();
      if (rng.chance(0.1)) return ends[0] as Out[];
      const join = this.node('join', 'j', {
        join_mode: rng.chance(0.65) ? 'all' : 'any',
        ...(rng.chance(0.5) ? { ports: ['failed_hosts'] } : {}),
      });
      return [[this.add(level, join, ends.flat()), 'ok_hosts']];
    }
    if (roll < 0.6) {
      const d = this.add(level, this.node('decision', 'd'), into);
      return rng.chance(0.4)
        ? [
            [d, 'true'],
            [d, 'false'],
          ]
        : [[d, 'true']];
    }
    if (roll < 0.72 && deep < 3) {
      const inner: Level = { nodes: [], edges: [] };
      const out = this.run(inner, rng.int(1, 3), 2, false, []);
      const sub = this.node('subflow', 's', {
        ...(rng.chance(0.25) ? { settings: { rolling: rng.pick([1, 2]) } } : {}),
        subflow: {
          nodes: inner.nodes,
          edges: inner.edges,
          boundary: {
            in: inner.nodes[0]?.id,
            outputs: { ok_hosts: out.map(([n, port]) => ({ node: n.id, port })) },
          },
        },
      });
      return [[this.add(level, sub, into), 'ok_hosts']];
    }
    const ports = rng.some(['unchanged', 'always', 'unreachable'], 0.12);
    const t = this.add(level, this.node('task', 't', ports.length ? { ports } : {}), into);
    return ports.includes('unchanged') && rng.chance(0.6)
      ? [
          [t, 'ok_hosts'],
          [t, 'unchanged'],
        ]
      : [[t, 'ok_hosts']];
  }

  /** Free ports go on to a later step, to an end, or stay open. */
  rest(level: Level, ends: { done: FlowNode; failed: FlowNode } | undefined, used: Set<string>) {
    const { rng } = this;
    const at = new Set([...used, ...level.edges.map((e) => `${e.from.node}|${e.from.port}`)]);
    const nodes = [...level.nodes];
    for (const [i, n] of nodes.entries())
      for (const p of portsFor(n)) {
        if (p.direction !== 'out' || at.has(`${n.id}|${p.name}`)) continue;
        const later = nodes.slice(i + 1).filter((x) => x.type !== 'join' && x.type !== 'approval');
        if (later.length && rng.chance(0.3)) this.wire(level, [n, p.name], rng.pick(later));
        else if (ends && rng.chance(0.7))
          this.wire(level, [n, p.name], OK.has(p.name) ? ends.done : ends.failed);
      }
  }
}

interface Level {
  nodes: FlowNode[];
  edges: Edge[];
}

/** A flow a run in segments can take, with an approval beside another branch; undefined: not this seed. */
export function approvalFlow(seed: number): FlowDocument | undefined {
  const draw = new Draw(random(seed * 31 + 7), seed);
  const start = draw.node('start', 'start');
  const done = draw.node('end', 'done', { outcome: 'success' });
  const failed = draw.node('end', 'failed', { outcome: 'failed' });
  const top: Level = { nodes: [], edges: [] };
  const out = draw.run(top, draw.rng.int(2, 4), 0, true, [[start, 'ok_hosts']]);
  for (const o of out) draw.wire(top, o, done);
  draw.rest(top, { done, failed }, new Set());
  for (const n of top.nodes) {
    const sub = n.subflow;
    if (!sub?.nodes) continue;
    const used = (sub.boundary?.outputs?.ok_hosts ?? []).map((r) => `${r.node}|${r.port}`);
    draw.rest(sub as Level, undefined, new Set(used));
  }
  const doc = {
    schema_version: 1,
    flow: {
      id: draw.id(),
      key: `approvals-${seed}`,
      name: `Approvals ${seed}`,
      version: 1,
      owner: 'netops',
      inputs: { devices: { type: 'host_list', required: true, targets: true } },
    },
    nodes: [start, ...top.nodes, done, failed],
    edges: top.edges,
  } as FlowDocument;
  const plan = planSegments(buildModel(doc));
  return plan && !plan.problems.length ? doc : undefined;
}

/** Outcomes forced on random hosts, and what each approval is answered. */
export function approvalScenario(doc: FlowDocument, seed: number) {
  const rng = random(seed * 7919 + 3);
  const hosts = ['h01', 'h02', 'h03', 'h04'].slice(0, rng.int(1, 4));
  const force: Record<string, Record<string, string[]>> = {};
  const approvals: Record<string, Decision> = {};
  const walk = (nodes: FlowNode[], path: string) => {
    for (const n of nodes) {
      const ports = portsFor(n).map((p) => p.name);
      const key = `${path}${n.key}`;
      if (n.type === 'approval')
        approvals[n.key] = rng.chance(0.55)
          ? 'approved'
          : rng.pick(ports.includes('timeout') ? ['rejected', 'timeout'] : ['rejected']);
      if (n.type === 'subflow') walk((n.subflow?.nodes ?? []) as FlowNode[], `${key}/`);
      if (n.type !== 'task' && n.type !== 'decision') continue;
      const kinds = n.type === 'decision' ? ['false'] : ['failed', 'unreachable', 'unchanged'];
      for (const kind of kinds) {
        const some = rng.chance(0.4) ? rng.some(hosts, 0.4) : [];
        if (some.length) force[key] = { ...force[key], [kind]: some };
      }
    }
  };
  walk(doc.nodes as FlowNode[], '');
  return {
    inputs: { devices: hosts },
    force: force as NonNullable<Scenario['force']>,
    approvals,
  };
}
