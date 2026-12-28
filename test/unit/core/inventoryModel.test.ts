// AFD-394: the inventory core a server uses: the planner the tool used privately (a batch of ops
// to the files to write, comments kept), the model of what the files write (masked values, where
// each is written, read-only places with the reason), and the one masking rule.
import { describe, expect, it } from 'vitest';
import { deepMaskedValue, maskedValue, secretName } from '../../../src/core/inventory/edit';
import { type InventoryFs, readInventory } from '../../../src/core/inventory/files';
import { inventoryModel } from '../../../src/core/inventory/model';
import { planInventoryChanges } from '../../../src/core/inventory/plan';
import { buildVarIndex } from '../../../src/core/inventory/varIndex';

const INI = [
  '# Fictional lab: edge switches and one firewall',
  '[edge]',
  'sw-edge-0[1:2] ansible_network_os=cisco.ios.ios',
  '',
  '[fw]',
  'fw-01 ansible_host=192.0.2.1 ansible_password=hunter2  # the old one',
  '',
  '[site:children]',
  'edge',
  'fw',
  '',
  '[site:vars]',
  'ntp_server=192.0.2.123',
  '',
].join('\n');

function fsOf(files: Record<string, string>): InventoryFs {
  return {
    read: async (path) => files[path],
    list: async (dir) => {
      const names = new Map<string, boolean>();
      for (const path of Object.keys(files)) {
        if (!path.startsWith(`${dir}/`)) continue;
        const rest = path.slice(dir.length + 1);
        names.set(rest.split('/')[0] as string, rest.includes('/'));
      }
      return names.size
        ? [...names]
            .map(([name, dir]) => ({ name, dir }))
            .sort((a, b) => a.name.localeCompare(b.name))
        : undefined;
    },
    kind: async (path) =>
      path in files
        ? 'file'
        : Object.keys(files).some((p) => p.startsWith(`${path}/`))
          ? 'dir'
          : undefined,
  };
}

const CFG = '[defaults]\ninventory = inventory\n';

async function lab(extra: Record<string, string> = {}) {
  return readInventory(
    fsOf({
      'ansible.cfg': CFG,
      'inventory/hosts': INI,
      'inventory/netbox.yml':
        'plugin: netbox.netbox.nb_inventory\napi_endpoint: https://netbox.example.com\n',
      'inventory/host_vars/fw-01.yml': '# kept by Dana Whitfield\nsite: Lab A\napi_token: abc123\n',
      'inventory/group_vars/edge/vault.yml': '$ANSIBLE_VAULT;1.1;AES256\n6162\n',
      ...extra,
    }),
    '',
  );
}

