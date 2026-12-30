// AFD-564: the copy a run reads on the SSH host. The probe brings the folder's own copy up to date
// before every call, so while a run goes a lens, Generate or a second run would change its files or
// delete the ones generated for it. So each run has a copy to itself (`repo-<hash>-run1`, `-run2`
// for one beside it), taken before it is synced and given back when the run has ended.
//
// A copy stays with this process until it ends. A run the process no longer follows (the window was
// closed, the connection broke) may still go on there, so the host is asked as well, and a copy in
// use is passed over. A run also looks at its copy's stamp before it begins (`stampCheck`).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { remotePaths } from '../../core/run/ssh';
import { processAlive } from '../run/exec';
import type { Reads } from './linksOut';
import type { SshEnv } from './remote';
import { syncFolder } from './sync';

/** Copies one folder can have at a time: far more runs than go at once. */
const MOST = 32;

/** On globalThis: a bundle loaded later has a copy of this module of its own. */
const SHARED = Symbol.for('afd.sshRunCopies');
const shared = globalThis as Record<symbol, { owned: Set<string>; busy: Set<string> } | undefined>;
shared[SHARED] ??= { owned: new Set(), busy: new Set() };
const { owned, busy } = shared[SHARED] as { owned: Set<string>; busy: Set<string> };

function notesDir(): string {
  let who = '';
  try {
    who = String(userInfo().uid >= 0 ? userInfo().uid : '');
  } catch {
    // An account without a name.
  }
  return join(tmpdir(), `afd-ssh-copies${who ? `-${who}` : ''}`);
}

/** The note of the process that has a copy (`<host>|<folder there>`). */
export const copyNote = (key: string) =>
  join(notesDir(), encodeURIComponent(key).replaceAll('*', '%2A'));

/** Whether this process has the copy from now on: another one that lives may have it. */
function own(key: string): boolean {
  if (owned.has(key)) return true;
  const file = copyNote(key);
  for (let again = 0; again < 2; again++) {
    try {
      mkdirSync(notesDir(), { recursive: true, mode: 0o700 });
      writeFileSync(file, String(process.pid), { flag: 'wx' });
      break;
    } catch (e) {
      // No place for the note: this process's own list still holds, and the host is asked.
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') break;
      let pid = Number.NaN;
      try {
        pid = Number(readFileSync(file, 'utf8'));
      } catch {
        // Removed just now.
      }
      if (pid === process.pid) break;
      // An empty note is being written: it is another process's.
      if (again || pid === 0 || processAlive(pid)) return false;
      rmSync(file, { force: true });
    }
  }
  owned.add(key);
  return true;
}

export interface RunCopy {
  /** The environment whose paths are the run's own copy, with its stamp. */
  env: SshEnv;
  /** An earlier run of this folder that nobody here follows any more still goes on there. */
  beside: boolean;
  /** The links that lead out of the folder and are not in the copy. */
  left: string[];
  /** The run has ended (or never started): the next one may take the copy. */
  release(): void;
}

/**
 * Takes a copy for one run and brings it up to date; `error` when the host cannot be reached.
 * `include`, `snapshot`: as for `syncWorkspace`.
 */
export async function copyForRun(
  env: SshEnv,
  paths: { root: string; probe: string },
  include: readonly string[] = [],
  snapshot = false,
  reads?: Reads,
): Promise<RunCopy | { error: string }> {
  const plain = remotePaths(env, undefined, paths);
  let beside = false;
  for (let n = 1; n <= MOST; n++) {
    const mine: SshEnv = { ...env, copy: `run${n}` };
    const there = remotePaths(mine, undefined, paths);
    const key = `${env.host}|${there.root}`;
    // Taken before anything is awaited: two runs started together get two copies.
    if (busy.has(key) || !own(key)) continue;
    busy.add(key);
    const release = () => void busy.delete(key);
    try {
      let taken = false;
      let stamp: string | undefined;
      let left: string[] = [];
      for (const [from, to, seed] of [
        // The repository first: it is what the host is asked about.
        [paths.root, there.root, plain.root],
        [paths.probe, there.probe, plain.probe],
      ] as const) {
        const name = (p: string) => p.slice(env.dir.length + 1);
        const r = await syncFolder(
          mine,
          from,
          name(to),
          from === paths.root ? include : [],
          snapshot,
          {
            seed: name(seed),
            unlessUsed: from === paths.root,
            ...(from === paths.root ? { reads } : {}),
          },
        );
        if (r.used || r.busy) {
          taken = true;
          // Only a run is one: a copying that was cut leaves its shell there too (AFD-564).
          if (r.used) beside = true;
          break;
        }
        if (!r.ok) {
          release();
          return { error: r.error ?? `Could not copy the files to ${env.host}` };
        }
        stamp ??= r.digest;
        if (from === paths.root) left = r.left ?? [];
      }
      if (!taken) return { env: { ...mine, stamp }, release, beside, left };
      release();
    } catch (e) {
      release();
      return { error: `Could not copy the files to ${env.host}: ${(e as Error).message}` };
    }
  }
  return {
    error: `All ${MOST} copies of this folder on ${env.host} are used by runs that still go there: stop some first`,
  };
}
