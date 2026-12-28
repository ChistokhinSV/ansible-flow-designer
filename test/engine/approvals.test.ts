// A run in segments held to the run in one playbook (ADR-0016): seeded random flows with approvals
// inside parallels (test/shared/approvalFuzz.ts), run both ways by ansible-playbook in each image.
// Every step must run the same number of times for each host and every host must end where the
// simulator says. AFD_APPROVAL_FUZZ: how many flows. Opt-in (Docker): `just test-engine`.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { optionA } from '../../src/core/engine/optionA';
import type { GenerateResult } from '../../src/core/engine/types';
import type { FlowDocument } from '../../src/core/flow/types';
import { summarizeRun } from '../../src/core/run/events';
import { type Scenario, scenarioInventory, scenarioVars } from '../../src/core/scenario/scenarios';
import { simulateRun } from '../../src/core/scenario/simulate';
import { segmentsSummary } from '../../src/node/run/segments';
import { approvalFlow, approvalScenario } from '../shared/approvalFuzz';
import { normal } from '../shared/simulateCases';

const IMAGES = (
  process.env.AFD_ENGINE_IMAGES ?? 'ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21'
).split(',');
const CALLBACKS = join(resolve(__dirname, '../..'), 'probe/callback_plugins');
const FUZZ = Number(process.env.AFD_APPROVAL_FUZZ ?? 40);

interface Case {
  seed: number;
  doc: FlowDocument;
  scenario: Scenario;
  build: GenerateResult;
}

function cases(): Case[] {
  const out: Case[] = [];
  for (let seed = 1; out.length < FUZZ; seed++) {
    const doc = approvalFlow(seed);
    if (!doc) continue;
    const scenario = approvalScenario(doc, seed) as Scenario;
    const build = optionA.generate(doc, { source: 'x', simulate: true, stubAll: true });
    if (build.segments?.some((s) => s.held?.length)) out.push({ seed, doc, scenario, build });
  }
  return out;
}

/** How often each step's task ran for each host. */
function runs(events: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of events.split('\n').filter(Boolean)) {
    const e = JSON.parse(line) as { event: string; host?: string; task?: string };
    if (e.event !== 'result' || !e.task?.endsWith(' TODO')) continue;
    const key = `${e.host} ${e.task}`;
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

const summary = (s: Parameters<typeof normal>[0]) => {
  const { stoppedEarly, problems, ...rest } = normal(s) ?? {};
  return rest;
};

describe.each(IMAGES)('approvals beside other branches on %s', (image) => {
  let dir = '';
  const CASES = cases();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'afd-approvals-'));
    chmodSync(dir, 0o777);
    copyFileSync(join(__dirname, 'approvals.py'), join(dir, 'run.py'));
    for (const { seed, doc, scenario, build } of CASES) {
      const cdir = join(dir, `c${seed}`);
      mkdirSync(cdir);
      chmodSync(cdir, 0o777);
      for (const f of build.files) writeFileSync(join(cdir, f.name), f.text);
      writeFileSync(join(cdir, 'inventory.ini'), scenarioInventory(doc, scenario));
      const { afd_approvals: _, ...vars } = scenarioVars(scenario) as Record<string, unknown>;
      const keyOf = (id?: string) => doc.nodes.find((n) => n.id === id)?.key;
      writeFileSync(
        join(cdir, 'meta.json'),
        JSON.stringify({
          root: build.files[0]?.name,
          vars,
          approvals: scenario.approvals,
          segments: build.segments?.map((s) => ({ ...s, gateKey: keyOf(s.gate) })),
        }),
      );
    }
    const env = [
      'ANSIBLE_CALLBACK_PLUGINS=/afd/callbacks',
      'ANSIBLE_CALLBACKS_ENABLED=afd_events',
      'ANSIBLE_HOST_PATTERN_MISMATCH=ignore',
      'ANSIBLE_LOCALHOST_WARNING=False',
      'ANSIBLE_DEPRECATION_WARNINGS=False',
    ].flatMap((e) => ['-e', e]);
    const volumes = ['-v', `${dir}:/work`, '-v', `${CALLBACKS}:/afd/callbacks:ro`];
    execFileSync('docker', ['run', '--rm', ...volumes, ...env, image, 'python3', '/work/run.py'], {
      stdio: 'pipe',
      timeout: 1_500_000,
    });
  }, 1_560_000);

  afterAll(() => {
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  it.each(CASES.map((c) => [c.seed, c] as const))('flow %i', (seed, { doc, scenario, build }) => {
    const read = (name: string) => readFileSync(join(dir, `c${seed}`, name), 'utf8');
    expect(existsSync(join(dir, `c${seed}`, 'result.json'))).toBe(true);
    const { whole, chain } = JSON.parse(read('result.json')) as {
      whole: number;
      chain: [string, number][];
    };
    const segments = chain.map((_, i) => read(`ev-s${i}.jsonl`));
    const said = JSON.stringify(chain);
    const model = summary(simulateRun(doc, scenario).summary);
    expect(summary(summarizeRun(read('ev-whole.jsonl'), build.routes))).toEqual(model);
    expect(summary(segmentsSummary(segments, build.routes)), said).toEqual(model);
    expect(runs(segments.join('')), said).toEqual(runs(read('ev-whole.jsonl')));
    expect(chain.at(-1)?.[1] === 0, said).toBe(whole === 0);
  });
});
