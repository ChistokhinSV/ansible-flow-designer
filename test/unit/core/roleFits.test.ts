// AFD-544: Edit Role as Flow saved changes a role cannot hold: Save succeeded and the role ran as
// before (or as root, without its become_user). Every changed field is written or refused by name.
import { describe, expect, it } from 'vitest';
import { createIdFactory } from '../../../src/core/flow/ids';
import { flowText } from '../../../src/core/flow/text';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { walkNodes } from '../../../src/core/flow/walk';
import { flowToRole, type RoleFile, roleAsFlow } from '../../../src/core/role/roleFlow';
import { parseYaml } from '../../../src/core/yaml';

const MAIN = `- name: Push the banner
  cisco.ios.ios_banner:
    banner: login
    text: "{{ banner_text }}"
  register: pushed
- name: Copy the key
  ansible.builtin.copy:
    src: key.pem
    dest: /etc/ssl/key.pem
  become: true
  become_user: web
  timeout: 90
- name: Old style
  action: ansible.builtin.command uptime
  changed_when: false
- name: Interfaces
  when: uplinks is defined
  tags: [uplinks]
  vars:
    speed: 1000
  block:
    - name: Describe the uplinks
      ansible.builtin.debug:
        msg: uplinks
  rescue:
    - name: Report the uplinks
      ansible.builtin.debug:
        msg: failed
- name: Plain block
  block:
    - name: In the block
      ansible.builtin.debug:
        msg: here
- name: Users
  ansible.builtin.include_tasks:
    file: users.yml
    apply:
      become: true
  when: add_users
- name: Secret user
  ansible.builtin.command: id
  become_user: !vault |
    $ANSIBLE_VAULT;1.1;AES256
    3133
`;
const FILES: RoleFile[] = [
  { path: 'tasks/main.yml', text: MAIN },
  { path: 'tasks/users.yml', text: '- name: Add a user\n  ansible.builtin.user: name=netops\n' },
  { path: 'handlers/main.yml', text: '- name: Save config\n  cisco.ios.ios_config:\n' },
  {
    path: 'defaults/main.yml',
    text: 'banner_text: Authorized use only\nport: 80\nempty:\nratio: 0.5\nkey: !vault |\n  $ANSIBLE_VAULT;1.1;AES256\n  3133\n',
  },
];

const step = (doc: FlowDocument, title: string): FlowNode => {
  const n = [...walkNodes(doc.nodes)].find((x) => x.title === title);
  if (!n) throw new Error(`no step ${title}`);
  return n;
};
const settings = (doc: FlowDocument, title: string, more: object) => {
  const n = step(doc, title);
  n.settings = { ...n.settings, ...more };
};

/** Opens the role, edits it as the canvas does (through the flow's text) and saves it. */
function save(edit: (doc: FlowDocument) => void, files = FILES) {
  const read = roleAsFlow('edge', files, createIdFactory());
  if ('error' in read) throw new Error(read.error);
  const doc = parseYaml(flowText(read.doc)).doc.toJS() as FlowDocument;
  edit(doc);
  const saved = flowToRole(doc, read.map, files);
  const text = (path: string) => saved.files.find((f) => f.path === path)?.text;
  return { doc, saved, main: text('tasks/main.yml'), defaults: text('defaults/main.yml') };
}

/** Puts a new step before the first one. */
function addFirst(doc: FlowDocument, node: Partial<FlowNode>): void {
  const start = doc.nodes.find((n) => n.type === 'start') as FlowNode;
  const wire = doc.edges.find((e) => e.from.node === start.id);
  if (!wire) throw new Error('no wire from the start');
  doc.nodes.push({ id: 'NEW', key: 'new', type: 'task', title: 'New', ...node } as FlowNode);
  doc.edges.push({ id: 'E', from: { node: 'NEW', port: 'ok_hosts' }, to: { ...wire.to } });
  wire.to = { node: 'NEW', port: 'in' };
}

const PING = { kind: 'module', ref: 'ansible.builtin.ping' } as const;
const set = (title: string, more: object) => (d: FlowDocument) => {
  Object.assign(step(d, title), more);
};
const input = (name: string, field: object | undefined) => (d: FlowDocument) => {
  d.flow.inputs = { ...d.flow.inputs, [name]: field } as FlowDocument['flow']['inputs'];
};

