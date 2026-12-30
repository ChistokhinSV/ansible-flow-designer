// Imports whose hosts take different ways: a pause that goes on by itself (AFD-562), blocks in a rescue
// (AFD-562), an end of the play only some hosts come to (AFD-562).
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import { flowText } from '../../../src/core/flow/text';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { importPlaybook } from '../../../src/core/import/playbook';
import { readPlaybook } from '../../../src/core/import/source';
import { simulateRun } from '../../../src/core/scenario/simulate';

const schema = createSchemaValidator();

async function load(files: Record<string, string>) {
  const io = { read: async (p: string) => files[p], list: async () => [] };
  const read = await readPlaybook(io, 'p.yml');
  if (!read.playbook) throw new Error(read.notes.join('\n'));
  const { doc: made, notes } = importPlaybook(read.playbook, {
    key: 'imported',
    newId: createIdFactory(),
    generatedDir: 'g',
  });
  const doc = parse(flowText(made)) as FlowDocument;
  const errors = validateFlow(doc, schema(doc)).findings.filter((f) => f.severity === 'error');
  expect(errors.map((f) => f.message)).toEqual([]);
  return { doc, notes };
}
const all = (doc: FlowDocument) => [...buildModel(doc).nodes.values()].map((n) => n.node);
const node = (doc: FlowDocument, key: string) => all(doc).find((n) => n.key === key) as FlowNode;
/** `web/check/gate`: a step as a scenario names it. */
const pathOf = (doc: FlowDocument, n: FlowNode): string => {
  const { nodes } = buildModel(doc);
  const up = nodes.get(nodes.get(n.id)?.level ?? '')?.node;
  return up ? `${pathOf(doc, up)}/${n.key}` : n.key;
};
const play = (hosts: string, tasks: string) =>
  `- name: ${hosts}\n  hosts: ${hosts}\n  gather_facts: false\n  tasks:\n${tasks}`;
const task = (name: string) => `    - name: ${name}\n      command: work\n`;

function run(doc: FlowDocument, force: Record<string, Record<string, string[]>>) {
  const { summary } = simulateRun(doc, {
    inputs: { devices: ['h1', 'h2'] },
    groups: { web: ['h1', 'h2'] },
    force: force as never,
  });
  return (key: string) =>
    [...new Set(Object.values(summary?.nodes[node(doc, key).id] ?? {}).flat())].sort();
}

describe('a pause with a prompt (AFD-562)', () => {
  const pause = (args: string, more = '') =>
    load({
      'p.yml': play('all', `    - name: Wait\n      pause:\n        prompt: Mind\n${args}${more}`),
    });

  it.each(['seconds: 30', 'minutes: 1', 'seconds: "{{ settle }}"'])(
    'that has a time (%s) stays a pause: nobody has to approve it',
    async (time) => {
      const { doc } = await pause(`        ${time}\n`);
      expect(node(doc, 'wait')).toMatchObject({
        type: 'task',
        impl: { ref: 'ansible.builtin.pause', params: { prompt: 'Mind' } },
      });
    },
  );

  it('that waits for a person is an approval, and says what it does not keep', async () => {
    const { doc, notes } = await pause('        echo: false\n', '      register: answer\n');
    expect(node(doc, 'wait').type).toBe('approval');
    expect(notes).toContain('wait: echo has no place in a flow and was left out.');
    expect(notes.join('\n')).toMatch(/wait: nothing is registered as answer/);
  });
});

