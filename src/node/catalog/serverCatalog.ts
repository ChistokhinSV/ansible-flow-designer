// AFD-438: the module catalog of an Ansible Flow Server environment, without its image: the server
// read each collection's plugin docs from the image; they are fetched into the catalog cache under
// the names the probe gives its own dumps, so the same index is built from them (and a collection
// this machine already has docs of is not fetched again).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectionFile } from '../../core/catalog/shape';
import type { Manifest } from '../../core/catalog/types';

export interface ServerCatalogSource {
  /** The environment's name on the server. */
  name: string;
  catalog(): Promise<{
    state: 'ready' | 'loading' | 'error';
    error?: string;
    collections?: { name: string; version: string }[];
  }>;
  docs(collection: string): Promise<unknown>;
}

export type ServerDumps =
  | { state: 'ready'; manifest: Manifest }
  | { state: 'loading' }
  | { state: 'error'; error: string };

// Names and versions come from the server, and become file names here.
const NAME = /^[\w-]+\.[\w-]+$/;
const VERSION = /^[\w.+*-]+$/;

/** The dump of a collection version already in the cache, as a path relative to it. */
function cached(cache: string, file: string): string | undefined {
  if (!existsSync(cache)) return undefined;
  for (const d of readdirSync(cache, { withFileTypes: true }))
    if (d.isDirectory() && /^\d+\.\d+$/.test(d.name) && existsSync(join(cache, d.name, file)))
      return `${d.name}/${file}`;
  return undefined;
}

/**
 * The environment's docs in `cache`, as a manifest the index is built from. `loading`: the server
 * is still reading the image; ask again later.
 */
export async function serverDumps(
  source: ServerCatalogSource,
  cache: string,
  report: (message: string) => void = () => undefined,
): Promise<ServerDumps> {
  const listed = await source.catalog();
  if (listed.state === 'loading') return { state: 'loading' };
  if (listed.state === 'error')
    return { state: 'error', error: listed.error ?? 'The server has no catalog of it' };
  const collections: Manifest['collections'] = [];
  let core = '';
  const all = listed.collections ?? [];
  for (const [i, c] of all.entries()) {
    if (!NAME.test(c.name) || !VERSION.test(c.version)) {
      collections.push({ ...c, file: '', error: 'not a collection name the catalog accepts' });
      continue;
    }
    const file = `${c.name}@${c.version}.json`;
    const have = cached(cache, file);
    if (have) {
      collections.push({ ...c, file: have });
      core ||= have.split('/')[0] as string;
      continue;
    }
    report(`Fetching plugin docs from the server (${i + 1} of ${all.length})…`);
    try {
      const data = await source.docs(c.name);
      const read = collectionFile(data);
      if (!read || read.collection !== c.name) throw new Error('not a collection dump');
      const minor = /^\d+\.\d+/.exec(String(read.core ?? ''))?.[0] ?? '0.0';
      mkdirSync(join(cache, minor), { recursive: true });
      writeFileSync(join(cache, minor, file), JSON.stringify(data));
      collections.push({ ...c, file: `${minor}/${file}`, dumped: true });
      if (minor !== '0.0') core ||= String(read.core);
    } catch (e) {
      collections.push({ ...c, file: '', error: (e as Error).message });
    }
  }
  return { state: 'ready', manifest: { core, collections } };
}
