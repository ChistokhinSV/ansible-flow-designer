// AFD-438: an Ansible Flow Server environment's modules without its image: the docs the server
// read are fetched into the catalog cache and indexed as the probe's own are; and what Switch
// Ansible Environment… offers for the server's environments.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { collectionFile } from '../../../src/core/catalog/shape';
import { serverChoices } from '../../../src/core/run/serverEnvironment';
import { CatalogIndex, sqliteAvailable } from '../../../src/node/catalog/catalogIndex';
import { checkedManifest } from '../../../src/node/catalog/dumpFiles';
import { type ServerCatalogSource, serverDumps } from '../../../src/node/catalog/serverCatalog';

const FILES = join(__dirname, '../../fixtures/catalog/files');
const dumps = readdirSync(FILES)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(FILES, f), 'utf8')) as Record<string, unknown>);
const cache = mkdtempSync(join(tmpdir(), 'afd-server-catalog-'));
afterAll(() => rmSync(cache, { recursive: true, force: true }));

function source(state: 'ready' | 'loading' | 'error' = 'ready') {
  const asked: string[] = [];
  const src: ServerCatalogSource = {
    name: 'net-tools',
    catalog: async () =>
      state === 'ready'
        ? {
            state,
            collections: [
              ...dumps.map((d) => ({ name: String(d.collection), version: String(d.version) })),
              // A name that would leave the cache folder is never fetched or written.
              { name: '../../outside.x', version: '1.0.0' },
            ],
          }
        : { state, ...(state === 'error' ? { error: 'It has no successful build yet' } : {}) },
    docs: async (name) => {
      asked.push(name);
      return dumps.find((d) => d.collection === name);
    },
  };
  return { src, asked };
}

describe('the catalog of a server environment (AFD-438)', () => {
  it('fetches each collection once, into dumps the index is built from', async () => {
    const first = source();
    const got = await serverDumps(first.src, cache);
    expect(got.state).toBe('ready');
    if (got.state !== 'ready') return;
    expect(first.asked.sort()).toEqual(dumps.map((d) => String(d.collection)).sort());
    const outside = got.manifest.collections.find((c) => c.name.includes('outside'));
    expect(outside).toMatchObject({ file: '', error: expect.stringContaining('not a collection') });
    const manifest = checkedManifest(got.manifest, cache);
    const good = manifest.collections.filter((c) => !c.error);
    expect(good).toHaveLength(dumps.length);
    for (const c of good) expect(existsSync(join(cache, c.file))).toBe(true);
    // The same docs, so the same modules as with the image at hand.
    if (sqliteAvailable()) {
      const files = good
        .map((c) => collectionFile(JSON.parse(readFileSync(join(cache, c.file), 'utf8'))))
        .filter((f) => !!f);
      const index = CatalogIndex.build(':memory:', files);
      expect(index.stats().collections).toBe(dumps.length);
      const some = dumps.flatMap((d) => d.plugins as { fqcn: string; type: string }[]);
      const module = some.find((p) => p.type === 'module');
      expect(index.plugin(module?.fqcn as string)?.fqcn).toBe(module?.fqcn);
      index.close();
    }
    // Again: nothing is fetched, the cache has them.
    const second = source();
    const again = await serverDumps(second.src, cache);
    expect(second.asked).toEqual([]);
    expect(again.state === 'ready' && again.manifest.collections.filter((c) => !c.error)).toEqual(
      good.map((c) => ({ ...c, dumped: undefined })).map(({ dumped: _d, ...c }) => c),
    );
  });

  it('says the server is still reading, or why it has no catalog', async () => {
    expect(await serverDumps(source('loading').src, cache)).toEqual({ state: 'loading' });
    expect(await serverDumps(source('error').src, cache)).toEqual({
      state: 'error',
      error: 'It has no successful build yet',
    });
  });
});

describe("the server's environments in Switch Ansible Environment… (AFD-438)", () => {
  const environments = [
    {
      id: 'e1',
      name: 'net-tools',
      pull: { image: 'registry.example.com/net/tools:3' },
      catalog: { collections: { 'cisco.ios': '11.7.0', 'ansible.netcommon': '8.7.1' } },
    },
    {
      id: 'e2',
      name: 'built-here',
      pull: { why: 'Its image was built on the server and is not pushed to a registry' },
    },
  ];

  it('offers the modules of each, and its image for local runs only when it can be pulled', () => {
    const got = serverChoices(environments, { environment: '', image: '' }, true);
    expect(got.map((c) => [c.label, c.image])).toEqual([
      ['Server: net-tools, modules only', undefined],
      ['Server: net-tools, and run locally in its image', 'registry.example.com/net/tools:3'],
      ['Server: built-here, modules only', undefined],
    ]);
    expect(got[0]?.detail).toContain('2 collections');
    expect(got[2]?.detail).toContain(
      'Local runs in its image: no. Its image was built on the server',
    );
    // Without Docker or Podman no image is offered, and the line says so.
    const bare = serverChoices(environments, { environment: '', image: '' }, false);
    expect(bare.map((c) => c.image)).toEqual([undefined, undefined]);
    expect(bare[0]?.detail).toContain('need Docker or Podman');
  });

  it('marks the one in use, and offers to go back to the local modules', () => {
    const modules = serverChoices(
      environments,
      { environment: 'net-tools', image: 'other:1' },
      true,
    );
    expect(modules.filter((c) => c.current).map((c) => c.label)).toEqual([
      'Server: net-tools, modules only',
    ]);
    expect(modules.at(-1)).toMatchObject({ label: 'Server: no environment', environment: '' });
    const image = serverChoices(
      environments,
      { environment: 'net-tools', image: 'registry.example.com/net/tools:3' },
      true,
    );
    expect(image.filter((c) => c.current).map((c) => c.label)).toEqual([
      'Server: net-tools, and run locally in its image',
    ]);
  });
});
