// AFD-474: what a run of a flow may do, read from the flow: the contract's cases hold, so the
// server, the editor and the tools say the same thing.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { FlowDocument } from '../../../src/core/flow/types';
import {
  type FlowImpact,
  IMPACT_CODES,
  impactCodes,
  impactLines,
  impactOf,
  runsForReal,
} from '../../../src/core/run/impact';

const dir = join(__dirname, '../../../contract');
const contract = JSON.parse(readFileSync(join(dir, 'impact.json'), 'utf8')) as {
  codes: { code: string }[];
  cases: {
    flow: string;
    contact: string;
    steps: Record<string, string[]>;
    check: { codes: string[]; lines: string[] };
    real: { codes: string[]; lines: string[] };
  }[];
};
const flow = (path: string) => parse(readFileSync(join(dir, path), 'utf8')) as FlowDocument;
const keys = (impact: FlowImpact) =>
  Object.fromEntries(
    (['mayChange', 'runsInCheck', 'unknown', 'approvalsSkipped', 'unbound'] as const).map((k) => [
      k,
      impact[k].map((s) => s.key),
    ]),
  );

describe('the impact of a flow (contract/impact.json)', () => {
  it('lists the codes the contract lists, in its order', () => {
    expect(contract.codes.map((c) => c.code)).toEqual([...IMPACT_CODES]);
  });

  for (const c of contract.cases)
    it(`${c.flow}: its steps, codes and words`, () => {
      const impact = impactOf(flow(c.flow));
      expect(impact.contact).toBe(c.contact);
      expect(keys(impact)).toEqual(c.steps);
      expect(impactCodes(impact, 'check')).toEqual(c.check.codes);
      expect(impactLines(impact, 'check')).toEqual(c.check.lines);
      expect(impactCodes(impact, 'real')).toEqual(c.real.codes);
      expect(impactLines(impact, 'real')).toEqual(c.real.lines);
    });

  it('never says a run changes nothing: a flow of unbound steps says they are not bound', () => {
    const doc = flow('flows/impact.flow.yaml');
    const bare = { ...doc, nodes: doc.nodes.map((n) => ({ ...n, impl: undefined })) };
    const impact = impactOf(bare);
    expect(impact.contact).toBe('no');
    expect(impactLines(impact, 'check')[0]).toBe(
      'No step is bound to code yet: a run prints TODO for each step',
    );
    for (const mode of ['check', 'real'] as const)
      expect(impactLines(impact, mode).join(' ')).not.toMatch(/changes? nothing/i);
  });

  it('AFD-478: says a script that runs for real in a check once, as the worse of the two', () => {
    const doc = flow('flows/impact.flow.yaml');
    const impact = impactOf({
      ...doc,
      nodes: doc.nodes.map((n) =>
        n.key === 'tidy' && n.impl
          ? { ...n, impl: { ...n.impl, keywords: { check_mode: false } } }
          : n,
      ),
    });
    const check = impactLines(impact, 'check');
    expect(check).toContain(
      'These steps change devices even in a check: Save the running config, Tidy the temp files',
    );
    expect(check.join(' ')).not.toMatch(/cannot be known/);
    // A real run still says that nobody can tell what it does; the lists and codes are as before.
    expect(impactLines(impact, 'real')).toContain(
      'It cannot be known from the flow whether Tidy the temp files changes anything',
    );
    expect(impact.unknown.map((s) => s.key)).toEqual(['tidy']);
    expect(impactCodes(impact, 'check')).toContain('unknown');
  });

  it('a step on the controller does not reach the devices; a playbook may', () => {
    const doc = flow('flows/impact.flow.yaml');
    const local = {
      ...doc,
      nodes: doc.nodes.map((n) =>
        n.impl ? { ...n, impl: { ...n.impl, keywords: { delegate_to: 'localhost' } } } : n,
      ),
    };
    expect(impactOf(local).contact).toBe('no');
    const book = {
      ...local,
      nodes: [
        ...local.nodes,
        {
          id: '01M7IMPACT0000000000000009',
          key: 'book',
          type: 'task',
          title: 'Run the site playbook',
          impl: { kind: 'playbook', ref: 'playbooks/site.yml' },
        },
      ],
    } as FlowDocument;
    const impact = impactOf(book);
    expect(impact.contact).toBe('unknown');
    expect(impact.unknown.map((s) => s.key)).toContain('book');
  });
});

it("AFS-510: a step that takes the run's own mode changes nothing in a check", () => {
  for (const v of ['{{ ansible_check_mode }}', '{{ansible_check_mode|bool}}', true, 'yes'])
    expect([v, runsForReal(v)]).toEqual([v, false]);
  for (const v of [
    '{{ not ansible_check_mode }}',
    '{{ ansible_check_mode and dry }}',
    '{{ ansible_check_mode }}{{ x }}',
    '{{ dry }}',
    false,
    'no',
  ])
    expect([v, runsForReal(v)]).toEqual([v, true]);
});
