// AFD-564: two folders with one name, or two people on one account, share the folder on an SSH host.
// The host is a folder here, where this machine's sh runs the scripts for the host.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { insidePaths, probeProcess, runProcess } from '../../../src/core/run/command';
import { resolveEnvironment } from '../../../src/core/run/environment';

vi.mock('../../../src/node/ssh/exec', async (original) =>
  (await import('./sshHere')).here(await original()),
);

import { type SshEnv, syncWorkspace } from '../../../src/node/ssh/remote';
import { forgetSynced } from '../../../src/node/ssh/sync';
import { base, HOST } from './sshHere';

const probe = join(base, 'probe');

function checkout(at: string, inventory: string): string {
  const root = join(base, at, 'network');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'hosts.ini'), inventory);
  return root;
}

function env(who: string, sshDir = ''): SshEnv {
  const r = resolveEnvironment(
    {
      kind: 'ssh',
      containerEngine: 'auto',
      image: '',
      containerOptions: [],
      python: '',
      wslDistro: '',
      sshHost: 'ops1',
      sshDir,
    },
    {},
    'linux',
    'network',
    who,
  );
  if (!r.ok || r.env.kind !== 'ssh') throw new Error('no ssh environment');
  return r.env;
}

/** The inventory a run of this folder reads on the host: from the folder its command goes to. */
function inventoryOfRun(e: SshEnv, root: string): string {
  const spec = runProcess(
    e,
    { root, probe },
    {
      playbook: 'site.yml',
      check: true,
      runDir: '/x/01RUN',
      vault: false,
      hasConfig: false,
    },
    'afd-run-1',
  );
  const dir = insidePaths(e, { root, probe }).root;
  const quoted = dir.replace('$HOME', '"$HOME"');
  expect(spec.args.at(-1)).toContain(`cd ${quoted} &&`);
  // The probe, and a container's mount, are over the same copy.
  expect(probeProcess(e, { root, probe }, 'p').args.at(-1)).toContain(`cd ${quoted} &&`);
  const image = { ...e, container: { engine: 'docker' as const, image: 'ee', options: [] } };
  expect(probeProcess(image, { root, probe }, 'p').args.at(-1)).toContain(`${quoted}:/work:ro`);
  return readFileSync(join(HOST, dir.replace('$HOME/', ''), 'hosts.ini'), 'utf8');
}

describe('copies on an SSH host', { timeout: 120_000 }, () => {
  beforeEach(() => {
    forgetSynced();
    mkdirSync(HOST, { recursive: true });
    mkdirSync(probe, { recursive: true });
    writeFileSync(join(probe, 'afd.py'), '');
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it.each(['', '~/shared'])(
    'folders with one name keep their own files (sshDir "%s")',
    async (dir) => {
      const prod = checkout('prod', 'fw-01\n');
      const staging = checkout('staging', 'fw-99\n');
      const e = env('dana@laptop', dir);
      expect(await syncWorkspace(e, { root: prod, probe })).toBeUndefined();
      expect(await syncWorkspace(e, { root: staging, probe })).toBeUndefined();
      // Nothing changed here: nothing is sent, and the run must still find its own files.
      expect(await syncWorkspace(e, { root: prod, probe })).toBeUndefined();
      expect(inventoryOfRun(e, prod)).toBe('fw-01\n');
      expect(inventoryOfRun(e, staging)).toBe('fw-99\n');
    },
  );

  it('two machines with one name and one path have a copy each: each installation has its id', async () => {
    const { copiesOf } = await import('../../../src/node/ssh/copies');
    const { homedir } = await import('node:os');
    const mine = copiesOf();
    // The same for every window and process of this installation, kept in a file of the account.
    vi.resetModules();
    expect((await import('../../../src/node/ssh/copies')).copiesOf()).toBe(mine);
    const id = readFileSync(join(homedir(), '.afd', 'installation-id'), 'utf8').trim();
    expect(mine.endsWith(` ${id}`)).toBe(true);
    const paths = { root: '/home/ansible/network', probe };
    const other = mine.replace(id, id.replace(/./g, 'f'));
    expect(insidePaths(env(other), paths).root).not.toBe(insidePaths(env(mine), paths).root);
  });

  it('two people with the same path on one account have a copy each', () => {
    const paths = { root: '/home/ansible/network', probe };
    const dana = insidePaths(env('dana@laptop'), paths);
    const lee = insidePaths(env('lee@desk'), paths);
    expect(dana.root).not.toBe(lee.root);
    expect(dana.probe).not.toBe(lee.probe);
  });

  it('VS Code and the MCP server use one copy of a folder on Windows', () => {
    const at = (root: string) => insidePaths(env('dana@laptop'), { root, probe }).root;
    expect(at('c:\\work\\network')).toBe(at('C:\\work\\network\\'));
  });

  it('the folder a user set, and the files copied to it by hand, stay where they are', () => {
    const e = env('dana@laptop', '/srv/afd/net');
    expect(insidePaths(e, { root: '/w/network', probe }).root).toMatch(
      /^\/srv\/afd\/net\/repo-[0-9a-f]{16}$/,
    );
    expect(insidePaths(env('dana@laptop'), { root: '/w/network', probe }).cache).toBe(
      '$HOME/.afd/network/cache',
    );
  });
});
