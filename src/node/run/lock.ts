// AFD-398 (ADR-0041): one debugger per flow across processes. VS Code's step-by-step and debug runs
// and every run an agent starts take `runs/<flow id>/debug.lock` in the extension's storage, which
// the MCP server shares (it is installed beside it). The request files of two drivers of one run
// would collide, and two runs of one flow would both write its pause points. A lock whose process
// is gone is taken over.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { runsDir } from './pastRuns';

const FILE = 'debug.lock';

export interface LockOwner {
  /** Who holds it, in words: "an agent's run (mcp)", "a debug run in VS Code". */
  what: string;
  run?: string;
}

interface LockFile extends LockOwner {
  pid: number;
  at: string;
}

/**
 * Locks this process holds, by file: the file alone cannot tell two holders in one process. On
 * globalThis: the run tools' bundle, loaded later, has a copy of this module of its own.
 */
const SHARED = Symbol.for('afd.debugLocks');
const shared = globalThis as Record<symbol, Map<string, LockFile> | undefined>;
if (!shared[SHARED]) shared[SHARED] = new Map();
const held = shared[SHARED] as Map<string, LockFile>;

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists, it is another user's.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function read(file: string): LockFile | undefined {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as LockFile;
    return v && typeof v === 'object' ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Why the flow is locked, in words. */
export function lockedText(owner: LockOwner, pid: number): string {
  const where = pid === process.pid ? 'here' : `in another process (${pid})`;
  return `The flow is being run step by step or debugged already: ${owner.what}${owner.run ? ` (run ${owner.run})` : ''}, ${where}. One debugger per flow: stop that run first.`;
}

/**
 * Takes the flow's lock: `release` when the run has ended, or `held` with who has it. Never throws:
 * storage that cannot be written leaves the process's own lock (the in-process check) only.
 */
export async function takeLock(
  storage: string,
  flowId: string,
  owner: LockOwner,
): Promise<{ release: () => void } | { held: string }> {
  const dir = runsDir(storage, flowId);
  const file = join(dir, FILE);
  const mine = held.get(file);
  if (mine) return { held: lockedText(mine, mine.pid) };
  const other = read(file);
  if (other && other.pid !== process.pid && alive(other.pid))
    return { held: lockedText(other, other.pid) };
  const entry: LockFile = { ...owner, pid: process.pid, at: new Date().toISOString() };
  held.set(file, entry);
  try {
    await mkdir(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(entry), 'utf8');
  } catch {
    // The in-process lock still holds.
  }
  // Two processes that took a stale lock at once: the file says which one won.
  const now = read(file);
  if (now && now.pid !== process.pid && alive(now.pid)) {
    held.delete(file);
    return { held: lockedText(now, now.pid) };
  }
  let done = false;
  return {
    release: () => {
      if (done) return;
      done = true;
      held.delete(file);
      const still = read(file);
      if (still?.pid === process.pid && still.at === entry.at) rmSync(file, { force: true });
    },
  };
}
