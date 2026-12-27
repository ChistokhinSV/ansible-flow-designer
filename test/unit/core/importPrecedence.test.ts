// AFD-490: an imported playbook keeps Ansible's precedence. A flow input is an extra var and wins over
// everything, so a play var something else may replace is an input of the steps that read it (a var
// of their play); with_items keeps flattening one level.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import { createIdFactory } from '../../../src/core/flow/ids';
import { flowText } from '../../../src/core/flow/text';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { walkNodes } from '../../../src/core/flow/walk';
import { importPlaybook } from '../../../src/core/import/playbook';
import { readPlaybook } from '../../../src/core/import/source';
import { parseYaml } from '../../../src/core/yaml';

const HEAD = '- hosts: all\n  gather_facts: false\n';

async function load(playbook: string, files: Record<string, string> = {}) {
  const all: Record<string, string> = { 'p.yml': playbook, ...files };
  const read = await readPlaybook(
    { read: async (path) => all[path], list: async () => [] },
    'p.yml',
  );
  if (!read.playbook) throw new Error(read.notes.join('\n'));
  const { doc: made, notes } = importPlaybook(
    read.playbook,
    { key: 'p', newId: createIdFactory(), generatedDir: 'flows/p/generated' },
    read.notes,
  );
  const doc = parseYaml(flowText(made)).doc.toJS() as FlowDocument;
  const generated = optionA.generate(doc, { source: 'p.flow.yaml' });
  expect(generated.ok).toBe(true);
  const plays = generated.files.flatMap((f) => parse(f.text) as Record<string, unknown>[]);
  const step = (title: string): FlowNode => {
    const n = [...walkNodes(doc.nodes)].find((x) => x.title === title);
    if (!n) throw new Error(`no step ${title}`);
    return n;
  };
  /** The vars of a step's own play. */
  const vars = (title: string) =>
    plays.find((p) => (p.vars as Record<string, unknown>)?.flow_node_id === step(title).id)
      ?.vars as Record<string, unknown>;
  return { doc, notes: notes.join('\n'), step, vars, inputs: doc.flow.inputs ?? {} };
}

const show = (name: string, text = '{{ ver }}') =>
  `    - {name: ${name}, ansible.builtin.debug: {msg: "${text}"}}\n`;

