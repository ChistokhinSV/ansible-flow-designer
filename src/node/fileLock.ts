// AFD-491: one writer at a time for files that several programs change (every agent has an MCP
// server of its own, working on the same repository). A write reads the file, compares it with what
// the edit was made from, and replaces it: two programs doing that at the same moment both saw the
// old text, and the edit written first was lost. The lock is a file beside the one it guards, made
// only when it is not there, so it works between processes, containers and shared folders alike.
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { processAlive } from './run/exec';

/** A write takes well under a second; Git, the slowest part, is cut off after five. */
const WAIT_MS = 15_000;
/** A holder that cannot be asked (another computer, a process id used again) is gone after this. */
const STALE_MS = 120_000;

interface Holder {
  pid: number;
  host: string;
  token: string;
}

/** The name starts with a dot: Ansible skips such files in an inventory or variables folder. */
export const lockPath = (file: string): string =>
  join(dirname(file), `.${basename(file)}.afd-lock`);

const code = (e: unknown) => (e as NodeJS.ErrnoException).code;

/** Makes the file with the text, or false when it is there. */
async function make(path: string, text: string): Promise<boolean> {
  try {
    await fs.writeFile(path, text, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (e) {
    // Windows answers EPERM or EBUSY while the file is being deleted by its holder.
    if (code(e) === 'EEXIST') return false;
    if (process.platform === 'win32' && (code(e) === 'EPERM' || code(e) === 'EBUSY')) return false;
    throw e;
  }
}

/** The text of a lock whose holder is gone; undefined while it may be writing. */
async function abandoned(path: string): Promise<string | undefined> {
  try {
    const text = await fs.readFile(path, 'utf8');
    if (Date.now() - (await fs.stat(path)).mtimeMs > STALE_MS) return text;
    const by = JSON.parse(text) as Holder;
    return by.host === hostname() && !processAlive(by.pid) ? text : undefined;
  } catch {
    // Released meanwhile, or made and not written yet.
    return undefined;
  }
}

/**
 * Removes a lock left by a program that died. Only one waiter may: without the second file, a slow
 * one would remove the lock a faster one has just made after removing the old one.
 */
async function removeAbandoned(path: string): Promise<void> {
  const seen = await abandoned(path);
  if (seen === undefined) return;
  const guard = `${path}.old`;
  if (!(await make(guard, ''))) return;
  try {
    if ((await fs.readFile(path, 'utf8').catch(() => undefined)) === seen) await remove(path);
  } finally {
    await remove(guard);
  }
}

/** Windows refuses to delete a file another program is reading at that moment: tried again. */
const remove = (path: string) =>
  fs.rm(path, { force: true, recursive: true, maxRetries: 10, retryDelay: 20 });

/**
 * Runs `work` as the only writer of these files. Throws, with nothing done, when another program
 * keeps one of them for `waitMs`. The folders must be there.
 */
export async function withFileLock<T>(
  files: string | readonly string[],
  work: () => Promise<T>,
  waitMs = WAIT_MS,
): Promise<T> {
  // In one order, so two programs that want the same files do not wait for each other.
  const paths = [...new Set([files].flat().map(lockPath))].sort();
  const mine: Holder = {
    pid: process.pid,
    host: hostname(),
    token: randomBytes(8).toString('hex'),
  };
  const text = JSON.stringify(mine);
  const taken: string[] = [];
  const end = Date.now() + waitMs;
  try {
    for (const path of paths) {
      while (!(await make(path, text))) {
        if (Date.now() >= end)
          throw new Error(
            `another program is writing ${basename(path).slice(1, -'.afd-lock'.length)} now; nothing was changed. Try again. If no program is writing it, one was stopped in the middle: delete the files ${basename(path)}* beside it`,
          );
        await removeAbandoned(path);
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 30));
      }
      taken.push(path);
    }
    return await work();
  } finally {
    for (const path of taken)
      if ((await fs.readFile(path, 'utf8').catch(() => undefined)) === text)
        await remove(path).catch(() => undefined);
  }
}
