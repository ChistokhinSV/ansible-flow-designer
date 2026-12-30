// The name Ansible gives a host by what is written for it. The names, ports and keys below are what
// Ansible 2.19, 2.20 and 2.21 answered for each (the same three times).
import { describe, expect, it } from 'vitest';
import { editInventory, type InventoryFile, inlineVars } from '../../../src/core/inventory/edit';
import { readInventory } from '../../../src/core/inventory/files';
import { hostWord } from '../../../src/core/inventory/hostName';
import { memoryFs } from '../../../src/core/inventory/memoryFs';
import { inventoryModel } from '../../../src/core/inventory/model';
import { expandRange, yamlProblems } from '../../../src/core/inventory/origins';
import { buildVarIndex } from '../../../src/core/inventory/varIndex';

const WORDS: [string, string[], number | undefined][] = [
  ['bare:2222', ['bare'], 2222],
  ['[2001:db8::2]:22', ['2001:db8::2'], 22],
  ['2001:db8::2', ['2001:db8::2'], undefined],
  ['qh', ['qh'], undefined],
  ['q h', ['q h'], undefined],
  ['sw[1:3]:2022', ['sw1', 'sw2', 'sw3'], 2022],
  ['sw[1:3]', ['sw1', 'sw2', 'sw3'], undefined],
  ['10:22', ['10'], 22],
  ['a:22', ['a'], 22],
  ['[10.0.0.1]:22', ['10.0.0.1'], 22],
  ['1.2.3.4:22', ['1.2.3.4'], 22],
  ['-bad:22', ['-bad:22'], undefined],
  ['bad-:22', ['bad-:22'], undefined],
  ['Bad_:22', ['Bad_:22'], undefined],
  ['_ok:22', ['_ok'], 22],
  ['a..b:22', ['a..b:22'], undefined],
  ['ä1:22', ['ä1'], 22],
  ['core 01:22', ['core 01:22'], undefined],
  ['core/1:22', ['core/1:22'], undefined],
  ['h:x:22', ['h:x:22'], undefined],
  ['[abc]:22', ['abc'], 22],
  ['*x:22', ['*x:22'], undefined],
  ['!n:22', ['!n:22'], undefined],
  ['x:', ['x:'], undefined],
  ['a,b:22', ['a,b:22'], undefined],
  ['a@b:22', ['a@b:22'], undefined],
  ['h:70000', ['h'], 70000],
  ['h2:0', ['h2'], undefined],
  ['h3:007', ['h3'], 7],
  [':22', [':22'], undefined],
  ['[db[1:2]]:22', ['db1', 'db2'], 22],
  ['db[1:2].x[a:b]:23', ['db1.xa', 'db1.xb', 'db2.xa', 'db2.xb'], 23],
  ['999.1.1.1:22', ['999.1.1.1'], 22],
  ['[::1]:22', ['::1'], 22],
  ['::ffff:192.0.2.3', ['::ffff:192.0.2.3'], undefined],
  ['1:2:3:4:5:6:7:8:9', ['1:2:3:4:5:6:7:8:9'], undefined],
  ['ab:cd', ['ab:cd'], undefined],
  ['ab:12', ['ab'], 12],
  ['abcd:ef01::1:22', ['abcd:ef01::1:22'], undefined],
  ['[a:5]:22', ['a'], 5],
  [
    '[1:3]sw[1:2]:22',
    ['1sw1:22', '1sw2:22', '2sw1:22', '2sw2:22', '3sw1:22', '3sw2:22'],
    undefined,
  ],
  ['[2001:db8::[1:3]]:22', ['2001:db8::1', '2001:db8::2', '2001:db8::3'], 22],
  ['[::ffff:192.0.2.3]:22', ['::ffff:192.0.2.3'], 22],
  ['a.:22', ['a.:22'], undefined],
  ['.a:22', ['.a:22'], undefined],
  ['sw[a:c:2]:22', ['swa', 'swc'], 22],
  ['sw[A:C]:22', ['swA', 'swB', 'swC'], 22],
  ['fw-01.example.com:830', ['fw-01.example.com'], 830],
  [
    'sw[01:10:2]-x.example.com:22',
    [
      'sw01-x.example.com',
      'sw03-x.example.com',
      'sw05-x.example.com',
      'sw07-x.example.com',
      'sw09-x.example.com',
    ],
    22,
  ],
  ['日本:22', ['日本'], 22],
  ['a_:22', ['a_:22'], undefined],
  ['a-_b:22', ['a-_b'], 22],
  ['[1:2:3:4:5:6:7:8]:22', ['1:2:3:4:5:6:7:8'], 22],
  ['[1::8]:22', ['1::8'], 22],
  ['[2001:DB8::2]:22', ['2001:DB8::2'], 22],
  ['[1.2.3.[1:4]]:22', ['1.2.3.1', '1.2.3.2', '1.2.3.3', '1.2.3.4'], 22],
  ['²:22', ['²'], 22],
  ['é:22', ['é'], 22],
  ['a\u0301:22', ['a\u0301:22'], undefined],
  ['[::]:9', ['::'], 9],
  ['²a:22', ['²a'], 22],
  ['localhost:22', ['localhost'], 22],
  ['127.0.0.1:2222', ['127.0.0.1'], 2222],
];
const TEXT = ['y', '0891', '1e3', '"10"', '12:30:99', '!!str 10', '0o17', '1:60', 'bare:2222', '='];
const NO_TEXT = [
  '10',
  '1.5',
  'yes',
  'on',
  '~',
  '2024-01-01',
  '12:30',
  '10:20:30',
  '010',
  '1.0e+3',
  '1_000',
  '0x1f',
  '0b1',
  '.inf',
  'null',
  '2024-01-01 10:00:00',
  '1.',
  '+5',
  '-3',
  'No',
  '190:20:30.15',
  '2222:22',
  '10.0',
];

