// AFD-476: what is known of each device's effect after a run: the contract's cases hold, so the
// server and the designer say the same thing.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { FlowDocument } from '../../../src/core/flow/types';
import { EFFECTS, type Effect, effectText, hostEffects } from '../../../src/core/run/effect';
import type { RunSummary } from '../../../src/core/run/events';
import type { HostOutcome } from '../../../src/core/run/outcome';

const dir = join(__dirname, '../../../contract');
const contract = JSON.parse(readFileSync(join(dir, 'effect.json'), 'utf8')) as {
  codes: { code: string; says: string }[];
  flow: string;
  cases: {
    name: string;
    mode: 'check' | 'real';
    summary: Record<string, Record<string, unknown> | undefined>;
    host: { outcome: HostOutcome['outcome']; step?: string } & Partial<HostOutcome>;
    effect: Effect;
  }[];
};
const doc = parse(readFileSync(join(dir, contract.flow), 'utf8')) as FlowDocument;
const id = (key: string) => {
  const node = doc.nodes.find((n) => n.key === key);
  if (!node) throw new Error(`no step ${key}`);
  return node.id;
};
const byId = (byKey: Record<string, unknown> | undefined) =>
  byKey && Object.fromEntries(Object.entries(byKey).map(([k, v]) => [id(k), v]));

describe('the effect on each device (contract/effect.json)', () => {
  it('lists the codes and words the contract lists, in its order', () => {
    expect(contract.codes.map((c) => c.code)).toEqual([...EFFECTS]);
    expect(contract.codes.map((c) => effectText(c.code as Effect))).toEqual(
      contract.codes.map((c) => c.says),
    );
  });

  for (const c of contract.cases)
    it(c.name, () => {
      const s = c.summary;
      const summary = {
        outcome: {},
        failures: [],
        unreachable: [],
        hosts: ['fw-01'],
        stoppedEarly: false,
        nodes: byId(s.nodes) ?? {},
        ...(s.changed ? { changed: byId(s.changed) } : {}),
        ...(s.skipped ? { skipped: byId(s.skipped) } : {}),
        ...(s.timings ? { timings: byId(s.timings) } : {}),
      } as RunSummary;
      const { step, ...rest } = c.host;
      const host = {
        name: 'fw-01',
        ...rest,
        ...(step ? { step: { id: id(step), key: step, title: step } } : {}),
      };
      expect(hostEffects(doc, summary, c.mode)(host)).toBe(c.effect);
    });
});
