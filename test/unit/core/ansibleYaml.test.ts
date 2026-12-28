// AFD-496: Ansible reads YAML 1.1 (PyYAML). A flow holds what Ansible reads in the author's text, and
// everything written for Ansible reads the same there. The table is what PyYAML 6 gives.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { withoutDisabled } from '../../../src/core/engine/bypass';
import { optionA } from '../../../src/core/engine/optionA';
import { writeBlock } from '../../../src/core/engine/yamlWriter';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowDocument } from '../../../src/core/flow/types';
import { textOfValue, valueOfText } from '../../../src/core/flow/valueText';
import { importPlaybook } from '../../../src/core/import/playbook';
import { readPlaybook } from '../../../src/core/import/source';
import { parseYaml, renderScalar } from '../../../src/core/yaml';
import { ansibleScalar } from '../../../src/core/yaml/ansible';

const PYYAML: [string, unknown][] = [
  ['0600', 384],
  ['0755', 493],
  ['0o14', '0o14'],
  ['08', '08'],
  ['0x1F', 31],
  ['0b101', 5],
  ['1_000', 1000],
  ['yes', true],
  ['No', false],
  ['on', true],
  ['OFF', false],
  ['y', 'y'],
  ['n', 'n'],
  ['nO', 'nO'],
  ['12:30:00', 45000],
  ['1:30.5', 90.5],
  ['52:54:00:12:34:56', 41135085296],
  ['00:1a:2b:3c:4d:5e', '00:1a:2b:3c:4d:5e'],
  ['1e3', '1e3'],
  ['1.0e+3', 1000],
  ['1.5', 1.5],
  ['192.0.2.1', '192.0.2.1'],
  ['2024-01-15', '2024-01-15'],
  ['~', null],
  // More digits than a number here can hold: kept, not rounded.
  ['12345678901234567890', '12345678901234567890'],
];

const flow = (step: string, inputs = '') => `schema_version: 2
flow:
  id: 01JDP00000000000000000000A
  key: demo
  name: On
  version: 1
  inputs:
    devices: {type: host_list, default: [sw-edge-01], targets: true}
${inputs}nodes:
- {id: 01JDP00000000000000000000B, key: start, type: start, title: Start}
- id: 01JDP00000000000000000000C
  key: step
  type: task
  title: 12:30:00
  status: implemented
${step}
- {id: 01JDP00000000000000000000D, key: done, type: end, title: Done, outcome: success}
edges:
- {id: 01JDP00000000000000000000E, from: {node: 01JDP00000000000000000000B, port: ok_hosts}, to: {node: 01JDP00000000000000000000C, port: in}}
- {id: 01JDP00000000000000000000F, from: {node: 01JDP00000000000000000000C, port: ok_hosts}, to: {node: 01JDP00000000000000000000D, port: in}}
`;

const generate = (text: string) => {
  const doc = parseYaml(text).doc.toJS() as FlowDocument;
  const out = optionA.generate(doc, { source: 'demo.flow.yaml' });
  return { doc, text: out.files.map((f) => f.text).join('\n') };
};

