// AFD-510: YAML merge keys (`<<: *anchor`). The expected values were read from the same texts by
// PyYAML, and by ansible-core 2.19 to 2.21 for the flow, the inventory and the role below.
import { describe, expect, it } from 'vitest';
import { optionA } from '../../../src/core/engine/optionA';
import { parseFlow } from '../../../src/core/flow/document';
import { parseAnsible as readImport } from '../../../src/core/import/read';
import { fileVars } from '../../../src/core/inventory/edit';
import { yamlEntries, yamlProblems } from '../../../src/core/inventory/origins';
import { flowToRole, roleAsFlow } from '../../../src/core/role/roleFlow';
import { applyEdits, deleteKey, parseYaml, setIn } from '../../../src/core/yaml';
import { parseAnsibleValue, stringifyAnsible } from '../../../src/core/yaml/ansible';

const id = (n: number) => `01JW${String(n).padStart(22, '0')}`;
const flow = (first: string, second: string, inputs = '') => `schema_version: 2
flow:
  id: ${id(1)}
  key: merge
  name: Merge
  version: 1
  inputs:
    devices: {type: host_list, required: true, targets: true}
${inputs}nodes:
- {id: ${id(2)}, key: start, type: start, title: Start}
- id: ${id(3)}
  key: one
  type: task
  title: One
  status: implemented
  impl:
    kind: module
    ref: ansible.builtin.copy
${first}
- id: ${id(4)}
  key: two
  type: task
  title: Two
  status: implemented
  impl:
    kind: module
    ref: ansible.builtin.copy
${second}
- {id: ${id(5)}, key: done, type: end, title: Done, outcome: success}
edges:
- {id: ${id(6)}, from: {node: ${id(2)}, port: ok_hosts}, to: {node: ${id(3)}, port: in}}
- {id: ${id(7)}, from: {node: ${id(3)}, port: ok_hosts}, to: {node: ${id(4)}, port: in}}
- {id: ${id(8)}, from: {node: ${id(4)}, port: ok_hosts}, to: {node: ${id(5)}, port: in}}
`;
const implOf = (text: string) => {
  const { doc, errors } = parseFlow(text);
  expect(errors).toEqual([]);
  return doc?.nodes.find((n) => n.key === 'two')?.impl;
};

