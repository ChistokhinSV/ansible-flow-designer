// A run that waits at an approval goes on as a run of its own: a value read by its bare name is gone.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import { buildModel } from '../../../src/core/flow/model';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { problemFix } from '../../../src/core/view/nodeProblems';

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

  it('groups made on the way are gone too, however they are named (R3T1-3)', () => {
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

  it('groups a template chooses, a host pattern and a delegate are named (R4T1-4)', () => {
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
