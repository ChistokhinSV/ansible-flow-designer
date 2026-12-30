// AFD-561: one copy of a shared subflow, updated by two people apart. The same version merges to one
// copy with nothing to answer; two versions are one conflict, and either answer is a whole copy.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { copySubflow, isAsShared, refFor } from '../../../src/core/flow/refs';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { mergeFlowTexts } from '../../../src/node/flowMerge';
import { readExample } from './helpers';

const mint = createIdFactory();
const ctx = { newId: mint };
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, ctx).text;
const doc = (text: string) => parse(text) as FlowDocument;
const nodeOf = (text: string, key: string) =>
  [...buildModel(doc(text)).nodes.values()].find((e) => e.node.key === key)?.node as FlowNode;
const FROM = 'afs://platform/library/shared.flow.yaml#mark';
const IDS = Array.from({ length: 12 }, () => mint());

/** Version `v` of the library's subflow: one step more in each, an exit only version 3 has. */
function source(v: number): FlowNode {
  const step = (i: number) => ({
    id: IDS[i] as string,
    key: `w${i}`,
    type: 'task' as const,
    title: `Write ${i}`,
    status: 'implemented' as const,
    impl: {
      kind: 'module' as const,
      ref: 'ansible.builtin.command',
      params: { cmd: `echo ${i} v${v}` },
    },
  });
  const steps = Array.from({ length: v }, (_, i) => step(i));
  const last = steps.at(-1) as FlowNode;
  return {
    id: IDS[11] as string,
    key: 'mark',
    type: 'subflow',
    title: 'Mark',
    inputs: { ver: { type: 'string', default: `v${v}` } },
    subflow: {
      nodes: steps,
      edges: steps.slice(1).map((s, i) => ({
        id: IDS[5 + i] as string,
        from: { node: IDS[i] as string, port: 'ok_hosts' },
        to: { node: s.id, port: 'in' },
      })),
      boundary: {
        in: IDS[0] as string,
        outputs: {
          ok_hosts: [{ node: last.id, port: 'ok_hosts' }],
          failed_hosts: steps.map((s) => ({ node: s.id, port: 'failed_hosts' })),
          ...(v === 3 ? { skipped: [{ node: IDS[1] as string, port: 'unreachable' }] } : {}),
        },
      },
    },
  } as FlowNode;
}
const update = (text: string, v: number) =>
  run(text, {
    kind: 'updateReference',
    id: nodeOf(text, 'mark').id,
    version: v,
    source: source(v),
  });
/** Update as designers up to 2.0.0-rc.12 did it: inner IDs new each time. */
const oldUpdate = (text: string, v: number) => {
  const next = doc(text);
  const mark = next.nodes.find((n) => n.key === 'mark') as FlowNode;
  const copy = copySubflow(source(v), () => mint());
  Object.assign(mark, copy, { ref: refFor(FROM, v, copy) });
  return JSON.stringify(next, null, 1);
};
const BASE = (() => {
  let text = run(readExample('edge-baseline.flow.yaml'), { kind: 'upgradeFormat' });
  text = run(text, { kind: 'addReference', from: FROM, version: 1, source: source(1) });
  text = run(text, {
    kind: 'connect',
    from: { node: nodeOf(text, 'rollback').id, port: 'failed_hosts' },
    to: { node: nodeOf(text, 'mark').id, port: 'in' },
  } as FlowCommand);
  for (const port of ['ok_hosts', 'failed_hosts'])
    text = run(text, {
      kind: 'connect',
      from: { node: nodeOf(text, 'mark').id, port },
      to: { node: nodeOf(text, 'failed').id, port: 'in' },
    } as FlowCommand);
  return text;
})();
const merge = (ours: string, theirs: string, side?: 'ours' | 'theirs', base = BASE) => {
  const first = mergeFlowTexts(base, ours, theirs);
  if (first.kind !== 'merged') throw new Error(first.why);
  if (!side) return first;
  const m = mergeFlowTexts(
    base,
    ours,
    theirs,
    Object.fromEntries(first.merge.conflicts.map((c) => [c.id, side])),
  );
  if (m.kind !== 'merged') throw new Error(m.why);
  return m;
};
const steps = (text: string) => nodeOf(text, 'mark').subflow?.nodes?.map((n) => n.key);
const schema = createSchemaValidator();

