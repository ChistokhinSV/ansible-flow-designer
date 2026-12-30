// AFD-489: what an "all" join waits for. Wires that exclude each other (a decision's false, and the
// step behind its true) are alternatives; branches that run side by side are all owed. The
// generated code and the simulator share the rule, so both are read here.
import { describe, expect, it } from 'vitest';
import { importWorkflow } from '../../../src/core/awx/import';
import type { WorkflowSource } from '../../../src/core/awx/workflow';
import { optionA } from '../../../src/core/engine/optionA';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import type { Scenario } from '../../../src/core/scenario/scenarios';
import { simulateRun } from '../../../src/core/scenario/simulate';
import { fuzzFlow, fuzzScenario, random } from '../../shared/flowFuzz';

type Spec = Record<string, Partial<FlowNode> & { type?: FlowNode['type'] }>;

const known = new Map<string, string>();
/** One ULID-shaped id per name. */
const id = (name: string) => {
  if (!known.has(name)) known.set(name, `01JJ${String(known.size).padStart(22, '0')}`);
  return known.get(name) as string;
};

/** A level from `key: node` and `from.port > to` wires. */
function level(spec: Spec, wires: string[], prefix = '') {
  return {
    nodes: Object.entries(spec).map(
      ([key, n]) =>
        ({ id: id(`${prefix}${key}`), key, type: 'task', title: key, ...n }) as FlowNode,
    ),
    edges: wires.map((w, i) => {
      const [from, to] = w.split(' > ') as [string, string];
      const [node, port] = from.split('.') as [string, string];
      return {
        id: id(`wire ${prefix}${i}`),
        from: { node: id(`${prefix}${node}`), port },
        to: { node: id(`${prefix}${to}`), port: 'in' },
      };
    }),
  };
}

function flow(spec: Spec, wires: string[]): FlowDocument {
  const top = level(
    {
      start: { type: 'start' },
      ...spec,
      done: { type: 'end', outcome: 'success' },
      failed: { type: 'end', outcome: 'failed' },
    },
    wires,
  );
  return {
    schema_version: 2,
    flow: {
      id: id('flow'),
      key: 'joins',
      name: 'Joins',
      version: 1,
      inputs: { devices: { type: 'host_list', targets: true } },
    },
    ...top,
  } as unknown as FlowDocument;
}

const join: Spec[string] = { type: 'join', join_mode: 'all' };
const fork: Spec[string] = { type: 'parallel' };
const HOSTS = ['sw-01', 'sw-02', 'sw-03', 'sw-04'];

/** The hosts that leave `key` by `port`. */
function left(doc: FlowDocument, key: string, port: string, s: Partial<Scenario> = {}) {
  const sim = simulateRun(doc, { inputs: { devices: HOSTS }, ...s });
  expect(sim.error).toBeUndefined();
  return sim.summary?.nodes[id(key)]?.[port] ?? [];
}