describe('merge keys, as PyYAML reads them', () => {
  const cases: [string, string, unknown][] = [
    [
      'its own key wins, wherever it stands',
      '{a: &a {x: 1, y: 2}, b: {x: 9, <<: *a}}',
      { x: 9, y: 2 },
    ],
    ['also after the merge', '{a: &a {x: 1, y: 2}, b: {<<: *a, x: 9}}', { x: 9, y: 2 }],
    [
      'the first of a list wins',
      '{a: &a {x: 1}, c: &c {x: 2, z: 3}, b: {<<: [*a, *c]}}',
      { x: 1, z: 3 },
    ],
    ['the later of two merges wins', '{a: &a {x: 1}, c: &c {x: 2}, b: {<<: *a, <<: *c}}', { x: 2 }],
    [
      'a merge inside what is merged',
      '{z: &z {p: 0600}, a: &a {<<: *z, x: no}, b: {<<: *a}}',
      { p: 384, x: false },
    ],
    ['a mapping written in place', '{b: {<<: {x: 1}, y: 2}}', { x: 1, y: 2 }],
    ['a list of them', '{b: {<<: [{x: 1}, {x: 2, y: 3}]}}', { x: 1, y: 3 }],
    ['nested values stay whole', '{a: &a {v: {p: 1}}, b: {<<: *a, v: {q: 2}}}', { v: { q: 2 } }],
    ['a quoted key is text', '{a: &a {x: 1}, b: {"<<": *a, \'c\': 1}}', { '<<': { x: 1 }, c: 1 }],
    ['a key named __proto__', '{a: &a {__proto__: 1}, b: {<<: *a}}', JSON.parse('{"__proto__":1}')],
  ];
  for (const [name, text, b] of cases)
    it(name, () => {
      expect((parseAnsibleValue(text) as { b: unknown }).b).toEqual(b);
      const imported = readImport(text);
      expect(imported.error).toBeUndefined();
      expect(JSON.parse(JSON.stringify(imported.value)).b).toEqual(b);
    });

  it('merged keys come first, as in Python', () => {
    // The orders PyYAML gives; an import reads with a reader of its own (AFD-514).
    const cases: [string, string[]][] = [
      ['{q: 0, <<: *a, y: 3}', ['x', 'y', 'q']],
      ['{y: 3, <<: *a}', ['x', 'y']],
      ['{q: 0, <<: [*a, *c], x: 9}', ['z', 'x', 'y', 'q']],
      ['{<<: *c, q: 0, <<: *a}', ['z', 'x', 'y', 'q']],
    ];
    for (const [b, keys] of cases) {
      const text = `{a: &a {x: 1, y: 2}, c: &c {z: 5, x: 6}, b: ${b}}`;
      expect(Object.keys((parseAnsibleValue(text) as { b: object }).b)).toEqual(keys);
      expect(Object.keys((readImport(text).value as { b: object }).b)).toEqual(keys);
    }
  });

  it('refuses what Ansible refuses', () => {
    expect(() => parseAnsibleValue('b: {<<: 1}')).toThrow(/merge key/);
    expect(() => parseAnsibleValue('b: {<<: }')).toThrow(/merge key/);
    expect(() => parseAnsibleValue('b: {<<: [{x: 1}, 2]}')).toThrow(/merge key/);
    expect(() => parseAnsibleValue('b: &b {<<: *b}')).toThrow(/contains it/);
    expect(parseFlow('nodes: {<<: 1}').errors[0]?.message).toMatch(/merge key/);
    expect(readImport('b: {<<: 1}').error).toMatch(/merge key/);
  });

  it('ends on a file whose merges grow without end', () => {
    const lines = ['a0: &a0 {x: 1}'];
    for (let i = 1; i < 40; i++)
      lines.push(`a${i}: &a${i} {l: {<<: *a${i - 1}}, r: {<<: *a${i - 1}}}`);
    expect(() => parseAnsibleValue(lines.join('\n'))).toThrow(/100,000/);
    const flat = ['a0: &a0 {x: 1}'];
    for (let i = 1; i < 60; i++) flat.push(`a${i}: &a${i} {<<: [*a${i - 1}, *a${i - 1}]}`);
    expect((parseAnsibleValue(flat.join('\n')) as { a59: unknown }).a59).toEqual({ x: 1 });
  });

  it('a text key << is written quoted and read back', () => {
    const text = stringifyAnsible({ '<<': { x: 1 } });
    expect(parseAnsibleValue(text)).toEqual({ '<<': { x: 1 } });
  });
});

describe('merge keys in a flow', () => {
  const first = `    params: &file {dest: /tmp/a, mode: 0600, content: one}
    keywords:
      environment: &proxy
        PROXY: proxy.example.com
      vars: &common {ntp: {server: 192.0.2.1}, on: yes}`;

  it('params, environment and vars hold what Ansible reads', () => {
    const text = flow(
      first,
      `    params:
      <<: *file
      dest: /tmp/b
    keywords:
      environment:
        <<: *proxy
        EXTRA: x
      vars:
        deep:
          <<: [*common, {ntp: none, zone: utc}]
        "<<": kept`,
    );
    const impl = implOf(text);
    expect(impl?.params).toEqual({ dest: '/tmp/b', mode: 384, content: 'one' });
    expect(impl?.keywords?.environment).toEqual({ PROXY: 'proxy.example.com', EXTRA: 'x' });
    expect(impl?.keywords?.vars).toEqual({
      deep: { ntp: { server: '192.0.2.1' }, on: true, zone: 'utc' },
      '<<': 'kept',
    });
    const doc = parseFlow(text).doc;
    const made = doc && optionA.generate(doc, { source: 'merge.flow.yaml' });
    const code = JSON.stringify(made);
    expect(code).toContain('EXTRA: x');
    // The one text key is quoted, and no other `<<` is left.
    expect(code.split('<<')).toHaveLength(2);
    expect(code.split('PROXY: proxy.example.com')).toHaveLength(3);
  });

  it('a whole step and an input contract can be merged, read by where they stand', () => {
    const text = flow(
      '    params: {dest: /tmp/a}',
      '    params: {<<: {mode: 0644}, dest: /tmp/b}',
      `    size: &size {type: integer, default: 0x10}
    other: {<<: *size, required: false}
    label: {<<: *size, type: string}
`,
    );
    expect(implOf(text)?.params).toEqual({ mode: 420, dest: '/tmp/b' });
    expect(parseFlow(text).doc?.flow.inputs).toMatchObject({
      other: { type: 'integer', default: 16, required: false },
    });
  });

  it('an edit keeps every other byte, and never writes over what is merged', () => {
    const text = flow(
      first,
      '    params: {<<: *file, dest: /tmp/b}\n    keywords: {vars: {<<: *common}}',
    );
    const file = parseYaml(text);
    const at = ['nodes', 2, 'impl', 'params'];
    const set = setIn(file, [...at, 'mode'], '0640');
    expect(set.ok && applyEdits(text, set.edits)).toBe(
      text.replace('dest: /tmp/b}', "dest: /tmp/b, mode: '0640'}"),
    );
    expect(deleteKey(file, at, 'content')).toMatchObject({ ok: false, code: 'unsupported' });
    // Written again as plain data, the map would lose its anchor.
    expect(deleteKey(file, at, 'dest')).toMatchObject({ ok: false, code: 'unsupported' });
    // `ntp` with only this key in it would hide the merged one.
    expect(
      setIn(file, ['nodes', 2, 'impl', 'keywords', 'vars', 'ntp', 'server'], 'x'),
    ).toMatchObject({ ok: false, code: 'unsupported' });
  });
});