describe('a shared copy updated on both sides (AFD-561)', { timeout: 60_000 }, () => {
  it('Update gives the same copy the same steps, and a step in both versions stays itself', () => {
    const [mine, other] = [update(BASE, 2), update(BASE, 2)];
    expect(nodeOf(mine, 'mark')).toEqual(nodeOf(other, 'mark'));
    expect(nodeOf(mine, 'w0').id).toBe(nodeOf(BASE, 'w0').id);
    // Another copy of the same subflow has steps of its own.
    const again = { ...source(1), key: 'mark-2' };
    const two = run(BASE, { kind: 'addReference', from: FROM, version: 1, source: again });
    const ids = [...two.matchAll(/^ *(?:- )?id: (\S+)$/gm)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each([
    ['as Update writes it now', update],
    ['with IDs of each side', oldUpdate],
  ])('the same version on both sides is one copy, nothing to answer: %s', (_, up) => {
    const ours = run(up(BASE, 2), {
      kind: 'updateNode',
      id: nodeOf(BASE, 'validate').id,
      patch: { title: 'Validate it' },
    });
    const m = merge(ours, up(BASE, 2));
    expect(m.merge.conflicts).toEqual([]);
    expect(m.broken).toEqual([]);
    expect(steps(m.text)).toEqual(['w0', 'w1']);
    const mark = nodeOf(m.text, 'mark');
    expect(mark.ref?.version).toBe(2);
    expect(isAsShared(mark, mark.ref?.design as string)).toBe(true);
    expect(schema(doc(m.text))).toEqual([]);
  });

  it.each([
    ['as Update writes it now', update],
    ['with IDs of each side', oldUpdate],
  ])('an own edit inside one of the two is kept: %s', (_, up) => {
    const theirs = up(BASE, 2);
    const edited = run(theirs, {
      kind: 'updateNode',
      id: nodeOf(theirs, 'w1').id,
      patch: { title: 'Write here' },
    });
    for (const m of [merge(up(BASE, 2), edited), merge(edited, up(BASE, 2))]) {
      expect(m.merge.conflicts).toEqual([]);
      expect(m.broken).toEqual([]);
      expect(nodeOf(m.text, 'w1').title).toBe('Write here');
      expect(steps(m.text)).toEqual(['w0', 'w1']);
    }
  });

  it.each([
    ['as Update writes it now', update],
    ['with IDs of each side', oldUpdate],
  ])('two versions are one conflict, and either answer is a whole copy: %s', (_, up) => {
    let three = up(BASE, 3);
    three = run(three, {
      kind: 'connect',
      from: { node: nodeOf(three, 'mark').id, port: 'skipped' },
      to: { node: nodeOf(three, 'done').id, port: 'in' },
    } as FlowCommand);
    const two = run(up(BASE, 2), {
      kind: 'updateNode',
      id: nodeOf(BASE, 'mark').id,
      patch: { title: 'Mark them' },
    });
    const m = merge(two, three);
    expect(m.merge.conflicts).toEqual([
      expect.objectContaining({
        id: `node:${nodeOf(BASE, 'mark').id}:ref`,
        label: 'Mark them: its shared subflow is version 2 here, version 3 in theirs',
        ours: 'version 2',
        theirs: 'version 3',
      }),
    ]);
    for (const [a, b, side, v] of [
      [two, three, 'ours', 2],
      [two, three, 'theirs', 3],
      [three, two, 'ours', 3],
      [three, two, 'theirs', 2],
    ] as const) {
      const got = merge(a, b, side);
      expect(got.broken).toEqual([]);
      expect(schema(doc(got.text))).toEqual([]);
      const mark = nodeOf(got.text, 'mark');
      expect(steps(got.text)).toHaveLength(v);
      expect(mark.title).toBe('Mark them');
      expect(mark.ref?.version).toBe(v);
      expect(mark.inputs?.ver?.default).toBe(`v${v}`);
      expect(isAsShared(mark, mark.ref?.design as string)).toBe(true);
      const exit = doc(got.text).edges.filter((e) => e.from.port === 'skipped');
      expect(exit).toHaveLength(v === 3 ? 1 : 0);
    }
  });

  it('an update against an edit inside, and against Unlink, is one conflict', () => {
    const id = nodeOf(BASE, 'w0').id;
    const edited = run(BASE, { kind: 'updateNode', id, patch: { title: 'Write here' } });
    const m = merge(edited, update(BASE, 2));
    expect(m.merge.conflicts.map((c) => c.label)).toEqual([
      'Mark: its shared subflow is version 1 with changes of its own here, version 2 in theirs',
    ]);
    expect(steps(merge(edited, update(BASE, 2), 'theirs').text)).toEqual(['w0', 'w1']);
    expect(nodeOf(merge(edited, update(BASE, 2), 'ours').text, 'w0').title).toBe('Write here');
    const unlinked = run(BASE, { kind: 'unlinkReference', id: nodeOf(BASE, 'mark').id });
    const u = merge(update(BASE, 2), unlinked, 'theirs');
    expect(u.merge.conflicts).toHaveLength(1);
    expect(u.broken).toEqual([]);
    expect(nodeOf(u.text, 'mark').ref).toBeUndefined();
    expect(steps(u.text)).toEqual(['w0']);
  });

  it('what the place gives the copy merges with an update, and a removed copy is one conflict', () => {
    const id = nodeOf(BASE, 'mark').id;
    const wired = run(BASE, {
      kind: 'updateNode',
      id,
      patch: { title: 'Mark them', settings: { retries: 2 } },
    });
    const m = merge(wired, update(BASE, 3));
    expect(m.merge.conflicts).toEqual([]);
    expect(nodeOf(m.text, 'mark')).toMatchObject({ title: 'Mark them', ref: { version: 3 } });
    const gone = run(BASE, { kind: 'deleteNodes', ids: [id] });
    const r = merge(gone, update(BASE, 3));
    expect(r.merge.conflicts.map((c) => c.id)).toEqual([`node:${id}`]);
    expect(steps(merge(gone, update(BASE, 3), 'theirs').text)).toHaveLength(3);
    expect(nodeOf(merge(gone, update(BASE, 3), 'ours').text, 'mark')).toBeUndefined();
  });

  it("Undo of an Update brings the earlier version back, others' edits staying", () => {
    const after = update(BASE, 3);
    const now = run(after, {
      kind: 'updateNode',
      id: nodeOf(BASE, 'mark').id,
      patch: { title: 'Mark them' },
    });
    const m = merge(now, BASE, undefined, after);
    expect(m.merge.conflicts).toEqual([]);
    expect(steps(m.text)).toEqual(['w0']);
    expect(nodeOf(m.text, 'mark')).toMatchObject({ title: 'Mark them', ref: { version: 1 } });
  });
});
