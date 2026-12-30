// A run that waits at an approval goes on as a run of its own: a value read by its bare name is gone.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { flowValidate } from '../../../src/core/ai/handlers';
import { optionA } from '../../../src/core/engine/optionA';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { withRepoFindings } from '../../../src/core/flow/origin';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { memoryFs } from '../../../src/core/inventory/memoryFs';
import { buildVarIndex, indexInputs } from '../../../src/core/inventory/varIndex';
import { problemFix } from '../../../src/core/view/nodeProblems';
import { FsFlowIO } from '../../../src/mcp/fsIO';

const id = (n: number) => `01JCA${String(n).padStart(21, '0')}`;
const LOST = /^(value|facts|groups)-lost-at-approval$/;
const task = (key: string, ref: string, more: Partial<FlowNode> = {}, params = {}): FlowNode =>
  ({
    key,
    type: 'task',
    title: key,
    status: 'implemented',
    ...more,
    impl: { kind: 'module', ref: `ansible.builtin.${ref}`, params, ...more.impl },
  }) as FlowNode;
const show = (key: string, text: string, more: Partial<FlowNode> = {}) =>
  task(key, 'debug', more, { msg: text });
const register = (name: string) => ({ register: name }) as FlowNode['impl'];
const read = (more: Partial<FlowNode> = {}) =>
  task('read', 'command', { ...more, impl: register('cfg') }, { cmd: 'show run' });
const gate = { key: 'gate', type: 'approval', title: 'Go?' } as FlowNode;

/** Steps in a line from start to done; the approval goes on by approved. */
function flow(...steps: FlowNode[]): FlowDocument {
  const nodes = [
    { key: 'start', type: 'start', title: 'Start' },
    ...steps,
    { key: 'done', type: 'end', title: 'Done', outcome: 'success' },
  ].map((n, i) => ({ ...n, id: id(i + 1) }) as FlowNode);
  const edges = nodes.slice(1).map((n, i) => {
    const from = nodes[i] as FlowNode;
    const port =
      from.type === 'approval' ? 'approved' : from.type === 'decision' ? 'true' : 'ok_hosts';
    return { id: id(100 + i), from: { node: from.id, port }, to: { node: n.id, port: 'in' } };
  });
  return {
    schema_version: 2,
    flow: {
      id: id(99),
      key: 'f',
      name: 'f',
      version: 1,
      policy: { fail_ports: 'stop' },
      inputs: { devices: { type: 'host_list', targets: true, required: true } },
    },
    nodes,
    edges,
  } as FlowDocument;
}
const said = (doc: FlowDocument) =>
  validateFlow(doc)
    .findings.filter((f) => LOST.test(f.code))
    .map((f) => [
      f.code.split('-')[0],
      doc.nodes.find((n) => n.id === f.node)?.key,
      f.subject,
      f.severity,
    ]);

