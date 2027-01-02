// What a run reads on an SSH host is what is in the folder: links, submodules, odd names, whatever
// changed kind, and whatever happened to the copy there meanwhile. The host is a folder here
// and this machine's sh runs the real scripts.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 120_000 });
vi.mock('../../../src/node/ssh/exec', async (original) =>
  (await import('./sshHere')).here(await original()),
);

import { remotePaths } from '../../../src/core/run/ssh';
import { sshWhy } from '../../../src/node/ssh/exec';
import { type SshEnv, syncWorkspace } from '../../../src/node/ssh/remote';
import { forgetSynced, missingInMount, syncFolder } from '../../../src/node/ssh/sync';
import { base, HOST, net, wire } from './sshHere';

const env = { kind: 'ssh', host: 'ops1', dir: '$HOME/.afd/net', label: 'ops1' } as SshEnv;
const probe = join(base, 'probe');
const windows = process.platform === 'win32';
let n = 0;
let root = '';
let git = (..._: string[]) => '';

const put = (name: string, text: string, at = root) => {
  mkdirSync(join(at, name, '..'), { recursive: true });
  writeFileSync(join(at, name), text);
};
const link = (to: string, name: string) => {
  mkdirSync(join(root, name, '..'), { recursive: true });
  symlinkSync(to, join(root, name));
};
const there = () =>
  join(HOST, remotePaths(env, undefined, { root, probe }).root.replace('$HOME/', ''));
const sync = () => syncWorkspace(env, { root, probe });

/** Every file as Ansible reads it, links followed; a link itself as `-> target`. */
function shown(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.name === '.git' || e.name.startsWith('.afd-')) continue;
    if (e.isSymbolicLink()) out[path] = `-> ${readlinkSync(join(dir, path))}`;
    if (!existsSync(join(dir, path))) continue;
    if (statSync(join(dir, path)).isDirectory()) Object.assign(out, shown(dir, path));
    else out[path] ??= readFileSync(join(dir, path), 'utf8');
  }
  return out;
}
/** The copy is the folder, after this sync. */
async function same() {
  expect(await sync()).toBeUndefined();
  expect(shown(there())).toEqual(shown(root));
}

beforeEach(() => {
  forgetSynced();
  delete net.cutAfter;
  root = join(base, `w${++n}`, 'net');
  mkdirSync(root, { recursive: true });
  mkdirSync(HOST, { recursive: true });
  put('afd.py', '', probe);
  git = (...args) =>
    execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=Dana', ...args], {
      cwd: root,
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: 'd@example.com',
        GIT_COMMITTER_EMAIL: 'd@example.com',
      },
      stdio: 'pipe',
    }).toString();
  git('init', '-q');
  put('site.yml', 'site');
});
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

