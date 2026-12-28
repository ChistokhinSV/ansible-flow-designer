// Round 2 of 2.0 (R2T5-7, R2T5-8, R2T5-14): comments beside the text an edit moves or removes, and
// what a person reads when an anchor stops the edit.
import { describe, expect, it } from 'vitest';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowDocument } from '../../../src/core/flow/types';

const ID = (n: number) => `01JZZZZZZZZZZZZZZZZZZZZ${100 + n}`;
const HEAD = `schema_version: 2
flow:
  id: ${ID(0)}
  key: f
  title: F
  version: 1
  inputs:
    devices:
      type: host_list
`;
const wire = (n: number, from: number, to: number) =>
  `{id: ${ID(n)}, from: {node: ${ID(from)}, port: ok_hosts}, to: {node: ${ID(to)}, port: in}}`;
const step = (n: number, key: string, after = '') => `  - id: ${ID(n)}
    key: ${key}
    type: task
    title: ${key.toUpperCase()}
    impl:
      kind: module
      ref: ansible.builtin.shell
      params:
        cmd: "echo ${key}" # tail ${key}
${after}`;
const flow = (after: string) => `${HEAD}nodes:
  - {id: ${ID(1)}, key: start, type: start, title: Start}
${step(2, 'a')}  # above b
${step(3, 'b', after)}${step(4, 'c')}edges:
  - ${wire(10, 1, 2)}
  - ${wire(11, 2, 3)}
  # why b goes to c
  - ${wire(12, 3, 4)}
`;
const run = (text: string, command: FlowCommand) =>
  planCommand(text, command, { newId: createIdFactory() }).text;
const parsed = (text: string) => parseFlow(text).doc as FlowDocument;

describe('a comment at the end of a step', () => {
  it.each([
    ['in line with its keys', '    # note\n', 0],
    ['with a blank line before', '\n    # note\n', 0],
    ['deeper', '      # note\n', 0],
    ['in line with the steps: it is of the next one', '  # note\n', 1],
    ['of its own, then of the next', '    # own\n\n  # note\n', 1],
    ['at the start of the line', '# note\n', 1],
  ])('%s: Delete and Extract work, other steps stay', (_, note, left) => {
    for (const text of [flow(note), flow(note).replaceAll('\n', '\r\n')]) {
      const before = parsed(text);
      const rest = (d: FlowDocument) => d.nodes.filter((n) => n.key !== 'b');
      for (const heal of [true, false]) {
        const out = run(text, { kind: 'deleteNodes', ids: [ID(3)], heal });
        expect(rest(parsed(out))).toEqual(rest(before));
        expect(out.match(/# note/g) ?? []).toHaveLength(left);
        expect(out).toContain('tail a');
      }
      const out = run(text, { kind: 'extractSubflow', nodes: [ID(3), ID(4)], title: 'G' });
      expect(parsed(out).nodes[2]?.subflow?.nodes).toEqual(before.nodes.slice(2));
      expect(out.match(/# (note|tail|above|why)/g)).toHaveLength(6);
      expect(out.replaceAll('\r\n', '')).not.toMatch(text.includes('\r') ? /\n/ : /\r/);
    }
  });
});

it('Extract and Dissolve carry the text of the steps, with their comments, and back', () => {
  const text = flow('    # note\n');
  const inside = run(text, { kind: 'extractSubflow', nodes: [ID(3), ID(4)], title: 'G' });
  const group = parsed(inside).nodes[2];
  expect(inside).toContain(`        # above b\n        - id: ${ID(3)}\n          key: b`);
  expect(inside).toContain('cmd: "echo b" # tail b\n          # note\n');
  expect(inside).toContain('# why b goes to c\n');
  const back = run(inside, { kind: 'dissolveSubflow', id: group?.id as string });
  expect(back.slice(0, back.indexOf('edges:'))).toBe(text.slice(0, text.indexOf('edges:')));
  expect(back).toContain('# why b goes to c');
});

it('Dissolve hands the settings of the subflow to steps moved as text', () => {
  const inside = run(flow(''), { kind: 'extractSubflow', nodes: [ID(3), ID(4)], title: 'G' });
  const group = parsed(inside).nodes[2]?.id as string;
  let text = run(inside, { kind: 'updateNode', id: group, patch: { settings: { become: true } } });
  text = run(text, { kind: 'updateNode', id: ID(4), patch: { settings: { retries: 3 } } });
  text = run(text, { kind: 'setDisabled', ids: [group], disabled: true });
  const nodes = parsed(run(text, { kind: 'dissolveSubflow', id: group })).nodes;
  expect(nodes.map((n) => n.settings)).toEqual([
    undefined,
    undefined,
    { become: true },
    { retries: 3, become: true },
  ]);
  expect(nodes.map((n) => !!n.disabled)).toEqual([false, false, true, true]);
});

it('an anchor in the way is named with its step and line', () => {
  const text = flow('    settings: &calm\n      timeout: 5m\n').replace(
    'tail c\n',
    'tail c\n    settings: *calm\n',
  );
  const line = (what: string) => text.split('\n').findIndex((l) => l.includes(what)) + 1;
  const edit = (n: number) => () =>
    run(text, { kind: 'updateNode', id: ID(n), patch: { settings: { timeout: '1m' } } });
  expect(edit(3)).toThrow(`This part of "B" shares its text with another place of the file`);
  expect(edit(3)).toThrow(`(&calm, line ${line('&calm')})`);
  expect(edit(4)).toThrow(`This part of "C" `);
  expect(edit(4)).toThrow(`(*calm, line ${line('*calm')})`);
  expect(parsed(run(text, { kind: 'updateNode', id: ID(3), patch: { title: 'X' } }))).toBeTruthy();
});
