// AFD-446: the files a subflow's steps run, read from the working copy to go with it to a library
// on Ansible Flow Server: a role's folder (`roles/<name>`), or the one file a step names. The
// server takes them only for what its library lacks, and holds the same limits.

import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface NeededFile {
  /** The path in the repository, with forward slashes. */
  path: string;
  base64: string;
  executable?: boolean;
}

/** What one save copies at most (the server's limits). */
export const LIBRARY_COPY_MAX_FILES = 500;
export const LIBRARY_COPY_MAX_BYTES = 8 * 1024 * 1024;

const plain = (path: string) => path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
/** A path that stays inside the repository. */
const inside = (path: string) =>
  path !== '' &&
  !path.startsWith('/') &&
  !/^[a-zA-Z]:/.test(path) &&
  !/(^|\/)\.\.(\/|$)/.test(path);

/**
 * Reads what `needs` name under `root`. Links are left out (they could lead out of the folder),
 * and so is a need the working copy does not have. `over` says why nothing is returned when it
 * is more than a save copies.
 */
export async function gatherNeeds(
  root: string,
  needs: readonly { kind: 'playbook' | 'role' | 'file'; path: string }[],
): Promise<{ files: NeededFile[]; bytes: number; over?: string }> {
  const paths = new Set<string>();
  const walk = async (rel: string): Promise<void> => {
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(join(root, rel));
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) paths.add(rel);
    else if (stat.isDirectory())
      for (const name of (await readdir(join(root, rel))).sort()) await walk(`${rel}/${name}`);
  };
  for (const n of needs) {
    const path = plain(n.path);
    if (!inside(path)) continue;
    await walk(n.kind === 'role' ? `roles/${path}` : path);
    if (paths.size > LIBRARY_COPY_MAX_FILES) break;
  }
  const files: NeededFile[] = [];
  let bytes = 0;
  for (const path of paths) {
    const data = await readFile(join(root, path));
    bytes += data.length;
    if (files.length >= LIBRARY_COPY_MAX_FILES || bytes > LIBRARY_COPY_MAX_BYTES)
      return {
        files: [],
        bytes,
        over: `What the steps run is more than a save copies (${LIBRARY_COPY_MAX_FILES} files, ${LIBRARY_COPY_MAX_BYTES / 1024 / 1024} MB): push it to the library project with git`,
      };
    const mode = (await lstat(join(root, path))).mode;
    files.push({
      path,
      base64: data.toString('base64'),
      // Windows has no executable bit: every file reads as one there, so none is marked.
      ...(process.platform !== 'win32' && mode & 0o111 ? { executable: true } : {}),
    });
  }
  return { files, bytes };
}