describe('links and repositories in the folder', () => {
  // Windows makes links for an administrator or in developer mode only.
  it.skipIf(windows)('linked folders and files lead to the same files there', async () => {
    put('shared/group_vars/all.yml', 'mtu: 9000');
    put('shared/roles/ntp/tasks/main.yml', 'ntp');
    link('../shared/group_vars', 'inventory/group_vars');
    link(join(root, 'shared/roles'), 'roles');
    link('site.yml', 'all.yml');
    link('dana@laptop.4711', '.#site.yml');
    // What a link leads to comes too when .gitignore names it.
    put('.gitignore', 'vendor/\n');
    put('vendor/acl/tasks/main.yml', 'acl');
    link('vendor', 'collected');
    expect(await sync()).toBeUndefined();
    const at = (f: string) => readFileSync(join(there(), f), 'utf8');
    expect(at('inventory/group_vars/all.yml')).toBe('mtu: 9000');
    expect(at('roles/ntp/tasks/main.yml')).toBe('ntp');
    expect(at('all.yml')).toBe('site');
    expect(at('collected/acl/tasks/main.yml')).toBe('acl');
    expect(shown(there())).toEqual({ ...shown(root), roles: '-> shared/roles' });
  });

  it.skipIf(windows)(
    'a link out of the folder refuses by name, before anything changes',
    async () => {
      await same();
      put('all.yml', 'mtu: 9000', join(root, '../common'));
      link('../../common', 'inventory/group_vars');
      put('site.yml', 'changed');
      const said = await sync();
      expect(said).toContain('inventory/group_vars is a link to ');
      expect(said).toContain('outside of this folder');
      expect(readFileSync(join(there(), 'site.yml'), 'utf8')).toBe('site');
      // The way out it names, for a link Git has too, and the interpreter of a Python environment.
      git('add', '.');
      put('.gitignore', 'inventory/group_vars\n');
      expect(await sync()).toContain('git rm --cached "inventory/group_vars"');
      git('rm', '-q', '--cached', 'inventory/group_vars');
      put('venv/pyvenv.cfg', '');
      link(process.execPath, 'venv/bin/python3');
      expect(await sync()).toBeUndefined();
      expect(readdirSync(join(there(), 'venv')).sort()).toEqual(['bin', 'pyvenv.cfg']);
      expect(existsSync(join(there(), 'inventory'))).toBe(false);
    },
  );

  it.skipIf(windows)(
    'a container that has the folder mounted misses what a link out leads to',
    async () => {
      put('shared/all.yml', 'mtu: 9000');
      put('all.yml', 'mtu: 9000', join(root, '../common'));
      link('../shared', 'inventory/group_vars');
      link('gone.yml', 'later.yml');
      expect(await missingInMount(root, '/work', [])).toEqual({ left: [] });
      link('../common', 'group_vars');
      expect((await missingInMount(root, '/work', [])).error).toContain(
        'group_vars is a link to ../common',
      );
      // Mounted there by an option of the user.
      expect(await missingInMount(root, '/work', ['/common'])).toEqual({ left: [] });
      link('/etc/hosts', 'docs/hosts');
      expect(await missingInMount(root, '/work', ['/common'])).toEqual({ left: ['docs/hosts'] });
      link(join(root, 'shared'), 'roles');
      const { error } = await missingInMount(root, '/work', ['/common']);
      expect(error).toContain('there the link leads to another file, or to none');
      expect(error).toContain('Make it a relative link');
    },
  );

  it.skipIf(windows)('a link out that the run does not need is left out, by name', async () => {
    put('all.yml', 'mtu: 9000', join(root, '../common'));
    link('/etc/hosts', 'docs/hosts');
    link('../common', 'latest');
    git('add', '.');
    const copy = (reads: object = {}) => syncFolder(env, root, 'repo', [], false, { reads });
    const flow = (impl: object, title = '') =>
      ({ nodes: [{ title, impl }], annotations: [{ text: 'see docs/hosts' }] }) as never;
    const left = ['docs/hosts', 'latest'];
    // Words for people name it, and `latest` is a state of a package.
    const packages = flow({ apt: { name: 'ntp', state: 'latest' } }, 'As in docs/hosts');
    expect(await copy({ doc: packages })).toMatchObject({ ok: true, left });
    expect(existsSync(join(HOST, '.afd/net/repo/docs'))).toBe(false);
    // What the flow, the inventory of the run or ansible.cfg names is needed.
    for (const impl of [
      { copy: { src: 'docs/hosts' } },
      { copy: { src: '{{ playbook_dir }}/../docs/' } },
      { copy: { src: 'latest' } },
      { shell: 'grep fw-01 docs/hosts' },
      { 'ansible.builtin.debug': { msg: "{{ lookup('file', 'latest/all.yml') }}" } },
      { x: "with_fileglob: ['docs/*']" },
    ])
      expect(await copy({ doc: flow(impl) }), JSON.stringify(impl)).toMatchObject({ ok: false });
    expect(await copy({ inventory: 'latest/all.yml' })).toMatchObject({ ok: false });
    put('ansible.cfg', '[defaults]\n# roles_path = latest\n');
    expect(await copy()).toMatchObject({ ok: true, left });
    put('ansible.cfg', '[defaults]\nroles_path = latest\n');
    expect((await copy()).error).toContain('latest is a link to ');
    // Read through another link: group_vars -> vendor, with a link out in it.
    put('ansible.cfg', '');
    link('../../common/all.yml', 'vendor/all.yml');
    expect(await copy()).toMatchObject({ left: [...left, 'vendor/all.yml'] });
    link('vendor', 'group_vars');
    expect((await copy()).error).toContain('vendor/all.yml is a link to ');
  });

  it('links that Git wrote as plain files on Windows are links there', async () => {
    put('shared/group_vars/all.yml', 'mtu: 9000');
    put('inventory/group_vars', '../shared/group_vars');
    git('config', 'core.symlinks', 'false');
    git('add', 'shared');
    const hash = git('hash-object', '-w', 'inventory/group_vars').trim();
    git('update-index', '--add', '--cacheinfo', `120000,${hash},inventory/group_vars`);
    expect(await sync()).toBeUndefined();
    expect(readFileSync(join(there(), 'inventory/group_vars/all.yml'), 'utf8')).toBe('mtu: 9000');
  });

  it('files of submodules and of repositories inside this one', async () => {
    const lib = join(base, `lib${n}`);
    put('tasks/main.yml', 'from the submodule', lib);
    const inLib = (...a: string[]) => git('-C', lib, ...a);
    inLib('init', '-q');
    inLib('add', '.');
    inLib('commit', '-qm', 'one');
    git('submodule', '--quiet', 'add', lib.replaceAll('\\', '/'), 'roles/lib');
    put('roles/lib/tasks/extra.yml', 'not committed yet');
    put('roles/own/tasks/main.yml', 'a clone');
    git('init', '-q', 'roles/own');
    // One that is not checked out here is as empty there.
    git('submodule', '--quiet', 'add', lib.replaceAll('\\', '/'), 'roles/none');
    git('commit', '-qm', 'one');
    git('submodule', '--quiet', 'deinit', '-f', 'roles/none');
    expect(Object.keys(shown(root))).toContain('roles/lib/tasks/main.yml');
    await same();
  });
});

