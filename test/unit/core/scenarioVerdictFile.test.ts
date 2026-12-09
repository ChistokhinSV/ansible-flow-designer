// AFD-419 (R3E6-1): an assistant's flow_scenarios verify keeps its verdicts in a file of the
// extension's storage, and VS Code's Scenarios tab takes those newer than its own, for the
// scenario as it is written now.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { FlowDocument } from '../../../src/core/flow/types';
import { checkLive, newerVerdicts, storedVerdict } from '../../../src/core/scenario/live';
import { parseScenarios, type Scenario } from '../../../src/core/scenario/scenarios';
import {
  agentVerdicts,
  flowFileKey,
  keepAgentVerdicts,
  VERDICT_FILE,
} from '../../../src/node/scenario/verdictFile';

const FIX = join(__dirname, '../../fixtures/engine');
const DOC = parse(readFileSync(join(FIX, 'routing-levels.flow.yaml'), 'utf8')) as FlowDocument;
const TEXT = readFileSync(join(FIX, 'routing-levels.scenarios.yaml'), 'utf8');
const SCENARIOS = (parseScenarios(TEXT).file?.scenarios ?? []) as Scenario[];
const FIRST = SCENARIOS[0] as Scenario;
const result = (passed: boolean) => ({
  ...(checkLive(DOC, TEXT).results[0] as NonNullable<ReturnType<typeof checkLive>['results'][0]>),
  passed,
  engine: 'ansible' as const,
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('verdicts of an assistant verify (AFD-419)', () => {
  it('are kept per flow file and read back; a result with an error is no verdict', async () => {
    const storage = mkdtempSync(join(tmpdir(), 'afd-verdicts-'));
    dirs.push(storage);
    const flow = join(storage, 'repo', 'flows', 'routing-levels.flow.yaml');
    await keepAgentVerdicts(
      storage,
      flow,
      DOC,
      SCENARIOS,
      [result(true), { ...result(false), name: SCENARIOS[1]?.name as string, error: 'cancelled' }],
      '2026-12-09T05:00:00Z',
    );
    const kept = await agentVerdicts(storage, flow);
    expect(Object.keys(kept)).toEqual([FIRST.name]);
    expect(kept[FIRST.name]).toMatchObject({ at: '2026-12-09T05:00:00Z' });
    expect(Object.keys(JSON.parse(readFileSync(join(storage, VERDICT_FILE), 'utf8')))).toEqual([
      flowFileKey(flow),
    ]);
    // Another flow's file has none.
    expect(await agentVerdicts(storage, join(storage, 'other.flow.yaml'))).toEqual({});
  });

  it('only a newer verdict, on the scenario as written now, replaces the host own', () => {
    const own = storedVerdict(DOC, FIRST, result(true), '2026-12-09T05:00:00Z');
    const newer = storedVerdict(DOC, FIRST, result(false), '2026-12-09T05:04:00Z');
    const older = { ...newer, at: '2026-12-09T04:00:00Z' };
    expect(newerVerdicts({ [FIRST.name]: own }, { [FIRST.name]: newer }, SCENARIOS)).toEqual({
      [FIRST.name]: newer,
    });
    expect(newerVerdicts({}, { [FIRST.name]: newer }, SCENARIOS)).toEqual({
      [FIRST.name]: newer,
    });
    expect(newerVerdicts({ [FIRST.name]: own }, { [FIRST.name]: older }, SCENARIOS)).toEqual({});
    // AFD-380: a scenario written differently now (a new one with the old name) takes none.
    const changed = { ...FIRST, expect: {} } as Scenario;
    expect(newerVerdicts({}, { [FIRST.name]: newer }, [changed])).toEqual({});
  });
});
