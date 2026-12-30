// What an import must not change or leave out without a word: texts, handlers of handlers, inherited
// maps, nested blocks. test/engine/import.test.ts runs the same playbook in Ansible.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowNode } from '../../../src/core/flow/types';
import { walkNodes } from '../../../src/core/flow/walk';
import { pasteSource } from '../../../src/core/import/pasteTasks';
import { importPlaybook } from '../../../src/core/import/playbook';
import { mergeKeywords, readPlaybook } from '../../../src/core/import/source';
import { fsSource } from './helpers';

async function load(source: ReturnType<typeof fsSource>) {
  const read = await readPlaybook(source, 'site.yml');
  if (!read.playbook) throw new Error(read.notes.join('\n'));
  const { doc, notes } = importPlaybook(
    read.playbook,
    { key: 'site', newId: createIdFactory(), generatedDir: 'flows/site/generated' },
    read.notes,
  );
  const nodes = [...walkNodes(doc.nodes)];
  const by = (key: string) => nodes.find((n) => n.key === key) as FlowNode;
  return { doc, notes, nodes, by };
}
const site = (text: string, more: Record<string, string> = {}) => {
  const files: Record<string, string> = { 'site.yml': text, ...more };
  return load({
    read: async (p) => files[p],
    list: async () => [],
    exists: async (p) => p in files,
  });
};
const play = (rest: string) => site(`- hosts: all\n  gather_facts: false\n${rest}`);
const flags = (nodes: FlowNode[]) =>
  nodes.flatMap((n) => Object.keys(n.impl?.params ?? {}).filter((k) => k.startsWith('afd_failed')));

describe('the faithful playbook', async () => {
  const { nodes, by, notes, doc } = await load(
    fsSource(join(__dirname, '../../fixtures/import/faithful')),
  );

  it('runs a handler another handler notified, and one notified behind it at the next flush', () => {
    const order = doc.nodes.map((n) => n.key);
    expect(by('validate').notify).toEqual(['restart', 'reload']);
    expect(order.indexOf('restart')).toBe(order.indexOf('validate') + 1);
    // Reload is defined before Validate: it waits for the flush after the tasks.
    expect(order.indexOf('reload')).toBeGreaterThan(order.indexOf('after'));
    expect(by('reload').impl?.keywords?.when).toBeUndefined();
  });

  it('adds up environment and module_defaults, the inner value winning', () => {
    expect(by('another-variable').impl?.keywords?.environment).toEqual({
      A: 'play-a',
      B: 'task-b',
      C: 'task-c',
    });
    // `file` and `ansible.builtin.file` are one module: the list keeps Ansible's order.
    expect(by('a-folder').impl?.keywords?.module_defaults).toEqual([
      { copy: { mode: '0600' }, file: { mode: '0700' } },
      { 'ansible.builtin.file': { mode: '0750' } },
    ]);
  });

  it('gives each nested block a mark of its own', () => {
    const own = flags(nodes);
    expect(own).toHaveLength(2);
    expect(new Set(own).size).toBe(2);
  });

  it('gives a notifying step a register that no step of another level takes', () => {
    const writes = nodes.filter((n) => n.title === 'Write');
    expect(writes).toHaveLength(2);
    const names = writes.map((n) => n.impl?.register ?? 'write_result');
    expect(new Set(names).size).toBe(2);
    expect(by('from-blocks').impl?.keywords?.when).toBe(`(${names[0]} | default({})) is changed`);
  });

  it('keeps an !unsafe text as text and loads the first vars file that is there', () => {
    expect(doc.flow.inputs?.motd?.default).toBe(
      "Welcome {{ '{{' }} user }} {{ '{%' }} raw %} {{ '{#' }} all #}",
    );
    expect(doc.flow.inputs?.formats?.default).toEqual(['one', "{{ '{{' }} two }}"]);
    expect(by('load-found-yml').impl?.params).toEqual({
      file: '{{ afd_repo_root }}/vars/found.yml',
    });
    expect(notes.join('\n')).not.toContain('user');
  });
});

describe('notes', () => {
  it('says that a register taken again hides a change from the handler', async () => {
    const { notes } = await play(`  tasks:
    - {name: One, command: a, register: result, notify: H}
    - {name: Two, command: b, register: result}
  handlers:
    - {name: H, command: c}
`);
    expect(notes.join('\n')).toMatch(/h: does not see a change of one.*two registers result again/);
  });

  it('says that a relative lookup starts from another folder', async () => {
    const { notes } = await play(`  vars: {text: "{{ lookup('file', 'files/a.txt') }}"}
  tasks:
    - debug: {msg: "{{ lookup('ansible.builtin.template', \\"b.j2\\") }} {{ lookup('file', '/etc/x') }}"}
`);
    const said = notes.filter((n) => n.includes('in a lookup'));
    expect(said).toHaveLength(2);
    expect(said[0]).toContain('files/a.txt');
    // The advice fits any lookup, a fileglob too.
    expect(said[0]).not.toContain("lookup('file'");
    expect(said[1]).toContain('b.j2');
    expect(said[1]).not.toContain('/etc/x');
  });

  it('names every file of a vars_files list when none is there', async () => {
    const { notes } = await play('  vars_files: [[a.yml, b.yml]]\n  tasks: [{ping: }]\n');
    expect(notes.join('\n')).toContain('a.yml or b.yml was not found');
  });
});

describe('a role with a step per task file', () => {
  it("keeps the role's when beside the file's own", () => {
    expect(mergeKeywords({ when: 'a' }, { when: 'b' })).toEqual({ when: ['a', 'b'] });
    expect(mergeKeywords({ environment: { A: 1 } }, { environment: '{{ e }}' })).toEqual({
      environment: [{ A: 1 }, '{{ e }}'],
    });
  });

  it('in an import', async () => {
    const { by } = await site(
      '- hosts: all\n  gather_facts: false\n  roles: [{role: r, when: outer}]\n',
      {
        'roles/r/tasks/main.yml':
          '- {import_tasks: one.yml, when: inner}\n- {import_tasks: two.yml}\n',
        'roles/r/tasks/one.yml': '- ping:\n',
        'roles/r/tasks/two.yml': '- ping:\n',
      },
    );
    expect(by('one').impl?.keywords?.when).toEqual(['outer', 'inner']);
  });
});

describe('pasted tasks', () => {
  const paste = async (text: string) => {
    const r = await pasteSource(text, { newId: createIdFactory() });
    if (r.error !== undefined) throw new Error(r.error);
    return r;
  };

  it('keep the comment lines of a script, also without the dash of the task', async () => {
    const { text } = await paste('name: Drain\nshell: |\n  # drain first\n  echo a=1 >> f\n');
    expect(text).toContain('# drain first');
    expect(text).toContain('echo a=1 >> f');
    expect(text.indexOf('# drain')).toBeLessThan(text.indexOf('echo a=1'));
  });

  it('have marks of their own each time', async () => {
    const block = '- block: [{command: a}]\n  always: [{command: b}]\n';
    const names = [];
    for (let i = 0; i < 2; i++)
      names.push(/afd_failed_block_\w+/.exec((await paste(block)).text)?.[0]);
    expect(names[0]).toBeTruthy();
    expect(names[0]).not.toBe(names[1]);
  });

  it('keep a handler that a handler notifies', async () => {
    const r = await paste(`- hosts: all
  handlers:
    - {name: check, command: a, notify: restart}
    - {name: restart, command: b}
  tasks:
    - {name: write, command: c, notify: check}
`);
    expect(r.notes.join('\n')).not.toContain('was not copied');
    expect(r.text).toMatch(/key: restart/);
  });
});
