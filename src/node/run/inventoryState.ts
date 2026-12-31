// AFD-584: whether the inventory still says what a person agreed to. The names of the hosts can stay
// while their addresses, users or other variables change (another branch, a pull), so the files are
// compared, not only the answer. Of a program or a plugin only its file is: what it answers can
// differ each time, and the hosts it names are compared anyway.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { defaultInventory } from '../../core/inventory/origins';

const MAX_FILES = 5000;
const MAX_BYTES = 4 * 1024 * 1024;
const VARIABLES = ['group_vars', 'host_vars'];

/**
 * A digest of the inventory's files: the setting's, else those ansible.cfg names, with the
 * variables beside them and beside the flow's playbook.
 */
export async function inventoryState(
  root: string,
  setting: string | undefined,
  playbooks: readonly string[] = [],
): Promise<string> {
  const hash = createHash('sha256');
  const cfg = await readFile(join(root, 'ansible.cfg'), 'utf8').catch(() => '');
  const sources = setting ? [setting] : defaultInventory(cfg);
  const seen = new Set<string>();
  const add = async (path: string): Promise<void> => {
    if (seen.has(path) || seen.size >= MAX_FILES || basename(path) === '.git') return;
    seen.add(path);
    const at = await stat(path).catch(() => undefined);
    hash.update(`\0${path}\0`);
    if (!at) return;
    if (at.isDirectory()) {
      // A link to a folder could lead in a circle.
      if ((await lstat(path)).isSymbolicLink()) return;
      for (const name of (await readdir(path).catch(() => [])).sort()) await add(join(path, name));
    } else if (at.size > MAX_BYTES) hash.update(`${at.size} ${at.mtimeMs}`);
    else if (at.isFile()) hash.update(await readFile(path).catch(() => ''));
  };
  for (const source of sources) {
    if (source.includes(',')) {
      hash.update(source);
      continue;
    }
    const path = isAbsolute(source) ? source : resolve(root, source);
    await add(path);
    for (const name of VARIABLES) await add(join(dirname(path), name));
  }
  for (const dir of [root, ...playbooks]) for (const name of VARIABLES) await add(join(dir, name));
  return hash.digest('hex');
}
