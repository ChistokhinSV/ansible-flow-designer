// AFD-524: Ansible tasks on the clipboard become flow nodes, mapped as the playbook import does.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { copyNodes } from '../../../src/core/flow/clipboard';
import { planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { modelOf } from '../../../src/core/flow/model';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { type PasteOptions, pasteSource } from '../../../src/core/import/pasteTasks';
import { layoutLevel } from '../../../src/node/autoLayout';
import { fsSource, NETOPS } from './helpers';

const EDGE = readFileSync(join(__dirname, '../../../examples/edge-baseline.flow.yaml'), 'utf8');
const schema = createSchemaValidator();
const newId = createIdFactory();
const docOf = (text: string) => parseFlow(text).doc as FlowDocument;

async function paste(
  clip: string,
  { into = EDGE, level, ...opts }: Partial<PasteOptions> & { into?: string; level?: string } = {},
) {
  const source = await pasteSource(clip, {
    newId,
    flowInputs: docOf(into).flow.inputs ?? {},
    layout: (l) => layoutLevel(l),
    ...opts,
  });
  if (source.error !== undefined) throw new Error(source.error);
  const r = planCommand(
    into,
    {
      kind: 'pasteNodes',
      text: source.text,
      position: { x: 900, y: 40 },
      ...(level ? { level } : {}),
    },
    { newId },
  );
  const doc = docOf(r.text);
  const model = modelOf(doc);
  const ids = r.pasted ?? [];
  const nodes = ids.map((id) => model.nodes.get(id)?.node as FlowNode);
  const name = new Map(nodes.map((n) => [n.id, n.key]));
  const edges = [...model.edges.values()]
    .map((e) => e.edge)
    .filter((e) => name.has(e.from.node) && name.has(e.to.node))
    .map((e) => `${name.get(e.from.node)}.${e.from.port} > ${name.get(e.to.node)}`);
  expect(schema(doc)).toEqual([]);
  // Nothing but variables nobody sets may be wrong with what was pasted.
  const own = new Set(ids);
  const bad = validateFlow(doc).findings.filter(
    (f) => f.severity === 'error' && f.node && own.has(f.node),
  );
  expect(bad.map((f) => f.message)).toEqual([]);
  return { doc, nodes, edges, notes: source.notes, text: r.text };
}
const refused = async (text: string) => (await pasteSource(text, { newId })).error;

const NTP = `- name: Set the NTP servers
  cisco.ios.ios_ntp_global:
    config:
      servers:
        - server: 192.0.2.10
  register: ntp_result
  when: ansible_network_os == 'cisco.ios.ios'
`;
const TWO = `${NTP}- name: Show the result
  debug:
    var: ntp_result
`;

describe('tasks', () => {
  it('one task is one bound node with its parameters, register and condition', async () => {
    const { nodes, notes } = await paste(NTP);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      type: 'task',
      title: 'Set the NTP servers',
      status: 'implemented',
      impl: {
        kind: 'module',
        ref: 'cisco.ios.ios_ntp_global',
        params: { config: { servers: [{ server: '192.0.2.10' }] } },
        register: 'ntp_result',
        keywords: { when: "ansible_network_os == 'cisco.ios.ios'" },
      },
    });
    expect(nodes[0]?.origin).toBeUndefined();
    expect(notes).toEqual([]);
  });

  it('a list is wired in order, and a registered result reaches the step that reads it', async () => {
    const { nodes, edges } = await paste(TWO);
    expect(nodes.map((n) => n.impl?.ref)).toEqual([
      'cisco.ios.ios_ntp_global',
      'ansible.builtin.debug',
    ]);
    expect(edges).toEqual(['set-the-ntp-servers.ok_hosts > show-the-result']);
    expect(nodes[1]?.inputs?.ntp_result?.from).toBe('set-the-ntp-servers.ntp_result');
  });

  it('the same tasks again get keys of their own, wired among themselves', async () => {
    const first = await paste(TWO);
    const again = await paste(TWO, { into: first.text });
    expect(again.nodes.map((n) => n.key)).toEqual(['set-the-ntp-servers-2', 'show-the-result-2']);
    expect(again.nodes[1]?.inputs?.ntp_result?.from).toBe('set-the-ntp-servers-2.ntp_result');
  });

  it('text cut out of a file reads the same however it was selected', async () => {
    const deep = TWO.replaceAll(/^(?=.)/gm, '      ');
    const one = NTP.replaceAll(/^(?=.)/gm, '    ');
    const cuts: [string, number][] = [
      [deep, 2],
      [deep.trimStart(), 2],
      [deep.trimStart().slice(2), 2],
      [deep.replaceAll('\n', '\r\n'), 2],
      [one.trimStart(), 1],
      [one.trimStart().slice(2), 1],
      [NTP.replace('- ', '  '), 1],
      [`  tasks:\n${NTP.replaceAll(/^(?=.)/gm, '    ')}`, 1],
      [`# NTP\n---\n${NTP}`, 1],
    ];
    for (const [text, count] of cuts) {
      const { nodes } = await paste(text);
      expect(
        nodes.map((n) => n.title),
        text,
      ).toEqual(['Set the NTP servers', 'Show the result'].slice(0, count));
      expect(nodes[0]?.impl?.register, text).toBe('ntp_result');
    }
  });

  it('a block with rescue and always keeps its failure path', async () => {
    const { nodes, edges } = await paste(`- name: Change
  block:
    - command: /bin/true
  rescue:
    - name: Roll back
      command: /bin/false
  always:
    - name: Unlock
      command: /bin/true
`);
    expect(nodes[0]).toMatchObject({ key: 'change', type: 'subflow' });
    expect(edges).toContain('change.failed_hosts > roll-back');
    expect(edges).toContain('roll-back.ok_hosts > unlock');
    expect(nodes.at(-1)).toMatchObject({ type: 'end', outcome: 'failed' });
  });

  it('a paste into an empty subflow makes its first step the entry', async () => {
    const id = newId();
    const into = EDGE.replace(
      /^nodes:\n/m,
      `nodes:\n- {id: ${id}, key: empty, type: subflow, title: Empty}\n`,
    );
    const { doc, nodes } = await paste(TWO, { into, level: id });
    const sub = modelOf(doc).nodes.get(id)?.node.subflow;
    expect(sub?.nodes).toHaveLength(2);
    expect(sub?.boundary?.in).toBe(nodes[0]?.id);
  });
});

