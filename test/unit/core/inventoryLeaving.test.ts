// A host or a group that leaves a group: what was written there and still counts must not go with
// it. A YAML inventory nests its groups, and a host's address may stand on that line only.
import { describe, expect, it } from 'vitest';
import {
  editInventory,
  groupTree,
  type InventoryFile,
  type InventoryOp,
  inlineVars,
} from '../../../src/core/inventory/edit';
import { readInventory } from '../../../src/core/inventory/files';
import { memoryFs } from '../../../src/core/inventory/memoryFs';
import { planInventoryChanges } from '../../../src/core/inventory/plan';

const yaml = (text: string, path = 'hosts.yml'): InventoryFile => ({ path, kind: 'yaml', text });
const ini = (text: string, path = 'hosts.ini'): InventoryFile => ({ path, kind: 'ini', text });

function edit(files: InventoryFile[], op: InventoryOp): InventoryFile[] {
  const r = editInventory(files, op);
  if (!r.ok) throw new Error(r.error);
  return files.map((f) => r.files.find((n) => n.path === f.path) ?? f);
}
const refused = (files: InventoryFile[], op: InventoryOp) => {
  const r = editInventory(files, op);
  return r.ok ? '' : r.error;
};
const vars = (files: InventoryFile[], host: string) =>
  Object.fromEntries(inlineVars(files, { host, ranges: true }).map((v) => [v.key, v.value]));
const hostsOf = (files: InventoryFile[]) =>
  Object.fromEntries([...groupTree(files)].map(([n, g]) => [n, [...g.hosts]]));

describe('a group deleted', () => {
  const nested = yaml(`all:
  children:
    dc1:
      vars:
        site: one
      children:
        edge:
          hosts:
            sw-edge-01:
          children:
            # the lab rack
            lab:
              hosts:
                h01: # spare
                  ansible_host: 192.0.2.11
              children:
                test: {}
            web:
    dc2:
      children:
        edge:
    web:
      hosts:
        fw-01:
`);

  it('YAML: the groups inside it go up to its parents, with hosts, variables and comments', () => {
    const now = edit([nested], { op: 'remove_group', group: 'edge' });
    const tree = groupTree(now);
    expect(tree.has('edge')).toBe(false);
    expect(hostsOf(now)).toMatchObject({ lab: ['h01'], web: ['fw-01'], test: [] });
    expect([...(tree.get('lab')?.parents ?? [])].sort()).toEqual(['dc1', 'dc2']);
    expect(tree.get('web')?.parents.has('dc1')).toBe(true);
    expect(vars(now, 'h01')).toEqual({ ansible_host: '192.0.2.11' });
    expect(now[0]?.text).toContain('h01: # spare');
  });

  it('YAML: at the top level, with and without `all`', () => {
    const top = yaml('edge:\n  children:\n    lab:\n      hosts:\n        h01:\nother: {}\n');
    expect(edit([top], { op: 'remove_group', group: 'edge' })[0]?.text).toBe(
      'other: {}\nlab:\n  hosts:\n    h01:\n',
    );
    const all = yaml(
      'all:\n  children:\n    edge:\n      children:\n        lab:\n          hosts:\n            h01:\n',
    );
    expect(hostsOf(edit([all], { op: 'remove_group', group: 'edge' }))).toEqual({
      all: [],
      lab: ['h01'],
    });
  });

  it('INI: its children stay under its parents', () => {
    const now = edit(
      [ini('[dc1:children]\nedge\n\n[edge:children]\nlab\n\n[lab]\nh01\n\n[dc1:vars]\nsite=one\n')],
      { op: 'remove_group', group: 'edge' },
    );
    expect([...(groupTree(now).get('lab')?.parents ?? [])]).toEqual(['dc1']);
  });

  it('refuses when the groups inside cannot be moved', () => {
    const flow = yaml('all:\n  children:\n    edge: {children: {lab: {hosts: {h01: {}}}}}\n');
    expect(refused([flow], { op: 'remove_group', group: 'edge' })).toMatch(/lab is inside edge/);
  });

  it('refuses to put a group over one that is there already', () => {
    const twice = yaml(
      'edge:\n  children:\n    lab:\n      hosts:\n        h01:\nlab:\n  hosts:\n    h02:\n',
    );
    expect(refused([twice], { op: 'remove_group', group: 'edge' })).toMatch(/lab is inside edge/);
    expect(refused([twice], { op: 'move_group', group: 'lab', from: 'edge' })).toMatch(
      /lab is at the top level already/,
    );
  });

  it('a host that stays in another group keeps its address', () => {
    const files = [
      ini('[edge]\nfw-01 ansible_host=192.0.2.1\nfw-02\n\n[dc1]\nfw-01\n\n[lab]\nh01\n'),
    ];
    const now = edit(files, { op: 'remove_group', group: 'edge' });
    expect(vars(now, 'fw-01')).toEqual({ ansible_host: '192.0.2.1' });
    expect(now[0]?.text).toContain('[dc1]\nfw-01 ansible_host=192.0.2.1\n');
  });

  it('says which hosts leave the inventory and which groups go up', async () => {
    const data = await readInventory(memoryFs({ 'hosts.yml': nested.text }), 'hosts.yml');
    const plan = planInventoryChanges(data, [{ op: 'remove_group', group: 'edge' }]);
    expect('lines' in plan && plan.lines).toEqual([
      'Deleted the group edge. Its child groups stay, under dc1, dc2: lab, web. In no other group, so no longer in the inventory: sw-edge-01.',
    ]);
  });
});

