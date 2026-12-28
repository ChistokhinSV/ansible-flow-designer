// AFD-495: a role edited as a flow is saved into its files without touching the tasks nobody edited:
// their bytes stay, and so does what Ansible reads in them (`mode: 0644` came back as 644).
import { describe, expect, it } from 'vitest';
import { createIdFactory } from '../../../src/core/flow/ids';
import { flowText } from '../../../src/core/flow/text';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { walkNodes } from '../../../src/core/flow/walk';
import { flowToRole, type RoleFile, roleAsFlow } from '../../../src/core/role/roleFlow';
import { parseYaml } from '../../../src/core/yaml';

const MAIN = `---
# Baseline for the edge switches.

- name: Write the banner
  copy: {src: banner.txt, dest: /etc/banner, mode: 0644}   # root reads it
  tags: [ ntp , "base" ]
  when: ansible_facts['distribution'] == "Debian"  and
        not skip_banner

# --- Files ------------------------------------------------

# The key must stay private.
- name: 'Install the key'
  ansible.builtin.copy:
      src:   key.pem
      dest: "/etc/ssl/key.pem"
      mode: 0600
      backup: yes
      # no owner here

      force: no
  notify:
  - restart web


- name: Long text
  ansible.builtin.debug:
    msg: >-
      folded
      text

      more
    verbosity: 0o1
- shell: |
    echo one
      echo two
  args:
    chdir: /tmp
    creates: /tmp/x
  register: out
- name: Group
  block:
  - name: In the block
    ansible.builtin.file: path=/tmp/a mode=0755
    environment: {A: on, B: 12:30:00}

  # The second one.
  - name: Second
    ansible.builtin.command: uptime
    changed_when: no
  rescue:
      - name: Say so
        ansible.builtin.debug: { msg: "failed" }
  always:
  - ansible.builtin.ping:
- name: Last
  ansible.builtin.command: 'true'
  vars:
    secret: !vault |
      $ANSIBLE_VAULT;1.1;AES256
      3133
# the end
`;
const HANDLERS = `- name: restart web
  service: name=web state=restarted
`;
const DEFAULTS = `# Ports
port: 0x50
umask: 022   # octal
start_at: 12:30:00
debug: off
name: "on"
`;
const FILES: RoleFile[] = [
  { path: 'tasks/main.yml', text: MAIN },
  { path: 'handlers/main.yml', text: HANDLERS },
  { path: 'defaults/main.yml', text: DEFAULTS },
];

const byKey = (doc: FlowDocument, key: string) => {
  const n = [...walkNodes(doc.nodes)].find((x) => x.key === key);
  if (!n) throw new Error(`no step ${key}: ${[...walkNodes(doc.nodes)].map((x) => x.key)}`);
  return n;
};

/** Opens the role, edits it as the canvas does (through the flow's text) and saves it. */
function save(edit: (doc: FlowDocument) => void, files = FILES) {
  const read = roleAsFlow('edge', files, createIdFactory());
  if ('error' in read) throw new Error(read.error);
  const doc = parseYaml(flowText(read.doc)).doc.toJS() as FlowDocument;
  edit(doc);
  const saved = flowToRole(doc, read.map, files);
  const text = (path: string) =>
    saved.files.find((f) => f.path === path)?.text ?? files.find((f) => f.path === path)?.text;
  return { saved, main: text('tasks/main.yml') ?? '', defaults: text('defaults/main.yml'), text };
}

/** Takes steps out of a level and wires the others one after another, in this order. */
function order(doc: FlowDocument, keys: string[], subflow?: string): void {
  const body = subflow ? byKey(doc, subflow).subflow : undefined;
  const nodes = body ? (body.nodes ?? []) : doc.nodes;
  const id = (k: string) => (nodes.find((n) => n.key === k) as FlowNode).id;
  const always = (k: string) => nodes.find((n) => n.key === `always-${k}`)?.id;
  const ends = nodes.filter((n) => n.type !== 'task' && n.type !== 'subflow');
  const kept = nodes.filter(
    (n) => ends.includes(n) || keys.includes(n.key) || /^(always|rescue)-/.test(n.key),
  );
  const path = keys.flatMap((k) => [id(k), always(k)].filter((x) => x !== undefined));
  if (!body) path.unshift(id('start'));
  if (!body) path.push(id('done'));
  const edges = path.slice(1).map((to, i) => ({
    id: `e${i}`,
    from: { node: path[i] as string, port: 'ok_hosts' },
    to: { node: to, port: 'in' },
  }));
  if (body) {
    body.nodes = kept;
    body.edges = edges;
    body.boundary = path[0] ? { in: path[0] } : {};
  } else {
    doc.nodes = kept;
    doc.edges = edges;
  }
}

const TOP = [
  'write-the-banner',
  'install-the-key',
  'long-text',
  'shell',
  'group',
  'last',
  'restart-web',
];
const fresh = (key: string, impl: FlowNode['impl'], more: Partial<FlowNode> = {}): FlowNode => ({
  id: `NEW${key}`,
  key,
  type: 'task',
  title: key,
  impl,
  ...more,
});