describe('a change a role has no place for is refused by name (AFD-544)', () => {
  it.each<[string, (doc: FlowDocument) => void, RegExp]>([
    ['switched off', set('Push the banner', { disabled: true }), /"Push the banner".*disabled/],
    ['undo', set('Push the banner', { undo: PING }), /"Push the banner".*undo/],
    ['intent', set('Push the banner', { intent: 'Why' }), /"Push the banner".*intent/],
    ['a port', set('Push the banner', { ports: ['unreachable'] }), /"Push the banner".*ports/],
    ['a later field', set('Push the banner', { pace: 3 }), /"Push the banner".*pace/],
    ['the key alone', set('Push the banner', { key: 'other' }), /"Push the banner".*key/],
    ['serial', (d) => settings(d, 'Push the banner', { serial: 1 }), /"Push the banner".*serial/],
    [
      'a later setting',
      (d) => settings(d, 'Push the banner', { pace: 3 }),
      /"Push the banner".*settings\.pace/,
    ],
    [
      'a collection version',
      (d) => {
        const { impl } = step(d, 'Push the banner');
        if (impl) impl.collection_version = '9.0.0';
      },
      /"Push the banner".*collection_version/,
    ],
    [
      'an input of another name',
      set('Push the banner', { inputs: { words: { type: 'string', from: 'flow.banner_text' } } }),
      /"Push the banner".*words/,
    ],
    [
      'a new step',
      (d) => addFirst(d, { impl: PING, disabled: true, settings: { serial: 2 } }),
      /"New".*disabled/,
    ],
    ['a rescue renamed', set('Rescue: Interfaces', { title: 'Help' }), /"Help".*title/],
    ['retries of a block', (d) => settings(d, 'Plain block', { retries: 3 }), /retries/],
    ['tags of an include', (d) => settings(d, 'Users', { tags: ['users'] }), /"Users".*tags/],
    ['a word on an end', set('Done', { result: 'ready' }), /"Done".*result/],
    ['the goal', (d) => Object.assign(d.flow, { goal: 'A baseline' }), /goal/],
    ['an output of the flow', (d) => Object.assign(d.flow, { outputs: { a: {} } }), /outputs/],
    [
      'an accepted finding',
      (d) => {
        d.decisions = [{ kind: 'accepted', finding: 'check:x' }];
      },
      /decisions/,
    ],
    [
      'a note inside a block',
      (d) => {
        const { subflow } = step(d, 'Plain block');
        if (subflow) subflow.annotations = [{ id: 'A', key: 'a', x: 0, y: 0, text: 'Hi' }];
      },
      /[Nn]otes/,
    ],
    [
      'failed hosts that go on after a block',
      (d) => {
        const b = step(d, 'Plain block').subflow?.boundary;
        if (b) b.outputs = { ok_hosts: Object.values(b.outputs ?? {}).flat() };
      },
      /"In the block"/,
    ],
    [
      'hosts that did well, failed',
      (d) => {
        const wire = d.edges.find((e) => e.to.node === step(d, 'Done').id);
        if (wire) wire.to = { node: step(d, 'Failed').id, port: 'in' };
      },
      /ok_hosts.*"Failed"/,
    ],
    ['a cleared default', input('port', { type: 'integer' }), /port.*default/],
    ['a type its value is not', input('port', { type: 'string', default: 80 }), /port.*type/],
    [
      'words on an input',
      input('port', { type: 'integer', default: 81, description: 'Port' }),
      /port.*description/,
    ],
    ['a secret no longer required', input('key', { type: 'string' }), /key.*required/],
    ['a required input', input('site', { type: 'string', required: true }), /site.*required/],
  ])('%s', (_, edit, words) => {
    const { saved } = save(edit);
    expect(saved.refused.join('\n')).toMatch(words);
    expect(saved.files).toEqual([]);
  });

  it('several fields of a step are said once', () => {
    const { saved } = save((d) => {
      Object.assign(step(d, 'Push the banner'), { disabled: true, undo: PING });
      settings(d, 'Push the banner', { serial: 1 });
    });
    expect(saved.refused).toHaveLength(1);
  });

  it('defaults kept in a folder take no new one', () => {
    const files = [
      ...FILES.filter((f) => !f.path.startsWith('defaults')),
      { path: 'defaults/main/web.yml', text: 'port: 80\n' },
    ];
    const { saved } = save(input('site', { type: 'string', default: 'a' }), files);
    expect(saved.refused.join()).toMatch(/defaults\/main\//);
  });
});

describe('a change a role has a place for is written (AFD-544)', () => {
  it('become_user, read as the setting it is', () => {
    const { doc, saved, main } = save((d) => {
      settings(d, 'Push the banner', { become: true, become_user: 'netops' });
      settings(d, 'Copy the key', { become_user: 'www' });
      addFirst(d, { impl: PING, settings: { become: true, become_user: 'dana' } });
    });
    expect(step(doc, 'Copy the key').impl?.keywords).toBeUndefined();
    expect(saved.refused).toEqual([]);
    expect(main).toContain('  register: pushed\n  become: true\n  become_user: netops\n');
    expect(main).toContain('  become: true\n  become_user: www\n  timeout: 90\n');
    expect(main).toContain('  ansible.builtin.ping: null\n  become: true\n  become_user: dana\n');
  });

  it('a duration as the whole seconds Ansible takes', () => {
    const { main } = save((d) => settings(d, 'Copy the key', { timeout: '15m' }));
    expect(main).toBe(MAIN.replace('timeout: 90', 'timeout: 900'));
  });

  it('the result and the keywords of a task written with action:', () => {
    const { saved, main } = save((d) => {
      const { impl } = step(d, 'Old style');
      if (impl) Object.assign(impl, { register: 'up', keywords: { changed_when: true } });
    });
    expect(saved.refused).toEqual([]);
    expect(main).toContain('uptime\n  changed_when: true\n  register: up\n');
  });

  it('tags of a block that has none, again and again', () => {
    const first = save((d) => settings(d, 'Plain block', { tags: ['plain'] }));
    expect(first.saved.refused).toEqual([]);
    expect(first.main).toMatch(/- name: Plain block\n(?: {2}.*\n)* {2}tags: \[ ?plain ?\]\n/);
    if (!first.saved.map) throw new Error('no map after the save');
    settings(first.doc, 'Plain block', { tags: ['other'] });
    const files = FILES.map((f) => first.saved.files.find((s) => s.path === f.path) ?? f);
    const second = flowToRole(first.doc, first.saved.map, files);
    expect(second.refused).toEqual([]);
    expect(second.files[0]?.text).toBe(first.main?.replace(/(\[ ?)plain/, '$1other'));
  });
});

describe('what the flow does not show stays (AFD-544)', () => {
  it('is said when the role opens', () => {
    const read = roleAsFlow('edge', FILES, createIdFactory());
    if ('error' in read) throw new Error(read.error);
    const note = read.notes.find((n) => n.includes('"Interfaces"'));
    expect(note).toContain('"Interfaces" has when, tags, vars');
    expect(note).toContain('"Users" has apply, when');
    expect(note).not.toContain('Plain block');
  });

  it.each([
    ['tags of a block', 'Interfaces', { tags: ['mine'] }, 'tags'],
    ['a vaulted become_user', 'Secret user', { become_user: 'web' }, 'become_user'],
  ])('%s are not written over', (_, title, more, key) => {
    const { saved } = save((d) => settings(d, title, more));
    expect(saved.files).toEqual([]);
    expect(saved.refused.join()).toMatch(new RegExp(`"${title}".*${key}`));
  });
});

describe('what did not change, or is only the canvas, is no reason to refuse (AFD-544)', () => {
  it('a role opened and saved writes nothing', () => {
    const { saved } = save(() => {});
    expect(saved).toMatchObject({ files: [], refused: [] });
  });

  it('places, statuses and the version, and fields that say nothing', () => {
    const { saved, main } = save((d) => {
      d.layout = { [step(d, 'Done').id]: { x: 1, y: 2 } };
      d.flow.version = 7;
      const n = step(d, 'Push the banner');
      Object.assign(n, { title: 'Push it', key: 'push-it', status: 'draft', disabled: false });
      Object.assign(n, { inputs: {}, undo: null });
    });
    expect(saved.refused).toEqual([]);
    expect(main).toBe(MAIN.replace('Push the banner', 'Push it'));
  });

  it('inputs the @ list adds for what a role reads by its own name', () => {
    const { saved, main } = save((d) => {
      const push = step(d, 'Push the banner');
      push.inputs = { banner_text: { type: 'string', from: 'flow.banner_text' } };
      push.outputs = { pushed: { type: 'any', from: 'impl.register' } };
      const copy = step(d, 'Copy the key');
      copy.inputs = { pushed: { type: 'any', from: `${push.key}.pushed` } };
      if (copy.impl?.params) copy.impl.params.dest = '{{ pushed.path }}';
    });
    expect(saved.refused).toEqual([]);
    expect(main).toContain("dest: '{{ pushed.path }}'");
  });
});
