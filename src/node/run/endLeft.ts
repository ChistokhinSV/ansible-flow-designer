// What becomes of a run whose session ended before it (leftRuns.ts): shown, kept once it has ended,
// and stopped (AFD-585). Loaded only when there is one (dist/ssh-copy.js).
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { isFileId } from '../../core/flow/ids';
import type { RunView } from '../../core/protocol';
import type { ProcessSpec } from '../../core/run/command';
import { summarizeRun } from '../../core/run/events';
import { inventorySaid, unreadWords } from '../../core/run/inventoryCheck';
import { remotePaths } from '../../core/run/ssh';
import { stepEvent, stepState, stoppedLine } from '../../core/run/step';
import { fetchRunFile, removeRunDir } from '../ssh/remote';
import { appendAudit } from './audit';
import { brokenOff, lostWords, OTHERS } from './ended';
import { endTree } from './exec';
import { ask, FILE, followed, type Kept, names, read } from './leftRuns';
import { keepRun, runsDir } from './pastRuns';
import { type Fate, settle } from './settle';
import { stopStarted } from './stop';
import { dropVars } from './storage';

/** The processes of this machine whose command line matches: from /proc, else from ps (macOS). */
async function named(pattern: RegExp): Promise<number[]> {
  const pids: number[] = [];
  const proc = await readdir('/proc').catch(() => undefined);
  if (proc)
    for (const pid of proc.filter((n) => /^\d+$/.test(n))) {
      const line = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '');
      if (pattern.test(line)) pids.push(Number(pid));
    }
  else {
    const text = await new Promise<string>((done) =>
      execFile(
        'ps',
        ['-Aww', '-o', 'pid=', '-o', 'args='],
        { timeout: 5000, maxBuffer: 64 * 1024 * 1024 },
        (_e, out) => done(String(out ?? '')),
      ),
    );
    for (const line of text.split('\n'))
      if (pattern.test(line)) pids.push(Number.parseInt(line, 10));
  }
  return pids.filter((p) => p !== process.pid);
}

/**
 * Stops the run and then looks whether it ended: only what it says itself counts, never that the
 * stop was sent. `others`: what its step ran as another user may go on.
 */
async function endLeft(
  run: Pick<ProcessSpec, 'stop' | 'look' | 'marks'>,
  runDir: string,
): Promise<{ fate: Fate; others: boolean }> {
  const spec: ProcessSpec = { command: '', args: [], env: {}, ...run };
  let others = false;
  if (run.stop) others = (await stopStarted(spec)) === 3;
  // A run on this machine has no stop of its own: whoever started it ended its processes. The last
  // word of its look is the pattern of its command line.
  else if (run.look?.command === 'sh') {
    const pids = await named(new RegExp(run.look.args.at(-1) as string));
    await Promise.all(pids.map((pid) => endTree(pid, { temp: join(runDir, 'tmp') })));
  }
  return { fate: await settle(spec, { giveUp: () => true }), others };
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
    )
      .replace('Connection lost', 'This window does not follow the run')
      .concat('. Ansible Flow: Stop Run ends it'),
    summary: summarizeRun(text, run.routes),
  };
}

/**
 * AFD-585: stops the runs of a flow that nobody follows any more, and says of each what came of it;
 * none: there is no such run. A run is called stopped only when it has ended.
 */
export async function stopLeft(
  storage: string,
  flowId: string,
): Promise<{ id: string; stopped: boolean; text: string }[]> {
  const out: { id: string; stopped: boolean; text: string }[] = [];
  if (!isFileId(flowId)) return out;
  const words = new Map<string, string>();
  for (const id of await names(runsDir(storage, flowId))) {
    const runDir = join(runsDir(storage, flowId), id);
    const run = await read(runDir);
    if (!run) continue;
    const say = (stopped: boolean, text: string) => out.push({ id, stopped, text });
    if (followed(run)) {
      say(
        false,
        `Not stopped: another window (process ${run.pid}) follows this run. Stop it there`,
      );
      continue;
    }
    if ((await ask(run)).is !== 'lost') {
      say(true, 'The run had ended already');
      continue;
    }
    const { fate, others } = await endLeft(run, runDir);
    if (fate.is === 'lost') {
      const dir = run.env.kind === 'ssh' ? remotePaths(run.env, runDir).run : undefined;
      const why =
        run.stop || run.env.kind === 'local'
          ? 'Try Stop Run again, or end its ansible-playbook there yourself'
          : 'An earlier version started it, and left no way to stop it: end its ansible-playbook there yourself';
      say(false, `${lostWords(run.env, dir, true)}. ${why}`);
    } else if (fate.is === 'ended' && fate.rc === 0)
      // It was faster than the stop.
      say(true, 'The run had ended already');
    else {
      const text = `Stopped by the user${others ? OTHERS : ''}`;
      words.set(id, text);
      say(true, text);
    }
  }
  if (out.some((r) => r.stopped)) await settleLeft(storage, flowId, words);
  return out;
}

/**
 * Keeps how the left runs of a flow ended that have ended since; whether there was one. `stopped`:
 * what is said of those the user stopped.
 */
export async function settleLeft(
  storage: string,
  flowId: string,
  stopped?: Map<string, string>,
): Promise<boolean> {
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
    const byUser = stopped?.get(id);
    if (byUser) Object.assign(done, { state: 'error', errorCode: 'cancelled', error: byUser });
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
        ...(byUser ? { stopped: 'user' } : {}),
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
