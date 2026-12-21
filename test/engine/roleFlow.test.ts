// AFD-447: a role edited as a flow and saved back is still a role Ansible runs: the same role, read,
// changed on the canvas (a rename, a parameter, a step moved, a step added, a default) and saved,
// runs in each image with the change and with its handler, block, rescue, always and include as
// before. Opt-in (Docker): `just test-engine`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createIdFactory } from '../../src/core/flow/ids';
import type { FlowDocument, FlowNode } from '../../src/core/flow/types';
import { flowToRole, type RoleFile, roleAsFlow } from '../../src/core/role/roleFlow';

const IMAGES = (
  process.env.AFD_ENGINE_IMAGES ?? 'ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21'
).split(',');

const ROLE: RoleFile[] = [
  {
    path: 'tasks/main.yml',
    text: `---
# Engine test role (AFD-447).
- name: Say hello
  ansible.builtin.debug:
    msg: "hello {{ site }}"
  tags: [greet] # kept

- name: Change something
  ansible.builtin.command: /bin/true
  changed_when: true
  notify: Report change

- name: Guarded
  block:
    - name: Fail on purpose
      ansible.builtin.fail:
        msg: planned
  rescue:
    - name: Rescued
      ansible.builtin.debug:
        msg: rescued
  always:
    - name: Always ran
      ansible.builtin.debug:
        msg: always

- name: Extra
  ansible.builtin.include_tasks: extra.yml
`,
  },
  {
    path: 'tasks/extra.yml',
    text: `- name: Extra step
  ansible.builtin.debug:
    msg: "extra {{ site }}"
`,
  },
  {
    path: 'handlers/main.yml',
    text: `- name: Report change
  ansible.builtin.debug:
    msg: changed
`,
  },
  { path: 'defaults/main.yml', text: 'site: lab\n' },
];

const PLAY = `- hosts: localhost
  gather_facts: false
  roles:
    - baseline
`;

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** The debug messages of a run, in order. */
function messages(dir: string, image: string): string[] {
  const out = execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${dir}:/work`,
      '-w',
      '/work',
      '-e',
      'ANSIBLE_LOCALHOST_WARNING=False',
      '-e',
      'ANSIBLE_INVENTORY_UNPARSED_WARNING=False',
      image,
      'ansible-playbook',
      '-i',
      'localhost,',
      '-c',
      'local',
      'play.yml',
    ],
    { encoding: 'utf8' },
  );
  return [...out.matchAll(/"msg": "([^"]*)"/g)].map((m) => m[1] ?? '');
}

function write(dir: string, files: readonly RoleFile[]): void {
  for (const f of files) {
    const path = join(dir, 'roles/baseline', f.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, f.text);
  }
  writeFileSync(join(dir, 'play.yml'), PLAY);
}

const byKey = (doc: FlowDocument, key: string) => doc.nodes.find((n) => n.key === key) as FlowNode;

/** The top level's steps in this order (keys), as the canvas wires them: Always rides along. */
function wireTop(doc: FlowDocument, keys: string[]): void {
  const start = doc.nodes.find((n) => n.type === 'start') as FlowNode;
  const done = doc.nodes.find((n) => n.key === 'done') as FlowNode;
  const always = doc.nodes.find((n) => n.key === 'always-guarded') as FlowNode;
  const guarded = byKey(doc, 'guarded');
  const ids = keys.map((k) => byKey(doc, k).id);
  const moved = new Set([start.id, always.id, ...ids]);
  doc.edges = doc.edges.filter((e) => !(e.from.port === 'ok_hosts' && moved.has(e.from.node)));
  const link = (from: string, to: string) =>
    doc.edges.push({
      id: `${from}-${to}`,
      from: { node: from, port: 'ok_hosts' },
      to: { node: to, port: 'in' },
    });
  let prev = start.id;
  for (const id of [...ids, done.id]) {
    if (prev === guarded.id) {
      link(prev, always.id);
      link(always.id, id);
    } else link(prev, id);
    prev = id;
  }
}

describe.each(IMAGES)('a role saved from the canvas runs on %s', (image) => {
  it('runs as before, then with the change', () => {
    const before = mkdtempSync(join(tmpdir(), 'afd-role-'));
    dirs.push(before);
    write(before, ROLE);
    expect(messages(before, image)).toEqual([
      'hello lab',
      'planned',
      'rescued',
      'always',
      'extra lab',
      'changed',
    ]);

    const read = roleAsFlow('baseline', ROLE, createIdFactory());
    if ('error' in read) throw new Error(read.error);
    const { doc, map } = read;
    const hello = byKey(doc, 'say-hello');
    hello.title = 'Say hi';
    if (hello.impl) hello.impl.params = { msg: 'hi {{ site }}' };
    doc.flow.inputs = { ...doc.flow.inputs, site: { type: 'string', default: 'hq' } };
    doc.nodes.push({
      id: 'NEWSTEP',
      key: 'mark-the-end',
      type: 'task',
      title: 'Mark the end',
      impl: { kind: 'module', ref: 'ansible.builtin.debug', params: { msg: 'end' } },
    });
    wireTop(doc, [
      'say-hello',
      'extra',
      'change-something',
      'guarded',
      'mark-the-end',
      'report-change',
    ]);
    const saved = flowToRole(doc, map, ROLE);
    expect(saved.refused).toEqual([]);

    const after = mkdtempSync(join(tmpdir(), 'afd-role-'));
    dirs.push(after);
    write(
      after,
      ROLE.map((f) => saved.files.find((s) => s.path === f.path) ?? f),
    );
    expect(messages(after, image)).toEqual([
      'hi hq',
      'extra hq',
      'planned',
      'rescued',
      'always',
      'end',
      'changed',
    ]);
  }, 180_000);
});
