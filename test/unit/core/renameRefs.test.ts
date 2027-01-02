// AFD-541: what names a renamed step, flow input or step input follows it, and only that.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { copyNodes } from '../../../src/core/flow/clipboard';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { completeIds } from '../../../src/core/flow/completeIds';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';

const newId = createIdFactory();
const docOf = (text: string) => parse(text) as FlowDocument;
const flow = (...nodes: string[]) =>
  completeIds(
    [
      'schema_version: 2',
      'flow:',
      '  key: edge',
      '  name: Edge',
      '  version: 1',
      '  inputs: {mtu: {type: integer}, mtu_max: {type: integer}}',
      '  outputs: {asked: {type: integer, from: flow.mtu}}',
      'nodes:',
      '- {key: start, type: start, title: Start}',
      ...nodes,
      '',
    ].join('\n'),
    newId,
  ).text;
const node = (text: string, key: string) => {
  const all = (list: FlowNode[]): FlowNode[] =>
    list.flatMap((n) => [n, ...all(n.subflow?.nodes ?? [])]);
  return all(docOf(text).nodes).find((n) => n.key === key) as FlowNode;
};
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, { newId });

const handlers = flow(
  '- {key: push, type: task, title: Push, notify: [reload, save-all]}',
  '- {key: reload, type: task, title: Reload, notified: {}}',
  '- {key: save, type: task, title: Save, notified: {listen: [save-all]}}',
  '- key: inner',
  '  type: subflow',
  '  title: Inner',
  '  subflow:',
  '    nodes:',
  '    - {key: push2, type: task, title: Push 2, notify: [reload]}',
  '    - {key: again, type: task, title: Again, notified: {listen: [reload]}}',
);

describe('a renamed handler', () => {
  it('is notified by its new key; a topic and another level keep theirs', () => {
    const id = node(handlers, 'reload').id;
    const { text } = run(handlers, { kind: 'updateNode', id, patch: { key: 'restart' } });
    expect(node(text, 'push').notify).toEqual(['restart', 'save-all']);
    expect(node(text, 'push2').notify).toEqual(['reload']);
  });

  it('a step that is no handler leaves the topic of its name', () => {
    const text = handlers
      .replace('title: Reload, notified: {}', 'title: Reload')
      .replace('listen: [save-all]', 'listen: [save-all, reload]');
    const id = node(text, 'reload').id;
    const after = run(text, { kind: 'updateNode', id, patch: { key: 'restart' } });
    expect(node(after.text, 'push').notify).toEqual(['reload', 'save-all']);
  });

  it('that takes the name of a topic says so', () => {
    const id = node(handlers, 'reload').id;
    const after = run(handlers, { kind: 'updateNode', id, patch: { key: 'save-all' } });
    expect(after.notes?.join()).toMatch(/Push notifies the topic save-all/);
  });

  it('pasted with a step that notifies it: the copy notifies the copy', () => {
    const doc = docOf(handlers);
    const ids = ['push', 'reload'].map((k) => node(handlers, k).id);
    const both = run(handlers, { kind: 'pasteNodes', text: copyNodes(doc, ids) }).text;
    expect(node(both, 'push-2').notify).toEqual(['reload-2', 'save-all']);
    expect(node(both, 'push').notify).toEqual(['reload', 'save-all']);
    const one = run(handlers, {
      kind: 'pasteNodes',
      text: copyNodes(doc, [node(handlers, 'push').id]),
    }).text;
    expect(node(one, 'push-2').notify).toEqual(['reload', 'save-all']);
  });
});

describe('a renamed input', () => {
  const rename = (text: string, target: string, name = 'mtu', to = 'size') =>
    run(text, {
      kind: 'setContractField',
      target: target === 'flow' ? 'flow' : node(text, target).id,
      side: 'inputs',
      name,
      rename: to,
      field: { type: 'integer' },
    });

  it('of the flow: its readers follow on every level, and a direct read is said', () => {
    const text = flow(
      '- {key: a, type: task, title: A, inputs: {x: {type: integer, from: flow.mtu}, y: {type: integer, from: flow.mtu_max}}}',
      '- {key: b, type: task, title: B, impl: {kind: module, ref: ansible.builtin.debug, params: {msg: "{{ mtu }}"}}}',
      '- {key: c, type: task, title: C, inputs: {mtu: {type: integer, from: flow.mtu}}, impl: {kind: module, ref: ansible.builtin.debug, params: {msg: "{{ mtu }}"}}}',
      '- key: inner',
      '  type: subflow',
      '  title: Inner',
      '  subflow:',
      '    nodes:',
      '    - {key: d, type: task, title: D, inputs: {x: {type: integer, from: flow.mtu}}}',
    );
    const after = rename(text, 'flow');
    expect(docOf(after.text).flow.inputs).toHaveProperty('size');
    expect(docOf(after.text).flow.outputs?.asked?.from).toBe('flow.size');
    expect(node(after.text, 'a').inputs).toMatchObject({
      x: { from: 'flow.size' },
      y: { from: 'flow.mtu_max' },
    });
    expect(node(after.text, 'c').inputs?.mtu?.from).toBe('flow.size');
    expect(node(after.text, 'd').inputs?.x?.from).toBe('flow.size');
    expect(node(after.text, 'b').impl?.params?.msg).toBe('{{ mtu }}');
    expect(after.say).toHaveLength(1);
    expect(after.say?.[0]).toMatch(/^"B": .*still says mtu/);
  });

  const step = (rest: string) =>
    flow(`- {key: a, type: task, title: A, inputs: {mtu: {type: integer}}, ${rest}}`);

  it('of a step: bare expressions and the undo follow', () => {
    const text = step(
      'impl: {kind: module, ref: ansible.builtin.assert, params: {that: [mtu > 1500, "x.mtu == \'mtu\'"], fail_msg: mtu is small}, keywords: {when: mtu is defined}}, undo: {kind: module, ref: acme.net.mtu, params: {value: "{{ mtu }}"}, keywords: {when: mtu > 0}}',
    );
    const a = node(rename(text, 'a').text, 'a');
    expect(a.impl?.params).toEqual({
      that: ['size > 1500', "x.mtu == 'mtu'"],
      fail_msg: 'mtu is small',
    });
    expect(a.impl?.keywords).toEqual({ when: 'size is defined' });
    expect(a.undo).toMatchObject({
      params: { value: '{{ size }}' },
      keywords: { when: 'size > 0' },
    });
    const debug = step('impl: {kind: module, ref: debug, params: {var: mtu}}');
    expect(node(rename(debug, 'a').text, 'a').impl?.params).toEqual({ var: 'size' });
  });

  it('a loop variable of the same name stays, and that is said', () => {
    const text = step(
      'impl: {kind: module, ref: debug, params: {msg: "{{ mtu }}"}, keywords: {loop: [1, 2], loop_control: {loop_var: mtu}}}',
    );
    const after = rename(text, 'a');
    expect(node(after.text, 'a').impl?.params).toEqual({ msg: '{{ mtu }}' });
    expect(after.say?.[0]).toMatch(/still says mtu/);
  });
});