describe('a value read by its bare name after an approval', () => {
  it('a result and a set_fact value are named, in a parameter, a when and a condition', () => {
    const fact = task('note', 'set_fact', {}, { target: 'a' });
    const ask = {
      key: 'ask',
      type: 'decision',
      title: 'Ask',
      condition: "target == 'a'",
    } as FlowNode;
    const when = show('late', 'x', { impl: { keywords: { when: 'cfg.rc == 0' } } as never });
    const doc = flow(read(), fact, gate, show('use', '{{ cfg.stdout }}'), when, ask);
    expect(said(doc).sort()).toEqual([
      ['value', 'ask', 'target', 'warning'],
      ['value', 'late', 'cfg', 'warning'],
      ['value', 'use', 'cfg', 'warning'],
    ]);
    const f = validateFlow(doc).findings.find((x) => x.subject === 'target');
    expect(f?.message).toContain('"note" makes before "Go?"');
  });

  it('the name is really not there: the part behind the approval gets no such value', () => {
    const doc = flow(read(), gate, show('use', '{{ cfg.stdout }}'));
    const out = optionA.generate(doc, { source: 'f.flow.yaml' });
    const parts = out.files.filter((f) => /gate-approved/.test(f.name));
    expect(parts).toHaveLength(1);
    expect(parts[0]?.text).not.toContain('afd_carried');
  });

  it('a read with a fallback goes on with the fallback, and that is said', () => {
    const doc = flow(read(), gate, show('use', "{{ cfg.stdout | default('none') }}"));
    const f = validateFlow(doc).findings.find((x) => LOST.test(x.code));
    expect(f).toMatchObject({ severity: 'warning', subject: 'cfg' });
    expect(f?.message).toContain('a fallback, where there is one, is used');
  });

  it('Add as input is the cure for a set_fact value, and then nothing is said', () => {
    const doc = flow(
      task('note', 'set_fact', {}, { target: 'a' }),
      gate,
      show('use', '{{ target }}'),
    );
    const f = validateFlow(doc).findings.find((x) => LOST.test(x.code));
    expect(f && problemFix(buildModel(doc), f)?.command).toMatchObject({ kind: 'useFact' });
    const cured = structuredClone(doc);
    Object.assign(cured.nodes[1] as FlowNode, { outputs: { target: { type: 'string' } } });
    Object.assign(cured.nodes[3] as FlowNode, {
      inputs: { target: { type: 'string', from: 'note.target' } },
    });
    expect(said(cured)).toEqual([]);
  });

  it('nothing is said where the value is there', () => {
    const use = show('use', '{{ cfg.stdout }}');
    // No approval between them, a second reading after it, and a role that may set it.
    expect(said(flow(gate, read(), use))).toEqual([]);
    expect(said(flow(read(), use, gate))).toEqual([]);
    expect(said(flow(read(), gate, { ...read(), key: 'again' }, use))).toEqual([]);
    const role = { ...read(), key: 'role', impl: { kind: 'role', ref: 'web' } } as FlowNode;
    expect(said(flow(read(), gate, role, use))).toEqual([]);
    // Another step reads it by an input: the value is carried, for the bare name too.
    const given = show('given', '{{ c }}', { inputs: { c: { type: 'dict', from: 'read.cfg' } } });
    const kept = read({ outputs: { cfg: { type: 'dict', from: 'impl.register' } } });
    expect(said(flow(kept, gate, given, use))).toEqual([]);
  });

  it('gathered facts are gone too, until they are gathered again', () => {
    const facts = task('facts', 'setup');
    const use = show('use', "{{ ansible_facts['os_family'] }} {{ ansible_host }}");
    expect(said(flow(facts, gate, use))).toEqual([['facts', 'use', 'ansible_facts', 'warning']]);
    expect(said(flow(facts, gate, { ...facts, key: 'more' }, use))).toEqual([]);
    expect(said(flow(facts, gate, show('host', '{{ ansible_host }}')))).toEqual([]);
  });

  it('groups made on the way are gone too, however they are named (AFD-560)', () => {
    const by = task('split', 'group_by', {}, { key: "os_{{ ansible_facts['os_family'] }}" });
    const add = task('add', 'add_host', {}, { name: 'fw-09', groups: 'fresh, more' });
    const when = (text: string) =>
      show('use', 'x', { impl: { keywords: { when: text } } as never });
    const on = (target: string) => show('use', 'x', { settings: { inventory_target: target } });
    const lost = (name: string) => [['groups', 'use', name, 'warning']];
    const alpine = when("inventory_hostname in groups['os_alpine'] | default([])");
    expect(said(flow(by, gate, alpine))).toEqual(lost('os_alpine'));
    expect(said(flow(by, gate, when("'os_alpine' in group_names")))).toEqual(lost('os_alpine'));
    expect(said(flow(by, gate, on('all:&os_alpine')))).toEqual(lost('os_alpine'));
    expect(said(flow(add, gate, on('more')))).toEqual(lost('more'));
    expect(said(flow(add, gate, show('use', '{{ groups.fresh | length }}')))).toEqual(
      lost('fresh'),
    );
    expect(said(flow(add, gate, show('use', "{{ hostvars['fw-09'].x }}")))).toEqual(lost('fw-09'));
    // The inventory's own groups, no approval between, and the group made again after it.
    expect(said(flow(by, gate, when("'edge' in group_names")))).toEqual([]);
    expect(said(flow(by, gate, on('edge')))).toEqual([]);
    expect(said(flow(by, alpine, gate))).toEqual([]);
    expect(said(flow(by, gate, { ...by, key: 'again' }, on('os_alpine')))).toEqual([]);
    // A name only a run knows whole may be the inventory's; behind the approval it may be this one.
    const any = task('any', 'group_by', {}, { key: '{{ role }}' });
    expect(said(flow(any, gate, on('web')))).toEqual([]);
    expect(said(flow(by, gate, any, on('os_alpine')))).toEqual([]);
  });

  it('groups a template chooses, a host pattern and a delegate are named (AFD-560)', () => {
    const use = (more: object, params = {}) =>
      task('use', 'debug', { impl: { keywords: more } as never }, params);
    const lost = (name: string) => [['groups', 'use', name, 'warning']];
    const chosen = (key: string) => task('split', 'group_by', {}, { key });
    const either = chosen("{{ 'needs_upgrade' if ver < '17' else 'current' }}");
    const when = use({ when: "'needs_upgrade' in group_names" });
    expect(said(flow(either, gate, when))).toEqual(lost('needs_upgrade'));
    const tern = chosen("{{ (ver < '17') | ternary('needs_upgrade', 'current') }}");
    expect(said(flow(tern, gate, when))).toEqual(lost('needs_upgrade'));
    const add = task('add', 'add_host', {}, { name: 'fw-09', groups: 'up' });
    const names = use({}, { msg: "{{ query('inventory_hostnames', 'all:&up') }}" });
    expect(said(flow(add, gate, names))).toEqual(lost('up'));
    expect(said(flow(add, gate, use({ delegate_to: 'fw-09' })))).toEqual(lost('fw-09'));
    // A text that is compared is no group, and the step made again after the approval is there.
    const compared = use({ when: "'up' == state and groups['site'] | length > 0" });
    expect(said(flow(add, gate, compared))).toEqual([]);
    expect(said(flow(either, gate, { ...either, key: 'again' }, when))).toEqual([]);
  });

  it('inside a subflow on either side', () => {
    const doc = flow(read(), gate, show('use', '{{ cfg.stdout }}'));
    const wrap = (at: number, n: number) => {
      const inner = doc.nodes[at] as FlowNode;
      doc.nodes[at] = {
        id: inner.id,
        key: `sub-${inner.key}`,
        type: 'subflow',
        title: 'Sub',
        subflow: {
          nodes: [{ ...inner, id: id(n) }],
          edges: [],
          boundary: { in: id(n), outputs: { ok_hosts: [{ node: id(n), port: 'ok_hosts' }] } },
        },
      } as FlowNode;
    };
    wrap(1, 50);
    wrap(3, 51);
    const found = validateFlow(parse(JSON.stringify(doc)) as FlowDocument).findings;
    expect(found.filter((f) => LOST.test(f.code)).map((f) => f.node)).toEqual([id(51)]);
  });
});

