// R3T6-1, R3T6-9, R3T6-10: what Ansible refuses in an inventory and what it reads on after. Every
// answer here is ansible-inventory's of 2.19, 2.20 and 2.21.
import { describe, expect, it } from 'vitest';
import { inventoryTool } from '../../../src/core/ai/inventory';
import { readInventory } from '../../../src/core/inventory/files';
import { memoryFs } from '../../../src/core/inventory/memoryFs';
import { inventoryModel } from '../../../src/core/inventory/model';
import { planInventoryChanges } from '../../../src/core/inventory/plan';
import { buildVarIndex } from '../../../src/core/inventory/varIndex';

const read = (files: Record<string, string>, named: string) =>
  readInventory(memoryFs(files), named);
const hostsOf = async (text: string) => {
  const model = inventoryModel(await read({ 'inv.yml': text }, 'inv.yml'));
  return Object.fromEntries(
    model.hosts.map((h) => [
      h.name,
      Object.fromEntries((h.vars ?? []).map((v) => [v.key, v.value])),
    ]),
  );
};

describe('a key written twice in a YAML inventory: the last counts', () => {
  it.each([
    [
      'a host',
      'all:\n  hosts:\n    h1: {a: 1}\n    h2:\n    h1: {b: 2}\n',
      { h1: { b: 2 }, h2: {} },
    ],
    ['a variable', 'all:\n  hosts:\n    h1:\n      a: 1\n      a: 2\n', { h1: { a: 2 } }],
    ['inside a value', 'all:\n  hosts:\n    h1: {m: {x: 1, x: 2}}\n', { h1: { m: { x: 2 } } }],
    [
      'a group',
      'all:\n  children:\n    web:\n      hosts: {h1: }\n    web:\n      hosts: {h2: }\n',
      { h2: {} },
    ],
    ['a part that alone would be refused', 'all:\n  hosts: [x]\n  hosts:\n    h1:\n', { h1: {} }],
    [
      'an anchor in the one left out',
      'all:\n  hosts:\n    h1: &q {a: 1}\n    h2: *q\n    h1: {b: 1}\n',
      { h1: { b: 1 }, h2: { a: 1 } },
    ],
    [
      'beside merge keys',
      'all:\n  hosts:\n    h1:\n      <<: {a: 1}\n      a: 2\n      a: 3\n      <<: {b: 4}\n',
      { h1: { a: 3, b: 4 } },
    ],
    // `hosts` is read where it first stands, so before the children.
    [
      'hosts round the children',
      'all:\n  hosts:\n    h1: {v: hosts1}\n  children:\n    web:\n      hosts:\n        h1: {v: child}\n  hosts:\n    h1: {v: hosts2}\n',
      { h1: { v: 'child' } },
    ],
  ])('%s', async (_, text, hosts) => {
    expect(await hostsOf(text)).toEqual(hosts);
    const data = await read({ 'inv.yml': text }, 'inv.yml');
    expect(data.problems.length).toBeGreaterThan(0);
    expect(data.problems.every((p) => p.goesOn)).toBe(true);
  });

  it('says so at the last one, and refuses what Ansible refuses', async () => {
    const twice = 'all:\n  hosts:\n    h1:\n    h1:\n';
    expect((await read({ 'inv.yml': twice }, 'inv.yml')).problems).toEqual([
      expect.objectContaining({
        line: 3,
        goesOn: true,
        message:
          'h1 is written more than once here (also on line 3): Ansible uses only this last one',
      }),
    ]);
    const range = await read({ 'inv.yml': `${twice}    sw[1-3]:\n` }, 'inv.yml');
    expect(range.problems.filter((p) => !p.goesOn)).toHaveLength(1);
    const strict = await read(
      { 'inv.yml': twice, 'ansible.cfg': '[defaults]\nduplicate_dict_key = error\n' },
      'inv.yml',
    );
    expect(strict.problems[0]).not.toHaveProperty('goesOn');
  });

  it('is read in variables files too', async () => {
    const files = {
      'inv.yml': 'all:\n  hosts:\n    h1:\n',
      'host_vars/h1.yml': 'ntp: 192.0.2.1\nntp: 192.0.2.2\n',
    };
    const data = await read(files, 'inv.yml');
    expect(inventoryModel(data).hosts[0]?.vars).toMatchObject([{ value: '192.0.2.2', line: 1 }]);
    const index = await buildVarIndex(memoryFs(files), { inventory: 'inv.yml' });
    expect(index.defs.ntp?.map((d) => d.value)).toEqual(['192.0.2.2']);
  });

  it('is not changed here: the value before it would come to life', async () => {
    const data = await read(
      {
        'inv.yml': 'all:\n  hosts:\n    h1: {a: 1}\n    h1: {a: 2}\n',
        'host_vars/h1.yml': 'b: 1\nb: 2\n',
      },
      'inv.yml',
    );
    for (const op of [
      { op: 'set_var', host: 'h1', key: 'a', value: 3 },
      { op: 'remove_host', host: 'h1' },
      { op: 'rename_host', host: 'h1', to: 'h9' },
      { op: 'add_host', host: 'h2', group: 'all' },
      { op: 'remove_var', host: 'h1', key: 'b' },
    ] as const)
      expect(planInventoryChanges(data, [op])).toEqual({
        error: expect.stringMatching(/writes (h1|b) more than once \(lines \d, \d\)/),
      });
  });
});

