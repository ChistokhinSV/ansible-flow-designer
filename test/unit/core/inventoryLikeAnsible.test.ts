// What a repository's inventory gives a run, as Ansible 2.19 to 2.21 reads it: which files, which of
// two values, and that a change lands in the file it was made in. Each expectation was checked with
// ansible-inventory of both versions.
import { describe, expect, it } from 'vitest';
import { readInventory } from '../../../src/core/inventory/files';
import { memoryFs } from '../../../src/core/inventory/memoryFs';
import { inventoryModel } from '../../../src/core/inventory/model';
import { planInventoryChanges } from '../../../src/core/inventory/plan';
import { buildVarIndex, hostGroups, repoAnswer } from '../../../src/core/inventory/varIndex';

const read = (files: Record<string, string>, inventory: string) =>
  readInventory(memoryFs(files), inventory);

async function varsOf(files: Record<string, string>, inventory: string, host: string) {
  const m = inventoryModel(await read(files, inventory));
  return m.hosts
    .find((h) => h.name === host)
    ?.vars?.map((v) => `${v.key}=${v.text} (${v.file}:${v.line + 1})`);
}

/** The value a run has for the host, with its groups'. */
async function runValue(
  files: Record<string, string>,
  inventory: string,
  host: string,
  key: string,
) {
  const index = await buildVarIndex(memoryFs(files), { inventory });
  return repoAnswer(index, key, {}, host)?.winner?.value;
}

function planned(plan: ReturnType<typeof planInventoryChanges>) {
  if ('error' in plan) throw new Error(plan.error);
  return plan;
}

describe('a folder inventory', () => {
  const FILES = {
    'lab/hosts.ini': '[edge]\nfw-01.example.com\nfw-02\n',
    'lab/core.yml': 'core:\n  hosts:\n    sw-edge-01:\n',
    'lab/old.cfg': '[edge]\nfw-99\n',
  };

  it('its .ini files are read, those Ansible skips are not', async () => {
    const data = await read(FILES, 'lab');
    expect(data.sources.map((s) => s.path)).toEqual(['lab/core.yml', 'lab/hosts.ini']);
    expect(inventoryModel(data).hosts.map((h) => h.name)).toEqual([
      'sw-edge-01',
      'fw-01.example.com',
      'fw-02',
    ]);
    const index = await buildVarIndex(memoryFs(FILES), { inventory: 'lab' });
    expect(index.hosts).toEqual(['fw-01.example.com', 'fw-02', 'sw-edge-01']);
  });

  it('what ansible.cfg has it skip is skipped', async () => {
    const cfg = '[defaults]\ninventory = lab\ninventory_ignore_extensions = ~, .ini\n';
    const data = await read({ ...FILES, 'ansible.cfg': cfg }, '');
    expect(data.sources.map((s) => s.path)).toEqual(['lab/core.yml', 'lab/old.cfg']);
    const by = '[inventory]\nignore_patterns = ^core\n';
    expect((await read({ ...FILES, 'ansible.cfg': by }, 'lab')).sources.map((s) => s.path)).toEqual(
      ['lab/hosts.ini'],
    );
  });
});

