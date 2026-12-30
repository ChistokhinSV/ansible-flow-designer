// One side groups steps into a subflow (or dissolves one) while the other wires them: every wire is
// still there after the merge, by the subflow's ports, or a question or `broken` says what is not.
import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { type MergeSide, mergeFlows } from '../../../src/core/flow/merge';
import { lostWires } from '../../../src/core/flow/mergeWires';
import type { FlowDocument, FlowNode, SubflowBody } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { mergeFlowTexts } from '../../../src/node/flowMerge';

const newId = createIdFactory();
const ids = Object.fromEntries(
  ['start', 'a', 'b', 'c', 'd', 'done', 'bad'].map((k) => [k, newId()]),
) as Record<string, string>;
const task = (key: string) => ({
  id: ids[key],
  key,
  type: 'task',
  title: `Step ${key}`,
  status: 'implemented',
  impl: { kind: 'module', ref: 'ansible.builtin.command', params: { cmd: `echo ${key}` } },
});
const wire = (from: string, port: string, to: string) => ({
  id: newId(),
  from: { node: ids[from], port },
  to: { node: ids[to], port: 'in' },
});
const BASE = stringify({
  schema_version: 2,
  flow: { id: newId(), key: 'patch-edge', name: 'Patch edge', version: 1, goal: 'Patch' },
  nodes: [
    { id: ids.start, key: 'start', type: 'start', title: 'Start' },
    ...['a', 'b', 'c', 'd'].map(task),
    { id: ids.done, key: 'done', type: 'end', title: 'Done', outcome: 'success' },
    { id: ids.bad, key: 'bad', type: 'end', title: 'Failed', outcome: 'failed' },
  ],
  edges: [
    wire('start', 'ok_hosts', 'a'),
    wire('a', 'ok_hosts', 'b'),
    wire('b', 'ok_hosts', 'c'),
    wire('c', 'ok_hosts', 'd'),
    wire('d', 'ok_hosts', 'done'),
    ...['a', 'b', 'c', 'd'].map((k) => wire(k, 'failed_hosts', 'bad')),
  ],
});
const doc = (text: string) => parseFlow(text).doc as FlowDocument;
const run = (text: string, ...cmds: ((d: FlowDocument) => FlowCommand)[]) =>
  cmds.reduce((t, cmd) => planCommand(t, cmd(doc(t)), { newId }).text, text);
const all = (level: Pick<SubflowBody, 'nodes'>): FlowNode[] =>
  (level.nodes ?? []).flatMap((n) => [n, ...(n.subflow ? all(n.subflow) : [])]);
const key = (d: FlowDocument, k: string) => all(d).find((n) => n.key === k) as FlowNode;
const edge = (d: FlowDocument, from: string, port = 'ok_hosts') =>
  d.edges?.find((e) => e.from.node === ids[from] && e.from.port === port)?.id as string;
const group =
  (title: string, ...keys: string[]) =>
  (): FlowCommand => ({ kind: 'extractSubflow', nodes: keys.map((k) => ids[k] as string), title });
const insert =
  (title: string, after: string) =>
  (d: FlowDocument): FlowCommand => ({
    kind: 'addNode',
    type: 'task',
    title,
    impl: { kind: 'module', ref: 'ansible.builtin.command', params: { cmd: 'echo new' } },
    insertOn: edge(d, after),
  });
const rewire =
  (from: string, port: string, to: string) =>
  (d: FlowDocument): FlowCommand => ({
    kind: 'rewire',
    edge: edge(d, from, port),
    to: { node: ids[to] as string, port: 'in' },
  });

/** The steps hosts go through from start, or from a step's port, by ok ports, through every level. */
function line(d: FlowDocument, from?: string, port = 'ok_hosts'): string {
  const out: string[] = [];
  const at = new Map<string, { node: FlowNode; level: SubflowBody; parent?: FlowNode }>();
  const visit = (level: SubflowBody, parent?: FlowNode) => {
    for (const node of level.nodes ?? []) {
      at.set(node.id, { node, level, parent });
      if (node.subflow) visit(node.subflow, node);
    }
  };
  visit(d as unknown as SubflowBody);
  const next = (id: string, port: string): string | undefined => {
    const { level, parent } = at.get(id) ?? {};
    const to = level?.edges?.find((e) => e.from.node === id && e.from.port === port)?.to.node;
    if (to || !parent) return to;
    const exit = Object.entries(level?.boundary?.outputs ?? {}).find(([, refs]) =>
      refs?.some((r) => r.node === id && r.port === port),
    )?.[0];
    return exit && next(parent.id, exit);
  };
  let id = from ? next(ids[from] as string, port) : ids.start;
  while (id && out.length < 20) {
    const node = at.get(id)?.node as FlowNode;
    if (node.subflow) id = node.subflow.boundary?.in;
    else {
      out.push(node.key);
      id = next(id, 'ok_hosts');
    }
  }
  return out.join(' ');
}
const errors = (d: FlowDocument) =>
  validateFlow(d).findings.flatMap((f) => (f.severity === 'error' ? [f.message] : []));

