// AFD-514, AFD-508: a flow kept as JSON stays JSON, and an edit changes only what it is about.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { completeIds } from '../../../src/core/flow/completeIds';
import { createIdFactory, type IdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { planSave } from '../../../src/core/flow/save';
import type { FlowDocument } from '../../../src/core/flow/types';
import { applyEdits } from '../../../src/core/yaml';
import { readExample } from './helpers';

const data = parse(readExample('os-upgrade.flow.yaml')) as FlowDocument;
const LAYOUTS: [string, string][] = [
  ['indented', `${JSON.stringify(data, null, 2)}\n`],
  ['tabs, no last newline', JSON.stringify(data, null, '\t')],
  ['one line', JSON.stringify(data)],
];
const model = buildModel(data);
const byKey = (key: string) =>
  [...model.nodes.values()].find((e) => e.node.key === key)?.node.id as string;
const wire = data.edges?.[0]?.id as string;
const [stage, verify, upgrade] = ['stage-image', 'verify-version', 'upgrade-os'].map(byKey) as [
  string,
  string,
  string,
];

const COMMANDS: FlowCommand[] = [
  {
    kind: 'updateNode',
    id: stage,
    patch: { title: 'New "title": x', intent: 'line 1\nline 2 # x' },
  },
  { kind: 'updateNode', id: stage, patch: { settings: { retries: 3, delay: 1 } } },
  { kind: 'updateNode', id: stage, patch: { inputs: { zz: { type: 'string', default: '0600' } } } },
  {
    kind: 'setBinding',
    id: stage,
    impl: {
      kind: 'module',
      ref: 'ansible.builtin.copy',
      params: { dest: '/tmp/a', mode: '0600', list: [1, 'yes', { a: null }], empty: {} },
      register: 'one_result',
    },
  },
  { kind: 'setBinding', id: stage, impl: null },
  { kind: 'deleteNode', id: stage },
  { kind: 'deleteNode', id: upgrade },
  { kind: 'deleteNodes', ids: [...model.nodes.keys()].slice(-3) },
  { kind: 'deleteNodes', ids: [stage, verify], heal: true },
  { kind: 'deleteNodes', ids: [upgrade, stage], heal: true },
  { kind: 'disconnect', edge: wire },
  { kind: 'addNode', type: 'task', title: 'Third' },
  { kind: 'addNode', type: 'task', title: 'Third', insertOn: wire },
  { kind: 'moveNodes', positions: { [stage]: { x: 10, y: 20 }, [verify]: { x: 30, y: 40 } } },
  { kind: 'unplaceNodes', ids: Object.keys(data.layout ?? {}).slice(-3) },
  { kind: 'setDisabled', ids: [stage], disabled: true },
  { kind: 'updateFlow', patch: { name: 'Other: name', goal: 'a\nb' } },
];

describe.each(LAYOUTS)('a flow kept as JSON (%s)', (_, text) => {
  it.each(COMMANDS.map((c) => [`${c.kind} ${JSON.stringify(c).slice(0, 90)}`, c] as const))(
    '%s',
    (_name, cmd) => {
      const ids = (): { newId: IdFactory } => {
        let n = 0;
        return { newId: () => `01JW${String(++n).padStart(22, '0')}` };
      };
      const r = planCommand(text, cmd, ids());
      expect(applyEdits(text, r.edits)).toBe(r.text);
      // The same as in the YAML file, and still JSON for the tools that read it as such.
      const yaml = planCommand(readExample('os-upgrade.flow.yaml'), cmd, ids());
      expect(JSON.parse(r.text)).toEqual(parse(yaml.text));
      expect(r.text.endsWith('\n')).toBe(text.endsWith('\n'));
    },
  );

  it('the version bump on save and Complete IDs write JSON', () => {
    const goal = planCommand(
      text,
      { kind: 'updateFlow', patch: { goal: 'Other' } },
      { newId: createIdFactory() },
    ).text;
    const saved = applyEdits(goal, planSave(goal, text, text).edits);
    expect(JSON.parse(saved).flow.version).toBe(data.flow.version + 1);
    const bare = text.replace(/"id": ?"[^"]*",\s*/g, '');
    const done = completeIds(bare, createIdFactory());
    expect(JSON.parse(done.text).nodes[0].id).toMatch(/^[0-9A-Z]{26}$/);
  });
});

it('a deleted wire takes only its own lines', () => {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  const r = planCommand(text, { kind: 'disconnect', edge: wire }, { newId: createIdFactory() });
  const left = r.text.split('\n');
  expect(text.split('\n').length - left.length).toBe(11);
});
