// AFD-494: the folder an agent's run keeps its code in, beside the flow in the repository, is
// removed when the run ends. A server that is killed removes nothing, so each folder is noted in
// the storage while its run lives, and the next server (or run) removes those whose server is gone.
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { RUN_LIMITS } from '../../core/ai/runTools';
import { processAlive } from '../run/exec';

const NAME = /^\.afd-(agent|run)-[\w-]+$/;
/**
 * A killed server's playbook still runs and reads the folder: until its pause times out and it
 * stops by itself, the folder stays.
 */
const GRACE_MS = (RUN_LIMITS.pauseS + 300) * 1000;
/** Past it the folder is left over whatever runs under the process id by now: ids are used again. */
const OLD_MS = 24 * 3600 * 1000;

interface Note {
  dir: string;
  pid: number;
  host: string;
  at: number;
}

const notes = (storage: string) => join(storage, 'agent-code');

/** Makes the run's code folder, which ignores itself. Returns what removes it again. */
export async function makeCodeDir(storage: string, dir: string): Promise<() => Promise<void>> {
  const note = join(notes(storage), `${basename(dir).slice(1)}-${process.pid}.json`);
  const text: Note = { dir, pid: process.pid, host: hostname(), at: Date.now() };
  // Before the folder: a folder is never there without its note. Without storage it goes unnoted.
  await mkdir(notes(storage), { recursive: true })
    .then(() => writeFile(note, JSON.stringify(text), 'utf8'))
    .catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '.gitignore'), '*\n', 'utf8');
  return async () => {
    await rm(dir, { recursive: true, force: true })
      .then(() => rm(note, { force: true }))
      .catch(() => undefined);
  };
}

/** Removes the code folders of servers that are gone. Best effort: never throws. */
export async function sweepCodeDirs(storage: string, now = Date.now()): Promise<void> {
  const files = await readdir(notes(storage)).catch(() => [] as string[]);
  for (const name of files) {
    const file = join(notes(storage), name);
    try {
      const { dir, pid, host, at } = JSON.parse(await readFile(file, 'utf8')) as Note;
      const age = now - at;
      // A process id says nothing on another machine that shares the storage.
      const gone = host === hostname() && !processAlive(pid) && age > GRACE_MS;
      if (!gone && !(age > OLD_MS)) continue;
      // Only a folder a run made: its name, and the file it ignores itself with.
      if (isAbsolute(dir) && NAME.test(basename(dir)) && existsSync(join(dir, '.gitignore')))
        await rm(dir, { recursive: true, force: true });
      await rm(file, { force: true });
    } catch {
      // Being written, or not to be removed now: the next sweep tries again.
    }
  }
}

/** Sweeps now and once more when the folders of a server killed just before may go. */
export function sweepAtStart(storage: string): void {
  void sweepCodeDirs(storage);
  setTimeout(() => void sweepCodeDirs(storage), GRACE_MS + 60_000).unref();
}

/** Where the MCP server keeps runs: the extension's storage it was installed in (…/mcp/..). */
export function mcpStorage(serverDir: string, env: NodeJS.ProcessEnv, tmp: string): string {
  if (env.AFD_MCP_STORAGE?.trim()) return env.AFD_MCP_STORAGE.trim();
  const parts = serverDir.split(/[\\/]/);
  if (parts.at(-1) === 'mcp') return join(serverDir, '..');
  return join(tmp, 'afd-mcp-storage');
}
