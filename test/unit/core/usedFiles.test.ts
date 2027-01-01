// AFD-531: only changes in the flow's folder were said before a run on the server, so an edited role
// ran as committed without a word.
import { describe, expect, it } from 'vitest';
import type { FlowDocument, ImplBinding } from '../../../src/core/flow/types';
import { usedByRun } from '../../../src/core/run/usedFiles';

const at = { file: 'flows/backup/backup.flow.yaml', dir: 'flows/backup' };
const used = (impl: ImplBinding[], paths: string[], inventory?: string) => {
  const doc = {
    flow: { key: 'backup', name: 'Backup', version: 1 },
    nodes: impl.map((i, n) => ({
      id: `01HZ000000000000000000000${n}`,
      key: `s${n}`,
      type: 'task',
      title: `Step ${n}`,
      impl: i,
    })),
    edges: [],
  } as unknown as FlowDocument;
  return paths.filter(
    usedByRun(doc, {
      ...at,
      generated: 'flows/backup/generated',
      ...(inventory ? { inventory } : {}),
    }),
  );
};
const project = [
  'README.md',
  '.github/workflows/ci.yml',
  'ansible.cfg',
  'collections/requirements.yml',
  'configs/sw-edge-01.cfg',
  'docs/files/plan.md',
  'flows/backup/backup.flow.yaml',
  'flows/backup/generated/backup.yml',
  'flows/other/other.flow.yaml',
  'flows/other/files/x.cfg',
  'group_vars/all.yml',
  'inventories/lab/group_vars/all.yml',
  'inventories/lab/hosts.yml',
  'inventories/prod/hosts.yml',
  'library/site_facts.py',
  'netops/save/tasks/main.yml',
  'playbooks/save.yml',
  'roles/backup/tasks/main.yml',
  'scripts/report.py',
  'scripts/other.py',
];
const MODULES: ImplBinding[] = [
  { kind: 'module', ref: 'ansible.builtin.copy', params: { src: './configs/{{ x }}.cfg' } },
  { kind: 'script', ref: './scripts/report.py' },
];
const COMMON = [
  'ansible.cfg',
  'collections/requirements.yml',
  'flows/backup/backup.flow.yaml',
  'group_vars/all.yml',
  'inventories/lab/group_vars/all.yml',
  'inventories/lab/hosts.yml',
  'library/site_facts.py',
];

describe('AFD-531: the files a run of a flow uses', () => {
  it('are its folder, what it names, the inventory and what Ansible always reads', () => {
    expect(used(MODULES, project, 'inventories/lab/hosts.yml').sort()).toEqual(
      [...COMMON, 'configs/sw-edge-01.cfg', 'scripts/report.py'].sort(),
    );
    // Not known which inventory: any.
    expect(used([], project)).toContain('inventories/prod/hosts.yml');
  });

  it.each<ImplBinding>([
    { kind: 'role', ref: 'backup' },
    { kind: 'playbook', ref: 'playbooks/save.yml' },
    { kind: 'module', ref: 'ansible.builtin.include_tasks', params: { file: 'tasks/save.yml' } },
  ])('with a $kind step also the code of the repository, which may use more', (impl) => {
    expect(used([impl], project, 'inventories/lab/hosts.yml').sort()).toEqual(
      [
        ...COMMON,
        'netops/save/tasks/main.yml',
        'playbooks/save.yml',
        'roles/backup/tasks/main.yml',
      ].sort(),
    );
  });
});