const whenOf = (doc: FlowDocument) => {
  const code = optionA.generate(doc, { source: 'joins.flow.yaml' });
  expect(code.ok).toBe(true);
  const lines = (code.files[0]?.text ?? '').split('\n');
  const at = lines.findIndex((l) => l.includes('[j] route ok_hosts'));
  const text = lines
    .slice(at, at + 8)
    .join(' ')
    .replace(/\s+/g, ' ');
  return /when: (.*?)(?: # |$| - )/.exec(text)?.[1]?.trim();
};

const codes = (doc: FlowDocument) =>
  validateFlow(doc)
    .findings.filter((f) => f.code.startsWith('join-'))
    .map((f) => [f.code, f.severity]);

describe('an "all" join (AFD-489)', () => {
  const decided = flow(
    { p: fork, needed: { type: 'decision' }, fix: {}, b: {}, j: join, restore: {} },
    [
      'start.ok_hosts > p',
      'p.branch_1 > needed',
      'needed.true > fix',
      'needed.false > j',
      'fix.ok_hosts > j',
      'fix.failed_hosts > failed',
      'p.branch_2 > b',
      'b.ok_hosts > j',
      'b.failed_hosts > failed',
      'j.ok_hosts > restore',
      'restore.ok_hosts > done',
      'restore.failed_hosts > failed',
    ],
  );

  it('takes the two sides of a decision as one branch, and still waits for the other branch', () => {
    const s = {
      force: {
        needed: { false: ['sw-02', 'sw-04'] },
        fix: { failed: ['sw-03'] },
        b: { failed: ['sw-04'] },
      },
    };
    // sw-01 was fixed, sw-02 needed none; sw-03 failed its own branch, sw-04 the other one.
    expect(left(decided, 'restore', 'ok_hosts', s)).toEqual(['sw-01', 'sw-02']);
    expect(codes(decided)).toEqual([]);
    expect(whenOf(decided)).toBe(
      "(inventory_hostname in groups['flow_needed_false'] | default([]) or inventory_hostname in groups['flow_fix_ok_hosts'] | default([])) and inventory_hostname in groups['flow_b_ok_hosts'] | default([])",
    );
  });

  it('passes ok_hosts, unchanged and a handled failure of one step', () => {
    const doc = flow({ a: { ports: ['unchanged'] }, fix: {}, j: join, last: {} }, [
      'start.ok_hosts > a',
      'a.ok_hosts > j',
      'a.unchanged > j',
      'a.failed_hosts > fix',
      'fix.ok_hosts > j',
      'j.ok_hosts > last',
      'last.ok_hosts > done',
    ]);
    const s = { force: { a: { unchanged: ['sw-02'], failed: ['sw-03'] } } };
    expect(left(doc, 'last', 'ok_hosts', s)).toEqual(HOSTS);
  });

  it('sends hosts that miss a branch to failed_hosts, and only those', () => {
    const doc = structuredClone(decided);
    (doc.nodes.find((n) => n.key === 'j') as FlowNode).ports = ['failed_hosts'];
    const s = { force: { needed: { false: ['sw-02'] }, b: { failed: ['sw-02', 'sw-03'] } } };
    expect(left(doc, 'j', 'ok_hosts', s)).toEqual(['sw-01', 'sw-04']);
    expect(left(doc, 'j', 'failed_hosts', s)).toEqual(['sw-02', 'sw-03']);
  });

  it('asks a fork only of the hosts that went through it', () => {
    // Only `true` hosts fork; `false` hosts run x too, and owe y nothing.
    const doc = flow({ d: { type: 'decision' }, p: fork, x: {}, y: {}, j: join, last: {} }, [
      'start.ok_hosts > d',
      'd.true > p',
      'd.false > x',
      'p.branch_1 > x',
      'p.branch_2 > y',
      'x.ok_hosts > j',
      'y.ok_hosts > j',
      'j.ok_hosts > last',
      'last.ok_hosts > done',
    ]);
    const s = {
      force: { d: { false: ['sw-02'] }, x: { failed: ['sw-03'] }, y: { failed: ['sw-04'] } },
    };
    expect(left(doc, 'last', 'ok_hosts', s)).toEqual(['sw-01', 'sw-02']);
    expect(whenOf(doc)).toContain('not (inventory_hostname in groups');
  });

  it('follows branches through nested forks and out of a subflow', () => {
    const doc = flow(
      {
        p: fork,
        stage: {
          type: 'subflow',
          subflow: {
            ...level(
              { in: { type: 'decision' }, q: fork, m: {}, n: {}, k: {} },
              ['in.true > q', 'in.false > k', 'q.branch_1 > m', 'q.branch_2 > n'],
              's_',
            ),
            boundary: {
              in: id('s_in'),
              outputs: {
                ok_hosts: [
                  { node: id('s_m'), port: 'ok_hosts' },
                  { node: id('s_k'), port: 'ok_hosts' },
                ],
                second: [{ node: id('s_n'), port: 'ok_hosts' }],
              },
            },
          } as FlowNode['subflow'],
        },
        b: {},
        j: join,
        last: {},
      },
      [
        'start.ok_hosts > p',
        'p.branch_1 > stage',
        'p.branch_2 > b',
        'stage.ok_hosts > j',
        'stage.second > j',
        'b.ok_hosts > j',
        'j.ok_hosts > last',
        'last.ok_hosts > done',
      ],
    );
    const s = {
      force: {
        'stage/in': { false: ['sw-02'] },
        'stage/n': { failed: ['sw-03'] },
        b: { failed: ['sw-04'] },
      },
    };
    expect(left(doc, 'last', 'ok_hosts', s)).toEqual(['sw-01', 'sw-02']);
  });

  it('a step beside its own always port is owed both', () => {
    const doc = flow({ a: { ports: ['always'] }, log: {}, j: join, last: {} }, [
      'start.ok_hosts > a',
      'a.ok_hosts > j',
      'a.always > log',
      'a.failed_hosts > failed',
      'log.ok_hosts > j',
      'j.ok_hosts > last',
      'last.ok_hosts > done',
    ]);
    const s = { force: { a: { failed: ['sw-02'] }, log: { failed: ['sw-03'] } } };
    expect(left(doc, 'last', 'ok_hosts', s)).toEqual(['sw-01', 'sw-04']);
  });

  it('says a join no host can pass, before it runs', () => {
    // A host that fails inside a playbook stops there: failed_hosts carries nobody.
    const wires = [
      'start.ok_hosts > p',
      'p.branch_1 > book',
      'p.branch_2 > b',
      'book.failed_hosts > j',
      'b.ok_hosts > j',
      'j.ok_hosts > last',
      'last.ok_hosts > done',
    ];
    const book = { impl: { kind: 'playbook', ref: 'site.yml' } } as Partial<FlowNode>;
    const doc = flow({ p: fork, book, b: {}, j: join, last: {} }, wires);
    expect(codes(doc)).toEqual([['join-never-passes', 'error']]);
    const both = flow({ p: fork, book, b: {}, j: join, last: {} }, [...wires, 'book.ok_hosts > j']);
    expect(codes(both)).toEqual([]);
    // AFS-572: only failed hosts come to it: the job itself does its work, so it is said, not refused.
    const rescue = flow({ p: fork, book, b: {}, j: join, last: {} }, [
      ...wires.slice(0, 4),
      'book.ok_hosts > done',
      'b.ok_hosts > done',
      'b.failed_hosts > j',
      ...wires.slice(5),
    ]);
    expect(codes(rescue)).toEqual([['join-never-passes', 'warning']]);
  });

  it('warns where hosts can wait at the join though nothing failed', () => {
    const spec = { p: fork, d: { type: 'decision' as const }, b: {}, j: join, last: {} };
    const wires = [
      'start.ok_hosts > p',
      'p.branch_1 > d',
      'p.branch_2 > b',
      'd.true > j',
      'd.false > done',
      'b.ok_hosts > j',
      'j.ok_hosts > last',
      'last.ok_hosts > done',
    ];
    expect(codes(flow(spec, wires))).toEqual([['join-holds-hosts', 'warning']]);
    const told = flow({ ...spec, j: { ...join, ports: ['failed_hosts'] } }, [
      ...wires,
      'j.failed_hosts > failed',
    ]);
    expect(codes(told)).toEqual([]);
  });

  it('on random flows a join passes some host, and keeps only hosts that missed a branch', () => {
    let passed = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const doc = fuzzFlow(seed, 10);
      expect(codes(doc).filter(([c]) => c === 'join-never-passes')).toEqual([]);
      const s = { ...fuzzScenario(doc, seed), force: {}, approvals: {} };
      const sim = simulateRun(doc, s);
      for (const n of doc.nodes)
        if (n.type === 'join') passed += sim.summary?.nodes[n.id]?.ok_hosts?.length ?? 0;
    }
    expect(passed).toBeGreaterThan(50);
  });
});

