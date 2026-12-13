// AFD-440: what a flow asks of its authors. A flow may take Ansible's own behaviour as meant for
// a step's unwired fail port (the host stops), so an imported playbook is not covered in warnings.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';

const ROOT = join(__dirname, '../../..');
const SEG = readFileSync(join(ROOT, 'test/fixtures/engine/approval-segments.flow.yaml'), 'utf8');
const ctx = { newId: createIdFactory() };
const docOf = (text: string) => parse(text) as FlowDocument;
const open = (text: string) => {
  const doc = docOf(text);
  const keys = new Map(doc.nodes.map((n) => [n.id, n.key]));
  return openFailPorts(buildModel(doc)).map((p) => `${keys.get(p.node)}.${p.port}`);
};
const set = (text: string, policy: Record<string, string | null> | null) =>
  planCommand(text, { kind: 'updateFlow', patch: { policy } as never }, ctx).text;

describe('flow policy for unwired fail ports', () => {
  // The fixture's steps are wired; leave one step's failure and the approval's timeout unwired.
  const doc = docOf(SEG);
  doc.edges = doc.edges.filter(
    (e) => !(e.from.port === 'failed_hosts' || e.from.port === 'timeout'),
  );
  const loose = JSON.stringify(doc);

  it('by default every unwired fail port is open', () => {
    expect(open(loose)).toEqual(
      expect.arrayContaining(['change.failed_hosts', 'check.failed_hosts', 'gate.timeout']),
    );
  });

  it("stop: a step's unwired fail port is not reported; an approval's still is", () => {
    const stop = docOf(loose);
    stop.flow.policy = { fail_ports: 'stop' };
    const text = JSON.stringify(stop);
    expect(open(text)).toEqual(['gate.timeout']);
    const codes = validateFlow(stop).findings.filter((f) => f.code === 'open-fail-port');
    expect(codes.map((f) => f.port)).toEqual(['timeout']);
  });

  it('the setting is one edit, kept in the schema, and goes back to the default', () => {
    const stop = set(SEG, { fail_ports: 'stop' });
    expect(docOf(stop).flow.policy).toEqual({ fail_ports: 'stop' });
    expect(createSchemaValidator()(docOf(stop))).toEqual([]);
    const both = set(stop, { reasons: 'required' });
    expect(docOf(both).flow.policy).toEqual({ fail_ports: 'stop', reasons: 'required' });
    expect(docOf(set(both, { fail_ports: null })).flow.policy).toEqual({ reasons: 'required' });
    expect(docOf(set(both, null)).flow.policy).toBeUndefined();
    expect(() => set(SEG, { fail_ports: 'ignore' })).toThrow(/policy\.fail_ports/);
  });
});