const INI = [
  '[edge]',
  'bare:2222 ansible_user=netops # the first',
  '[2001:db8::2]:22',
  '"sw 01" site=lab',
  'sw[1:2]:2022',
  '[192.0.2.7]:22',
  '[spare]',
  "'fw-01'",
].join('\n');
const YAML = [
  'edge:',
  '  hosts:',
  '    bare:2222:',
  '      ansible_user: netops',
  '    "[2001:db8::2]:22":',
  '    sw 01: { site: lab }',
  '    sw[1:2]:2022:',
  '    192.0.2.7:22:',
  'spare:',
  '  hosts:',
  '    fw-01:',
].join('\n');
const HOSTS = ['192.0.2.7', '2001:db8::2', 'bare', 'fw-01', 'sw 01', 'sw1', 'sw2'];
const kinds = [
  ['hosts', 'ini', INI],
  ['hosts.yml', 'yaml', YAML],
] as const;

describe('the name of a host', () => {
  it('is what Ansible makes of the word, without the port', () => {
    for (const [word, hosts, port] of WORDS) {
      const got = hostWord(word);
      expect([word, expandRange(got.name)?.slice(0, 12), got.port]).toEqual([word, hosts, port]);
    }
  });

  it.each(kinds)('is the one shown, looked up and offered (%s)', async (path, _kind, text) => {
    const fs = memoryFs({ [path]: text, 'host_vars/bare.yml': 'banner: hello\n' });
    const index = await buildVarIndex(fs, { inventory: path });
    expect(index.hosts).toEqual(HOSTS);
    expect(index.groups.edge?.hosts).toEqual(HOSTS.filter((h) => h !== 'fw-01'));
    const model = inventoryModel(await readInventory(fs, path));
    expect(model.hosts.map((h) => h.name).sort()).toEqual(HOSTS);
    expect(model.problems).toEqual([]);
    const vars = (name: string) =>
      Object.fromEntries(
        model.hosts.find((h) => h.name === name)?.vars?.map((v) => [v.key, v.value]) ?? [],
      );
    expect(vars('bare')).toEqual({ ansible_port: 2222, ansible_user: 'netops', banner: 'hello' });
    expect(vars('2001:db8::2')).toEqual({ ansible_port: 22 });
    expect(vars('sw 01')).toEqual({ site: 'lab' });
    expect(vars('sw2')).toEqual({ ansible_port: 2022 });
    const port = model.hosts.find((h) => h.name === 'bare')?.vars?.[0];
    expect(port?.readOnly).toMatch(/bare:2222/);
  });

  it.each(kinds)('is the one a change names, and the port stays (%s)', (path, kind, text) => {
    const file: InventoryFile = { path, kind, text };
    const edit = (op: Parameters<typeof editInventory>[1], from = file) => {
      const r = editInventory([from], op);
      if (!r.ok) throw new Error(r.error);
      return r.files[0] as InventoryFile;
    };
    const renamed = edit({ op: 'rename_host', host: 'bare', to: 'core-01' }).text;
    expect(renamed.replace('"core-01:2222"', 'core-01:2222')).toBe(
      text.replace('bare:2222', 'core-01:2222'),
    );
    expect(edit({ op: 'rename_host', host: '2001:db8::2', to: '2001:db8::9' }).text).toContain(
      '[2001:db8::9]:22',
    );
    const set = edit({ op: 'set_var', host: 'bare', key: 'site', value: 'lab' });
    expect(set.text).toContain('bare:2222');
    expect(inlineVars([set], { host: 'bare' }).map((v) => [v.key, v.value])).toEqual([
      ['ansible_port', 2222],
      ['ansible_user', 'netops'],
      ['site', 'lab'],
    ]);
    const removed = edit({ op: 'remove_host', host: 'bare' }).text;
    expect(removed).not.toContain('bare');
    expect(removed).toContain('2001:db8::2');
    // Moved to another group it keeps its port, or the next run connects to another one.
    const moved = edit({ op: 'move_host', host: 'bare', from: 'edge', to: 'spare' });
    expect(moved.text).not.toContain('2222:');
    expect(inlineVars([moved], { host: 'bare', under: 'spare' })).toMatchObject([
      { key: 'ansible_port', value: 2222 },
      { key: 'ansible_user', value: 'netops' },
    ]);
    // A port of its own wins over the one in the name.
    const own = edit({ op: 'set_var', host: 'bare', key: 'ansible_port', value: 830 });
    expect(inlineVars([own], { host: 'bare' })[0]).toMatchObject({ value: 830 });
    const refused = editInventory([file], { op: 'remove_var', host: 'bare', key: 'ansible_port' });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('bare:2222') });
    expect(editInventory([file], { op: 'add_host', host: 'bare', group: 'edge' }).ok).toBe(false);
    if (kind === 'ini')
      expect(edit({ op: 'set_var', host: 'sw 01', key: 'site', value: 'dc' }).text).toContain(
        '"sw 01" site=dc',
      );
  });

  it('gives the port only where the host is first written', () => {
    const ini = {
      path: 'hosts',
      kind: 'ini' as const,
      text: '[a]\nbare x=1\n[b]\nbare:2222 x=2\n',
    };
    expect(inlineVars([ini], { host: 'bare' }).map((v) => [v.key, v.value])).toEqual([['x', 2]]);
  });
});

describe('a name in a YAML inventory that is no text', () => {
  const file = (key: string) => `all:\n  hosts:\n    a1:\n    ${key}:\n`;
  it('is a problem, with how to write it', () => {
    for (const key of TEXT) expect([key, yamlProblems('h.yml', file(key))]).toEqual([key, []]);
    for (const key of NO_TEXT) {
      const [problem, ...more] = yamlProblems('h.yml', file(key));
      expect([key, problem?.line, more.length]).toEqual([key, 3, 0]);
      expect(problem?.message).toContain(`"${key}"`);
      expect(yamlProblems('h.yml', file(`"${key}"`))).toEqual([]);
    }
    expect(yamlProblems('h.json', '{"all": {"hosts": {"10": {}}}}')).toEqual([]);
  });

  it('is refused for a group too, and through an anchor', () => {
    expect(yamlProblems('h.yml', '10:\n  hosts:\n    a1:\n')).toHaveLength(1);
    expect(yamlProblems('h.yml', 'a: &x\n  hosts:\n    10:\nb: *x\n').length).toBeGreaterThan(0);
  });
});
