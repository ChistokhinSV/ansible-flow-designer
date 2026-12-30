// AFD-562: a role with dependencies, split into task files, ran them once per file.
import { describe, expect, it } from 'vitest';
import { createIdFactory } from '../../../src/core/flow/ids';
import { walkNodes } from '../../../src/core/flow/walk';
import { expandRoleSource } from '../../../src/core/import/expandRole';
import { importPlaybook } from '../../../src/core/import/playbook';
import type { SourceIO } from '../../../src/core/import/read';
import { readPlaybook } from '../../../src/core/import/source';

const files: Record<string, string> = {
  'site.yml': '- hosts: all\n  roles: [push, plain]\n',
  'roles/push/tasks/main.yml': '- import_tasks: ntp.yml\n- import_tasks: aaa.yml\n',
  'roles/push/tasks/ntp.yml': '- name: NTP\n  ansible.builtin.debug: {msg: ntp}\n',
  'roles/push/tasks/aaa.yml': '- name: AAA\n  ansible.builtin.debug: {msg: aaa}\n',
  'roles/push/meta/main.yml': 'dependencies:\n  - role: backup\n    vars: {keep: 3}\n',
  'roles/backup/tasks/main.yml': '- name: Save\n  ansible.builtin.debug: {msg: "{{ keep }}"}\n',
};
for (const f of ['main', 'ntp', 'aaa'])
  files[`roles/plain/tasks/${f}.yml`] = files[`roles/push/tasks/${f}.yml`] as string;
const io: SourceIO = {
  read: async (p) => files[p],
  list: async (dir) => {
    const names = Object.keys(files)
      .filter((f) => f.startsWith(`${dir}/`))
      .map((f) => f.slice(dir.length + 1));
    return [...new Set(names.map((n) => n.split('/')[0] as string))].map((name) => ({
      name,
      dir: !names.includes(name),
    }));
  },
};

describe('a role with dependencies (AFD-562)', () => {
  it('is imported as one step, a split role without them as a step per file', async () => {
    const { playbook } = await readPlaybook(io, 'site.yml');
    const { doc } = importPlaybook(playbook ?? { path: '', plays: [] }, {
      key: 'site',
      newId: createIdFactory(),
      generatedDir: 'g',
    });
    const roles = [...walkNodes(doc.nodes)]
      .filter((n) => n.type === 'task' && n.impl?.kind === 'role')
      .map((n) => [n.impl?.ref, n.impl?.params?.tasks_from]);
    expect(roles).toEqual([
      ['push', undefined],
      ['plain', 'ntp'],
      ['plain', 'aaa'],
    ]);
  });

  it('is copied with the roles it depends on as steps before its tasks', async () => {
    const r = await expandRoleSource(
      io,
      { key: 'push', impl: { kind: 'role', ref: 'push' } },
      createIdFactory(),
    );
    expect(r.error).toBeUndefined();
    const steps = [...walkNodes(r.source?.subflow?.nodes ?? [])].filter((n) => n.type === 'task');
    expect(steps.map((n) => [n.impl?.ref, n.status])).toEqual([
      ['backup', 'implemented'],
      ['ansible.builtin.debug', 'implemented'],
      ['ansible.builtin.debug', 'implemented'],
    ]);
    expect(steps[0]?.impl?.params).toEqual({ keep: 3 });
    files['roles/push/meta/main.yml'] =
      'dependencies:\n  - role: backup\n    vars: {keep: !vault x}\n';
    const hidden = await expandRoleSource(
      io,
      { key: 'push', impl: { kind: 'role', ref: 'push' } },
      createIdFactory(),
    );
    expect(hidden.error).toMatch(/vaulted value/);
  });
});
