// Whole keywords, approval fields and contract fields say what they were made from (`was`): two
// fields left one after the other, before the first came back, wrote over each other, and a task
// meant for localhost ran on every host.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowDocument } from '../../../src/core/flow/types';

const TASK = '01HZ0000000000000000000001';
const GATE = '01HZ0000000000000000000002';
const FLOW = `schema_version: 2
flow:
  id: 01HZ00000000000000000000F0
  key: backup
  name: Backup
  version: 1
nodes:
  - id: ${TASK}
    key: read
    type: task
    title: Read the version
    impl:
      kind: module
      ref: ansible.builtin.ping
      keywords:
        vars:
          site: lab
    inputs:
      site:
        type: string
  - id: ${GATE}
    key: ask
    type: approval
    title: Ask Dana
    approval:
      message: Go on?
edges: []
`;
const ctx = { newId: createIdFactory() };
const flowAfter = (...commands: FlowCommand[]) => {
  const doc = parse(
    commands.reduce((text, c) => planCommand(text, c, ctx).text, FLOW),
  ) as FlowDocument;
  return { task: doc.nodes[0], gate: doc.nodes[1] };
};
const held = { vars: { site: 'lab' } };
const keywords = (next: Record<string, unknown> | null, was: Record<string, unknown> = held) =>
  ({
    kind: 'updateNode',
    id: TASK,
    patch: { keywords: next },
    was: { keywords: was },
  }) as FlowCommand;

describe('a change made before the one beside it came back', () => {
  it('keeps both keywords, both variables, and what was taken out', () => {
    expect(
      flowAfter(
        keywords({ ...held, delegate_to: 'localhost' }),
        keywords({ ...held, run_once: true }),
      ).task?.impl?.keywords,
    ).toEqual({ ...held, delegate_to: 'localhost', run_once: true });
    expect(
      flowAfter(
        keywords({ vars: { site: 'lab', a: '1' } }),
        keywords({ vars: { site: 'lab', b: '2' } }),
        // The one variable the sender knew of goes; the two it had not seen stay.
        keywords(null),
      ).task?.impl?.keywords,
    ).toEqual({ vars: { a: '1', b: '2' } });
    expect(flowAfter(keywords(null)).task?.impl).not.toHaveProperty('keywords');
  });

  it('keeps both approval fields', () => {
    const was = { approval: { message: 'Go on?' } };
    const approval = (fields: object) =>
      ({
        kind: 'updateNode',
        id: GATE,
        patch: { approval: { message: 'Go on?', ...fields } },
        was,
      }) as FlowCommand;
    expect(
      flowAfter(approval({ notify: ['noc'] }), approval({ message: 'Go on now?' })).gate?.approval,
    ).toEqual({ message: 'Go on now?', notify: ['noc'] });
  });

  it('keeps both parts of an input, and does not make again one that is gone', () => {
    const site = (field: object | null, rename?: string) =>
      ({
        kind: 'setContractField',
        target: TASK,
        side: 'inputs',
        name: 'site',
        field: field && { type: 'string', ...field },
        ...(rename ? { rename } : {}),
        was: { type: 'string' },
      }) as FlowCommand;
    expect(
      flowAfter(site({ description: 'Where' }), site({ required: true })).task?.inputs,
    ).toEqual({
      site: { type: 'string', description: 'Where', required: true },
    });
    expect(() => flowAfter(site({}, 'place'), site({ required: true }))).toThrow(/no longer there/);
  });

  it('writes the whole, as before, when an older canvas does not say what it had', () => {
    const whole = (k: object) =>
      ({ kind: 'updateNode', id: TASK, patch: { keywords: k } }) as FlowCommand;
    expect(
      flowAfter(whole({ throttle: 1 }), whole({ run_once: true })).task?.impl?.keywords,
    ).toEqual({
      run_once: true,
    });
  });
});
