// AFD-447: a role opened as a flow and saved back as the role's files. Save patches the YAML where it
// changed: comments, key order and keys the flow does not know stay, and an unchanged role writes
// nothing. What a role cannot hold is refused, saying why.
import { describe, expect, it } from 'vitest';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { walkNodes } from '../../../src/core/flow/walk';
import {
  flowToRole,
  type RoleFile,
  type RoleFlow,
  roleAsFlow,
} from '../../../src/core/role/roleFlow';

const TASKS = `---
# Baseline for the edge switches.
- name: Set the NTP servers
  cisco.ios.ios_ntp_global:
    config:
      servers: "{{ ntp_servers }}"
  tags: [ntp]  # kept as written
  notify: Save config

- name: Push the banner
  cisco.ios.ios_banner:
    banner: login
    text: "{{ banner_text }}"
  when: banner_text | length > 0

- name: Interfaces
  block:
    - name: Describe the uplinks
      cisco.ios.ios_interfaces:
        config: "{{ uplinks }}"
  rescue:
    - name: Report the uplinks
      ansible.builtin.debug:
        msg: uplinks failed
  always:
    - name: Log the run
      ansible.builtin.debug:
        msg: done

- name: Users
  ansible.builtin.include_tasks: users.yml
  vars:
    keep: true
`;

const USERS = `- name: Add the local admin
  cisco.ios.ios_user:
    name: netops
    privilege: 15
`;

const HANDLERS = `- name: Save config
  cisco.ios.ios_config:
    save_when: modified
`;

const DEFAULTS = `# What the role needs.
ntp_servers:
  - 192.0.2.10
banner_text: Authorized use only
enable_secret: !vault |
  $ANSIBLE_VAULT;1.1;AES256
  3133
`;

const FILES: RoleFile[] = [
  { path: 'tasks/main.yml', text: TASKS },
  { path: 'tasks/users.yml', text: USERS },
  { path: 'handlers/main.yml', text: HANDLERS },
  { path: 'defaults/main.yml', text: DEFAULTS },
];

function open(files = FILES): RoleFlow {
  const read = roleAsFlow('edge_baseline', files, createIdFactory());
  if ('error' in read) throw new Error(read.error);
  return read;
}

const byKey = (doc: FlowDocument, key: string) =>
  [...walkNodes(doc.nodes)].find((n) => n.key === key) as FlowNode;

/** The top level's steps in order: start's wire, then each ok_hosts wire. */
function topOrder(doc: FlowDocument): string[] {
  const start = doc.nodes.find((n) => n.type === 'start');
  const next = (id: string) =>
    doc.edges.find((e) => e.from.node === id && e.from.port === 'ok_hosts')?.to.node;
  const out: string[] = [];
  let at = start && next(start.id);
  while (at) {
    const n = doc.nodes.find((x) => x.id === at);
    if (!n || n.type === 'end') break;
    out.push(n.key);
    at = next(at);
  }
  return out;
}

/** Puts the top level's steps in this order (keys), wires to Done and Failed as read. */
function reorder(doc: FlowDocument, keys: string[]): void {
  const start = doc.nodes.find((n) => n.type === 'start') as FlowNode;
  const done = doc.nodes.find((n) => n.key === 'done') as FlowNode;
  const ids = keys.map((k) => byKey(doc, k).id);
  const ok = new Set(['ok_hosts']);
  const chainIds = new Set([start.id, ...ids]);
  // Always nodes ride with their block: keep their wires.
  doc.edges = doc.edges.filter((e) => !(ok.has(e.from.port) && chainIds.has(e.from.node)));
  const always = new Map<string, string>();
  for (const n of doc.nodes)
    if (n.title.startsWith('Always: ')) {
      const block = doc.nodes.find((b) => b.title === n.title.slice(8));
      if (block) always.set(block.id, n.id);
    }
  doc.edges = doc.edges.filter(
    (e) => !(e.from.port === 'ok_hosts' && [...always.values()].includes(e.from.node)),
  );
  const link = (from: string, to: string) =>
    doc.edges.push({
      id: `${from}-${to}`,
      from: { node: from, port: 'ok_hosts' },
      to: { node: to, port: 'in' },
    });
  let prev = start.id;
  for (const id of [...ids, done.id]) {
    const a = always.get(prev);
    if (a) {
      link(prev, a);
      link(a, id);
    } else link(prev, id);
    prev = id;
  }
}

