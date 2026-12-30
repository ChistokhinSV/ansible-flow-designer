// AFD-572: one side upgraded the flow's format, the other changed the flow as it was. Both sides'
// work is in the merge, in the newer format, with no question about the format.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { completeIds } from '../../../src/core/flow/completeIds';
import { createIdFactory } from '../../../src/core/flow/ids';
import { type MergeSide, mergeFlows } from '../../../src/core/flow/merge';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { mergeFlowTexts, otherSides } from '../../../src/node/flowMerge';

const ctx = { newId: createIdFactory() };
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, ctx).text;
const upgrade = (text: string) => run(text, { kind: 'upgradeFormat' } as FlowCommand);
const doc = (text: string) => parse(text) as FlowDocument;
const step = (of: string | FlowDocument, key: string) =>
  (typeof of === 'string' ? doc(of) : of).nodes.find((n) => n.key === key) as FlowNode;
const patch = (text: string, key: string, p: Record<string, unknown>) =>
  run(text, { kind: 'updateNode', id: step(text, key).id, patch: p } as FlowCommand);
const merge = (base: string, ours: string, theirs: string, choices = {}) => {
  const m = mergeFlowTexts(base, ours, theirs, choices);
  if (m.kind !== 'merged') throw new Error(m.why);
  return m;
};

const id = (n: number) => `01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, '0')}`;
const BASE = `# Upgrade of the edge
schema_version: 1
flow:
  id: ${id(1)}
  key: edge
  name: Edge
  version: 3
  goal: Upgrade the edge
nodes:
- id: ${id(2)}
  key: start
  type: start
  title: Start
- id: ${id(3)}
  key: check
  type: task
  title: Check
  status: tested
  impl:
    kind: module
    ref: ansible.builtin.command
    params: {cmd: uptime}
    keywords: {become_user: oper}
- id: ${id(4)}
  key: push
  type: task
  title: Push
  # only in the window
  handler: rollback
  status: implemented
  settings: {credential: edge-ssh}
- id: ${id(5)}
  key: done
  type: end
  title: Done
  outcome: success
edges:
- id: ${id(6)}
  from: {node: ${id(2)}, port: ok_hosts}
  to: {node: ${id(3)}, port: in}
- id: ${id(7)}
  from: {node: ${id(3)}, port: ok_hosts}
  to: {node: ${id(4)}, port: in}
- id: ${id(8)}
  from: {node: ${id(4)}, port: ok_hosts}
  to: {node: ${id(5)}, port: in}
decisions:
- node: ${id(3)}
  port: failed_hosts
  kind: open_on_purpose
  reason: Read only
`;
const HAND = readFileSync(join(__dirname, '../../fixtures/flows/hand-written.flow.yaml'), 'utf8');

describe('a merge of two flow formats', () => {
  // Changed in format 1, with a comment; changed after the upgrade, with another.
  const stayed = patch(BASE, 'push', { title: 'Push it' }).replace(
    '  key: done',
    '  # end of the window\n  key: done',
  );
  const moved = patch(upgrade(BASE), 'check', { intent: 'Read the uptime' }).replace(
    '  key: check',
    '  # asks nothing\n  key: check',
  );

  it.each([
    ['here', moved, stayed],
    ['in theirs', stayed, moved],
  ])('keeps the changes of both, upgraded %s', (_, ours, theirs) => {
    const m = merge(BASE, ours, theirs);
    expect(m.merge.conflicts).toEqual([]);
    expect([m.broken, m.lost]).toEqual([[], []]);
    const now = doc(m.text);
    expect(now).toEqual(m.merge.doc);
    expect(now.schema_version).toBe(2);
    expect(step(now, 'push')).toMatchObject({ title: 'Push it', purpose: 'rollback' });
    expect(step(now, 'check')).toMatchObject({ intent: 'Read the uptime' });
    expect(step(now, 'check').settings).toEqual({ become_user: 'oper' });
    expect(now.flow.runtime).toEqual({ credentials: ['edge-ssh'] });
    expect(now.decisions).toEqual(doc(upgrade(BASE)).decisions);
    for (const c of ['# Upgrade of the edge', '# only in', '# end of', '# asks nothing'])
      expect(m.text.split(c)).toHaveLength(2);
  });

  it('asks only about what both changed, and a choice finds its place', () => {
    const [ours, theirs] = [
      patch(BASE, 'push', { title: 'Mine' }),
      patch(moved, 'push', { title: 'Yours' }),
    ];
    const { conflicts } = merge(BASE, ours, theirs).merge;
    expect(conflicts.map((c) => c.id)).toEqual([`node:${id(4)}:title`]);
    // A choice about the format of an earlier version of the merge is no harm.
    const choices: Record<string, MergeSide> = {
      format: 'theirs',
      [`node:${id(4)}:title`]: 'theirs',
    };
    const m = merge(BASE, ours, theirs, choices);
    expect(step(m.text, 'push').title).toBe('Yours');
    const state = { file: 'edge.flow.yaml', base: BASE, ours, theirs, choices, at: '' };
    expect(otherSides(state, m.text)).toEqual([]);
    expect(otherSides(state, merge(BASE, ours, theirs).text)).toMatchObject([{ side: 'ours' }]);
  });

  it('a step tested before is no question when the flow moved on since', () => {
    const later = BASE.replace('version: 3', 'version: 7').replace('title: Push', 'title: Push it');
    const theirs = upgrade(BASE.replace('version: 3', 'version: 5'));
    const m = merge(BASE, later, theirs);
    expect(m.merge.conflicts).toEqual([]);
    expect(step(m.text, 'check')).toMatchObject({ status: 'tested', tested: { flow_version: 5 } });
    // Each side upgraded on its own.
    expect(merge(BASE, upgrade(later), theirs).merge.conflicts).toEqual([]);
  });

  it('a flow written by key is matched to the one that got its IDs with the upgrade', () => {
    const theirs = upgrade(completeIds(HAND, ctx.newId).text);
    const ours = HAND.replace('title: Verify sync', 'title: Verify the sync');
    for (const m of [merge(HAND, ours, theirs), merge(HAND, theirs, ours)]) {
      expect(m.merge.conflicts).toEqual([]);
      const want = doc(theirs.replace('title: Verify sync', 'title: Verify the sync'));
      expect(doc(m.text)).toEqual(want);
    }
  });

  it('merges documents alone the same way, and leaves the given ones as they are', () => {
    const three = [BASE, stayed, moved].map(doc) as [FlowDocument, FlowDocument, FlowDocument];
    const before = structuredClone(three);
    expect(mergeFlows(...three).doc).toEqual(merge(BASE, stayed, moved).merge.doc);
    expect(three).toEqual(before);
  });

  it('merges a file that takes no edit, by an anchor in the way', () => {
    const anchored = stayed
      .replace('keywords: {become_user: oper}', 'keywords: &who {become_user: oper}')
      .replace(
        'settings: {credential: edge-ssh}',
        'impl: {kind: module, ref: a.b.c, keywords: *who}',
      );
    const m = mergeFlowTexts(BASE, anchored, moved);
    if (m.kind === 'merged') expect(step(m.text, 'check').intent).toBe('Read the uptime');
    else expect(m.why).toContain('could not be written');
  });

  it('a format newer than this one is not merged by steps', () => {
    const newer = moved.replace('schema_version: 2', 'schema_version: 3');
    expect(mergeFlowTexts(BASE, stayed, newer)).toMatchObject({ kind: 'not-flows' });
    const m = mergeFlows(doc(BASE), doc(stayed), doc(newer));
    expect(m.conflicts.map((c) => c.kind)).toEqual(['format']);
  });
});