describe('variables files', () => {
  it('a host name with dots is no ending: its file is read and written', async () => {
    const files = {
      'inv/hosts.ini': '[edge]\nfw-01.example.com\n192.0.2.10\nnode.md\n',
      'inv/host_vars/fw-01.example.com': 'mtu: 9000\n',
      'inv/host_vars/192.0.2.10': 'mtu: 1600\n',
      'inv/host_vars/node.md': 'mtu: 1700\n',
      'inv/host_vars/README.md': '# notes\n',
      'inv/host_vars/fw-02.yml.bak': 'mtu: 1\n',
    };
    const data = await read(files, 'inv/hosts.ini');
    expect(data.varFiles.map((f) => f.name)).toEqual([
      '192.0.2.10',
      'fw-01.example.com',
      'node.md',
    ]);
    const plan = planned(
      planInventoryChanges(data, [
        { op: 'set_var', host: 'fw-01.example.com', key: 'ntp', value: '192.0.2.123' },
      ]),
    );
    expect(plan.writes).toEqual([
      { path: 'inv/host_vars/fw-01.example.com', text: 'mtu: 9000\nntp: 192.0.2.123\n' },
    ]);
    expect(
      planned(
        planInventoryChanges(data, [
          { op: 'rename_host', host: 'fw-01.example.com', to: 'fw-11.example.com' },
        ]),
      ).renames,
    ).toEqual([['inv/host_vars/fw-01.example.com', 'inv/host_vars/fw-11.example.com']]);
  });

  it('a folder wins over the file beside it, with its deeper folders and their order', async () => {
    const files = {
      'inv/hosts.ini': '[core]\nfw-01\n',
      'inv/group_vars/core.yml': 'x: file\nonly_file: 1\n',
      'inv/group_vars/core/a.yml': 'x: a\n',
      'inv/group_vars/core/B.yml': 'x: B\n',
      'inv/group_vars/core/deep/z.yml': 'deep: 1\n',
      'inv/group_vars/core/old.d/z.yml': 'not_read: 1\n',
    };
    const data = await read(files, 'inv/hosts.ini');
    const core = inventoryModel(data).groups.find((g) => g.name === 'core');
    expect(core?.vars.map((v) => `${v.key}=${v.text}`)).toEqual(['x=B', 'x=a', 'deep=1']);
    expect(await runValue(files, 'inv/hosts.ini', 'fw-01', 'x')).toBe('a');
    expect(await runValue(files, 'inv/hosts.ini', 'fw-01', 'deep')).toBe('1');
    expect(data.problems).toEqual([
      {
        file: 'inv/group_vars/core.yml',
        goesOn: true,
        line: 0,
        message: 'Ansible does not read this file: it uses inv/group_vars/core for core',
      },
    ]);
    // A rename takes all of it, the deeper folder with its own.
    expect(
      planned(planInventoryChanges(data, [{ op: 'rename_group', group: 'core', to: 'wan' }]))
        .renames,
    ).toEqual([
      ['inv/group_vars/core', 'inv/group_vars/wan'],
      ['inv/group_vars/core.yml', 'inv/group_vars/wan.yml'],
    ]);
  });

  it('a new variable is not put beside a folder Ansible reads in its place', async () => {
    const vault = '$ANSIBLE_VAULT;1.1;AES256\n6162\n';
    const files = {
      'inv/hosts.ini': '[core]\nfw-01\n',
      'inv/group_vars/core/vault.yml': vault,
      'inv/host_vars/fw-01': vault,
    };
    const data = await read(files, 'inv/hosts.ini');
    expect(
      planned(planInventoryChanges(data, [{ op: 'set_var', group: 'core', key: 'x', value: 1 }]))
        .writes[0]?.path,
    ).toBe('inv/group_vars/core/vars.yml');
    const r = planInventoryChanges(data, [{ op: 'set_var', host: 'fw-01', key: 'x', value: 1 }]);
    expect('error' in r && r.error).toMatch(/encrypted with ansible-vault/);
  });

  it('a file that was not read is said, and never written over', async () => {
    const files = { 'inv/hosts.ini': 'fw-01\n', 'inv/host_vars/fw-01.yml': 'mtu: 9000\n' };
    const fs = memoryFs(files);
    const data = await readInventory(
      { ...fs, read: async (p) => (p.includes('host_vars') ? undefined : fs.read(p)) },
      'inv/hosts.ini',
    );
    expect(data.problems[0]?.message).toMatch(/was not read here/);
    const r = planInventoryChanges(data, [{ op: 'set_var', host: 'fw-01', key: 'x', value: 1 }]);
    expect('error' in r && r.error).toMatch(/fw-01\.yml was not read/);
  });
});

