// AFD-471: Binding said "an input without a source" of an input whose default gives it a value. The
// Checks list and the flow check ask the same question, so their answers are compared here.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checklist } from '../../../src/core/catalog/draft';
import { parseFlow } from '../../../src/core/flow/document';
import { buildModel } from '../../../src/core/flow/model';
import { scriptRunsText, worksInBatches } from '../../../src/core/flow/scriptFields';
import type { ContractField, FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';

const SAMPLE = parseFlow(readFileSync('samples/device-report.flow.yaml', 'utf8'))
  .doc as FlowDocument;
const facts = (doc: FlowDocument) => doc.nodes.find((n) => n.key === 'facts') as FlowNode;

/** Device report with `device` of its step given as said. */
function withDevice(field: ContractField): FlowDocument {
  const doc = structuredClone(SAMPLE);
  const step = facts(doc);
  step.inputs = { ...step.inputs, device: field };
  return doc;
}
const about = (doc: FlowDocument) =>
  checklist(buildModel(doc), facts(doc), {}).filter((i) => i.text.startsWith('device '));
const unfed = (doc: FlowDocument) =>
  validateFlow(doc).findings.filter((f) => f.code === 'input-unfed' && f.subject === 'device');

describe('an input and its source (AFD-471)', () => {
  it('device of the Device report sample has its default', () => {
    expect(about(SAMPLE)).toEqual([{ state: 'ok', text: 'device has a default' }]);
  });

  it.each<[string, ContractField, boolean]>([
    ['a text', { type: 'string', default: 'fw-01' }, true],
    ['false', { type: 'boolean', default: false }, true],
    ['0', { type: 'integer', default: 0 }, true],
    ['an empty text', { type: 'string', default: '' }, true],
    ['a source', { type: 'string', from: 'flow.site' }, true],
    ['nothing', { type: 'string' }, false],
    ['a default without a value', { type: 'string', default: null }, false],
    ['an empty source', { type: 'string', from: '' }, false],
    // The flow check asks no source of these either.
    ['nothing, for an optional input', { type: 'string', optional: true }, true],
    ['nothing, for a list of hosts', { type: 'host_list' }, true],
  ])('%s: Binding and the flow check agree', (_name, field, fed) => {
    const doc = withDevice(field);
    expect(about(doc).map((i) => i.state)).toEqual([fed ? 'ok' : 'warn']);
    expect(unfed(doc)).toHaveLength(fed ? 0 : 1);
  });

  it('a name set outside the flow is a source', () => {
    const doc = withDevice({ type: 'string' });
    doc.flow.external_vars = { device: 'set in the inventory' };
    expect(about(doc)[0]?.state).toBe('ok');
    expect(unfed(doc)).toEqual([]);
  });
});

describe('how often a run-once script runs (AFD-471)', () => {
  const once = (doc: FlowDocument) => {
    const step = doc.nodes.find((n) => n.key === 'window') as FlowNode;
    return scriptRunsText(step.impl ?? {}, worksInBatches(buildModel(doc), step));
  };

  it('once, and once per batch with serial', () => {
    expect(once(SAMPLE)).toMatch(/controller once, for all the devices/);
    const doc = structuredClone(SAMPLE);
    const step = doc.nodes.find((n) => n.key === 'window') as FlowNode;
    step.settings = { serial: 2 };
    expect(once(doc)).toMatch(/controller once per batch/);
    step.impl = { ...step.impl, params: {} } as FlowNode['impl'];
    expect(once(doc)).toMatch(/once per batch, on the first device/);
    step.impl = { ...step.impl, keywords: {} } as FlowNode['impl'];
    expect(once(doc)).not.toMatch(/batch/);
  });

  it('also inside a subflow run in batches', () => {
    const doc = structuredClone(SAMPLE);
    const step = doc.nodes.find((n) => n.key === 'window') as FlowNode;
    doc.nodes = [
      ...doc.nodes.filter((n) => n !== step),
      {
        id: '01MAC1V0MAYGE10KQXST8Z94ZZ',
        key: 'rolling',
        type: 'subflow',
        title: 'Rolling',
        settings: { rolling: '25%' },
        subflow: { nodes: [step] },
      },
    ];
    expect(once({ ...doc, nodes: [...doc.nodes, step] })).toMatch(/once per batch/);
  });
});