describe('a role read as a flow (AFD-447)', () => {
  it('has a step per task, blocks and includes as subflows, handlers last, defaults as inputs', () => {
    const { doc } = open();
    expect(topOrder(doc)).toEqual([
      'set-the-ntp-servers',
      'push-the-banner',
      'interfaces',
      // The block's always steps run after it, on every path.
      'always-interfaces',
      'users',
      'save-config',
    ]);
    const ntp = byKey(doc, 'set-the-ntp-servers');
    expect(ntp.impl).toMatchObject({ kind: 'module', ref: 'cisco.ios.ios_ntp_global' });
    expect(ntp.settings).toEqual({ tags: ['ntp'] });
    // A notify by name reaches the handler by its key.
    expect(ntp.notify).toEqual(['save-config']);
    expect(byKey(doc, 'save-config').notified).toEqual({});
    expect(byKey(doc, 'interfaces').type).toBe('subflow');
    expect(byKey(doc, 'rescue-interfaces').type).toBe('subflow');
    expect(byKey(doc, 'add-the-local-admin').impl?.params).toEqual({
      name: 'netops',
      privilege: 15,
    });
    expect(doc.flow.inputs).toEqual({
      ntp_servers: { type: 'list', default: ['192.0.2.10'] },
      banner_text: { type: 'string', default: 'Authorized use only' },
      // A vaulted default is a secret: required, no value shown.
      enable_secret: { type: 'string', required: true },
    });
  });

  it('saved unchanged, writes nothing', () => {
    const { doc, map } = open();
    expect(flowToRole(doc, map, FILES)).toMatchObject({ files: [], refused: [] });
  });
});