describe('one variable written in two places', () => {
  const INI = '[edge]\nfw-01 mtu=1500 # first\n[core]\nfw-01 mtu=9000\n';

  it('the last one read is shown, used and changed: INI lines', async () => {
    const files = { 'hosts.ini': INI };
    expect(await varsOf(files, 'hosts.ini', 'fw-01')).toEqual(['mtu=9000 (hosts.ini:4)']);
    expect(await runValue(files, 'hosts.ini', 'fw-01', 'mtu')).toBe('9000');
    const plan = planned(
      planInventoryChanges(await read(files, 'hosts.ini'), [
        { op: 'set_var', host: 'fw-01', key: 'mtu', value: 1400 },
      ]),
    );
    expect(plan.writes[0]?.text).toBe('[edge]\nfw-01 mtu=1500 # first\n[core]\nfw-01 mtu=1400\n');
  });

  it("the last one read is shown, used and changed: YAML, by the order of a group's parts", async () => {
    // `children` is written after the group's own `hosts`, so the child's hosts are read last.
    const yaml = (last: number) =>
      [
        'core:',
        '  hosts:',
        '    fw-01: {mtu: 1500}',
        '  children:',
        '    edge:',
        '      hosts:',
        '        fw-01:',
        `          mtu: ${last}`,
        'wan:',
        '  hosts:',
        '    fw-01: {ntp: 192.0.2.1}',
        '',
      ].join('\n');
    const files = { 'hosts.yml': yaml(9000) };
    expect(await varsOf(files, 'hosts.yml', 'fw-01')).toEqual([
      'mtu=9000 (hosts.yml:8)',
      'ntp=192.0.2.1 (hosts.yml:11)',
    ]);
    const plan = planned(
      planInventoryChanges(await read(files, 'hosts.yml'), [
        { op: 'set_var', host: 'fw-01', key: 'mtu', value: 1400 },
      ]),
    );
    expect(plan.writes[0]?.text).toBe(yaml(1400));
  });

  it('a later file of a folder wins', async () => {
    const files = { 'inv/B.ini': 'fw-01 mtu=1\n', 'inv/a.ini': 'fw-01 mtu=2\n' };
    expect(await runValue(files, 'inv', 'fw-01', 'mtu')).toBe('2');
  });

  it('a range line read later wins over the own line, and a change goes where it counts', async () => {
    const files = { 'hosts.ini': '[a]\nsw-01 mtu=1500\n[b]\nsw-[01:04] mtu=9000\n' };
    const data = await read(files, 'hosts.ini');
    const row = inventoryModel(data).hosts.find((h) => h.name === 'sw-01')?.vars;
    expect(row).toMatchObject([
      { key: 'mtu', value: 9000, readOnly: expect.stringMatching(/range/) },
    ]);
    const op = { op: 'set_var', host: 'sw-01', key: 'mtu', value: 1400 } as const;
    expect(planned(planInventoryChanges(data, [op])).writes).toEqual([
      { path: 'host_vars/sw-01.yml', text: '---\nmtu: 1400\n' },
    ]);
    const r = planInventoryChanges(data, [{ ...op, where: 'inventory' }]);
    expect('error' in r && r.error).toMatch(/a host range on line 4 of hosts\.ini sets mtu/);
  });

  it('a host of a group is not ungrouped, though written before the first group too', async () => {
    const index = await buildVarIndex(memoryFs({ 'hosts.ini': 'fw-01\nfw-02\n[edge]\nfw-01\n' }), {
      inventory: 'hosts.ini',
    });
    expect([...hostGroups(index, 'fw-01')].sort()).toEqual(['all', 'edge']);
    expect(index.groups.ungrouped?.hosts).toEqual(['fw-02']);
  });

  it('a group priority counts in the inventory file only', async () => {
    const files = {
      'inv/hosts.ini': '[a]\nfw-01\n[a:vars]\nx=a\n[b]\nfw-01\n[b:vars]\nx=b\n',
      'inv/group_vars/a.yml': 'ansible_group_priority: 10\n',
    };
    expect(await runValue(files, 'inv/hosts.ini', 'fw-01', 'x')).toBe('b');
    files['inv/hosts.ini'] += '[a:vars]\nansible_group_priority=10\n';
    expect(await runValue(files, 'inv/hosts.ini', 'fw-01', 'x')).toBe('a');
  });
});

describe('a change of one row', () => {
  const FILES = {
    'inv/core.yml': 'core:\n  hosts:\n    sw-edge-01:\n      mtu: 1500\n',
    'inv/host_vars/sw-edge-01.yml': 'mtu: 9216\n',
  };
  const op = { op: 'set_var', host: 'sw-edge-01', key: 'mtu', value: 1400 } as const;

  it('without a file, the value a run uses is changed', async () => {
    const plan = planned(planInventoryChanges(await read(FILES, 'inv'), [op]));
    expect(plan.writes).toEqual([{ path: 'inv/host_vars/sw-edge-01.yml', text: 'mtu: 1400\n' }]);
    expect(plan.lines).toEqual(['Set mtu for sw-edge-01 in inv/host_vars/sw-edge-01.yml.']);
  });

  it('with a file, that one is changed, and the one that wins is said', async () => {
    const data = await read(FILES, 'inv');
    for (const file of Object.keys(FILES)) {
      const set = planned(planInventoryChanges(data, [{ ...op, file }]));
      expect(set.writes.map((w) => w.path)).toEqual([file]);
      const { value: _v, ...rest } = op;
      const removed = planned(planInventoryChanges(data, [{ ...rest, op: 'remove_var', file }]));
      expect(removed.writes.map((w) => w.path)).toEqual([file]);
      expect(removed.writes[0]?.text).not.toContain('mtu');
    }
    expect(planned(planInventoryChanges(data, [{ ...op, file: 'inv/core.yml' }])).lines).toEqual([
      'Set mtu for sw-edge-01 in inv/core.yml; inv/host_vars/sw-edge-01.yml sets it too, and a run uses that.',
    ]);
    const r = planInventoryChanges(data, [{ ...op, file: 'inv/host_vars/fw-01.yml' }]);
    expect('error' in r && r.error).toMatch(/is not a file with variables of sw-edge-01/);
  });

  it('a variable of a group written in two inventory files', async () => {
    const files = { 'inv/a.ini': '[edge:vars]\nx=1\n', 'inv/b.yml': 'edge:\n  vars:\n    x: 2\n' };
    const data = await read(files, 'inv');
    const set = (file?: string) =>
      planned(
        planInventoryChanges(data, [
          { op: 'set_var', group: 'edge', key: 'x', value: 3, ...(file ? { file } : {}) },
        ]),
      ).writes;
    expect(set()).toEqual([{ path: 'inv/b.yml', text: 'edge:\n  vars:\n    x: 3\n' }]);
    expect(set('inv/a.ini')).toEqual([{ path: 'inv/a.ini', text: '[edge:vars]\nx=3\n' }]);
  });
});
