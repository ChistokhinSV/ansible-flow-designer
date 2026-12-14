// AFD-450: generated files edited by hand, with the steps in each, and overwriting one of them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planGenerated } from '../../../src/core/engine/writePlan';
import { parseFlow } from '../../../src/core/flow/document';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument } from '../../../src/core/flow/types';
import { messageProblem } from '../../../src/core/messageCheck';
import type { WebviewMessage } from '../../../src/core/protocol';
import { handEditOf, handEdits } from '../../../src/core/view/handEdits';

const schema = createSchemaValidator();
// A flow with a subflow level: its code is two files.
const text = readFileSync(
  join(__dirname, '../../fixtures/drift/flows/edge-drift/edge-drift.flow.yaml'),
  'utf8',
);
const doc = parseFlow(text).doc as FlowDocument;
const dirOf = (entries: Record<string, string>) => ({
  read: async (name: string) => entries[name],
  list: async () => Object.keys(entries),
});
const plan = (entries: Record<string, string>, force?: boolean | string[]) =>
  planGenerated(text, schema, dirOf(entries), { source: 'edge-drift.flow.yaml', force });
const edit = (t: string) => `${t}# changed by hand\n`;

describe('generated files edited by hand (AFD-450)', () => {
  it('a file names every step whose play is in it; an untouched file is not listed', async () => {
    const clean = await plan({});
    const current = Object.fromEntries(clean.write.map((f) => [f.name, f.text]));
    const names = Object.keys(current);
    expect(names.length).toBeGreaterThan(1);
    const [root, level] = names as [string, string];
    expect(handEdits(await plan(current))).toEqual([]);

    const edited = await plan({ ...current, [root]: edit(current[root] as string) });
    const found = handEdits(edited);
    expect(found.map((e) => e.name)).toEqual([root]);
    // The root playbook holds the top level's steps: more than one, each a node of the flow.
    const top = new Set(doc.nodes.map((n) => n.id));
    expect(found[0]?.nodes.length).toBeGreaterThan(1);
    expect(found[0]?.nodes.every((id) => top.has(id))).toBe(true);
    const [first, second] = (found[0]?.nodes ?? []) as [string, string];
    expect(handEditOf(found, first)?.name).toBe(root);
    expect(handEditOf(found, second)?.name).toBe(root);
    // A step whose play is in another file is not marked.
    const inner = Object.entries(clean.result?.plays ?? {}).find(([, p]) => p.file === level)?.[0];
    expect(inner && handEditOf(found, inner)).toBeUndefined();
  });

  it('Overwrite writes the one file and leaves another edited file alone', async () => {
    const clean = await plan({});
    const current = Object.fromEntries(clean.write.map((f) => [f.name, f.text]));
    const [root, level] = Object.keys(current) as [string, string];
    const both = {
      ...current,
      [root]: edit(current[root] as string),
      [level]: edit(current[level] as string),
    };
    expect((await plan(both)).kept).toEqual([root, level]);
    const one = await plan(both, [root]);
    expect(one.write.map((f) => f.name)).toEqual([root]);
    expect(one.write[0]?.text).toBe(current[root]);
    expect(one.kept).toEqual([level]);
    const all = await plan(both, true);
    expect([all.write.length, all.kept]).toEqual([2, []]);
  });

  it('the designer names a file of generated/, never a path', () => {
    const ask = (file: unknown, action: unknown = 'diff') =>
      messageProblem({ type: 'handEdit', action, file } as unknown as WebviewMessage);
    expect(ask('edge-baseline.yml')).toBeUndefined();
    expect(ask('edge-baseline.push-baseline.yml', 'overwrite')).toBeUndefined();
    expect(ask('../edge-baseline.yml')).toBe('handEdit: bad file');
    expect(ask('sub/edge-baseline.yml')).toBe('handEdit: bad file');
    expect(ask('edge-baseline.yml', 'delete')).toBe('handEdit: bad file');
  });
});