describe('values as Ansible reads them (AFD-496)', () => {
  it.each(PYYAML)('%s', (source, value) => {
    expect(ansibleScalar(source)).toBe(value);
    // Written back, both YAML versions read the value again.
    const back = renderScalar(value as string);
    const line = (writeBlock([{ k: value as string }], 0)[0] ?? '').replace('- k: ', '');
    for (const text of [back, line]) {
      expect(parse(text)).toBe(value);
      if (!/^['"]/.test(text)) expect(ansibleScalar(text)).toBe(value);
    }
  });

  it('a hand-written flow gives Ansible the value its author wrote', () => {
    const { doc, text } = generate(
      flow(
        `  impl:
    kind: module
    ref: ansible.builtin.file
    params: {path: /tmp/a, mode: 0600, force: no, quoted: '0600', count: 1_000}
    keywords: {become: on, vars: {at: 12:30:00}}`,
        '    keep: {type: boolean, default: off}\n    at: {type: string, default: 22:30}\n',
      ),
    );
    expect(doc.nodes[1]?.impl?.params).toEqual({
      path: '/tmp/a',
      mode: 384,
      force: false,
      quoted: '0600',
      count: 1000,
    });
    expect(doc.flow.inputs?.keep?.default).toBe(false);
    for (const line of ['mode: 384', 'force: false', 'count: 1000', 'become: true', 'at: 45000'])
      expect(text).toContain(`${line}\n`);
    expect(text).toMatch(/quoted: ['"]0600['"]\n/);
    // The designer's own fields and text inputs stay text.
    expect(doc.flow.name).toBe('On');
    expect(doc.nodes[1]?.title).toBe('12:30:00');
    expect(doc.flow.inputs?.at?.default).toBe('22:30');
  });

  it('text stays text when a flow is written and read again on the way', () => {
    const { doc } = generate(
      flow(`  impl:
    kind: module
    ref: ansible.builtin.debug
    params: {msg: 'no', mode: '0600', at: '12:30'}`),
    );
    // A disabled step: the flow around it is written and read again before it is generated.
    const off = structuredClone(doc);
    off.nodes.push({
      id: '01JDP00000000000000000000G',
      key: 'x',
      type: 'task',
      title: 'X',
      disabled: true,
    });
    expect(withoutDisabled(off).nodes[1]?.impl?.params).toEqual({
      msg: 'no',
      mode: '0600',
      at: '12:30',
    });
    // The value editor shows what it reads back.
    expect(valueOfText('[0600, no]')).toEqual([384, false]);
    const texts = ['no', '0600', '12:30', 'on'];
    expect(valueOfText(textOfValue(texts) ?? '')).toEqual(texts);
  });

  it('an imported playbook keeps the values of its tasks', async () => {
    const read = await readPlaybook(
      {
        read: async () =>
          `- hosts: all
  gather_facts: no
  vars: {perm: 0755, keep: no, at: 12:30:00}
  tasks:
    - name: Copy
      ansible.builtin.copy: {src: a, dest: /etc/a, mode: 0600, backup: yes}
      when: no
    - ansible.builtin.debug: {msg: "{{ perm }} {{ keep }} {{ at }}"}
`,
        list: async () => [],
      },
      'p.yml',
    );
    if (!read.playbook) throw new Error('not read');
    const { doc } = importPlaybook(
      read.playbook,
      { key: 'p', newId: createIdFactory(), generatedDir: 'flows/p/generated' },
      read.notes,
    );
    const copy = doc.nodes.find((n) => n.key === 'copy');
    // The same to these modules, and what people know a file mode by.
    expect(copy?.impl?.params).toEqual({
      src: '{{ afd_repo_root }}/files/a',
      dest: '/etc/a',
      mode: '0600',
      backup: true,
    });
    expect(copy?.impl?.keywords?.when).toBe(false);
    expect(doc.flow.inputs).toMatchObject({
      perm: { type: 'integer', default: 493 },
      keep: { type: 'boolean', default: false },
      at: { type: 'integer', default: 45000 },
    });
  });
});

// YAML's own words for a marker line ("Plain value cannot start with block scalar indicator >")
// say nothing of the merge that left it.
describe('git conflict markers', () => {
  const file = (eol = '\n') =>
    ['a: 1', '<<<<<<< HEAD', 'b: 2', '=======', 'b: 3', '>>>>>>> feature', 'c: 4', ''].join(eol);

  it('are named with their line, in a flow and in a file of Ansible', () => {
    for (const text of [file(), file('\r\n')])
      for (const reads of ['flow', 'ansible'] as const) {
        const { errors } = parseYaml(text, reads);
        expect(errors).toHaveLength(1);
        expect(errors[0]?.message).toMatch(
          /^A git merge left both versions in this file \(line 2, /,
        );
        expect(errors[0]?.offset).toBe(text.indexOf('<<<<<<<'));
        expect(errors[0]?.message.includes('Set Up Flow Merging')).toBe(reads === 'flow');
      }
  });

  it('are no matter inside a text that reads, and other errors keep their words', () => {
    const inText = `doc: |\n${file().replace(/^/gm, '  ')}`;
    expect(parseYaml(inText).errors).toEqual([]);
    expect(parseYaml('a: >b\n<<<<<<< HEAD\n').errors[0]?.message).not.toContain('git');
  });
});