describe('a block in a rescue (AFD-562)', () => {
  const window = (inner: string, always = true) =>
    play(
      'all',
      `    - name: Window
      block:
        - name: Change
          command: work
      rescue:
        - name: Roll back
          block:
            - name: Put back
              command: work
          ${inner}:
            - name: Inner
              command: work
${always ? '      always:\n        - name: Unlock\n          command: work\n' : ''}`,
    );

  it('with always steps: a host that fails in it runs both, then fails', async () => {
    const { doc } = await load({ 'p.yml': window('always') });
    const at = run(doc, {
      'window/change': { failed: ['h1', 'h2'] },
      'roll-back/put-back': { failed: ['h1'] },
      'roll-back-failed': { true: ['h1'], false: ['h2'] },
      'window-failed': { true: ['h1'], false: ['h2'] },
    });
    expect(at('inner')).toEqual(['h1', 'h2']);
    expect(at('unlock')).toEqual(['h1', 'h2']);
    expect(at('mark-the-failure-of-window')).toEqual(['h1']);
  });

  it('with a rescue: a host it repairs has not failed', async () => {
    const { doc } = await load({ 'p.yml': window('rescue') });
    const at = run(doc, {
      'window/change': { failed: ['h1', 'h2'] },
      'roll-back/put-back': { failed: ['h1', 'h2'] },
      inner: { failed: ['h2'] },
      'window-failed': { true: ['h2'], false: ['h1'] },
    });
    expect(at('unlock')).toEqual(['h1', 'h2']);
    expect(at('mark-the-failure-of-window')).toEqual(['h2']);
  });

  it.each(['always', 'rescue'])('with %s, and no always steps outside', async (inner) => {
    await load({ 'p.yml': window(inner, false) });
  });
});

describe('an end of the play only some hosts come to (AFD-562)', () => {
  const files = (meta: string) => ({
    'p.yml': `${play('all', task('first'))}${play(
      'web',
      `    - include_tasks: check.yml\n      when: inventory_hostname == 'h1'\n${task('change')}${task('after')}`,
    )}${play('all', task('last')).replace('name: all', 'name: again')}`,
    'check.yml': meta,
  });

  it.each([
    ['with a when', "- meta: end_play\n  when: site == 'north'\n"],
    ['without', '- meta: end_play\n'],
    ['beside other tasks', '- command: work\n- meta: end_play\n  when: x\n'],
  ])('ends it for the others too (%s)', async (_, meta) => {
    const { doc } = await load(files(meta));
    const gates = all(doc).filter((n) => n.type === 'decision');
    const others = gates.at(-1) as FlowNode;
    const asked = all(doc).filter((n) => n.impl?.keywords?.run_once);
    const flag = Object.keys(asked[0]?.impl?.params ?? {})[0] as string;
    expect(JSON.stringify(asked.at(-1)?.impl?.params)).toContain(`selectattr('${flag}')`);
    const both = (ended: boolean): Record<string, string[]> => ({ [String(ended)]: ['h1', 'h2'] });
    const way = (ended: boolean) =>
      run(doc, {
        [pathOf(doc, gates[0] as FlowNode)]: { true: ['h1'], false: ['h2'] },
        ...Object.fromEntries(gates.slice(1, -1).map((g) => [pathOf(doc, g), both(ended)])),
        [pathOf(doc, others)]: both(ended),
      });
    expect(way(true)('change')).toEqual([]);
    expect(way(true)('again')).toEqual(['h1', 'h2']);
    if (meta.includes('when')) expect(way(false)('change')).toEqual(['h1', 'h2']);
  });

  it('asks nobody again where every host comes to it, or only a host ends', async () => {
    const one = await load({
      'p.yml': `${play('all', task('first'))}${play('web', `    - meta: end_play\n      when: x\n${task('change')}`)}`,
    });
    expect(all(one.doc).filter((n) => n.type === 'decision')).toHaveLength(1);
    const host = await load(files('- meta: end_host\n  when: x\n'));
    expect(all(host.doc).filter((n) => n.type === 'decision')).toHaveLength(2);
  });

  it('says so where the play runs in batches and only the batch ends', async () => {
    const f = files('- meta: end_batch\n  when: x\n');
    f['p.yml'] = f['p.yml'].replace('hosts: web\n', 'hosts: web\n  serial: 1\n');
    expect((await load(f)).notes.join('\n')).toMatch(/also hosts that go round it/);
  });
});