describe('a host moved or taken out of one group', () => {
  // `a` is read first, `b` last: b's value is the one a run uses.
  const three = {
    ini: ini('[a]\nfw-01 ansible_host=192.0.2.1\n\n[b]\nfw-01 ansible_host=192.0.2.2\n\n[c]\nx\n'),
    yaml: yaml(
      'all:\n  children:\n    a:\n      hosts:\n        fw-01:\n          ansible_host: 192.0.2.1\n    b:\n      hosts:\n        fw-01:\n          ansible_host: 192.0.2.2\n    c:\n      hosts:\n        x:\n',
    ),
  };

  it.each(['ini', 'yaml'] as const)('%s: the value a run uses stays the same', (kind) => {
    const files = [three[kind]];
    for (const [from, to] of [
      ['a', 'c'],
      ['b', 'c'],
    ] as const) {
      const now = edit(files, { op: 'move_host', host: 'fw-01', from, to });
      expect(vars(now, 'fw-01')).toEqual({ ansible_host: '192.0.2.2' });
      expect(hostsOf(now)).toMatchObject({ [from]: [], c: ['x', 'fw-01'] });
    }
    // The line of a group that has no part in the move is left as it is.
    const other = edit(files, { op: 'move_host', host: 'fw-01', from: 'a', to: 'c' });
    expect(other[0]?.text).toContain('192.0.2.2');
  });

  it('a value only the old line had goes to the new line', () => {
    const now = edit([ini('[a]\nh1 x=1\n\n[b]\nh1 y=2\n\n[c]\nh2\n')], {
      op: 'move_host',
      host: 'h1',
      from: 'a',
      to: 'c',
    });
    expect(now[0]?.text).toBe('[a]\n\n[b]\nh1 y=2\n\n[c]\nh2\nh1 x=1\n');
  });

  it('in several files', () => {
    const files = [
      ini('[a]\nh1 ansible_host=192.0.2.1\n\n[c]\nh2\n', '1.ini'),
      yaml('b:\n  hosts:\n    h1:\n      ansible_host: 192.0.2.2\n', '2.yml'),
    ];
    const now = edit(files, { op: 'move_host', host: 'h1', from: 'a', to: 'c' });
    expect(vars(now, 'h1')).toEqual({ ansible_host: '192.0.2.2' });
    expect(now[1]?.text).toBe(files[1]?.text);
  });

  it('taken out of one group, it keeps the address written there', () => {
    const now = edit([three.yaml], { op: 'remove_host', host: 'fw-01', group: 'b' });
    expect(vars(now, 'fw-01')).toEqual({ ansible_host: '192.0.2.2' });
    expect(edit([three.ini], { op: 'remove_host', host: 'x', group: 'c' })[0]?.text).toMatch(
      /\[c\]\n$/,
    );
  });

  it('refuses what it cannot keep', () => {
    // Read after the new line, the range would give it another value.
    const range = ini('[c]\nh\n\n[b]\nsw-[01:02] x=1\n\n[a]\nsw-01 x=2\n');
    expect(refused([range], { op: 'move_host', host: 'sw-01', from: 'a', to: 'c' })).toMatch(
      /x of sw-01 would change when it leaves a: a host range sets it too/,
    );
    const vault = yaml(
      'a:\n  hosts:\n    h1:\n      token: !vault |\n        $ANSIBLE_VAULT;1.1;AES256\n        61\nb:\n  hosts:\n    h1:\n',
    );
    expect(refused([vault], { op: 'remove_host', host: 'h1', group: 'a' })).toMatch(
      /token of h1 would change when it leaves a: its value is vault-encrypted/,
    );
  });
});

