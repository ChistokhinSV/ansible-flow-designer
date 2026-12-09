// The live scenario check (AFD-115): a flow and its scenarios file, checked and simulated, with
// the last verdicts from Ansible and whether they still hold. The host runs it shortly after the
// flow or the file changes; the designer, Problems and the tools read the same answer. Pure.
import { canonical, fnv1a } from '../flow/semantic';
import type { FlowDocument } from '../flow/types';
import {
  blocking,
  checkScenarios,
  DROPPED,
  hostEnds,
  parseScenarios,
  type Scenario,
  type ScenarioProblem,
  type ScenarioResult,
  scenarioDesign,
  scenarioHosts,
} from './scenarios';
import { simulateRun, simulateScenario } from './simulate';

/** A verdict from a stub run in Ansible, kept with what it was made on. */
export interface StoredVerdict {
  result: ScenarioResult;
  /** When the run ran (ISO). */
  at: string;
  /**
   * `scenarioDesign` of the flow it ran on (AFD-416: the scenario build, as the scenario key
   * reads it; a verdict kept before 1.4 holds a routing design and reads as out of date once).
   */
  design: string;
  /** `scenarioHash` of the scenario as it ran. */
  scenario: string;
}

export interface VerifiedVerdict extends StoredVerdict {
  /** The flow's scenario build (its routing) or the scenario changed since the run. */
  stale: boolean;
}

export interface ScenarioCheck {
  /** The flow has a scenarios file. */
  file: boolean;
  /** The file does not read as scenarios. */
  error?: string;
  /** Errors and warnings in the file (scenario index -1: the file). */
  problems: ScenarioProblem[];
  /** The scenarios' names in file order. */
  names: string[];
  /** AFD-116: the scenarios as written, in file order (hosts, forced outcomes, approvals). */
  scenarios: Scenario[];
  /** Simulated verdicts, in file order; empty while the file has errors. */
  results: ScenarioResult[];
  /** The last verdict from Ansible per scenario name. */
  verified: Record<string, VerifiedVerdict>;
}

/** What a verdict is about: one scenario as written (key order does not count). */
export const scenarioHash = (s: Scenario) => fnv1a(JSON.stringify(canonical(s)));

/** A verdict to keep, made now on this flow and scenario. */
export function storedVerdict(
  doc: FlowDocument,
  s: Scenario,
  result: ScenarioResult,
  at: string,
): StoredVerdict {
  return { result, at, design: scenarioDesign(doc), scenario: scenarioHash(s) };
}

/**
 * AFD-419 (R3E6-1): the verdicts from elsewhere (an assistant's verify, kept by the MCP server) to
 * take in place of the host's own: newer than its own, and made on the scenario as it is written
 * now (AFD-380: a new scenario with an old one's name has no verdict).
 */
export function newerVerdicts(
  mine: Record<string, StoredVerdict>,
  theirs: Record<string, StoredVerdict>,
  scenarios: readonly Scenario[],
): Record<string, StoredVerdict> {
  const out: Record<string, StoredVerdict> = {};
  for (const [name, v] of Object.entries(theirs)) {
    const s = scenarios.find((x) => x.name === name);
    if (!s || !v || v.scenario !== scenarioHash(s)) continue;
    const own = mine[name];
    if (own && (Date.parse(own.at) || 0) >= (Date.parse(v.at) || 0)) continue;
    out[name] = v;
  }
  return out;
}

/** `text` undefined: there is no scenarios file. */
export function checkLive(
  doc: FlowDocument,
  text: string | undefined,
  stored: Record<string, StoredVerdict> = {},
): ScenarioCheck {
  if (text === undefined)
    return { file: false, problems: [], names: [], scenarios: [], results: [], verified: {} };
  const parsed = parseScenarios(text);
  if (!parsed.file)
    return {
      file: true,
      error: parsed.error ?? 'Not a scenarios file',
      problems: [],
      names: [],
      scenarios: [],
      results: [],
      verified: {},
    };
  const scenarios = parsed.file.scenarios.filter(
    (s): s is Scenario => !!s && typeof s === 'object',
  );
  const problems = checkScenarios(doc, parsed.file);
  const results = blocking(problems).length ? [] : scenarios.map((s) => simulateScenario(doc, s));
  const design = scenarioDesign(doc);
  const verified: Record<string, VerifiedVerdict> = {};
  for (const s of scenarios) {
    const v = stored[s.name];
    if (v)
      verified[s.name] = { ...v, stale: v.design !== design || v.scenario !== scenarioHash(s) };
  }
  return {
    file: true,
    problems,
    names: scenarios.map((s) => s.name),
    scenarios,
    results,
    verified,
  };
}

/**
 * Where the simulation sends each host of a scenario, as `expect` writes it (AFD-116): a new
 * scenario starts from them, and Accept New Ends writes them. Hosts it cannot place are left out.
 */
export function simulatedEnds(
  doc: FlowDocument,
  s: Omit<Scenario, 'expect'>,
): Record<string, string> {
  const sim = simulateRun(doc, s);
  if (!sim.summary) return {};
  const ends = hostEnds(doc, sim.summary);
  const out: Record<string, string> = {};
  // A host that dropped out of the run has no place an expectation can name.
  for (const h of scenarioHosts(doc, { ...s, expect: {} }))
    if (ends[h] && ends[h] !== DROPPED) out[h] = ends[h];
  return out;
}

/** One line for the flow's Problems and a status: how the scenarios stand. */
export function checkSummary(c: ScenarioCheck): string | undefined {
  if (!c.file) return undefined;
  if (c.error || blocking(c.problems).length) return 'Scenarios: the file does not fit the flow';
  const failing = c.results.filter((r) => !r.passed).length;
  if (c.results.length === 0) return 'Scenarios: none yet';
  return failing
    ? `Scenarios: ${failing} of ${c.results.length} failing (simulated)`
    : `Scenarios: ${c.results.length} pass (simulated)`;
}