describe('play vars of an imported playbook (AFD-490)', () => {
  it('nothing else sets it: a flow input, as before', async () => {
    const { inputs, step, notes } = await load(`${HEAD}  vars: {ver: one}\n  tasks:\n${show('A')}`);
    expect(inputs.ver).toEqual({ type: 'string', default: 'one' });
    expect(step('A').inputs?.ver).toEqual({ type: 'string', from: 'flow.ver' });
    expect(notes).toBe('');
  });

  it('a set_fact wins over it from there on', async () => {
    const { inputs, vars, step, notes } = await load(
      `${HEAD}  vars: {ver: old, label: "v{{ ver }}"}\n  tasks:\n${show('Before')}` +
        '    - {name: Set, ansible.builtin.set_fact: {ver: new}, when: inventory_hostname == "sw-edge-01"}\n' +
        show('After') +
        show('Through', '{{ label }}'),
    );
    expect(inputs.ver).toBeUndefined();
    expect(vars('Before').ver).toBe('old');
    // The value set, or for a host nothing set it on, the play's own.
    expect(step('After').inputs?.ver).toEqual({ type: 'any', from: 'set.ver', default: 'old' });
    expect(vars('After').ver).toMatch(/default\('old'/);
    // `label` reads it, so a step that reads only `label` has it too.
    expect(vars('Through').ver).toMatch(/default\('old'/);
    expect(notes).toContain('ver (set_fact in p.yml:6)');
  });

  it('include_vars, vars_files, and vars of a task win over it', async () => {
    const files = { 'extra.yml': 'ver: from-file\n' };
    const included = await load(
      `${HEAD}  vars: {ver: old}\n  tasks:\n    - ansible.builtin.include_vars: extra.yml\n${show('A')}`,
      files,
    );
    expect(included.inputs.ver).toBeUndefined();
    const filed = await load(
      `${HEAD}  vars: {ver: old}\n  vars_files: [extra.yml]\n  tasks:\n${show('A')}`,
      files,
    );
    expect(filed.inputs.ver).toBeUndefined();
    const task = await load(
      `${HEAD}  vars: {ver: old}\n  tasks:\n    - {name: A, ansible.builtin.debug: {msg: "{{ ver }}"}, vars: {ver: mine}}\n${show('B')}`,
    );
    expect(task.inputs.ver).toBeUndefined();
    expect(task.step('A').impl?.keywords?.vars).toEqual({ ver: 'mine' });
    expect(task.vars('B').ver).toBe('old');
  });

  it("a role's own vars win over it, for the play's other tasks too when the role is under roles:", async () => {
    const files = {
      'roles/web/tasks/main.yml': '- ansible.builtin.debug: {msg: "{{ ver }}"}\n',
      'roles/web/vars/main.yml': 'ver: role\n',
    };
    const listed = await load(
      `${HEAD}  vars: {ver: play}\n  roles: [web]\n  tasks:\n${show('A')}`,
      files,
    );
    expect(listed.inputs.ver).toBeUndefined();
    expect(listed.vars('A').ver).toBe('role');
    const included = await load(
      `${HEAD}  vars: {ver: play}\n  tasks:\n    - ansible.builtin.include_role: {name: web}\n${show('A')}`,
      files,
    );
    expect(included.vars('A').ver).toBe('play');
    expect(included.notes).toContain('ver (role web)');
  });

  it('steps whose reads are not seen here get the play vars; what could not be read is said', async () => {
    const { inputs, vars, notes } = await load(
      `${HEAD}  vars: {ver: old, port: 80}\n  tasks:\n    - ansible.builtin.include_vars: "{{ inventory_hostname }}.yml"\n` +
        '    - {name: T, ansible.builtin.template: {src: a.j2, dest: /etc/a}}\n',
    );
    expect(Object.keys(inputs)).toEqual(['devices']);
    expect(vars('T')).toMatchObject({ ver: 'old', port: 80 });
    expect(notes).toContain('Play vars ver, port may be set again where the import could not read');
    expect(notes).toContain('include_vars in p.yml:5');
  });

  it('says what a flow cannot rank as the playbook does', async () => {
    const secret = await load(
      `${HEAD}  vars_prompt: [{name: site, prompt: Site}]\n  tasks:\n    - ansible.builtin.set_fact: {site: lab}\n`,
    );
    expect(secret.notes).toContain(
      'Given when the flow runs, and set again in the playbook: site (set_fact in p.yml:5)',
    );
    const filed = await load(
      `${HEAD}  vars_files: [extra.yml]\n  tasks:\n    - {name: A, ansible.builtin.debug: {msg: "{{ ver }}"}, vars: {ver: mine}}\n`,
      { 'extra.yml': 'ver: from-file\n' },
    );
    expect(filed.notes).toContain('extra.yml is loaded by a step, so its ver now wins');
  });
});

describe('playbooks of one workflow (AFD-490)', () => {
  it('each keeps its own value of a play var of the same name', async () => {
    const book = async (value: string) => {
      const text = `${HEAD}  vars: {ver: ${value}, same: x}\n  tasks:\n${show(value, '{{ ver }} {{ same }}')}`;
      const read = await readPlaybook({ read: async () => text, list: async () => [] }, 'p.yml');
      if (!read.playbook) throw new Error('not read');
      return read.playbook;
    };
    const opts = { key: 'p', newId: createIdFactory(), generatedDir: 'flows/p/generated' };
    const { doc } = importPlaybook(await book('one'), { ...opts, others: [await book('two')] });
    expect(Object.keys(doc.flow.inputs ?? {})).toEqual(['devices', 'same']);
    expect(doc.nodes[1]?.inputs?.ver).toEqual({ type: 'string', default: 'one' });
  });
});

describe('values a flow holds in another form (AFD-499)', () => {
  it('a whole number too long for it and a date with a time are said', async () => {
    const { notes } = await load(
      `${HEAD}  vars:
    serial: 90071992547409931
    since: 2026-03-01 10:20:30
    zone: 2026-03-01t10:20:30.5 +02:00
    day: 2026-03-01
    quoted: "2026-03-01 10:20:30"
    port: 8443
  tasks:
${show('A', '{{ serial }} {{ since }} {{ zone }} {{ day }} {{ quoted }} {{ port }}')}`,
    );
    expect(notes).toContain('line 4: 90071992547409931 is kept as text (a number in Ansible)');
    expect(notes).toContain('line 5: 2026-03-01 10:20:30 is kept as text (a date with a time');
    expect(notes).toContain('line 6: 2026-03-01t10:20:30.5 +02:00 is kept as text');
    expect(notes).not.toMatch(/line [789]:/);
  });

  it('a playbook with a byte order mark reads', async () => {
    const { step } = await load(`\ufeff${HEAD}  tasks:\n${show('A')}`);
    expect(step('A').impl?.ref).toBe('ansible.builtin.debug');
  });
});

describe('with_items of an imported playbook (AFD-490)', () => {
  it('stays with_items wherever it may flatten a list', async () => {
    const loops = async (value: string) => {
      const { step } = await load(
        `${HEAD}  tasks:\n    - name: A\n      ansible.builtin.debug: {msg: "{{ item }}"}\n      with_items: ${value}\n`,
      );
      return step('A').impl?.keywords;
    };
    expect(await loops('[[1, 2], 3]')).toEqual({ with_items: [[1, 2], 3] });
    expect(await loops('["{{ a }}", "{{ b }}"]')).toEqual({ with_items: ['{{ a }}', '{{ b }}'] });
    expect(await loops('"{{ a }}"')).toEqual({ with_items: '{{ a }}' });
    expect(await loops('one')).toEqual({ with_items: 'one' });
    // A flat list is the same in both.
    expect(await loops('[a, {name: b}]')).toEqual({ loop: ['a', { name: 'b' }] });
  });
});