describe('AWX convergence "all" (AFD-489)', () => {
  type Node = WorkflowSource['nodes'][number];
  const job = (identifier: string, more: Partial<Node> = {}): Node => ({
    identifier,
    kind: 'job',
    name: identifier,
    converge: false,
    success: [],
    failure: [],
    always: [],
    ...more,
  });
  const imported = (nodes: Node[]) =>
    importWorkflow(
      { name: 'W', nodes },
      { key: 'w', newId: createIdFactory(), hasPlaybook: () => true },
    );
  /** The jobs that run in the imported flow when `failing` fail. */
  const ran = (doc: FlowDocument, failing: string[]) => {
    const sim = simulateRun(doc, {
      inputs: { devices: ['sw-01'] },
      force: Object.fromEntries(failing.map((k) => [k, { failed: ['sw-01'] }])),
    });
    expect(sim.error).toBeUndefined();
    return doc.nodes
      .filter((n) => n.type === 'task' && Object.keys(sim.summary?.nodes[n.id] ?? {}).length > 0)
      .map((n) => n.key)
      .sort();
  };
  /** What AWX runs: a node with convergence "all" needs every parent run, with a matching edge. */
  const awx = (nodes: Node[], failing: string[]) => {
    const runs = new Map<string, boolean>();
    for (const n of nodes) {
      const parents = nodes.filter((p) =>
        [...p.success, ...p.failure, ...p.always].includes(n.identifier),
      );
      const came = parents.map(
        (p) =>
          !!runs.get(p.identifier) &&
          (p.always.includes(n.identifier) ||
            (failing.includes(p.identifier) ? p.failure : p.success).includes(n.identifier)),
      );
      runs.set(
        n.identifier,
        came.length === 0 || (n.converge ? came.every(Boolean) : came.some(Boolean)),
      );
    }
    return [...runs]
      .filter(([, r]) => r)
      .map(([k]) => k)
      .sort();
  };

  it('always edges into a convergence node run it, after a failure too', () => {
    const { doc, notes } = imported([
      job('backup', { always: ['report'] }),
      job('audit', { always: ['report'] }),
      job('report', { converge: true, success: ['tidy'] }),
      job('tidy'),
    ]);
    expect(ran(doc, [])).toEqual(['audit', 'backup', 'report', 'tidy']);
    expect(ran(doc, ['audit'])).toEqual(['audit', 'backup', 'report', 'tidy']);
    expect(notes.join(' ')).not.toContain('all its parents');
  });

  it('does not run a node AWX never runs, and says so', () => {
    const { doc, notes } = imported([
      job('change', { success: ['report'], failure: ['repair'] }),
      job('repair', { success: ['report'] }),
      job('report', { converge: true }),
    ]);
    expect(ran(doc, [])).toEqual(['change']);
    expect(ran(doc, ['change'])).toEqual(['change', 'repair']);
    expect(notes.join(' ')).toContain('AWX never runs "report"');
  });

  it('on random workflows the flow runs no job AWX would not, and says what it left out', () => {
    let equal = 0;
    let checked = 0;
    for (let seed = 1; seed <= 250; seed++) {
      const rng = random(seed);
      const size = rng.int(3, 6);
      const nodes = Array.from({ length: size }, (_, i) =>
        job(`n${i}`, { converge: rng.chance(0.6) }),
      );
      for (const [i, n] of nodes.entries())
        for (const to of nodes.slice(i + 1))
          if (rng.chance(0.45))
            n[rng.pick(['success', 'success', 'failure', 'always'] as const)].push(to.identifier);
      const { doc, notes } = imported(nodes);
      for (let mask = 0; mask < 2 ** size; mask++) {
        const failing = nodes.filter((_, i) => mask & (1 << i)).map((n) => n.identifier);
        const want = awx(nodes, failing);
        const got = ran(doc, failing);
        expect(want, `seed ${seed}, failing ${failing}`).toEqual(expect.arrayContaining(got));
        checked++;
        if (got.length === want.length) equal++;
        else expect(notes.join(' '), `seed ${seed}`).toContain('nothing leads to it');
      }
    }
    expect(equal / checked).toBeGreaterThan(0.9);
  });
});