describe('a role flow saved back (AFD-447)', () => {
  it('files with a byte order mark open, and are saved as the others are (AFD-499)', () => {
    // A list on the first line is what did not read.
    const files = FILES.map((f) => ({ ...f, text: f.text.replace(/^(?:---\n)?(?:#.*\n)?/, '') }));
    const edit = (given: RoleFile[]) => {
      const { doc, map } = open(given);
      byKey(doc, 'push-the-banner').title = 'Push the login banner';
      doc.flow.inputs = {
        ...doc.flow.inputs,
        banner_text: { type: 'string', default: 'Lab use only' },
      };
      reorder(doc, [
        'push-the-banner',
        'set-the-ntp-servers',
        'interfaces',
        'users',
        'save-config',
      ]);
      const saved = flowToRole(doc, map, given);
      expect(saved.refused).toEqual([]);
      return Object.fromEntries(saved.files.map((f) => [f.path, f.text]));
    };
    const marked = edit(files.map((f) => ({ ...f, text: `\ufeff${f.text}` })));
    const plain = edit(files);
    expect(Object.keys(plain)).toEqual(['tasks/main.yml', 'defaults/main.yml']);
    expect(marked).toEqual(
      Object.fromEntries(Object.entries(plain).map(([p, t]) => [p, `\ufeff${t}`])),
    );
  });

  it('patches what changed and keeps comments, key order and the rest', () => {
    const { doc, map } = open();
    byKey(doc, 'push-the-banner').title = 'Push the login banner';
    const ntp = byKey(doc, 'set-the-ntp-servers');
    ntp.settings = { tags: ['ntp', 'baseline'] };
    const admin = byKey(doc, 'add-the-local-admin').impl;
    if (admin) admin.params = { name: 'netops', privilege: 10 };
    doc.flow.inputs = {
      ...doc.flow.inputs,
      banner_text: { type: 'string', default: 'Lab use only' },
    };
    reorder(doc, ['push-the-banner', 'set-the-ntp-servers', 'interfaces', 'users', 'save-config']);
    const saved = flowToRole(doc, map, FILES);
    expect(saved.refused).toEqual([]);
    const text = (path: string) => saved.files.find((f) => f.path === path)?.text;
    expect(text('tasks/main.yml')).toBe(`---
# Baseline for the edge switches.
- name: Push the login banner
  cisco.ios.ios_banner:
    banner: login
    text: "{{ banner_text }}"
  when: banner_text | length > 0

- name: Set the NTP servers
  cisco.ios.ios_ntp_global:
    config:
      servers: "{{ ntp_servers }}"
  tags: [ntp, baseline]  # kept as written
  notify: Save config

- name: Interfaces
  block:
    - name: Describe the uplinks
      cisco.ios.ios_interfaces:
        config: "{{ uplinks }}"
  rescue:
    - name: Report the uplinks
      ansible.builtin.debug:
        msg: uplinks failed
  always:
    - name: Log the run
      ansible.builtin.debug:
        msg: done

- name: Users
  ansible.builtin.include_tasks: users.yml
  vars:
    keep: true
`);
    expect(text('tasks/users.yml')).toContain('privilege: 10');
    expect(text('defaults/main.yml')).toBe(DEFAULTS.replace('Authorized use only', 'Lab use only'));
    // Files nothing changed in are not written.
    expect(text('handlers/main.yml')).toBeUndefined();
  });

  it('a new step is written as a task; a deleted one goes; a renamed handler is notified by its name', () => {
    const { doc, map } = open();
    const banner = byKey(doc, 'push-the-banner');
    doc.nodes = doc.nodes.filter((n) => n.id !== banner.id);
    doc.edges = doc.edges.filter((e) => e.from.node !== banner.id && e.to.node !== banner.id);
    const added: FlowNode = {
      id: 'NEWSTEP',
      key: 'check-version',
      type: 'task',
      title: 'Check the version',
      impl: { kind: 'module', ref: 'cisco.ios.ios_facts', params: { gather_subset: ['min'] } },
    };
    doc.nodes.push(added);
    byKey(doc, 'save-config').title = 'Save the config';
    reorder(doc, ['check-version', 'set-the-ntp-servers', 'interfaces', 'users', 'save-config']);
    const saved = flowToRole(doc, map, FILES);
    expect(saved.refused).toEqual([]);
    const tasks = saved.files.find((f) => f.path === 'tasks/main.yml')?.text ?? '';
    expect(tasks).toContain(`- name: Check the version
  cisco.ios.ios_facts:
    gather_subset:
      - min
`);
    expect(tasks).not.toContain('Push the banner');
    expect(tasks).toContain('notify: Save the config');
    expect(saved.files.find((f) => f.path === 'handlers/main.yml')?.text).toBe(
      HANDLERS.replace('Save config', 'Save the config'),
    );

    // The map after the save finds the steps where they are now: a second save works on it.
    const next = FILES.map((f) => saved.files.find((s) => s.path === f.path) ?? f);
    reorder(doc, ['set-the-ntp-servers', 'check-version', 'interfaces', 'users', 'save-config']);
    if (!saved.map) throw new Error('no map after the save');
    const again = flowToRole(doc, saved.map, next);
    expect(again.refused).toEqual([]);
    const second = again.files.find((f) => f.path === 'tasks/main.yml')?.text ?? '';
    expect(second.indexOf('Set the NTP servers')).toBeLessThan(second.indexOf('Check the version'));
  });

  it('refuses what a role cannot hold, and writes nothing', () => {
    const { doc, map } = open();
    doc.nodes.push({ id: 'DEC', key: 'which', type: 'decision', title: 'Which model' });
    const banner = byKey(doc, 'push-the-banner');
    const ntp = byKey(doc, 'set-the-ntp-servers');
    doc.edges = doc.edges.filter(
      (e) => !(e.from.node === ntp.id && e.from.port === 'failed_hosts'),
    );
    doc.edges.push({
      id: 'FW',
      from: { node: ntp.id, port: 'failed_hosts' },
      to: { node: banner.id, port: 'in' },
    });
    const saved = flowToRole(doc, map, FILES);
    expect(saved.files).toEqual([]);
    expect(saved.refused).toEqual([
      '"Which model" is a decision: a role has tasks only',
      'The failed_hosts wire of "Set the NTP servers" leads to "Push the banner": in a role, a failing host stops (use a block with a rescue in the YAML for more)',
    ]);
  });
});
