// AFD-450: generated files edited by hand, with the steps in each, and overwriting one of them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { handEditFinding, planGenerated } from '../../../src/core/engine/writePlan';
import { planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument } from '../../../src/core/flow/types';
import { messageProblem } from '../../../src/core/messageCheck';
import type { WebviewMessage } from '../../../src/core/protocol';
import { factsLine, flowFacts, repoState } from '../../../src/core/view/flowFacts';
import { handEditOf, handEdits, openHandEdits } from '../../../src/core/view/handEdits';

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

  // AFD-451
  describe('kept with a reason', () => {
    const planOf = (flow: string, entries: Record<string, string>) =>
      planGenerated(flow, schema, dirOf(entries), { source: 'edge-drift.flow.yaml' });
    const factsOf = (flow: string, entries: Record<string, string>) =>
      flowFacts(flow, schema, dirOf(entries), { source: 'edge-drift.flow.yaml' });
    /** The flow with the decision an Accept command writes for `finding`. */
    const keeping = (finding: string) => {
      return planCommand(
        text,
        { kind: 'acceptFinding', finding, reason: 'A vendor workaround', by: 'Dana Whitfield' },
        { newId: createIdFactory() },
      ).text;
    };

    it('a kept file stops warning and no longer counts; saving still leaves it alone', async () => {
      const clean = await plan({});
      const current = Object.fromEntries(clean.write.map((f) => [f.name, f.text]));
      const [root] = Object.keys(current) as [string];
      const edited = { ...current, [root]: edit(current[root] as string) };
      const before = await planOf(text, edited);
      expect(before.edits).toHaveLength(1);
      const finding = before.edits[0]?.finding as string;
      expect(finding).toMatch(new RegExp(`^code:hand-edit:${root.replace('.', '\\.')}:`));
      expect((await factsOf(text, edited)).code).toBe('edited by hand');

      const kept = keeping(finding);
      // The decision changes the flow's text, not what the file is checked against.
      const after = await planOf(kept, edited);
      expect(after.kept).toEqual([root]);
      expect(after.write.map((f) => f.name)).not.toContain(root);
      expect(after.edits[0]).toMatchObject({
        name: root,
        finding,
        accepted: { reason: 'A vendor workaround', by: 'Dana Whitfield' },
      });
      expect(openHandEdits(handEdits(after))).toEqual([]);
      const facts = await factsOf(kept, edited);
      expect(facts).toMatchObject({ kept: [], keptOk: [root] });
      expect(facts.code).not.toBe('edited by hand');
      expect(factsLine(facts)).toContain('code edited by hand, kept');
      expect(repoState([facts]).editedByHand).toBe(0);
    });

    it('a later edit to the file brings the card back; so does a change to its steps', async () => {
      const clean = await plan({});
      const current = Object.fromEntries(clean.write.map((f) => [f.name, f.text]));
      const [root] = Object.keys(current) as [string];
      const once = edit(current[root] as string);
      const nodes = (await planOf(text, { ...current, [root]: once })).edits[0]?.nodes ?? [];
      const kept = keeping(handEditFinding(root, once, nodes));
      expect((await planOf(kept, { ...current, [root]: once })).edits[0]?.accepted).toBeTruthy();
      const again = await planOf(kept, { ...current, [root]: edit(once) });
      expect(again.edits[0]?.accepted).toBeUndefined();
      expect((await factsOf(kept, { ...current, [root]: edit(once) })).code).toBe('edited by hand');
      // The same text with another set of steps is another finding.
      expect(handEditFinding(root, once, nodes.slice(1))).not.toBe(
        handEditFinding(root, once, nodes),
      );
      // Line endings alone are not an edit (a checkout on Windows).
      expect(handEditFinding(root, once.replaceAll('\n', '\r\n'), nodes)).toBe(
        handEditFinding(root, once, nodes),
      );
    });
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
