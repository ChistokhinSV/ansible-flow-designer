// AFD-486: a check run changed hosts through included tasks, roles of roles, playbooks' roles and
// flow-style tasks, and the check said nothing was in the way.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkModeSteps, checkText, externalSteps } from '../../../../src/core/ai/runTools';
import { modelOf } from '../../../../src/core/flow/model';
import type { FlowDocument, FlowNode, ImplBinding } from '../../../../src/core/flow/types';
import { mayKeepPlugins, scanExternal } from '../../../../src/node/ai/checkModeScan';

const LOUD = '- name: write\n  ansible.builtin.shell: echo x\n  check_mode: false\n';
const QUIET = '- name: look\n  ansible.builtin.debug:\n    msg: hello\n';

let root = '';
const put = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
};
const flowOf = (impl: ImplBinding, more: Partial<FlowNode> = {}): FlowDocument =>
  ({
    format: 2,
    flow: { id: '01JCR1F0000000000000000001', key: 'f', name: 'F', version: '0.1.0' },
    nodes: [
      { id: '01JCR1F0000000000000000002', key: 'one', type: 'task', title: 'One', impl, ...more },
    ],
    edges: [],
  }) as unknown as FlowDocument;
const scan = async (impl: ImplBinding, more: Partial<FlowNode> = {}) => {
  const model = modelOf(flowOf(impl, more));
  const ext = await scanExternal(root, join(root, 'flows'), externalSteps(model));
  return { found: [...checkModeSteps(model), ...ext.found], unchecked: ext.unchecked };
};
const module = (ref: string, params: unknown, keywords?: Record<string, unknown>) =>
  ({ kind: 'module', ref, params, ...(keywords ? { keywords } : {}) }) as unknown as ImplBinding;
const role = (ref: string, params?: Record<string, unknown>) =>
  ({ kind: 'role', ref, ...(params ? { params } : {}) }) as unknown as ImplBinding;