/** Both directions of a merge: what one side did must not depend on who merges. */
const bothWays = (one: string, two: string) =>
  (
    [
      [one, two, 'ours'],
      [two, one, 'theirs'],
    ] as const
  ).map(([o, t, first]) => ({
    first: first as MergeSide,
    merge: (choices?: Record<string, MergeSide>) => mergeFlows(doc(BASE), doc(o), doc(t), choices),
  }));

describe('wires over the border of a subflow the other side made (AFD-561)', () => {
  it.each([
    ['before', ['b', 'c'], 'a', 'start a new b c d done'],
    ['between', ['b', 'c'], 'b', 'start a b new c d done'],
    ['after', ['b', 'c'], 'c', 'start a b c new d done'],
    ['into a group of one', ['b'], 'b', 'start a b new c d done'],
  ])('a step put in %s the grouped steps is on the line', (_name, keys, after, expected) => {
    for (const { merge } of bothWays(
      run(BASE, group('Group', ...keys)),
      run(BASE, insert('New', after)),
    )) {
      const m = merge();
      expect(m.conflicts).toEqual([]);
      expect(m.unplaced).toEqual([]);
      expect(line(m.doc)).toBe(expected);
      expect(errors(m.doc)).toEqual([]);
      expect(all(m.doc).some((n) => n.key === 'group')).toBe(true);
    }
  });

  it('a wire moved out of the grouped steps leaves by a port of the subflow', () => {
    for (const { merge } of bothWays(
      run(BASE, group('Group', 'b', 'c')),
      run(BASE, rewire('b', 'ok_hosts', 'd')),
    )) {
      const m = merge();
      expect(m.conflicts).toEqual([]);
      expect(line(m.doc)).toBe('start a b d done');
      expect(errors(m.doc)).toEqual([]);
    }
  });

  it('an open fail port one side grouped and the other wired is no lost wire', () => {
    const open = run(BASE, (d) => ({ kind: 'disconnect', edge: edge(d, 'b', 'failed_hosts') }));
    const [grouped, wired] = [
      run(open, group('Group', 'b', 'c')),
      run(open, () => ({
        kind: 'connect',
        from: { node: ids.b as string, port: 'failed_hosts' },
        to: { node: ids.d as string, port: 'in' },
      })),
    ];
    for (const [o, t] of [
      [grouped, wired],
      [wired, grouped],
    ] as const) {
      const m = mergeFlows(doc(open), doc(o), doc(t));
      expect(m.conflicts).toEqual([]);
      expect(m.unplaced).toEqual([]);
      expect(line(m.doc, 'b', 'failed_hosts')).toBe('d done');
      expect(line(m.doc, 'c', 'failed_hosts')).toBe('bad');
    }
  });

  it('two groups that overlap are one question, and each answer keeps the line whole', () => {
    for (const { merge } of bothWays(
      run(BASE, group('One', 'a', 'b')),
      run(BASE, group('Two', 'b', 'c')),
    )) {
      const asked = merge().conflicts;
      expect(asked).toHaveLength(1);
      expect(asked[0]?.label).toContain('Step b');
      for (const side of ['ours', 'theirs'] as const) {
        const m = merge({ [asked[0]?.id as string]: side });
        expect(line(m.doc)).toBe('start a b c d done');
        expect(errors(m.doc)).toEqual([]);
      }
    }
  });

  it('a wire to the second step of a new subflow is a question in words, without ids', () => {
    for (const { first, merge } of bothWays(
      run(BASE, group('Group', 'b', 'c')),
      run(BASE, rewire('a', 'failed_hosts', 'c')),
    )) {
      const asked = merge().conflicts;
      expect(asked).toHaveLength(1);
      const [c] = asked;
      expect(c?.label).toMatch(/"Group".*Step a \(failed_hosts\) to Step c/);
      for (const words of [c?.label, c?.ours, c?.theirs]) {
        expect(typeof words).toBe('string');
        expect(words).not.toMatch(/[0-9A-HJKMNP-TV-Z]{26}|[{}]/);
      }
      const other = first === 'ours' ? 'theirs' : 'ours';
      const wired = merge({ [c?.id as string]: other });
      expect(edge(wired.doc, 'a', 'failed_hosts')).toBeTruthy();
      expect(all(wired.doc).some((n) => n.key === 'group')).toBe(false);
      const grouped = merge({ [c?.id as string]: first });
      expect(all(grouped.doc).some((n) => n.key === 'group')).toBe(true);
      for (const m of [wired, grouped]) {
        expect(line(m.doc)).toBe('start a b c d done');
        expect(errors(m.doc)).toEqual([]);
      }
    }
  });

  it('a grouped step the other side removed: every answer keeps the line whole', () => {
    for (const { merge } of bothWays(
      run(BASE, group('Group', 'b', 'c')),
      run(BASE, () => ({ kind: 'deleteNodes', ids: [ids.c as string], heal: true })),
    )) {
      const { conflicts } = merge();
      for (const side of ['ours', 'theirs'] as const) {
        const m = merge(Object.fromEntries(conflicts.map((c) => [c.id, side])));
        expect(line(m.doc)).toMatch(/^start a b (c )?d done$/);
        expect(errors(m.doc)).toEqual([]);
      }
    }
  });

  it('a removed step kept by an answer does not take the wire its subflow got from it', () => {
    const grouped = run(BASE, group('Group', 'b', 'c'));
    for (const { first, merge } of bothWays(
      run(grouped, () => ({ kind: 'deleteNodes', ids: [ids.b as string], heal: true })),
      run(BASE, () => ({ kind: 'updateNode', id: ids.b as string, patch: { title: 'Other' } })),
    )) {
      const asked = merge().conflicts;
      expect(asked).toHaveLength(1);
      for (const side of ['ours', 'theirs'] as const) {
        const m = merge({ [asked[0]?.id as string]: side });
        expect(line(m.doc)).toBe(side === first ? 'start a c d done' : 'start a b c d done');
        expect(line(m.doc, 'c', 'failed_hosts')).toBe('bad');
        if (side !== first) expect(line(m.doc, 'b', 'failed_hosts')).toBe('bad');
        expect(errors(m.doc)).toEqual([]);
      }
    }
  });

  it('a removed step kept by an answer: the wire that closed its gap goes', () => {
    for (const { first, merge } of bothWays(
      run(run(BASE, group('Group', 'b')), () => ({
        kind: 'deleteNodes',
        ids: [ids.c as string],
        heal: true,
      })),
      run(BASE, () => ({ kind: 'updateNode', id: ids.c as string, patch: { title: 'Other' } })),
    )) {
      const asked = merge().conflicts;
      expect(asked).toHaveLength(1);
      const kept = merge({ [asked[0]?.id as string]: first === 'ours' ? 'theirs' : 'ours' });
      expect(line(kept.doc)).toBe('start a b c d done');
      expect(errors(kept.doc)).toEqual([]);
    }
  });

  it('a dissolved subflow kept by an answer keeps its fail wire for the steps left in it', () => {
    // Step c leaves the subflow by itself: only the fail port of step b is tied to it.
    const open = run(BASE, (d) => ({ kind: 'disconnect', edge: edge(d, 'c', 'failed_hosts') }));
    // Extracting gives such a wire an exit of its own now; a flow from before has it like this.
    const base = run(open, group('Group', 'b', 'c')).replaceAll('b_failed_hosts', 'failed_hosts');
    const sub = key(doc(base), 'group').id;
    const [regrouped, renamed] = [
      run(base, () => ({ kind: 'dissolveSubflow', id: sub }), group('Other', 'b')),
      run(base, () => ({ kind: 'updateNode', id: sub, patch: { title: 'Changed' } })),
    ];
    for (const [o, t, keep] of [
      [regrouped, renamed, 'theirs'],
      [renamed, regrouped, 'ours'],
    ] as const) {
      const asked = mergeFlows(doc(base), doc(o), doc(t)).conflicts;
      expect(asked).toHaveLength(1);
      const m = mergeFlows(doc(base), doc(o), doc(t), { [asked[0]?.id as string]: keep });
      expect(all(m.doc).some((n) => n.id === sub)).toBe(true);
      expect(line(m.doc)).toBe('start a b c d done');
      expect(m.doc.edges?.some((e) => e.from.node === sub && e.from.port === 'failed_hosts')).toBe(
        true,
      );
    }
  });

  it('a wire cut on one side while the other put a step after it: the new step is wired on', () => {
    for (const { merge } of bothWays(
      run(run(BASE, insert('New', 'b')), (d) => ({
        kind: 'extractSubflow',
        nodes: [ids.b as string, key(d, 'new').id],
        title: 'Group',
      })),
      run(BASE, (d) => ({ kind: 'disconnect', edge: edge(d, 'b') })),
    )) {
      const { conflicts } = merge();
      expect(conflicts).toHaveLength(1);
      for (const side of ['ours', 'theirs'] as const) {
        const { doc: d } = merge({ [conflicts[0]?.id as string]: side });
        const sub = key(d, 'group');
        expect(sub.subflow?.boundary?.outputs?.ok_hosts?.[0]?.node).toBe(key(d, 'new').id);
        expect(
          d.edges?.find((e) => e.from.node === sub.id && e.from.port === 'ok_hosts'),
        ).toMatchObject({ to: { node: ids.c } });
      }
    }
  });

  it('a step removed on one side while the other cuts its wire is asked about', () => {
    for (const { merge } of bothWays(
      run(BASE, () => ({ kind: 'deleteNodes', ids: [ids.c as string], heal: true })),
      run(BASE, (d) => ({ kind: 'disconnect', edge: edge(d, 'b') })),
    ))
      expect(merge().conflicts.map((c) => [c.ours, c.theirs].sort())).toEqual([
        ['Step d', 'nothing'],
      ]);
  });

  it('a wire with no place in the result is named, and the merged text is not taken', () => {
    const flat = (nodes: [string, string][], wires: [string, string][]) => ({
      doc: doc(BASE),
      nodes: new Map(
        nodes.map(([k, level]) => [ids[k] as string, { level, own: key(doc(BASE), k) as never }]),
      ),
      edges: new Map(
        wires.map(([from, to], i) => [
          String(i),
          {
            level: 'root',
            edge: {
              id: String(i),
              from: { node: ids[from] as string, port: 'ok_hosts' },
              to: { node: ids[to] as string, port: 'in' },
            },
          },
        ]),
      ),
      annotations: new Map(),
      rootKeys: [],
    });
    const nodes: [string, string][] = ['a', 'b', 'c'].map((k) => [k, 'root']);
    const base = flat(nodes, [['a', 'b']]);
    const ours = flat(nodes, [['a', 'c']]);
    const lost = (merged: typeof base) =>
      lostWires({ base, ours, theirs: base }, merged, new Set(), new Map());
    expect(lost(ours)).toEqual([]);
    expect(lost(base)).toEqual([
      { from: { node: ids.a, port: 'ok_hosts' }, to: ids.c, side: 'ours' },
    ]);
    expect(lost(flat(nodes, []))).toHaveLength(1);
  });
});

describe('notes when a subflow is dissolved (AFD-561)', () => {
  it("a note from the subflow and a colleague's new note keep a key each", () => {
    const note = (level: string, text: string) => (): FlowCommand => ({
      kind: 'addAnnotation',
      level,
      annotation: { kind: 'note', text, x: 10, y: 10 },
    });
    const withSub = run(BASE, group('Group', 'b', 'c'));
    const sub = key(doc(withSub), 'group').id;
    const base = run(withSub, note(sub, 'Ask the NOC first'));
    const dissolved = run(base, () => ({ kind: 'dissolveSubflow', id: sub }));
    const noted = run(base, note('root', 'Runs at night'));
    for (const [o, t] of [
      [dissolved, noted],
      [noted, dissolved],
    ] as const) {
      const m = mergeFlowTexts(base, o, t);
      if (m.kind !== 'merged') throw new Error(m.why);
      expect(m.broken).toEqual([]);
      expect(m.merge.conflicts).toEqual([]);
      const notes = doc(m.text).annotations ?? [];
      expect(notes.map((n) => n.text).sort()).toEqual(['Ask the NOC first', 'Runs at night']);
      expect(new Set(notes.map((n) => n.key)).size).toBe(2);
    }
  });
});