describe('merge keys in an inventory', () => {
  const text = `all:
  vars: &base
    ansible_user: ops
    port: 0022
  children:
    edge:
      vars:
        <<: *base
        port: 2222
      hosts: &hosts
        fw-01: &fw {ansible_host: 192.0.2.1}
        fw-02:
          <<: *fw
          ansible_host: 192.0.2.2
          "<<": text
    core:
      hosts:
        <<: *hosts
        sw-edge-01:
`;
  it('names the hosts that are merged in, and no host called <<', () => {
    const hosts = yamlEntries('hosts.yml', text).filter((e) => e.type === 'host');
    expect(hosts.filter((h) => h.group === 'core').map((h) => h.name)).toEqual([
      'fw-01',
      'fw-02',
      'sw-edge-01',
    ]);
    expect(yamlProblems('hosts.yml', text)).toEqual([]);
  });

  it('shows the variables of a file with what is merged into it', () => {
    const vars = fileVars('group_vars/edge.yml', 'a: &a {x: 1}\n<<: *a\ny: {<<: *a, z: 010}\n');
    expect(vars.map((v) => [v.key, v.value, v.line])).toEqual([
      ['x', 1, 0],
      ['a', { x: 1 }, 0],
      ['y', { x: 1, z: 8 }, 2],
    ]);
  });
});

describe('merge keys in a role', () => {
  const tasks = `- name: First
  ansible.builtin.copy: &file {dest: /tmp/a, mode: 0600}
  become: yes
  vars: &v {a: 1}
- name: Second
  ansible.builtin.copy:
    <<: *file
    dest: /tmp/b   # its own place
  vars: *v
`;
  const files = [
    { path: 'tasks/main.yml', text: tasks },
    { path: 'defaults/main.yml', text: 'base: &b {p: 0644}\n<<: *b\nmore: {<<: *b}\n' },
  ];
  let n = 0;
  const read = () => {
    n = 0;
    const r = roleAsFlow('demo', files, () => id(++n));
    if ('error' in r) throw new Error(r.error);
    return r;
  };
  it('reads the merged values and aliases', () => {
    const { doc } = read();
    const second = doc.nodes.find((x) => x.title === 'Second');
    expect(second?.impl?.params).toEqual({ dest: '/tmp/b', mode: '0600' });
    expect(second?.impl?.keywords?.vars).toEqual({ a: 1 });
    expect(doc.flow.inputs).toMatchObject({
      p: { default: 420 },
      more: { default: { p: 420 } },
    });
  });

  it('a save writes only what changed, and refuses to take a merged value away', () => {
    const { doc, map } = read();
    const edit = (change: (params: Record<string, unknown>) => void) => {
      const next = structuredClone(doc);
      change(next.nodes.find((x) => x.title === 'Second')?.impl?.params as Record<string, unknown>);
      return flowToRole(next, map, files);
    };
    expect(edit(() => {}).files).toEqual([]);
    const saved = edit((p) => {
      p.mode = '0640';
    });
    expect(saved.refused).toEqual([]);
    expect(saved.files[0]?.text).toBe(
      tasks.replace('# its own place\n', "# its own place\n    mode: '0640'\n"),
    );
    expect(edit((p) => delete p.mode).refused.join()).toMatch(/anchor/);
  });
});