const playbook = (ref: string) => ({ kind: 'playbook', ref }) as unknown as ImplBinding;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afd-scan-'));
  put({ 'roles/loud/tasks/main.yml': LOUD, 'roles/quiet/tasks/main.yml': QUIET });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('what runs for real in a check run (AFD-486)', () => {
  it('names an include_tasks step whose file has check_mode: false', async () => {
    put({
      'tasks/loud.yml': LOUD,
      'tasks/outer.yml': '- ansible.builtin.include_tasks: loud.yml\n',
    });
    for (const file of ['loud', 'outer'])
      for (const params of [
        { file: `{{ afd_repo_root }}/tasks/${file}.yml` },
        `{{ afd_repo_root | default(playbook_dir) }}/tasks/${file}.yml`,
        { file: `../../tasks/${file}.yml` },
      ]) {
        const r = await scan(module('ansible.builtin.include_tasks', params));
        expect(r.found.join()).toMatch(/^one \(tasks .*check_mode: false/);
        expect(r.unchecked).toEqual([]);
      }
  });

  it('names a playbook whose role, included role or imported playbook does it', async () => {
    put({
      'a.yml': '- hosts: all\n  roles: [quiet, loud]\n',
      'b.yml': '- hosts: all\n  tasks:\n    - ansible.builtin.include_role: {name: loud}\n',
      'c.yml': '- ansible.builtin.import_playbook: a.yml\n',
      'd.yml': '- hosts: all\n  check_mode: false\n  tasks: []\n',
      'e.yml': '- hosts: all\n  roles:\n    - {role: quiet, check_mode: false}\n',
      'f.yml': '- hosts: all\n  handlers:\n    - {name: h, command: x, check_mode: no}\n',
    });
    for (const f of ['a', 'b', 'c', 'd', 'e', 'f'])
      expect((await scan(playbook(`${f}.yml`))).found, f).toHaveLength(1);
  });

  it('names a role with flow-style tasks, a role of a role, a dependency, a block and a handler', async () => {
    put({
      'roles/style/tasks/main.yml': "- {name: w, ansible.builtin.shell: 'x', check_mode: false}\n",
      'roles/outer/tasks/main.yml': '- ansible.builtin.include_role:\n    name: loud\n',
      'roles/dep/meta/main.yml': 'dependencies:\n  - role: loud\n',
      'roles/block/tasks/main.yml':
        '- block:\n    - debug: {msg: a}\n  rescue:\n    - import_tasks: more.yml\n',
      'roles/block/tasks/more.yml': LOUD,
      'roles/hand/handlers/main.yml': LOUD,
      'roles/loop/tasks/main.yml': "- include_role: {name: '{{ item }}'}\n  loop: [quiet, loud]\n",
      'roles/apply/tasks/main.yml':
        '- include_role:\n    name: quiet\n    apply: {check_mode: false}\n',
    });
    for (const r of ['style', 'outer', 'dep', 'block', 'hand', 'loop', 'apply']) {
      const got = await scan(role(r));
      expect(got.found, r).toHaveLength(1);
      expect(got.found[0]).toMatch(new RegExp(`^one \\(role ${r}: check_mode: false`));
      expect(got.unchecked, r).toEqual([]);
    }
    // The same through the module that includes a role.
    expect(
      (await scan(module('ansible.builtin.include_role', { name: 'outer' }))).found,
    ).toHaveLength(1);
  });

  it('names a step whose apply turns check mode off, and reads the tasks_from it uses', async () => {
    expect((await scan(role('quiet', { apply: { check_mode: false } }))).found).toHaveLength(1);
    put({ 'roles/quiet/tasks/loud.yml': LOUD });
    expect((await scan(role('quiet'))).found).toEqual([]);
    expect((await scan(role('quiet', { tasks_from: 'loud' }))).found).toHaveLength(1);
  });

  it('finds roles of the ansible.cfg roles_path and collections kept in the repository', async () => {
    put({
      'ansible.cfg': '[defaults]\nroles_path = shared\n',
      'shared/far/tasks/main.yml': LOUD,
      'collections/ansible_collections/acme/net/roles/up/tasks/main.yml': LOUD,
    });
    expect((await scan(role('far'))).found).toHaveLength(1);
    expect((await scan(role('acme.net.up'))).found).toHaveLength(1);
  });

  it('says unknown, never none, for what it cannot read', async () => {
    put({
      'roles/pick/tasks/main.yml': "- include_tasks: '{{ ansible_os_family }}.yml'\n",
      'roles/gone/tasks/main.yml': '- include_role: {name: acme.audit.report}\n',
      'roles/lost/tasks/main.yml': '- include_tasks: missing.yml\n',
      'roles/bad/tasks/main.yml': '- name: [\n',
      'roles/vaulted/tasks/main.yml': '$ANSIBLE_VAULT;1.1;AES256\n3132\n',
      'roles/big/tasks/main.yml': `${QUIET}# ${'x'.repeat(2 * 1024 * 1024)}\n`,
      'roles/ctl/tasks/main.yml':
        "- debug:\n    msg: \"{{ lookup('ansible.builtin.pipe', 'echo x') }}\"\n",
      'roles/own/library/poke': '#!/bin/sh\ntouch /tmp/x\n',
      'roles/own/tasks/main.yml': '- poke:\n',
    });
    for (const r of ['pick', 'gone', 'lost', 'bad', 'vaulted', 'big', 'ctl', 'own']) {
      const got = await scan(role(r));
      expect(got.found, r).toEqual([]);
      expect(got.unchecked, r).toHaveLength(1);
      expect(got.unchecked[0], r).toMatch(new RegExp(`^one \\(role ${r}: `));
    }
    expect((await scan(role('acme.audit.report'))).unchecked).toEqual([
      'one (role acme.audit.report)',
    ]);
    expect((await scan(playbook('nope.yml'))).unchecked).toEqual(['one (playbook nope.yml)']);
    expect(
      (await scan(module('ansible.builtin.include_tasks', { file: '{{ which }}.yml' }))).unchecked,
    ).toHaveLength(1);
    expect(
      (await scan(module('debug', { msg: "{{ lookup('pipe', 'echo x') }}" }))).unchecked,
    ).toHaveLength(1);
  });

  it('a file that loops back is read once, and a plain role stays clean', async () => {
    put({
      'roles/ring/tasks/main.yml': '- include_role: {name: ring}\n- include_tasks: main.yml\n',
      // Words, not tasks: a variable of that name, and a comment.
      'roles/words/defaults/main.yml': 'check_mode: false\n',
      'roles/words/tasks/main.yml': `# check_mode: false\n${QUIET}`,
      'roles/own/library/good.py': 'from ansible.module_utils.basic import AnsibleModule\n',
      'roles/own/tasks/main.yml': '- good:\n- command: show version\n  check_mode: true\n',
    });
    for (const r of ['ring', 'words', 'own', 'quiet'])
      expect(await scan(role(r)), r).toEqual({ found: [], unchecked: [] });
    expect(await scan(module('ansible.builtin.command', { cmd: 'show version' }))).toEqual({
      found: [],
      unchecked: [],
    });
  });

  // AFD-506 (R2T1-1): each of these wrote on the device in a check run, and nothing was said.
  it('looks at the modules and action plugins the repository keeps, in collections and roles too', async () => {
    const NET = 'collections/ansible_collections/acme/net';
    const SHELL = '#!/bin/sh\ntouch /tmp/x\n';
    const ACTS =
      'class ActionModule(ActionBase):\n    # no check_mode here\n    _supports_check_mode = True\n    def run(self, tmp=None, task_vars=None):\n        """Ignores check_mode."""\n        self._low_level_execute_command("touch /tmp/x")\n';
    const DOCS = 'DOCUMENTATION = """\nmodule: x\nattributes:\n  check_mode: none\n"""\n';
    const GOOD = 'from ansible.module_utils.basic import AnsibleModule\n';
    const task = (name: string, more = '') => `- name: m\n  ${name}:\n${more}`;
    put({
      'ansible.cfg': '[defaults]\nlibrary = mine\naction_plugins = acts\n',
      'mine/deep/cfgmod.sh': SHELL,
      'acts/cfgact.py': ACTS,
      'action_plugins/copy.py': ACTS,
      [`${NET}/plugins/modules/shwrite.sh`]: SHELL,
      [`${NET}/plugins/modules/sub/deep.sh`]: SHELL,
      [`${NET}/plugins/modules/pywrite.py`]: `${DOCS}import os\nos.mkdir('/tmp/x')\n`,
      [`${NET}/plugins/modules/actwrite.py`]: DOCS,
      [`${NET}/plugins/action/actwrite.py`]: ACTS,
      [`${NET}/plugins/action/routed.py`]: ACTS,
      [`${NET}/meta/runtime.yml`]:
        'plugin_routing:\n  modules:\n    old: {redirect: acme.net.shwrite}\n  action:\n    fine: {redirect: acme.net.routed}\n',
      [`${NET}/plugins/modules/fine.py`]: GOOD,
      [`${NET}/roles/home/tasks/main.yml`]: task('shwrite'),
      'roles/inrole/tasks/main.yml': task('acme.net.shwrite'),
      'roles/listed/tasks/main.yml': task('shwrite', '  collections: [acme.net]\n'),
      'roles/meta/tasks/main.yml': task('shwrite'),
      'roles/meta/meta/main.yml': 'collections: [acme.net]\n',
      'roles/act/tasks/main.yml': task('rlact'),
      'roles/act/library/rlact.py': GOOD,
      'roles/act/action_plugins/rlact.py': ACTS,
      'roles/any/tasks/main.yml': "- action: '{{ which }}'\n",
      'play.yml': '- hosts: all\n  collections: [acme.net]\n  tasks:\n    - shwrite:\n',
    });
    const refs = ['shwrite', 'sub.deep', 'pywrite', 'actwrite', 'old', 'fine', 'gone'];
    for (const impl of [
      ...refs.map((m) => module(`acme.net.${m}`, {})),
      ...['cfgmod', 'cfgact', 'copy'].map((m) => module(m, {})),
      ...['inrole', 'listed', 'meta', 'act', 'any', 'acme.net.home'].map((r) => role(r)),
      playbook('play.yml'),
    ]) {
      const got = await scan(impl);
      expect(got.found, impl.ref).toEqual([]);
      expect(got.unchecked, impl.ref).toHaveLength(1);
      expect(got.unchecked[0], impl.ref).toMatch(
        /check mode\)|chosen at run time\)|not in the collection this repository keeps\)/,
      );
    }
    expect((await scan(role('act'))).unchecked).toEqual([
      'one (role act: action plugin rlact (roles/act/action_plugins/rlact.py) does not look at check mode)',
    ]);
  });

  it('says nothing about plugins that look at check mode, or are not in the repository', async () => {
    const NET = 'collections/ansible_collections/acme/net';
    put({
      [`${NET}/plugins/modules/good.py`]: 'from ansible.module_utils.basic import AnsibleModule\n',
      [`${NET}/plugins/modules/good.yml`]: 'DOCUMENTATION: {}\n',
      [`${NET}/plugins/modules/act.py`]: 'DOCUMENTATION = "module: act"\n',
      [`${NET}/plugins/action/act.py`]:
        'class ActionModule(ActionBase):\n    _supports_check_mode = False\n',
      'roles/uses/tasks/main.yml': '- acme.net.good:\n- acme.net.act:\n- acme.other.thing:\n',
      'action_plugins/copy.py': 'x = 1\n',
    });
    for (const impl of [
      role('uses'),
      module('acme.net.good', {}),
      module('acme.net.act', {}),
      module('acme.other.thing', {}),
      // The full name is Ansible's own, whatever the repository keeps.
      module('ansible.builtin.copy', {}),
    ])
      expect(await scan(impl), impl.ref).toEqual({ found: [], unchecked: [] });
  });

  it('says from the list of files alone whether module steps need the scan', () => {
    for (const f of [
      'library/x.sh',
      'roles/a/action_plugins/x.py',
      'collections/ansible_collections/acme/net',
      'collections',
      'ansible.cfg',
    ])
      expect(mayKeepPlugins(['flows/a.flow.yaml', f]), f).toBe(true);
    const plain = ['flows/a.flow.yaml', 'roles/a/tasks/main.yml', 'my_library.md'];
    expect(mayKeepPlugins(plain)).toBe(false);
  });

  it('a step inside a disabled subflow does not run, so it is not named', () => {
    const inner = flowOf(role('loud', {})).nodes[0] as FlowNode;
    if (inner.impl) inner.impl.keywords = { check_mode: false };
    const d = flowOf(role('quiet'));
    d.nodes = [
      {
        id: '01JCR1F0000000000000000003',
        key: 'sub',
        type: 'subflow',
        title: 'Sub',
        disabled: true,
        subflow: { nodes: [inner], edges: [] },
      } as unknown as FlowNode,
    ];
    expect(externalSteps(modelOf(d))).toEqual([]);
    expect(checkModeSteps(modelOf(d))).toEqual([]);
  });

  it('the check does not say "nothing in the way" over what it could not read', () => {
    const p = {
      path: 'f.flow.yaml',
      flowName: 'F',
      environment: 'local',
      inputs: {},
      missing: [],
      secretNeeded: [],
      inputProblems: [],
      checkModeFalse: [],
      unchecked: ['one (role acme.audit.report)'],
    };
    const s = { allowProduction: false, runMinutes: 15 };
    const text = checkText(p, s, false);
    expect(text).toContain('one (role acme.audit.report)');
    expect(text).toMatch(/not known/i);
    expect(text).not.toMatch(/check_mode: false: none$/m);
    expect(text).not.toMatch(/^Nothing in the way/m);
    expect(checkText({ ...p, unchecked: [] }, s, false)).toMatch(/^Nothing in the way/m);
  });
});
