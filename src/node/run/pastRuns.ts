// AFD-245: reads and writes the runs kept of a flow (a storage folder, runs/<flow id>/<run id>):
// run.json beside the run's events. Retention is the run folders' own (afd.runs.keep).
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { flowFileId, isFileId } from '../../core/flow/ids';
import type { RunView } from '../../core/protocol';
import { type PastRun, pastRunOf } from '../../core/run/pastRuns';
import { pruneRuns } from './storage';

const FILE = 'run.json';

/** Where the runs of a flow are kept. */
export function runsDir(storage: string, flowId: string): string {
  return join(storage, 'runs', flowFileId(flowId));
}

/** Keeps a finished run with its events. The view holds host names and results, no input values. */
export async function keepRun(runDir: string, run: RunView): Promise<void> {
  try {
    await writeFile(join(runDir, FILE), JSON.stringify(run), 'utf8');
  } catch {
    // The run is shown now all the same; it is only missing from the list later.
  }
}

/**
 * AFD-386: keeps a finished run that has no run folder of its own (an AWX job or workflow): its
 * folder is made for it, then the oldest beyond `keep` go, as for a local run.
 */
export async function keepFinishedRun(
  storage: string,
  flowId: string,
  run: RunView,
  keep: number,
): Promise<void> {
  // The ids name folders: only a flow's ULID and a run's time stamp do.
  if (!isFileId(flowId) || !/^[0-9A-Za-z]+$/.test(run.id)) return;
  const dir = join(runsDir(storage, flowId), run.id);
  try {
    await mkdir(dir, { recursive: true });
  } catch {
    return;
  }
  await keepRun(dir, run);
  await pruneRuns(storage, flowId, keep).catch(() => undefined);
}

async function readRun(dir: string, id: string): Promise<RunView | undefined> {
  try {
    const run = JSON.parse(await readFile(join(dir, id, FILE), 'utf8')) as RunView;
    return run && typeof run === 'object' && run.id === id ? run : undefined;
  } catch {
    return undefined;
  }
}

/**
 * AFD-399: the kept runs of a flow still going when they were last followed (an AWX job or
 * workflow before a reload), the newest first. The list of kept runs leaves them out.
 */
export async function unfinishedRuns(
  storage: string,
  flowId: string,
  unfinished: (run: RunView) => boolean,
): Promise<RunView[]> {
  if (!isFileId(flowId)) return [];
  const dir = runsDir(storage, flowId);
  let ids: string[] = [];
  try {
    ids = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const out: RunView[] = [];
  for (const id of ids.sort().reverse()) {
    const run = await readRun(dir, id);
    if (run && unfinished(run)) out.push(run);
  }
  return out;
}

/** AFD-399: forgets a kept run that has no events of its own (an AWX run no longer followed). */
export async function forgetRun(storage: string, flowId: string, id: string): Promise<void> {
  if (!isFileId(flowId) || !/^[0-9A-Za-z]+$/.test(id)) return;
  await rm(join(runsDir(storage, flowId), id), { recursive: true, force: true }).catch(
    () => undefined,
  );
}

/** The kept runs of a flow, the newest first. */
export async function listRuns(storage: string, flowId: string): Promise<PastRun[]> {
  if (!isFileId(flowId)) return [];
  const dir = runsDir(storage, flowId);
  let ids: string[] = [];
  try {
    ids = (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const out: PastRun[] = [];
  for (const id of ids.sort().reverse()) {
    const run = await readRun(dir, id);
    const past = run ? pastRunOf(run) : undefined;
    if (past) out.push(past);
  }
  return out;
}

export async function loadRun(
  storage: string,
  flowId: string,
  id: string,
): Promise<RunView | undefined> {
  // The id names a folder: only the ids the list gave are read.
  if (!isFileId(flowId) || !/^[0-9A-Za-z]+$/.test(id)) return undefined;
  return readRun(runsDir(storage, flowId), id);
}
