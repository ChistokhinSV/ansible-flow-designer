// AFD-577: runs whose session ended before them (a window that was reloaded or closed). The run goes
// on and nobody follows it: `followed.json` in its folder, there from its start until it was kept,
// says how to ask about it. A later session lists such a run, asks before it starts another beside
// it, and keeps how it ended.
import { statSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Route } from '../../core/engine/types';
import { isFileId } from '../../core/flow/ids';
import type { RunView } from '../../core/protocol';
import type { ProcessSpec } from '../../core/run/command';
import type { Environment } from '../../core/run/environment';
import type { PastRun } from '../../core/run/pastRuns';
import type * as parts from './endLeft';
import { processAlive } from './exec';
import { runsDir } from './pastRuns';

export const FILE = 'followed.json';

interface Followed {
  root: string;
  env: Environment;
  stop?: ProcessSpec['stop'];
  look?: ProcessSpec['look'];
  marks?: string;
  /** Of a run that pauses: how long a pause waits, and the names of the steps it can stop at. */
  step?: { timeoutS: number; titles: Record<string, string> };
  audit: boolean;
  routes: Record<string, Route>;
  view: RunView;
}
export type Kept = Followed & { pid: number };

/** The runs this process follows: after a reload an earlier process can have had its number. */
const SHARED = Symbol.for('afd.followedRuns');
const shared = globalThis as Record<symbol, Set<string> | undefined>;
if (!shared[SHARED]) shared[SHARED] = new Set();
const mine = shared[SHARED] as Set<string>;

export async function keepFollowed(runDir: string, run: Followed): Promise<void> {
  mine.add(runDir);
  const kept: Kept = { ...run, pid: process.pid };
  await writeFile(join(runDir, FILE), JSON.stringify(kept), 'utf8').catch(() => undefined);
}

export async function dropFollowed(runDir: string): Promise<void> {
  await rm(join(runDir, FILE), { force: true }).catch(() => undefined);
  mine.delete(runDir);
}

export async function read(runDir: string): Promise<Kept | undefined> {
  if (mine.has(runDir)) return undefined;
  try {
    const run = JSON.parse(await readFile(join(runDir, FILE), 'utf8')) as Kept;
    return run?.view && typeof run.pid === 'number' ? run : undefined;
  } catch {
    return undefined;
  }
}

/** Whether another process still follows it: it lives, and has not left an ended run lying. */
export function followed(run: Kept): boolean {
  if (run.pid === process.pid || !processAlive(run.pid)) return false;
  try {
    return Date.now() - statSync(join(run.marks ?? '', 'exit')).mtimeMs < 60_000;
  } catch {
    return true;
  }
}

export const names = async (dir: string) =>
  (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

export async function ask(run: Kept) {
  const { settle } = await import('../ssh/hostCopy');
  return settle(
    { command: '', args: [], env: {}, look: run.look, marks: run.marks },
    {
      giveUp: () => true,
    },
  );
}

/** Words for a real run of this folder that goes on here and that this session does not follow. */
export async function goingBeside(storage: string, root: string): Promise<string | undefined> {
  const top = join(storage, 'runs');
  for (const flow of await names(top))
    for (const id of await names(join(top, flow))) {
      const run = await read(join(top, flow, id));
      if (run?.root !== root || run.view.mode !== 'real' || run.env.kind === 'ssh') continue;
      if ((await ask(run)).is === 'lost')
        return 'An earlier run of this folder still goes on, and nobody follows it in this window';
    }
  return undefined;
}

/** The runs of a flow that this session does not follow, as the list of runs shows them. */
export async function leftRuns(storage: string, flowId: string): Promise<PastRun[]> {
  if (!isFileId(flowId)) return [];
  const out: PastRun[] = [];
  for (const id of await names(runsDir(storage, flowId))) {
    const view = (await read(join(runsDir(storage, flowId), id)))?.view;
    if (view)
      out.push({
        id,
        mode: view.mode,
        startedAt: view.startedAt,
        ok: false,
        hosts: 0,
        failed: 0,
        running: true,
        ...(view.flowVersion !== undefined ? { flowVersion: view.flowVersion } : {}),
        ...(view.partial ? { partial: view.partial.line } : {}),
      });
  }
  return out;
}

/** One of them as far as its events are here: it may still go on. */
export const loadLeft: typeof parts.loadLeft = async (...a) =>
  (await import('../ssh/hostCopy')).loadLeft(...a);

/** Keeps how the left runs of a flow ended that have ended since; whether there was one. */
export const settleLeft = async (storage: string, flowId: string): Promise<boolean> =>
  (await import('../ssh/hostCopy')).settleLeft(storage, flowId);

/** AFD-585: stops the runs of a flow that nobody follows any more; what came of each. */
export const stopLeft: typeof parts.stopLeft = async (...a) =>
  (await import('../ssh/hostCopy')).stopLeft(...a);