describe('maskedValue', () => {
  it('masks vaulted values and the secret names, by the product owner list', () => {
    expect(maskedValue({ key: 'banner', vaulted: true })).toBe('(vaulted)');
    for (const key of ['ansible_password', 'enable_secret', 'api_token', 'ssh_key_file', 'PASSWD'])
      expect(maskedValue({ key })).toBe('(hidden: the name looks like a secret)');
  });

  it('AFD-499: hides the names Ansible Flow Server hides, and not words that only look alike', () => {
    for (const key of [
      'ansible_ssh_pass',
      'vault_pass',
      'sshpass',
      'enablePwd',
      'ospf_psk',
      'wifi_passphrase',
      'http_authorization',
      'admin_credentials',
      'snmp_community',
      'snmp_communities',
    ])
      expect([key, secretName(key)]).toEqual([key, true]);
    for (const key of ['bypass_checks', 'bgp_community', 'compass', 'creds', 'passive_interface'])
      expect([key, secretName(key)]).toEqual([key, false]);
    expect(maskedValue({ key: 'login', value: "{'user': 'netops', 'pass': 'x'}" })).toBe(
      '(hidden: a value in it looks like a secret)',
    );
    expect(maskedValue({ key: 'acl', value: "[{'bypass': 'any'}]" })).toBeUndefined();
    // Long text costs no more than its length.
    const t0 = Date.now();
    expect(deepMaskedValue(`{${'a'.repeat(300_000)}`).changed).toBe(false);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('AFD-494: hides SNMP communities and passwords in URLs, not a BGP community', () => {
    // AFD-494: an SNMP community is a password; a BGP one is not. A URL may hold a password.
    for (const key of ['snmp_community', 'snmp_ro_community', 'rw_community', 'community_string'])
      expect(maskedValue({ key, value: 'x' })).toBe('(hidden: the name looks like a secret)');
    expect(maskedValue({ key: 'bgp_community', value: '65000:100' })).toBeUndefined();
    const nested = '(hidden: a value in it looks like a secret)';
    for (const value of [
      'https://deploy:Fict-Url-19@git.example.com/net.git',
      { proxy: 'http://:Fict@Url@192.0.2.8:3128' },
      "{'snmp_community': 'fict'}",
    ])
      expect(maskedValue({ key: 'repo', value })).toBe(nested);
    for (const value of [
      'https://deploy@git.example.com:8443/net.git',
      'https://git.example.com:8443/a@b',
      'https://deploy:{{ git_password }}@git.example.com/net.git',
      'https://deploy:{{git_password}}@git.example.com/net.git',
      'mail to noc@example.com: see https://example.com',
    ])
      expect(maskedValue({ key: 'repo', value })).toBeUndefined();
  });

  it('AFD-400: a secret inside a value masks the value whole; a value without one is shown', () => {
    const nested = '(hidden: a value in it looks like a secret)';
    expect(maskedValue({ key: 'creds', value: { user: 'netops', password: 'hunter2' } })).toBe(
      nested,
    );
    expect(maskedValue({ key: 'apis', value: [{ name: 'a' }, { name: 'b', token: 'x' }] })).toBe(
      nested,
    );
    expect(maskedValue({ key: 'x', value: { a: ['$ANSIBLE_VAULT;1.1;AES256\n6162'] } })).toBe(
      nested,
    );
    expect(maskedValue({ key: 'creds', value: "{'password': 'hunter2'}" })).toBe(nested);
    expect(maskedValue({ key: 'ntp', value: { servers: ['192.0.2.123'] } })).toBeUndefined();
    expect(deepMaskedValue({ user: 'netops', db: { secret: 's', port: 5432 } })).toEqual({
      value: {
        user: 'netops',
        db: { secret: '(hidden: the name looks like a secret)', port: 5432 },
      },
      changed: true,
    });
  });
});

describe('inventoryModel', () => {
  it('sources: static ones can be changed; a dynamic one says why not', async () => {
    const m = inventoryModel(await lab());
    expect(m.sources).toEqual([
      { path: 'inventory/hosts', kind: 'ini', changeable: true },
      {
        path: 'inventory/netbox.yml',
        kind: 'plugin',
        changeable: false,
        reason:
          'Dynamic source inventory/netbox.yml (an inventory plugin): its hosts are known when a run starts.',
      },
    ]);
    expect(m.dynamic).toEqual(['inventory/netbox.yml']);
  });

  it('groups as a tree with all and ungrouped, host counts, and where each is written', async () => {
    const m = inventoryModel(await lab());
    const g = (name: string) => m.groups.find((x) => x.name === name);
    expect(m.groups.filter((x) => x.written).map((x) => x.name)).toEqual(['edge', 'fw', 'site']);
    expect(g('site')).toMatchObject({
      parents: ['all'],
      children: ['edge', 'fw'],
      hostCount: 3,
      at: { file: 'inventory/hosts', line: 7 },
    });
    expect(g('edge')).toMatchObject({
      parents: ['site'],
      hosts: ['sw-edge-01', 'sw-edge-02'],
      hostLines: ['sw-edge-0[1:2]'],
    });
    expect(g('all')).toMatchObject({ written: false, parents: [], hostCount: 3 });
    expect(g('all')?.children).toContain('site');
    expect(g('ungrouped')).toMatchObject({ written: false, parents: ['all'], hosts: [] });
    expect(g('site')?.vars).toEqual([
      {
        key: 'ntp_server',
        text: '192.0.2.123',
        value: '192.0.2.123',
        file: 'inventory/hosts',
        line: 12,
        where: 'inventory',
      },
    ]);
  });

  it('hosts with their groups; variables masked, with where each is written', async () => {
    const m = inventoryModel(await lab());
    const fw = m.hosts.find((h) => h.name === 'fw-01');
    expect(fw).toMatchObject({
      written: true,
      groups: ['fw'],
      at: { file: 'inventory/hosts', line: 5 },
    });
    expect(fw?.vars?.map((v) => [v.key, v.text, v.where, v.line])).toEqual([
      ['ansible_host', '192.0.2.1', 'inventory', 5],
      ['ansible_password', '(hidden: the name looks like a secret)', 'inventory', 5],
      ['site', 'Lab A', 'host_vars', 1],
      ['api_token', '(hidden: the name looks like a secret)', 'host_vars', 2],
    ]);
    const password = fw?.vars?.find((v) => v.key === 'ansible_password');
    expect(password && 'value' in password).toBe(false);
    expect(JSON.stringify(m)).not.toMatch(/hunter2|abc123|6162/);
  });

  it('AFD-400: a secret nested in a value is masked whole in the model; a plain nested value is not', async () => {
    const m = inventoryModel(
      await lab({
        'inventory/group_vars/fw.yml': [
          'creds:',
          '  user: netops',
          '  password: hunter2',
          'apis:',
          '  - name: netbox',
          '    token: tok-9f2e',
          'tls:',
          '  cert: /etc/ssl/fw.pem',
          '  private_key: |',
          '    -----BEGIN KEY-----',
          '    MIIEblock',
          'deep:',
          '  inner:',
          '    note: !vault |',
          '      $ANSIBLE_VAULT;1.1;AES256',
          '      3966',
          'ntp:',
          '  servers: [192.0.2.123]',
          '',
        ].join('\n'),
      }),
    );
    const vars = m.groups.find((g) => g.name === 'fw')?.vars ?? [];
    const of = (key: string) => vars.find((v) => v.key === key);
    for (const key of ['creds', 'apis', 'tls', 'deep']) {
      expect(of(key)).toMatchObject({
        text: '(hidden: a value in it looks like a secret)',
        masked: '(hidden: a value in it looks like a secret)',
      });
      expect(of(key) && 'value' in (of(key) as object)).toBe(false);
    }
    expect(of('ntp')).toMatchObject({ value: { servers: ['192.0.2.123'] } });
    expect(of('ntp')?.masked).toBeUndefined();
    expect(JSON.stringify(m)).not.toMatch(/hunter2|tok-9f2e|MIIEblock|3966|ANSIBLE_VAULT/);
  });

  it('read-only places say why: a host of a range, its range line, a vaulted file', async () => {
    const m = inventoryModel(await lab());
    const sw = m.hosts.find((h) => h.name === 'sw-edge-02');
    expect(sw?.range).toBe('sw-edge-0[1:2]');
    expect(sw?.readOnly).toBe(
      'From a range: sw-edge-0[1:2] in inventory/hosts. Its line is not edited; its variables go to host_vars/.',
    );
    expect(sw?.vars?.[0]).toMatchObject({ key: 'ansible_network_os', text: 'cisco.ios.ios' });
    expect(sw?.vars?.[0]?.readOnly).toMatch(/range line of sw-edge-0\[1:2\]/);
    expect(m.varFiles.find((f) => f.path.endsWith('vault.yml'))?.readOnly).toBe(
      'Vaulted file: inventory/group_vars/edge/vault.yml',
    );
  });

  it('a host_vars file beside the inventory and a folder at the root: read-only', async () => {
    const m = inventoryModel(await lab({ 'host_vars/fw-01/main.yml': 'syslog: 192.0.2.50\n' }));
    const fw = m.hosts.find((h) => h.name === 'fw-01');
    expect(fw?.varsReadOnly).toMatch(/a host_vars\/ file and a folder/);
    expect(fw?.vars?.every((v) => v.readOnly)).toBe(true);
  });

  it('a host_vars file and a folder in one place: Ansible reads the folder, and so does this', async () => {
    const m = inventoryModel(await lab({ 'inventory/host_vars/fw-01/main.yml': 'site: Lab B\n' }));
    const fw = m.hosts.find((h) => h.name === 'fw-01');
    expect(fw?.varsReadOnly).toBeUndefined();
    expect(fw?.vars?.filter((v) => v.key === 'site').map((v) => v.text)).toEqual(['Lab B']);
    expect(m.problems.map((p) => p.file)).toEqual(['inventory/host_vars/fw-01.yml']);
  });

  it('options: no values, no host variables for an overview, or a few hosts only', async () => {
    const data = await lab();
    const bare = inventoryModel(data, { values: false, hostVars: false });
    expect(bare.hosts.every((h) => h.vars === undefined)).toBe(true);
    expect(bare.groups.find((g) => g.name === 'site')?.vars[0]?.value).toBeUndefined();
    const one = inventoryModel(data, { hostVars: ['fw-01'] });
    expect(one.hosts.filter((h) => h.vars).map((h) => h.name)).toEqual(['fw-01']);
  });
});

describe('planInventoryChanges', () => {
  it('plans a batch on the files in memory, comments kept, one line per op', async () => {
    const data = await lab();
    const plan = planInventoryChanges(data, [
      { op: 'add_host', host: 'fw-02', group: 'fw' },
      { op: 'set_var', group: 'edge', key: 'ntp_server', value: '192.0.2.124', where: 'inventory' },
      { op: 'set_var', host: 'fw-01', key: 'site', value: 'Lab B' },
    ]);
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.lines).toEqual([
      'Added fw-02 to fw.',
      'Set ntp_server for edge in inventory/hosts.',
      'Set site for fw-01 in inventory/host_vars/fw-01.yml.',
    ]);
    const ini = plan.writes.find((w) => w.path === 'inventory/hosts')?.text ?? '';
    expect(ini).toContain('# Fictional lab: edge switches and one firewall');
    expect(ini).toContain('fw-01 ansible_host=192.0.2.1 ansible_password=hunter2  # the old one');
    expect(ini).toMatch(/\[fw\]\nfw-01 .*\nfw-02\n/);
    const vars = plan.writes.find((w) => w.path === 'inventory/host_vars/fw-01.yml')?.text;
    expect(vars).toBe('# kept by Dana Whitfield\nsite: Lab B\napi_token: abc123\n');
    // Nothing is written by the planner: the data it was given is as it was.
    expect(data.texts[0]?.text).toBe(INI);
  });

  it('a rename takes the variables file with it', async () => {
    const plan = planInventoryChanges(await lab(), [
      { op: 'rename_host', host: 'fw-01', to: 'fw-11' },
    ]);
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.renames).toEqual([
      ['inventory/host_vars/fw-01.yml', 'inventory/host_vars/fw-11.yml'],
    ]);
    expect(plan.lines[0]).toMatch(/^Renamed fw-01 to fw-11\. Its variables file is renamed too/);
  });

  it('refuses the whole batch with the op and the reason; a group that could go to several files asks', async () => {
    const data = await lab();
    const bad = planInventoryChanges(data, [
      { op: 'add_host', host: 'fw-02', group: 'fw' },
      { op: 'remove_group', group: 'all' },
    ]);
    expect(bad).toEqual({
      error: "op 2 (remove_group): all is Ansible's own group. Nothing was changed.",
    });
    expect(planInventoryChanges(data, [])).toEqual({
      error: 'edit needs ops: a list of at least one change',
    });
    const two = await readInventory(
      fsOf({
        'ansible.cfg': CFG,
        'inventory/a': '[edge]\nsw-edge-01\n',
        'inventory/b.yml': 'all:\n  children:\n    fw:\n      hosts:\n        fw-01:\n',
      }),
      '',
    );
    const ask = planInventoryChanges(two, [{ op: 'add_group', group: 'core' }]);
    expect('choose' in ask && ask.choose).toEqual(['inventory/a', 'inventory/b.yml']);
  });

  it('a vaulted value is not changed', async () => {
    const data = await lab({
      'inventory/host_vars/fw-01.yml': 'banner: !vault |\n  $ANSIBLE_VAULT;1.1;AES256\n  6162\n',
    });
    const r = planInventoryChanges(data, [
      { op: 'set_var', host: 'fw-01', key: 'banner', value: 'x' },
    ]);
    expect('error' in r && r.error).toMatch(/vault-encrypted/);
  });
});