describe('the same reads in the files a step runs (AFD-560)', () => {
  const READS =
    "{{ groups['plat_ios'] | default([]) }} {{ ansible_facts['distribution'] }} {{ seen }}\n";
  const ALL = [
    ['facts', 'ansible_facts'],
    ['groups', 'plat_ios'],
    ['value', 'seen'],
  ];
  const before = [
    task('gather', 'setup'),
    task('sort', 'group_by', {}, { key: 'plat_ios' }),
    task('note', 'set_fact', {}, { seen: 'yes' }),
    gate,
  ];
  const role = (ref = 'peers', params?: Record<string, unknown>) =>
    ({
      ...task('use', 'x'),
      impl: { kind: 'role', ref, ...(params ? { params } : {}) },
    }) as FlowNode;
  const playbook = { ...task('use', 'x'), impl: { kind: 'playbook', ref: 'p.yml' } } as FlowNode;
  const template = task('use', 'template', {}, { src: 'files/x.j2', dest: '/tmp/x' });
  const lost = async (files: Record<string, string>, ...steps: FlowNode[]) => {
    const doc = flow(...before, ...steps);
    const index = await buildVarIndex(memoryFs(files), {
      inventory: '',
      ...indexInputs(doc.nodes),
    });
    const { model, findings } = validateFlow(doc);
    return withRepoFindings(findings, model, index)
      .filter((f) => LOST.test(f.code) && doc.nodes.find((n) => n.id === f.node)?.key === 'use')
      .map((f) => [f.code.split('-')[0], f.subject])
      .sort();
  };
  const debug = (text: string) => `- ansible.builtin.debug: { msg: "${text.trim()}" }\n`;
  const play = (more: string) => `- hosts: all\n${more}  tasks:\n    ${debug(READS)}`;

  it('a template, a lookup, a role, a playbook and a task file are read', async () => {
    const x = { 'files/x.j2': READS };
    const lookup = "{{ lookup('template', 'files/x.j2') }}";
    const tasks = task('use', 'include_tasks', {}, { file: 'tasks/t.yml' });
    expect(await lost(x, template)).toEqual(ALL);
    expect(await lost(x, task('use', 'copy', {}, { content: lookup, dest: '/x' }))).toEqual(ALL);
    expect(await lost({ 'roles/peers/tasks/main.yml': debug(READS) }, role())).toEqual(ALL);
    expect(await lost({ 'p.yml': play('  gather_facts: false\n') }, playbook)).toEqual(ALL);
    expect(await lost({ 'tasks/t.yml': debug(READS) }, tasks)).toEqual(ALL);
    // A role's template, by way of a file it includes and a default it uses.
    const deep = {
      'roles/peers/tasks/main.yml': '- include_tasks: more.yml\n',
      'roles/peers/tasks/more.yml': '- template: { src: x.j2, dest: /tmp/x }\n',
      'roles/peers/templates/x.j2': '{{ text }}',
      'roles/peers/defaults/main.yml': `text: "${READS.trim()}"\nunused: "{{ groups['plat_ios'] }}"\n`,
    };
    expect(await lost(deep, role())).toEqual(ALL);
    // The hosts of a play are a group too.
    const hosts = '- hosts: plat_ios\n  tasks: []\n';
    expect(await lost({ 'p.yml': hosts }, playbook)).toEqual([['groups', 'plat_ios']]);
  });

  it('what the files make themselves, or the step gives them, is not lost', async () => {
    const own = [
      '- ansible.builtin.setup:',
      '- group_by: { key: plat_ios }',
      '- command: show run',
      '  register: seen',
      debug(READS),
    ].join('\n');
    expect(await lost({ 'roles/peers/tasks/main.yml': own }, role())).toEqual([]);
    const seen = { 'files/x.j2': '{{ seen }}' };
    expect(
      await lost(seen, { ...template, inputs: { seen: { type: 'string', default: 'a' } } }),
    ).toEqual([]);
    const all = { ...seen, 'group_vars/all.yml': 'seen: no\n' };
    expect(await lost(all, template)).toEqual([]);
    const bound =
      '{% for seen in hosts %}{{ seen }}{% endfor %} {# {{ seen }} #} plat_ios in groups';
    expect(await lost({ 'files/x.j2': bound }, template)).toEqual([]);
    // A play gathers facts unless it says no.
    const facts = await lost({ 'p.yml': play('') }, playbook);
    expect(facts).toEqual([ALL[1], ALL[2]]);
  });

  it('what cannot be read makes no claim', async () => {
    const main = 'roles/peers/tasks/main.yml';
    expect(await lost({}, template)).toEqual([]);
    expect(await lost({}, role('example.net.peers'))).toEqual([]);
    expect(await lost({ [main]: debug(READS) }, role('peers', { tasks_from: 'x' }))).toEqual([]);
    const more = (line: string) => lost({ [main]: `${line}\n${debug(READS)}` }, role());
    expect(await more('- include_role: { name: "{{ which }}" }')).toEqual([]);
    expect(await more('- include_role: { name: example.net.base }')).toEqual([]);
    expect(await more('- include_vars: "{{ os }}.yml"')).toEqual([ALL[0], ALL[1]]);
    // One of its own files chosen in the run: what any of them sets counts.
    const chosen = {
      [main]: `- include_tasks: "{{ os }}.yml"\n${debug(READS)}`,
      'roles/peers/tasks/ios.yml': '- set_fact: { seen: 1 }\n',
    };
    expect(await lost(chosen, role())).toEqual([ALL[0], ALL[1]]);
  });

  it('a role in between that was read and sets none of it hides nothing', async () => {
    const other = { ...role('quiet'), key: 'other', title: 'other' } as FlowNode;
    const files = { 'files/x.j2': READS, 'roles/quiet/tasks/main.yml': debug('hello') };
    expect(await lost(files, other, template)).toEqual(ALL);
    const sets = { ...files, 'roles/quiet/tasks/main.yml': '- set_fact: { seen: 1 }\n' };
    expect(await lost(sets, other, template)).toEqual([ALL[0], ALL[1]]);
    expect(await lost({ 'files/x.j2': READS }, other, template)).toEqual([]);
  });

  it('a template of a network module, and one that a template takes in, are read (AFD-560)', async () => {
    const x = { 'files/x.j2': READS };
    for (const ref of ['cisco.ios.ios_config', 'cisco.nxos.nxos_config', 'arista.eos.eos_config']) {
      const push = (src: string) => ({
        ...task('use', 'x'),
        impl: { kind: 'module' as const, ref, params: { src } },
      });
      expect(await lost(x, push('files/x.j2'))).toEqual(ALL);
      expect(await lost(x, push('flash:files/x.j2'))).toEqual([]);
      const inRole = {
        'roles/peers/tasks/main.yml': `- ${ref}: { src: x.j2 }\n`,
        'roles/peers/templates/x.j2': READS,
      };
      expect(await lost(inRole, role())).toEqual(ALL);
    }
    const taken = (text: string) => lost({ ...x, 'files/top.j2': text }, top);
    const top = task('use', 'template', {}, { src: 'files/top.j2', dest: '/tmp/x' });
    for (const text of [
      "{% include 'x.j2' %}",
      '{%- include ["none.j2", "x.j2"] ignore missing -%}',
      "{% extends 'x.j2' %}",
      "{% import 'x.j2' as x with context %}",
    ])
      expect(await taken(text), text).toEqual(ALL);
    // These do not see the variables, or are not run.
    for (const text of [
      "{% import 'x.j2' as x %}",
      "{% include 'x.j2' without context %}",
      "{# {% include 'x.j2' %} #}",
      "{% raw %}{% include 'x.j2' %}{% endraw %}",
    ])
      expect(await taken(text), text).toEqual([]);
  });

  it('what is between raw tags is text (AFD-560)', async () => {
    const raw = `{% raw %}${READS}{%- endraw -%}\n`;
    expect(await lost({ 'files/x.j2': raw }, template)).toEqual([]);
    expect(await lost({ 'files/x.j2': `${raw}{{ seen }}` }, template)).toEqual([ALL[2]]);
  });

  it('a variable of the inventory is read where it is used (AFD-560)', async () => {
    const vars = (text: string) => ({ 'group_vars/all.yml': text });
    const line = vars(`line: "${READS.trim()}"\n`);
    const use = show('use', '{{ line }}');
    expect(await lost(line, use)).toEqual(ALL);
    expect(await lost({ ...line, 'files/x.j2': '{{ line }}' }, template)).toEqual(ALL);
    // In a list, by way of another variable, and past what a tooltip shows of a value.
    const far = `${'x'.repeat(60)}{{ ansible_facts.distribution }}${'x'.repeat(60)}`;
    expect(await lost(vars(`line: [{a: "{{ b }}"}]\nb: "${far}"\n`), use)).toEqual([ALL[0]]);
    // Not when the step gives its own, does not use it, or runs files nobody could read.
    const own = { ...use, inputs: { line: { type: 'string', default: 'a' } } } as FlowNode;
    expect(await lost(line, own)).toEqual([]);
    expect(await lost(line, show('use', 'line'))).toEqual([]);
    expect(await lost(line, role('example.net.peers', { a: '{{ line }}' }))).toEqual([]);
    const gathers = { ...line, 'roles/peers/tasks/main.yml': '- setup:\n' };
    expect(await lost(gathers, role('peers', { a: '{{ line }}' }))).toEqual([ALL[1], ALL[2]]);
  });

  it('accepted with a reason it is not said, and the reason is not called stale', async () => {
    const doc = flow(...before, template);
    const node = doc.nodes.find((n) => n.key === 'use')?.id as string;
    doc.decisions = [
      { kind: 'accepted', finding: 'check:groups-lost-at-approval', node, reason: 'known' },
    ] as FlowDocument['decisions'];
    const index = await buildVarIndex(memoryFs({ 'files/x.j2': READS }), {
      inventory: '',
      ...indexInputs(doc.nodes),
    });
    const { model, findings } = validateFlow(doc);
    const codes = withRepoFindings(findings, model, index).map((f) => f.code);
    expect(codes).toContain('facts-lost-at-approval');
    expect(codes).not.toContain('groups-lost-at-approval');
    expect(codes).not.toContain('stale-decision');
  });
});

it('flow_validate reads the files too (AFD-560)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'afd-lost-'));
  try {
    const doc = flow(
      task('sort', 'group_by', {}, { key: 'plat_ios' }),
      gate,
      task('use', 'template', {}, { src: 'x.j2', dest: '/tmp/x' }),
    );
    writeFileSync(join(root, 'x.j2'), "{{ groups['plat_ios'] }}\n");
    writeFileSync(join(root, 'f.flow.yaml'), JSON.stringify(doc));
    const said = await flowValidate(
      new FsFlowIO([root], createSchemaValidator(), createIdFactory()),
      {
        path: 'f.flow.yaml',
        code: 'groups-lost-at-approval',
      },
    );
    expect(said.text).toContain('runs x.j2, which reads "plat_ios"');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
