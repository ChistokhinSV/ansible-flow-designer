// AFD-459: an end's result label and the mark on a step that verifies a recovery: where each may
// be set, what the flow check says, and how a node reads with them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeFlow } from '../../../src/core/ai/describe';
import { CommandError, planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { purposeOf } from '../../../src/core/flow/format';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { subLine } from '../../../src/core/view/nodeFace';

const REPO = join(__dirname, '../../..');
const FLOW = readFileSync(join(REPO, 'test/fixtures/engine/routing-ports.flow.yaml'), 'utf8');
const doc = (text: string) => parseFlow(text).doc as FlowDocument;
const all = (d: FlowDocument): FlowNode[] => [...buildModel(d).nodes.values()].map((n) => n.node);
const base = all(doc(FLOW));
const pick = (test: (n: FlowNode) => boolean, what: string): FlowNode => {
  const found = base.find(test);
  if (!found) throw new Error(`the example flow has no ${what}`);
  return found;
};
const top = new Set(doc(FLOW).nodes.map((n) => n.id));
const END = pick((n) => n.type === 'end' && top.has(n.id), 'top-level end');
const ROLLBACK = pick((n) => purposeOf(n) === 'rollback', 'rollback step');
const TASK = pick((n) => n.type === 'task' && !purposeOf(n), 'plain task');
const update = (text: string, id: string, patch: Record<string, unknown>) =>
  planCommand(text, { kind: 'updateNode', id, patch }, { newId: createIdFactory() }).text;
const node = (text: string, id: string) => all(doc(text)).find((n) => n.id === id) as FlowNode;
const codes = (text: string) => validateFlow(doc(text)).findings.map((f) => f.code);

describe('an end’s result label', () => {
  it('is set on an end, trimmed, removed when blank, and refused elsewhere or when long', () => {
    let text = update(FLOW, END.id, { result: ' upgraded ' });
    expect(node(text, END.id).result).toBe('upgraded');
    expect(subLine(node(text, END.id))).toContain('upgraded');
    expect(codes(text)).not.toContain('result-not-shown');
    expect(validateFlow(doc(text)).findings.filter((f) => f.code === 'schema')).toEqual([]);
    text = update(text, END.id, { result: '  ' });
    expect(node(text, END.id)).not.toHaveProperty('result');
    expect(() => update(FLOW, TASK.id, { result: 'upgraded' })).toThrowError(CommandError);
    expect(() => update(FLOW, END.id, { result: 'x'.repeat(41) })).toThrowError(/at most 40/);
    expect(() => update(FLOW, END.id, { result: 'two\nlines' })).toThrowError(/one line/);
  });

  it('written by hand on a step is a warning', () => {
    const d = doc(FLOW);
    (all(d).find((n) => n.id === TASK.id) as FlowNode).result = 'upgraded';
    const found = validateFlow(d).findings.filter((f) => f.code === 'result-not-shown');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'warning', node: TASK.id });
  });
});

describe('a step that verifies the recovery', () => {
  it('a flow that rolls back and checks nothing afterwards gets one note, gone once a step is marked', () => {
    const notes = validateFlow(doc(FLOW)).findings.filter(
      (f) => f.code === 'rollback-not-verified',
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ severity: 'info', node: ROLLBACK.id });
    const text = update(FLOW, TASK.id, { verifies_recovery: true });
    expect(node(text, TASK.id).verifies_recovery).toBe(true);
    expect(subLine(node(text, TASK.id))).toContain('verifies recovery');
    expect(describeFlow(buildModel(doc(text)), [], 'r1')).toContain('verifies the recovery');
    // AFD-560: a step before the rollback, or inside it, verifies no recovery, and the note says which.
    const said = (d: FlowDocument) =>
      validateFlow(d).findings.find((f) => f.code === 'rollback-not-verified')?.message;
    expect(said(doc(text))).toContain('does not come after it');
    const id = createIdFactory();
    const check = { ...TASK, id: id(), key: 'check-after', verifies_recovery: true } as FlowNode;
    const after = doc(FLOW);
    const wire = after.edges.find(
      (e) => e.from.node === ROLLBACK.id && e.from.port === 'ok_hosts',
    ) as FlowDocument['edges'][number];
    after.nodes.push(check);
    after.edges.push({ id: id(), from: { node: check.id, port: 'ok_hosts' }, to: wire.to });
    wire.to = { node: check.id, port: 'in' };
    expect(said(after)).toBeUndefined();
    const inside = doc(FLOW);
    const rollback = inside.nodes.find((n) => n.id === ROLLBACK.id) as FlowNode;
    rollback.type = 'subflow';
    rollback.subflow = { nodes: [check], edges: [] };
    expect(said(inside)).toContain('outside its subflow');
    // Taken off again: the key goes, it is not written as false.
    const off = update(text, TASK.id, { verifies_recovery: false });
    expect(node(off, TASK.id)).not.toHaveProperty('verifies_recovery');
    expect(codes(off)).toContain('rollback-not-verified');
  });

  it('is refused on a node that checks nothing, and warned about when written by hand', () => {
    expect(() => update(FLOW, END.id, { verifies_recovery: true })).toThrowError(CommandError);
    const d = doc(FLOW);
    (all(d).find((n) => n.id === END.id) as FlowNode).verifies_recovery = true;
    expect(validateFlow(d).findings.map((f) => f.code)).toContain('verifies-not-step');
  });

  it('AFD-476: a step that verifies the change is marked, said, and taken off', () => {
    const text = update(FLOW, TASK.id, { verifies_change: true });
    expect(node(text, TASK.id).verifies_change).toBe(true);
    expect(subLine(node(text, TASK.id))).toContain('verifies change');
    expect(describeFlow(buildModel(doc(text)), [], 'r1')).toContain('verifies the change');
    const off = update(text, TASK.id, { verifies_change: null });
    expect(node(off, TASK.id)).not.toHaveProperty('verifies_change');
    expect(() => update(FLOW, END.id, { verifies_change: true })).toThrowError(CommandError);
    const d = doc(FLOW);
    (all(d).find((n) => n.id === END.id) as FlowNode).verifies_change = true;
    expect(
      validateFlow(d).findings.some(
        (f) => f.code === 'verifies-not-step' && /verifies a change/.test(f.message),
      ),
    ).toBe(true);
  });
});