describe('a group moved', () => {
  it('AFD-563: keeps the address a host has in a run when the reading order changes', () => {
    const two = yaml(`all:
  children:
    site_a:
      hosts:
        fw-01:
          ansible_host: 192.0.2.10
    dmz:
      hosts:
        fw-01:
          ansible_host: 192.0.2.99
`);
    const now = edit([two], { op: 'move_group', group: 'site_a', to: 'dmz' });
    expect([...(groupTree(now).get('site_a')?.parents ?? [])]).toEqual(['dmz']);
    expect(vars([two], 'fw-01')).toEqual({ ansible_host: '192.0.2.99' });
    expect(vars(now, 'fw-01')).toEqual({ ansible_host: '192.0.2.99' });
  });

  it('AFD-563: not into itself, by the links of all the files', () => {
    const files = [
      yaml('all:\n  children:\n    firewalls:\n      children:\n        site_a:\n', '10-a.yml'),
      ini('[switches]\nsw-edge-01\n\n[site_a]\nap-7\n\n[switches:children]\nfirewalls\n', '20-b'),
    ];
    expect(refused(files, { op: 'move_group', group: 'switches', to: 'site_a' })).toMatch(
      /a group cannot hold itself/,
    );
    expect(refused(files, { op: 'add_group', group: 'switches', parent: 'site_a' })).toMatch(
      /a group cannot hold itself/,
    );
  });
});

it('a vault-encrypted value is not written over: its tag would stay, and the file not be read', () => {
  const vaulted = yaml(
    'edge:\n  vars:\n    key: !vault |\n      $ANSIBLE_VAULT;1.1;AES256\n      3861\n    vlan: 7\n',
  );
  expect(refused([vaulted], { op: 'set_var', group: 'edge', key: 'key', value: 5 })).toMatch(
    /vault-encrypted/,
  );
  expect(
    edit([vaulted], { op: 'set_var', group: 'edge', key: 'vlan', value: 5 })[0]?.text,
  ).toContain('vlan: 5');
});

describe('AFD-563: a group that another file only names as a child', () => {
  const files = [
    yaml('all:\n  children:\n    firewalls:\n      hosts:\n        fw-01:\n', '10-a.yml'),
    ini('[prod:children]\nfirewalls\n', '20-b'),
  ];

  it('is renamed there too', () => {
    const now = edit(files, { op: 'rename_group', group: 'firewalls', to: 'fws' });
    expect(now[1]?.text).toBe('[prod:children]\nfws\n');
    expect([...(groupTree(now).get('fws')?.hosts ?? [])]).toEqual(['fw-01']);
  });

  it('is deleted there too', () => {
    const now = edit(files, { op: 'remove_group', group: 'firewalls' });
    expect(now[1]?.text).toBe('[prod:children]\n');
    expect(groupTree(now).has('firewalls')).toBe(false);
  });
});

describe('AFD-563: the comments on a host moved to another group', () => {
  const move: InventoryOp = { op: 'move_host', host: 'fw-01', from: 'site_a', to: 'site_b' };

  it('YAML: above it, behind a value and between its variables', () => {
    const now = edit(
      [
        yaml(`all:
  children:
    site_a:
      hosts:
        # do not reboot before 18:00
        fw-01:
          ansible_host: 192.0.2.10 # console on port 7
          # serial FOC123
          vlan: 7
          motd: 'a # b'
    site_b:
      hosts:
        fw-02: # spare
`),
      ],
      move,
    );
    expect(now[0]?.text).toBe(`all:
  children:
    site_a:
      hosts: {}
    site_b:
      hosts:
        fw-02: # spare
        # do not reboot before 18:00
        fw-01:
          ansible_host: 192.0.2.10 # console on port 7
          # serial FOC123
          vlan: 7
          motd: 'a # b'
`);
  });

  it('YAML: those of its neighbours stay with them; a moved group takes its own along', () => {
    const start = yaml(`all:
  children:
    site_a:
      hosts:
        # the spare
        fw-02:
        # do not reboot
        fw-01:
        # the old one
        fw-03:
    # the new site
    site_b:
      hosts:
        sw-01:
`);
    expect(edit([start], move)[0]?.text).toBe(`all:
  children:
    site_a:
      hosts:
        # the spare
        fw-02:
        # the old one
        fw-03:
    # the new site
    site_b:
      hosts:
        sw-01:
        # do not reboot
        fw-01: {}
`);
    const now = edit([start], { op: 'move_group', group: 'site_b', to: 'site_a' })[0]?.text;
    expect(now).toContain('        # the new site\n        site_b:\n          hosts:\n');
    expect(now?.match(/the new site/g)).toHaveLength(1);
  });

  it('INI: above it and behind it; one under the header stays, and the answer says so', async () => {
    const text = '[site_a]\nfw-02\n# do not reboot\nfw-01 vlan=7 # port 7\n\n[site_b]\nsw-01\n';
    expect(edit([ini(text)], move)[0]?.text).toBe(
      '[site_a]\nfw-02\n\n[site_b]\nsw-01\n# do not reboot\nfw-01 vlan=7 # port 7\n',
    );
    const data = await readInventory(
      memoryFs({ hosts: '[site_a]\n# the rack\nfw-01\nfw-02\n\n[site_b]\nsw-01\n' }),
      'hosts',
    );
    const plan = planInventoryChanges(data, [move]);
    expect('lines' in plan && plan.lines).toEqual([
      'Moved fw-01 from site_a to site_b. The comment under [site_a] stayed there.',
    ]);
  });
});