describe('what the text cannot say', () => {
  it('relative paths stay as written, even when the repository has such a file', async () => {
    const { nodes, notes } = await paste(
      `- template: {src: site.yml, dest: /tmp/x}
- include_tasks: more.yml
- debug: {msg: "{{ playbook_dir }}/x"}
`,
      { io: fsSource(NETOPS) },
    );
    expect(nodes.map((n) => n.impl?.params)).toEqual([
      { src: 'site.yml', dest: '/tmp/x' },
      { file: 'more.yml' },
      { msg: '{{ playbook_dir }}/x' },
    ]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^Kept as written: site\.yml \(.*more\.yml \(.*playbook_dir \(/);
  });

  it('a variable that is a flow input is wired to it; others are named', async () => {
    const [input] = Object.keys(docOf(EDGE).flow.inputs ?? {});
    const { nodes, notes } = await paste(
      `- debug: {msg: "{{ ${input} }} {{ site_ntp }} {{ rack }}"}\n`,
      {
        setBy: (n) => (n === 'rack' ? 'group_vars/all.yml' : undefined),
      },
    );
    expect(nodes[0]?.inputs).toMatchObject({ [input as string]: { from: `flow.${input}` } });
    expect(notes.join(' ')).toContain('rack (group_vars/all.yml)');
    expect(notes.join(' ')).toContain('not set in the pasted tasks: site_ntp.');
  });

  it('a vaulted value is a flow input to give, never text in the flow', async () => {
    const clip = `- name: Log in
  uri:
    url: https://example.com
    password: !vault |
      $ANSIBLE_VAULT;1.1;AES256
      6162636465
`;
    const { doc, nodes, text } = await paste(clip);
    expect(nodes[0]?.impl?.params?.password).toBe('{{ password }}');
    expect(nodes[0]?.inputs?.password?.from).toBe('flow.password');
    expect(doc.flow.inputs?.password).toMatchObject({ type: 'string', required: true });
    expect(text).not.toMatch(/ANSIBLE_VAULT|6162636465/);
    // The input of that name is reused by a second paste.
    const again = await paste(clip, { into: text });
    expect(again.doc.flow.inputs).toEqual(doc.flow.inputs);
  });

  it('a handler that was not copied is said, and nothing is registered for it', async () => {
    const { nodes, notes } = await paste('- command: /bin/true\n  notify: Restart ntpd\n');
    expect(nodes[0]?.impl?.register).toBeUndefined();
    expect(notes[0]).toContain('notifies Restart ntpd, which was not copied');
  });

  it('a role is looked up in the repository; one that is not there is named', async () => {
    const clip = '- include_role: {name: netops_backup}\n';
    expect((await paste(clip, { io: fsSource(NETOPS) })).notes.join(' ')).not.toMatch(/not found/);
    expect((await paste(clip)).notes.join(' ')).toContain('netops_backup was not found');
  });

  it('an included file runs with the become of its play and block (AFD-527)', async () => {
    const inPlay = await paste(
      '- hosts: all\n  become: true\n  become_user: ops\n  gather_facts: false\n  tasks:\n    - include_tasks: a.yml\n    - import_tasks: b.yml\n      become: false\n',
    );
    const steps = inPlay.nodes[0]?.subflow?.nodes ?? [];
    expect(steps.map((n) => n.settings?.become)).toEqual([true, undefined]);
    const inBlock = await paste('- become: true\n  block:\n    - include_tasks: a.yml\n');
    expect(inBlock.text).toMatch(/ref: ansible\.builtin\.include_tasks[\s\S]*become: true/);
    const applied = await paste(
      '- include_tasks:\n    file: a.yml\n    apply: {become: true, vars: {b: 2}, when: x}\n  vars: {a: 1}\n',
    );
    expect(applied.nodes[0]?.settings?.become).toBe(true);
    expect(applied.nodes[0]?.impl?.keywords).toEqual({ vars: { a: 1, b: 2 } });
    expect(applied.notes.join(' ')).toContain("apply's when has no place in a flow");
  });

  it('a path from the repository root needs no look (AFD-528)', async () => {
    const { notes } = await paste(
      '- include_tasks: "{{ afd_repo_root }}/a.yml"\n- include_tasks: b.yml\n',
    );
    expect(notes.join(' ')).toContain('Kept as written: b.yml (run-b).');
  });

  it('a key written twice is named (AFD-562)', async () => {
    const { notes } = await paste('- name: Say\n  shell: echo one\n  shell: echo two\n');
    expect(notes).toEqual([
      'the pasted text: shell is written more than once in the same place. Only the last one counts, as in Ansible; what the others say is left out.',
    ]);
  });

  it('a password in plain text is named, never its value (AFD-528)', async () => {
    const { notes } = await paste(
      '- name: Ask\n  uri: {url: "https://example.com", password: not-a-real-one}\n- user: {name: ops, password: "{{ pw }}", update_password: always}\n',
    );
    const said = notes.filter((n) => n.startsWith('Copied as plain text'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('plain text: password (ask).');
    expect(said[0]).not.toContain('not-a-real-one');
  });

  it('text that starts inside a task is refused, not made a step (AFD-528)', async () => {
    expect(await refused('    dest: /tmp/x\n  when: a\n- name: Whole\n  ping:\n')).toMatch(
      /starts inside a task/,
    );
  });
});

describe('plays', () => {
  const PLAY = `- name: NTP
  hosts: edge_switches
  gather_facts: false
  vars:
    ntp_server: 192.0.2.10
    ntp_line: "ntp server {{ ntp_server }}"
    ntp_token: not-a-real-one
  tasks:
    - name: NTP
      cisco.ios.ios_config:
        lines: "{{ ntp_line }}"
      notify: Save
    - name: Check in
      uri: {url: "https://example.com/{{ ntp_token }}"}
  handlers:
    - name: Save
      cisco.ios.ios_config: {save_when: always}
`;

  it('a decision gets the play vars its condition reads, and those they read (AFD-562)', async () => {
    const { nodes } = await paste(`- hosts: edge_switches
  gather_facts: false
  vars: {train: "17.9", target_version: "{{ train }}.4"}
  tasks:
    - name: Version
      command: show version
      register: ver
    - meta: end_host
      when: ver.stdout == target_version
    - include_tasks: b.yml
`);
    const play = nodes[0] as FlowNode;
    const gate = play.subflow?.nodes?.find((n) => n.type === 'decision') as FlowNode;
    expect(gate.inputs).toMatchObject({
      ver: { from: 'version.ver' },
      target_version: { from: `${play.key}.target_version` },
      train: { from: `${play.key}.train` },
    });
  });

  it('a play is one subflow, its vars the inputs of the subflow, its handlers linked', async () => {
    const { doc, nodes, notes, text } = await paste(PLAY);
    expect(nodes).toHaveLength(1);
    const play = nodes[0] as FlowNode;
    const inner = play.subflow?.nodes ?? [];
    expect(play).toMatchObject({ type: 'subflow', title: 'NTP' });
    expect(inner.map((n) => n.title)).toEqual(['NTP', 'Check in', 'Save']);
    // The step has the play's name too: the subflow's key steps aside, so its input is reached.
    expect(play.key).not.toBe('ntp');
    expect(inner[0]?.inputs?.ntp_line?.from).toBe(`${play.key}.ntp_line`);
    expect(inner[0]?.inputs?.ntp_server?.from).toBe(`${play.key}.ntp_server`);
    expect(play.inputs?.ntp_server).toMatchObject({ default: '192.0.2.10' });
    expect(inner[0]?.notify).toEqual(['save']);
    // A secret-looking var is asked of the flow by name; nothing else joins its inputs.
    expect(play.inputs?.ntp_token).toMatchObject({ from: 'flow.ntp_token' });
    expect(text).not.toContain('not-a-real-one');
    const before = Object.keys(docOf(EDGE).flow.inputs ?? {});
    expect(Object.keys(doc.flow.inputs ?? {}).sort()).toEqual([...before, 'ntp_token'].sort());
    expect(play.settings?.inventory_target).toBeUndefined();
    expect(notes.join(' ')).toContain(
      'was for edge_switches; here it runs on the hosts that arrive',
    );
  });

  it('several plays are a subflow each, wired in order; what one registers reaches the next', async () => {
    const { nodes, edges } = await paste(`- name: Read
  hosts: all
  gather_facts: false
  tasks:
    - command: uptime
      register: up
- name: Tell
  hosts: all
  gather_facts: false
  tasks:
    - debug: {var: up}
`);
    expect(edges).toEqual(['read.ok_hosts > tell']);
    expect(nodes[1]?.subflow?.nodes?.[0]?.inputs?.up?.from).toBe('read.up');
  });
});

describe('everything else', () => {
  it('flow nodes pass through untouched', async () => {
    const doc = docOf(EDGE);
    const text = copyNodes(doc, [doc.nodes[1]?.id as string]);
    expect(await pasteSource(text, { newId })).toEqual({ text, notes: [] });
  });

  it('YAML that is no task is refused in words that name both', async () => {
    for (const text of [
      'hello',
      'a: [',
      '',
      '- 1\n- 2\n',
      'name: web\nimage: nginx\n',
      '- name: web\n  value: 3\n',
      '- name: LOG_LEVEL\n  value: debug\n',
      '- type: task\n  nothing: here\n',
      'services:\n  web:\n    image: nginx\n',
      'handlers:\n  - command: /bin/true\n',
      '$ANSIBLE_VAULT;1.1;AES256\n6162\n',
      '- command: /bin/true\n- name: web\n  image: nginx\n  port: 80\n',
    ])
      expect(await refused(text), text).toMatch(/neither flow nodes nor Ansible tasks/);
  });

  it('a short module name nobody knows is taken with a sign of a task, as a draft', async () => {
    const { nodes, notes } = await paste('- name: Set it\n  ios_config: {lines: [ntp]}\n');
    expect(nodes[0]?.impl?.ref).toBe('ios_config');
    expect(notes[0]).toContain('not fully qualified');
    const known = await paste('- ios_config: {lines: [ntp]}\n', {
      resolveModule: (n) => (n === 'ios_config' ? 'cisco.ios.ios_config' : undefined),
    });
    expect(known.nodes[0]?.impl?.ref).toBe('cisco.ios.ios_config');
  });
});
