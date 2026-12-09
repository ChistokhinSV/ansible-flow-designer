// AFD-419 (R3E6-1): the scenario verdicts an assistant's flow_scenarios verify got in Ansible, kept
// where VS Code finds them. The MCP server is a process of its own, without VS Code's workspace
// state, so it writes them to a file in the extension's storage it was installed in (the folder
// its runs go to); VS Code reads the file and takes a verdict newer than its own, for the same
// scenario as it is written now, into the Scenarios tab.
import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { FlowDocument } from '../../core/flow/types';
import { type StoredVerdict, storedVerdict } from '../../core/scenario/live';
import type { Scenario, ScenarioResult } from '../../core/scenario/scenarios';

export const VERDICT_FILE = 'scenario-verdicts.json';
/** Flows kept, the most recently verified first: the file stays small. */
const MAX_FLOWS = 200;

/** Flow file → scenario name → verdict. */
export type VerdictFile = Record<string, Record<string, StoredVerdict>>;

/** The key of a flow file: its absolute path, in one case on Windows (paths there ignore it). */
export function flowFileKey(path: string, platform = process.platform): string {
  const abs = resolve(path);
  return platform === 'win32' ? abs.toLowerCase() : abs;
}

export async function readVerdictFile(storage: string): Promise<VerdictFile> {
  try {
    const parsed = JSON.parse(await fs.readFile(join(storage, VERDICT_FILE), 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as VerdictFile)
      : {};
  } catch {
    return {};
  }
}

/** A flow's verdicts from the file. */
export async function agentVerdicts(
  storage: string,
  flowFile: string,
): Promise<Record<string, StoredVerdict>> {
  return (await readVerdictFile(storage))[flowFileKey(flowFile)] ?? {};
}

/**
 * Keeps the verdicts of one verify (a result with an error, a run that could not tell, is none),
 * written whole through a temporary file so a reader never sees half of it.
 */
export async function keepAgentVerdicts(
  storage: string,
  flowFile: string,
  doc: FlowDocument,
  scenarios: readonly Scenario[],
  results: readonly ScenarioResult[],
  at: string,
): Promise<void> {
  const all = await readVerdictFile(storage);
  const key = flowFileKey(flowFile);
  const mine = { ...(all[key] ?? {}) };
  for (const r of results) {
    const s = scenarios.find((x) => x.name === r.name);
    if (s && !r.error) mine[r.name] = storedVerdict(doc, s, r, at);
  }
  for (const name of Object.keys(mine))
    if (!scenarios.some((s) => s.name === name)) delete mine[name];
  delete all[key];
  const newest = (v: Record<string, StoredVerdict>) =>
    Math.max(0, ...Object.values(v).map((x) => Date.parse(x.at) || 0));
  const kept = Object.entries({ [key]: mine, ...all })
    .sort(([, a], [, b]) => newest(b) - newest(a))
    .slice(0, MAX_FLOWS);
  const file = join(storage, VERDICT_FILE);
  await fs.mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(Object.fromEntries(kept)), 'utf8');
  await fs.rename(temp, file);
}