describe('sections of an INI inventory', () => {
  const problems = async (text: string) =>
    (await read({ hosts: text }, 'hosts')).problems.map((p) => p.line);
  it('[group:hosts] is the group', async () => {
    const data = await read({ hosts: '[web:hosts]\nh1\n[db]\nh2\n' }, 'hosts');
    expect(data.problems).toEqual([]);
    expect(inventoryModel(data).groups.find((g) => g.name === 'web')?.hosts).toEqual(['h1']);
    expect(await problems('[web:foo]\nh1\n')).toEqual([0]);
  });

  it('a byte order mark is refused', async () => {
    expect(await problems('\ufeff[web]\nh1\n')).toEqual([0]);
  });

  it('a group only named is refused', async () => {
    expect(await problems('[db]\nh2\n[web:vars]\na=1\n')).toEqual([2]);
    expect(await problems('[p:children]\nnone\n[db]\nh1\n')).toEqual([1]);
    expect(await problems('[web:vars]\na=1\n[p:children]\nweb\n')).toEqual([0]);
    expect(await problems('[p:children]\nweb # c\n[web:vars]\na=1\n[db]\nh1\n')).toEqual([2]);
    for (const text of [
      '[web:vars]\na=1\n[web]\nh1\n',
      '[p:children]\nweb\n[web:children]\ndb\n[db]\nh1\n',
      '[all:vars]\na=1\n[ungrouped:vars]\nb=1\n[db]\nh1',
      '[p:children]\nungrouped\n[db]\nh1',
    ])
      expect(await problems(text)).toEqual([]);
  });

  it('a group of a file read before is known, one of a file read later is not', async () => {
    const web = '[web]\nh1\n';
    const vars = '[web:vars]\na=1\n';
    expect((await read({ 'inv/1.ini': web, 'inv/2.ini': vars }, 'inv')).problems).toEqual([]);
    expect((await read({ 'inv/1.ini': vars, 'inv/2.ini': web }, 'inv')).problems).toHaveLength(1);
  });

  it.each([
    ['h2 ansible_host=192.0.2.2 ; spare', 'after a host only # starts a comment'],
    ['h2 location=Rack 5', 'a value with a blank stands in quotes: location="..."'],
    ['h2 192.0.2.2', "a host's address is written ansible_host=192.0.2.2"],
    ['h1 h2', 'a variable is written name=value, each host stands on a line of its own'],
  ])('%s', async (line, hint) => {
    expect((await read({ hosts: line }, 'hosts')).problems[0]?.message).toContain(`(${hint})`);
  });
});

it('the agents see notes apart from problems', async () => {
  const data = await read(
    { 'inv.yml': 'x-login: &l {a: 1}\nall:\n  hosts:\n    h1: *l\n' },
    'inv.yml',
  );
  const { text } = await inventoryTool(
    { read: async () => ({ data, label: 'inv.yml' }), write: async () => [] },
    { action: 'list' },
  );
  expect(text).toContain('Notes (Ansible reads on, but not as written)');
  expect(text).not.toContain('Problems (');
});

describe('an inventory Ansible reads that looked like none', () => {
  it('is the one ansible.cfg names before a comment', async () => {
    const files = {
      'ansible.cfg': '[defaults]\ninventory = lab.ini ; the lab\n',
      'lab.ini': '[edge]\nfw-01\n',
    };
    const data = await readInventory(memoryFs(files), '');
    expect(data.named).toEqual(['lab.ini']);
    expect(data.entries.map((e) => e.name)).toContain('fw-01');
  });

  it('is said to be encrypted, not refused', async () => {
    const files = { 'lab.ini': '$ANSIBLE_VAULT;1.1;AES256\n6162\n' };
    const data = await readInventory(memoryFs(files), 'lab.ini');
    expect(data.problems).toEqual([]);
    expect(inventoryModel(data).sources[0]).toMatchObject({
      changeable: false,
      reason: expect.stringContaining('encrypted with Ansible Vault'),
    });
  });
});
