// What Ansible itself decides about a run's hosts, held against real runs of ansible-core 2.19,
// 2.20 and 2.21: a host it gave up on with another one, a failure the playbook rescued, a device
// that reboots, a target that failed, a task a check skipped.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { optionA } from '../../../src/core/engine/optionA';
import { hostEffects } from '../../../src/core/run/effect';
import { type RunSummary, summarizeRun } from '../../../src/core/run/events';
import { hostOutcomes, outcomeText } from '../../../src/core/run/outcome';
import { runVerdict } from '../../../src/core/run/view';
import { TRUTH_CASES, type TruthCase } from '../../shared/truthCases';

const CORES = ['2.19', '2.20', '2.21'];
const FLOW_HOSTS = ['fw-01', 'fw-02', 'fw-03'];
const eventsOf = (c: TruthCase, core: string) =>
  readFileSync(join(__dirname, `../../fixtures/truth/${c.file}.${core}.jsonl`), 'utf8');
const summaryOf = (c: TruthCase, events: string): RunSummary =>
  summarizeRun(events, optionA.generate(c.doc, { source: 'effects.flow.yaml' }).routes);
const outcomesOf = (c: TruthCase, s: RunSummary) => hostOutcomes(c.doc, s, { hosts: FLOW_HOSTS });

describe('each host reads as Ansible left it', () => {
  for (const c of TRUTH_CASES)
    for (const core of CORES)
      it(`${c.name} (${core})`, () => {
        const s = summaryOf(c, eventsOf(c, core));
        const effect = hostEffects(c.doc, s, c.mode ?? 'real');
        const outcomes = outcomesOf(c, s);
        expect(
          Object.fromEntries(outcomes.map((o) => [o.name, [outcomeText(o), o.ok, effect(o)]])),
        ).toEqual(c.hosts);
        for (const [host, why] of Object.entries(c.error ?? {}))
          expect(outcomes.find((o) => o.name === host)?.error).toMatch(why);
        expect(runVerdict({ rc: c.rc ?? 0, summary: s } as never).ok).toBe(!!c.passed);
      });
});