// AFD-485: the YAML was parsed again for each host and group: 1,000 hosts took over a minute, with
// the process blocked. The limit is far above what it takes now (under a second) and far below that.
describe('a YAML inventory of 1,000 hosts', () => {
  const LIMIT_MS = 15_000;
  const groups = 20;
  const lines = ['all:', '  vars: &common', '    site: lab', '    mode: 0640', '  children:'];
  for (let g = 0; g < groups; g++) {
    lines.push(`    rack_${g}:`, `      vars: {rack: ${g}}`, '      hosts:');
    for (let i = 0; i < 49; i++)
      lines.push(`        sw-${g}-${i}:`, `          ansible_host: 192.0.2.${i}`);
  }
  lines.push('    lab:', '      vars: *common', '      hosts:', '        fw-[01:20]:');
  lines.push('          role: &role {name: edge}', '          copy: *role');
  const files = { 'hosts.yml': `${lines.join('\n')}\n`, 'host_vars/fw-02.yml': 'role: core\n' };

  it('is read in seconds, for the model and for the variables of a flow', async () => {
    const start = performance.now();
    const data = await readInventory(fsOf(files), 'hosts.yml');
    const m = inventoryModel(data);
    const index = await buildVarIndex(fsOf(files), {
      inventory: 'hosts.yml',
      roles: [],
      files: [],
      budgetMs: LIMIT_MS,
    });
    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
    expect(m.hosts).toHaveLength(1000);
    expect(index.cut).toBeUndefined();
    expect(index.defs.ansible_host).toHaveLength(groups * 49);

    const line = (text: string) => lines.indexOf(text);
    const vars = (name: string) =>
      m.hosts.find((h) => h.name === name)?.vars?.map((v) => [v.key, v.value, v.line, !v.readOnly]);
    expect(vars('sw-19-48')).toEqual([
      ['ansible_host', '192.0.2.48', line('        sw-19-48:') + 1, true],
    ]);
    // A range gives each of its hosts its variables; host_vars/ wins.
    const at = line('        fw-[01:20]:');
    expect(vars('fw-01')?.map((v) => [v[0], v[2], v[3]])).toEqual([
      ['role', at + 1, false],
      ['copy', at + 2, false],
    ]);
    expect(vars('fw-02')?.map((v) => v[0])).toEqual(['role', 'copy']);
    expect(vars('fw-02')?.[0]).toEqual(['role', 'core', 0, true]);
    const all = m.groups.find((g) => g.name === 'all');
    expect(all?.vars.map((v) => [v.key, v.value])).toEqual([
      ['site', 'lab'],
      ['mode', 0o640],
    ]);
  }, 200_000);
});