describe('a role read as a flow (AFD-495)', () => {
  it('holds what Ansible reads, in the tasks and in the defaults', () => {
    const read = roleAsFlow('edge', FILES, createIdFactory());
    if ('error' in read) throw new Error(read.error);
    expect(byKey(read.doc, 'install-the-key').impl?.params).toMatchObject({
      mode: '0600',
      backup: true,
      force: false,
    });
    expect(read.doc.flow.inputs).toMatchObject({
      port: { type: 'integer', default: 80 },
      umask: { type: 'integer', default: 18 },
      start_at: { type: 'integer', default: 45000 },
      debug: { type: 'boolean', default: false },
      name: { type: 'string', default: 'on' },
    });
  });
});

describe('a role saved from its flow (AFD-495)', () => {
  it('a renamed step changes its name and no other byte of the role', () => {
    const { saved, main } = save((doc) => {
      byKey(doc, 'long-text').title = 'A long text';
    });
    expect(saved.refused).toEqual([]);
    expect(saved.files.map((f) => f.path)).toEqual(['tasks/main.yml']);
    expect(main).toBe(MAIN.replace('name: Long text', 'name: A long text'));
  });

  it('one parameter, keyword or list entry changes where it stands', () => {
    const { saved, main } = save((doc) => {
      const key = byKey(doc, 'install-the-key');
      if (key.impl?.params) key.impl.params.src = 'new.pem';
      const banner = byKey(doc, 'write-the-banner');
      if (banner.impl?.params) banner.impl.params.owner = 'yes';
      const shell = byKey(doc, 'shell');
      if (shell.impl?.params) shell.impl.params.chdir = '/srv';
      const second = byKey(doc, 'second');
      if (second.impl) second.impl.params = { cmd: 'uptime -p' };
      const inBlock = byKey(doc, 'in-the-block');
      if (inBlock.impl?.keywords) inBlock.impl.keywords.environment = { A: true, B: '0600' };
    });
    expect(saved.refused).toEqual([]);
    expect(main).toBe(
      MAIN.replace('src:   key.pem', 'src:   new.pem')
        .replace('mode: 0644}', "mode: 0644, owner: 'yes'}")
        .replace('chdir: /tmp', 'chdir: /srv')
        .replace('command: uptime', 'command: uptime -p')
        .replace('B: 12:30:00', "B: '0600'"),
    );
  });

  it('a moved step takes its lines with it; the others stay as they are', () => {
    const { saved, main } = save((doc) => {
      order(doc, ['install-the-key', 'write-the-banner', 'shell', 'long-text', ...TOP.slice(4)]);
    });
    expect(saved.refused).toEqual([]);
    const lines = (s: string) => s.split('\n').filter(Boolean).sort();
    expect(lines(main)).toEqual(lines(MAIN));
    expect(main.startsWith('---\n# Baseline for the edge switches.\n\n# --- Files')).toBe(true);
    expect(main).toContain("# The key must stay private.\n- name: 'Install the key'\n");
    expect(main).toContain('      backup: yes\n      # no owner here\n\n      force: no\n');
    expect(main).toContain('  register: out\n- name: Long text\n');
    expect(main.endsWith(MAIN.slice(MAIN.indexOf('- name: Group')))).toBe(true);
  });

  it('a step added, one deleted, and steps moved out of and into a block', () => {
    const { saved, main } = save((doc) => {
      const group = byKey(doc, 'group').subflow;
      const second = byKey(doc, 'second');
      const text = byKey(doc, 'long-text');
      group?.nodes?.push(text);
      doc.nodes.push(
        second,
        fresh('Say hello', {
          kind: 'module',
          ref: 'ansible.builtin.copy',
          params: { content: 'a\nb\n', mode: '0600', flag: 'no' },
        }),
      );
      order(doc, ['in-the-block', 'long-text'], 'group');
      order(doc, [
        'write-the-banner',
        'Say hello',
        'shell',
        'group',
        'second',
        'last',
        'restart-web',
      ]);
    });
    expect(saved.refused).toEqual([]);
    expect(main).toBe(`---
# Baseline for the edge switches.

- name: Write the banner
  copy: {src: banner.txt, dest: /etc/banner, mode: 0644}   # root reads it
  tags: [ ntp , "base" ]
  when: ansible_facts['distribution'] == "Debian"  and
        not skip_banner

- name: Say hello
  ansible.builtin.copy:
    content: |
      a
      b
    mode: '0600'
    flag: 'no'

# --- Files ------------------------------------------------

- shell: |
    echo one
      echo two
  args:
    chdir: /tmp
    creates: /tmp/x
  register: out
- name: Group
  block:
  - name: In the block
    ansible.builtin.file: path=/tmp/a mode=0755
    environment: {A: on, B: 12:30:00}

  - name: Long text
    ansible.builtin.debug:
      msg: >-
        folded
        text

        more
      verbosity: 0o1
  rescue:
      - name: Say so
        ansible.builtin.debug: { msg: "failed" }
  always:
  - ansible.builtin.ping:
# The second one.
- name: Second
  ansible.builtin.command: uptime
  changed_when: no
- name: Last
  ansible.builtin.command: 'true'
  vars:
    secret: !vault |
      $ANSIBLE_VAULT;1.1;AES256
      3133
# the end
`);
  });

  it('every task of a list deleted leaves an empty list, which takes tasks again', () => {
    const first = save((doc) => {
      order(doc, TOP.slice(0, 6));
    });
    expect(first.text('handlers/main.yml')).toBe('[]\n');
    const { saved, text } = save(
      (doc) => {
        doc.nodes.push(
          fresh('Reload', { kind: 'module', ref: 'ansible.builtin.ping' }, { notified: {} }),
        );
        order(doc, [...TOP.slice(0, 6), 'Reload']);
      },
      FILES.map((f) => (f.path.startsWith('handlers') ? { ...f, text: '[]\n' } : f)),
    );
    expect(saved.refused).toEqual([]);
    expect(text('handlers/main.yml')).toBe('- name: Reload\n  ansible.builtin.ping: null\n');
    // A role without a handlers file gets one.
    const none = save(
      (doc) => {
        doc.nodes.push(
          fresh('Reload', { kind: 'module', ref: 'ansible.builtin.ping' }, { notified: {} }),
        );
        order(doc, [...TOP.slice(0, 6), 'Reload']);
      },
      FILES.filter((f) => !f.path.startsWith('handlers')),
    );
    expect(none.text('handlers/main.yml')).toBe('- name: Reload\n  ansible.builtin.ping: null\n');
  });

  it('defaults change one by one', () => {
    const { saved, defaults } = save((doc) => {
      const inputs = doc.flow.inputs ?? {};
      delete inputs.debug;
      inputs.port = { type: 'integer', default: 8080 };
      inputs.retry = { type: 'string', default: 'off' };
    });
    expect(saved.files.map((f) => f.path)).toEqual(['defaults/main.yml']);
    expect(defaults).toBe(
      `${DEFAULTS.replace('0x50', '8080').replace('debug: off\n', '')}retry: 'off'\n`,
    );
  });

  it('keeps Windows line ends and a file without a last line end', () => {
    for (const make of [(t: string) => t.replaceAll('\n', '\r\n'), (t: string) => t.trimEnd()]) {
      const files = FILES.map((f) => ({ ...f, text: make(f.text) }));
      const renamed = save((doc) => {
        byKey(doc, 'last').title = 'The last';
      }, files);
      expect(renamed.main).toBe(make(MAIN.replace('name: Last', 'name: The last')));
      const moved = save(
        (doc) => order(doc, [...TOP.slice(1, 6), TOP[0] as string, 'restart-web']),
        files,
      );
      expect(moved.saved.refused).toEqual([]);
      expect((moved.main.match(/\r\n/g) ?? []).length).toBe(
        make('\n').includes('\r') ? (moved.main.match(/\n/g) ?? []).length : 0,
      );
    }
  });

  it('refuses, and writes nothing, where the YAML cannot take the change', () => {
    const anchored = `- name: One
  ansible.builtin.file: &base {path: /tmp/a, mode: 0600}
- name: Two
  ansible.builtin.file: *base
- name: Three
  ansible.builtin.debug: {msg: !unsafe "{{ x }}"}
`;
    const files = [{ path: 'tasks/main.yml', text: anchored }];
    const tryIt = (edit: (doc: FlowDocument) => void) => save(edit, files).saved;
    // Not touched: the anchors stay as they are.
    const named = tryIt((d) => {
      byKey(d, 'one').title = 'First';
    });
    expect(named.files[0]?.text).toBe(anchored.replace('One', 'First'));
    const params = (key: string, value: Record<string, unknown>) => (d: FlowDocument) => {
      const impl = byKey(d, key).impl;
      if (impl) impl.params = value;
    };
    for (const edit of [
      params('two', { path: '/' }),
      params('three', { msg: 'a' }),
      (d: FlowDocument) => order(d, ['two', 'one', 'three']),
    ]) {
      const saved = tryIt(edit);
      expect(saved.files).toEqual([]);
      expect(saved.refused).toHaveLength(1);
      expect(saved.refused[0]).toMatch(/Change it in the YAML$/);
    }
  });
});

describe('a command line in a saved role', () => {
  const command = (cmd: string) =>
    save((doc) => {
      const step = [...walkNodes(doc.nodes)].find((n) => n.impl?.params?.creates === '/tmp/x');
      if (step?.impl) step.impl.params = { ...step.impl.params, cmd };
    }).main;

  it('stays the text of the task, lines and assignments included', () => {
    expect(command('# first\nA=1 run  --x=2\n')).toContain(
      '- shell: |\n    # first\n    A=1 run  --x=2\n  args:\n',
    );
  });

  it('becomes a parameter when Ansible could not read it as text', () => {
    expect(command("echo it's")).toMatch(/- shell:\n {4}cmd: "?echo it's/);
    expect(command('pwd chdir=/var')).toMatch(/- shell:\n {4}cmd: "?pwd chdir=\/var/);
  });
});