describe('a copy that changed on the host', () => {
  it('put back from a snapshot, deleted, edited or missing a file, it is made new', async () => {
    put('group_vars/all.yml', 'mtu: 9000');
    await same();
    cpSync(there(), join(base, 'snapshot'), { recursive: true });
    put('group_vars/all.yml', 'mtu: 1400');
    await same();
    // The host's disk is put back to how it was before.
    rmSync(there(), { recursive: true });
    renameSync(join(base, 'snapshot'), there());
    await same();
    rmSync(there(), { recursive: true });
    await same();
    // As a run does that writes into the folder there.
    writeFileSync(join(there(), 'group_vars/all.yml'), 'mtu: 1499');
    await same();
    rmSync(join(there(), 'group_vars/all.yml'));
    await same();
  });

  it('a folder moved there by hand is noticed (AFD-576)', async () => {
    put('inventory/group_vars/all.yml', 'mtu: 9000');
    put('inventory/host_vars/sw-edge-01/main.yml', 'mtu: 1500');
    await same();
    const at = (name: string) => join(there(), 'inventory', name);
    renameSync(at('group_vars'), at('group_vars.off'));
    await same();
    // One in the place of the other: as many files as before.
    renameSync(at('group_vars'), at('x'));
    renameSync(at('host_vars'), at('group_vars'));
    renameSync(at('x'), at('host_vars'));
    await same();
  });

  it('two folders with the same names in them that changed places are noticed (AFD-585)', async () => {
    put('inventory/lab/group_vars/all.yml', 'mtu: 9000');
    put('inventory/prod/group_vars/all.yml', 'mtu: 1500');
    await same();
    const at = (name: string) => join(there(), 'inventory', name);
    renameSync(at('lab'), at('x'));
    renameSync(at('prod'), at('lab'));
    renameSync(at('x'), at('prod'));
    await same();
  });

  it('what a run adds there is no change, also in a folder of ours', async () => {
    put('roles/mtu/tasks/main.yml', '[]');
    put('site.yml', '[]');
    await same();
    wire.length = 0;
    const add = (name: string) => {
      mkdirSync(join(there(), name, '..'), { recursive: true });
      writeFileSync(join(there(), name), 'x');
    };
    add('site.retry');
    add('facts/sw-edge-01');
    add('collections/ansible_collections/acme/net/README.md');
    add('roles/mtu/tasks/added.yml');
    add('roles/mtu/library/__pycache__/x.pyc');
    expect(await sync()).toBeUndefined();
    expect(wire.flat()).toEqual([]);
    expect(existsSync(join(there(), 'site.retry'))).toBe(true);
  });

  it('one with a stamp of an earlier version is made new once', async () => {
    put('site.yml', '[]');
    await same();
    const stamp = join(there(), '.afd-stamp');
    const files = Object.keys(shown(there())).length;
    writeFileSync(stamp, `${readFileSync(stamp, 'utf8').split(' ')[0]} ${files}\n`);
    wire.length = 0;
    await same();
    expect(wire.flat()).toContain('site.yml');
    wire.length = 0;
    await same();
    expect(wire.flat()).toEqual([]);
  });

  it('sends what changed only, also in a new session', async () => {
    await same();
    wire.length = 0;
    forgetSynced();
    await same();
    expect(wire.flat()).toEqual([]);
    put('site.yml', 'other');
    await same();
    expect(wire.flat()).toEqual(['site.yml']);
  });

  it('a connection cut in the middle is an error, and the next copy is right', async () => {
    put('a.bin', 'a'.repeat(300_000));
    put('b.bin', 'b'.repeat(300_000));
    // The last one: between two entries of the archive, which tar takes for its end.
    for (const [i, cutAfter] of [0, 700, 200_000, -2048].entries()) {
      if (i === 3) rmSync(there(), { recursive: true });
      put('a.bin', `${i}`.repeat(300_000));
      net.cutAfter = cutAfter;
      expect(await sync(), `cut after ${cutAfter}`).toMatch(/Could not copy/);
      delete net.cutAfter;
      await same();
    }
  });
});

