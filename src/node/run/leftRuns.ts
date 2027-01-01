// AFD-577: runs whose session ended before them (a window that was reloaded or closed). The run goes
// on and nobody follows it: `followed.json` in its folder, there from its start until it was kept,
// says how to ask about it. A later session lists such a run, asks before it starts another beside
// it, and keeps how it ended.
import { readFileSync, statSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Route } from '../../core/engine/types';
import { isFileId } from '../../core/flow/ids';
import type { RunView } from '../../core/protocol';
import type { ProcessSpec } from '../../core/run/command';
import type { Environment } from '../../core/run/environment';
import { summarizeRun } from '../../core/run/events';
import { inventorySaid, unreadWords } from '../../core/run/inventoryCheck';
import type { PastRun } from '../../core/run/pastRuns';
import { remotePaths } from '../../core/run/ssh';
import { stepEvent, stepState, stoppedLine } from '../../core/run/step';
import { fetchRunFile, removeRunDir } from '../ssh/remote';
import { appendAudit } from './audit';
import { brokenOff } from './ended';
import { processAlive } from './exec';
import { keepRun, runsDir } from './pastRuns';
import { lostWords } from './runFlow';
import { dropVars } from './storage';

const FILE = 'followed.json';

interface Followed {
  root: string;
  env: Environment;
  look?: ProcessSpec['look'];
  marks?: string;
  /** Of a run that pauses: how long a pause waits, and the names of the steps it can stop at. */
  step?: { timeoutS: number; titles: Record<string, string> };
  audit: boolean;
  routes: Record<string, Route>;
  view: RunView;
}
type Kept = Followed & { pid: number };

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

async function read(runDir: string): Promise<Kept | undefined> {
  if (mine.has(runDir)) return undefined;
  try {
    const run = JSON.parse(await readFile(join(runDir, FILE), 'utf8')) as Kept;
    return run?.view && typeof run.pid === 'number' ? run : undefined;
  } catch {
    return undefined;
  }
}

/** Whether another process still follows it: it lives, and has not left an ended run lying. */
function followed(run: Kept): boolean {
  if (run.pid === process.pid || !processAlive(run.pid)) return false;
  try {
    return Date.now() - statSync(join(run.marks ?? '', 'exit')).mtimeMs < 60_000;
  } catch {
    return true;
  }
}

const names = async (dir: string) =>
  (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

async function ask(run: Kept) {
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
export async function loadLeft(
  storage: string,
  flowId: string,
  id: string,
): Promise<RunView | undefined> {
  // The id names a folder, as in `loadRun`.
  if (!isFileId(flowId) || !/^[0-9A-Za-z]+$/.test(id)) return undefined;
  const runDir = join(runsDir(storage, flowId), id);
  const run = await read(runDir);
  if (!run) return undefined;
  const text = await readFile(join(runDir, 'events.jsonl'), 'utf8').catch(() => '');
  return {
    ...run.view,
    state: 'error',
    errorCode: 'lost',
    error: lostWords(
      run.env,
      run.env.kind === 'ssh' ? remotePaths(run.env, runDir).run : undefined,
      false,
    ).replace('Connection lost', 'This window does not follow the run'),
    summary: summarizeRun(text, run.routes),
  };
}

/** Keeps how the left runs of a flow ended that have ended since; whether there was one. */
export async function settleLeft(storage: string, flowId: string): Promise<boolean> {
  if (!isFileId(flowId)) return false;
  let any = false;
  for (const id of await names(runsDir(storage, flowId))) {
    const runDir = join(runsDir(storage, flowId), id);
    const run = await read(runDir);
    if (!run || followed(run)) continue;
    const fate = await ask(run);
    if (fate.is === 'lost') continue;
    // Two windows may look at once: the one that takes the file away keeps the run.
    try {
      if (run.env.kind === 'ssh')
        await fetchRunFile(run.env, runDir, 'events.jsonl', join(runDir, 'events.jsonl'));
      await rm(join(runDir, FILE));
    } catch {
      continue;
    }
    const done = endOf(run, runDir, fate.is === 'ended' ? fate.rc : undefined);
    await keepRun(runDir, done);
    await dropVars(runDir).catch(() => undefined);
    if (run.env.kind === 'ssh') await removeRunDir(run.env, runDir);
    if (run.audit)
      await appendAudit(storage, {
        event: 'finish',
        run: id,
        rc: done.rc,
        ms: Date.parse(done.finishedAt ?? '') - Date.parse(done.startedAt),
        hosts: done.summary?.hosts.length ?? 0,
        failed:
          Object.keys(done.summary?.outcome ?? {}).length + (done.summary?.failures.length ?? 0),
        unfollowed: true,
        ...(done.error ? { error: done.error } : {}),
      }).catch(() => undefined);
    any = true;
  }
  return any;
}

function endOf(run: Kept, runDir: string, rc: number | undefined): RunView {
  const events = join(runDir, 'events.jsonl');
  let text = '';
  let at = new Date();
  try {
    text = readFileSync(events, 'utf8');
    at = statSync(events).mtime;
  } catch {
    // It ended before its first event.
  }
  const summary = summarizeRun(text, run.routes);
  const { unread, missing } = inventorySaid(text);
  const step = run.step
    ? stepState(
        text
          .split('\n')
          .map(stepEvent)
          .filter((e): e is Record<string, unknown> => !!e),
      )
    : undefined;
  const stopped = step?.stopped;
  const broken = stopped || unread.length ? undefined : brokenOff(rc, text, undefined, false, rc);
  const title = stopped ? (run.step?.titles[stopped.node] ?? stopped.node) : '';
  const error = stopped
    ? stoppedLine(stopped, title, run.step?.timeoutS ?? 0)
    : unread.length
      ? `Not started: ${unreadWords(unread)}`
      : rc === undefined
        ? 'The run ended without saying how, and its step may be half done'
        : (broken ??
          (!text
            ? 'The run produced no events'
            : rc !== 0 && !summary.hosts.length
              ? `Nothing ran: Ansible stopped before the first step (exit ${rc})`
              : undefined));
  return {
    ...run.view,
    state: rc === undefined || stopped || unread.length || broken || !text ? 'error' : 'done',
    finishedAt: at.toISOString(),
    rc,
    ...(unread.length ? {} : { summary }),
    ...(missing.length ? { skippedTargets: missing } : {}),
    ...(error ? { error } : {}),
    ...(stopped ? { errorCode: 'cancelled' as const, stoppedAt: stopped.node } : {}),
  };
}