describe('what changes kind, and names', () => {
  it('a file becomes a folder and back, in one session and in a new one', async () => {
    const f = 'inventory/host_vars/sw-edge-01';
    for (const fresh of [false, true]) {
      put(f, 'mtu: 1500');
      await same();
      if (fresh) forgetSynced();
      rmSync(join(root, f));
      put(`${f}/main.yml`, 'mtu: 1500');
      put(`${f}/vault.yml`, 'x');
      await same();
      if (fresh) forgetSynced();
      rmSync(join(root, f), { recursive: true });
    }
    put(f, 'mtu: 1500');
    // Python left its bytecode in the folder there.
    mkdirSync(join(there(), f, '__pycache__'));
    writeFileSync(join(there(), f, '__pycache__', 'x.pyc'), '');
    await same();
  });

  it.skipIf(windows)('a link turned, become a folder, or deleted while nothing ran', async () => {
    const when = new Date(1_800_000_000_000);
    for (const name of ['a', 'b']) {
      put(`${name}/x.yml`, name);
      put(`${name}.yml`, name);
      utimesSync(join(root, `${name}.yml`), when, when);
    }
    link('a.yml', 'now.yml');
    link('a', 'now');
    await same();
    rmSync(join(root, 'now.yml'));
    link('b.yml', 'now.yml');
    await same();
    rmSync(join(root, 'now'));
    put('now/x.yml', 'own');
    await same();
    expect(readFileSync(join(there(), 'a/x.yml'), 'utf8')).toBe('a');
    rmSync(join(root, 'now.yml'));
    forgetSynced();
    await same();
    // Another file of the same size put in its place with its time.
    put('c.yml', 'c');
    utimesSync(join(root, 'c.yml'), when, when);
    renameSync(join(root, 'c.yml'), join(root, 'a.yml'));
    await same();
  });

  it('any name works', async () => {
    const long = `roles/${'long-'.repeat(17)}/${'name-'.repeat(20)}.yml`;
    const odd = windows
      ? []
      : ['files/tab\\there.txt', 'files/two\nlines', 'files/a\tb', '*', '"q"'];
    for (const f of ['-dash.yml', '-rf/x', 'Größe.yml', "it's $HOME", ' lead', long, ...odd])
      put(f, f);
    await same();
    forgetSynced();
    rmSync(there(), { recursive: true });
    await same();
    for (const f of ['-dash.yml', '-rf', ...odd]) rmSync(join(root, f), { recursive: true });
    await same();
  });

  it('a full disk is said as such', () => {
    const tar = [
      'tar: files/image.bin: Cannot write: No space left on device',
      'tar: site.yml: Cannot open: No space left on device',
      'tar: Exiting with failure status due to previous errors',
    ].join('\n');
    expect(sshWhy(tar)).toBe(
      'the disk there is full (tar: files/image.bin: Cannot write: No space left on device)',
    );
    expect(sshWhy('tar: x: Cannot open: Is a directory\ntar: Exiting with failure status')).toBe(
      'tar: x: Cannot open: Is a directory',
    );
  });
});
