// AFD-26: playbooks imported as is: the fictional netops repository end to end (golden file, clean
// validation, code generation, secrets) and each mapping on small playbooks.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import { flowText } from '../../../src/core/flow/text';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { importPlaybook } from '../../../src/core/import/playbook';
import type { SourceIO } from '../../../src/core/import/read';
import type { ImportResult } from '../../../src/core/import/result';
import { readPlaybook } from '../../../src/core/import/source';
import { hostOutcomes } from '../../../src/core/run/outcome';
import { simulateRun } from '../../../src/core/scenario/simulate';
import { fsSource, NETOPS } from './helpers';

const schema = createSchemaValidator();
const GOLDEN = join(__dirname, '../../fixtures/import/netops-site.flow.yaml');

function memory(files: Record<string, string>): SourceIO {
  return {
    async read(path) {
      return files[path];
    },
    async list() {
      return [];
    },
  };
}

async function load(io: SourceIO, path: string, newId = createIdFactory()): Promise<ImportResult> {
  const read = await readPlaybook(io, path);
  if (!read.playbook) throw new Error(read.notes.join('\n'));
  return importPlaybook(
    read.playbook,
    { key: 'imported', newId, generatedDir: 'flows/imported/generated' },
    read.notes,
  );
}

/** The flow as text and parsed back, with its findings and the generated code. */
function check(result: ImportResult) {
  const text = flowText(result.doc);
  const doc = parse(text) as FlowDocument;
  const findings = validateFlow(doc, schema(doc)).findings;
  const generated = optionA.generate(doc, { source: 'imported.flow.yaml' });
  return { text, doc, findings, generated };
}

function node(doc: FlowDocument, key: string): FlowNode {
  for (const { node } of buildModel(doc).nodes.values()) if (node.key === key) return node;
  throw new Error(`no node ${key}`);
}

it('a pause that becomes an approval names what the steps after it no longer have (AFD-560)', async () => {
  const text = (pause: string) => `
- hosts: all
  gather_facts: true
  tasks:
    - name: Split
      ansible.builtin.group_by:
        key: "os_{{ ansible_facts['distribution'] | lower }}"
${pause}
    - name: Install
      ansible.builtin.debug:
        msg: "install {{ ansible_facts['distribution'] | default('GENERIC') }}"
    - name: Reload
      ansible.builtin.debug:
        msg: reload
      when: inventory_hostname in groups['os_alpine'] | default([])
`;
  const notes = async (pause: string) =>
    (await load(memory({ 'site.yml': text(pause) }), 'site.yml')).notes.filter((n) =>
      n.includes('from before an approval'),
    );
  const asked = "    - name: Go\n      ansible.builtin.pause:\n        prompt: 'Go on?'";
  expect(await notes(asked)).toEqual([
    expect.stringMatching(/^install, reload: read ansible_facts, os_alpine from before/),
  ]);
  expect(await notes('')).toEqual([]);
});

describe('the netops repository (site.yml)', () => {
  it('matches the golden import (fixed ids), validates without errors and generates', async () => {
    let i = 0;
    const seq = () => `01JDPBK${String(++i).padStart(19, '0')}`;
    const result = await load(fsSource(NETOPS), 'site.yml', seq);
    const { text, findings, generated } = check(result);
    if (process.env.AFD_UPDATE_GOLDEN) writeFileSync(GOLDEN, text);
    expect(text).toBe(readFileSync(GOLDEN, 'utf8'));
    expect(findings.filter((f) => f.severity === 'error')).toEqual([]);
    // AFD-440: an imported playbook takes a failed task's host stopping as meant: no warnings.
    expect(findings.map((f) => f.code)).toEqual([]);
    expect(generated.ok).toBe(true);
    expect(result.counts).toEqual({ steps: 21, implemented: 21, drafts: 0 });
    expect(result.notes).toEqual([
      expect.stringContaining('run on hosts of their own, whatever you pick: Report (local).'),
      'Imported by name only (vault, prompted or secret-looking): enable_secret, snmp_community. Give them when running.',
    ]);
  });

  it('never copies the vault value or its ciphertext', async () => {
    const { text, generated } = check(await load(fsSource(NETOPS), 'site.yml'));
    const all = [text, ...generated.files.map((f) => f.text)].join('\n');
    expect(all).not.toContain('$ANSIBLE_VAULT');
    expect(all).not.toContain('3337333763');
    expect(all).not.toContain('public-example-ro');
    expect(all).not.toContain('afd-test-vault-pass');
    const doc = parse(text) as FlowDocument;
    expect(doc.flow.inputs?.snmp_community).toEqual({ type: 'string', required: true });
    expect(doc.flow.inputs?.enable_secret).toEqual({ type: 'string', required: true });
  });

  it('maps plays, blocks, roles, handlers, files and data', async () => {
    const { doc, generated } = check(await load(fsSource(NETOPS), 'site.yml'));
    expect(doc.flow).toMatchObject({
      name: 'site',
      imported_from: { kind: 'playbook', path: 'site.yml' },
    });
    expect(doc.flow.inputs?.devices).toMatchObject({
      type: 'host_list',
      targets: true,
      default: ['edge'],
    });
    // Two imported playbooks; the second has two plays, the Report one on its own hosts.
    expect(doc.nodes.map((n) => n.key)).toEqual(['start', 'pre-checks', 'baseline', 'done']);
    expect(node(doc, 'report').settings).toEqual({
      inventory_target: 'local',
      target_optional: true,
      target_mode: 'play',
    });
    expect(node(doc, 'gather-facts').impl?.ref).toBe('ansible.builtin.gather_facts');
    // Block with rescue and always: subflow, rescue from failed_hosts, one always chain for both
    // paths; hosts that failed are marked first and fail after it (AFD-178).
    expect(node(doc, 'push-the-baseline').type).toBe('subflow');
    const edge = node(doc, 'edge-baseline');
    const wires = (edge.subflow?.edges ?? []).map((e) => {
      const k = (id: string) => edge.subflow?.nodes?.find((n) => n.id === id)?.key;
      return `${k(e.from.node)}.${e.from.port} -> ${k(e.to.node)}`;
    });
    expect(wires).toEqual(
      expect.arrayContaining([
        'push-the-baseline.failed_hosts -> record-the-rollback',
        'push-the-baseline.ok_hosts -> record-the-attempt',
        'record-the-rollback.ok_hosts -> record-the-attempt',
        'record-the-rollback.failed_hosts -> mark-the-failure-of-push-the-baseline',
        'mark-the-failure-of-push-the-baseline.ok_hosts -> record-the-attempt',
        'record-the-attempt.ok_hosts -> push-the-baseline-failed',
        'push-the-baseline-failed.false -> check-the-enable-secret-was-given',
      ]),
    );
    expect(wires.filter((w) => w.includes('after-failure'))).toEqual([]);
    expect(edge.subflow?.boundary?.outputs?.failed_hosts).toEqual([
      expect.objectContaining({
        port: 'true',
        reason: 'Push the baseline: failed before the always steps',
      }),
    ]);
    // Split role: a subflow bound to the role, one step per task file.
    const push = node(doc, 'apply-the-ntp-and-aaa-baseline');
    expect(push.impl).toEqual({ kind: 'role', ref: 'push_baseline' });
    expect(push.subflow?.nodes?.map((n) => n.impl?.params)).toEqual([
      { tasks_from: 'ntp' },
      { tasks_from: 'aaa' },
    ]);
    expect(node(doc, 'netops-backup').impl).toEqual({ kind: 'role', ref: 'netops_backup' });
    // Handlers after the tasks, when a notifying step changed something. Its notifiers are in a
    // block (a subflow), another level than the handler's, so no notify link (AFD-292).
    expect(node(doc, 'save-config').impl?.keywords?.when).toBe(
      '(render_the_motd_result | default({})) is changed or (configure_the_uplinks_result | default({})) is changed',
    );
    expect(node(doc, 'save-config').notified).toBeUndefined();
    expect(generated.ok).toBe(true);
    // Local files are found from the repository root the generated plays set (AFD-176).
    expect(node(doc, 'render-the-motd').impl?.params?.src).toBe(
      '{{ afd_repo_root }}/playbooks/templates/motd.j2',
    );
    expect(node(doc, 'load-baseline-yml').impl?.params?.file).toBe(
      '{{ afd_repo_root }}/vars/baseline.yml',
    );
    // Data: registered results and loaded variables reach the steps that read them.
    expect(node(doc, 'check-the-version-is-supported').inputs).toEqual({
      version_check: { type: 'dict', from: 'read-the-software-version.version_check' },
    });
    expect(node(doc, 'read-the-ntp-status').inputs?.ntp_servers).toEqual({
      type: 'any',
      from: 'load-baseline-yml.ntp_servers',
    });
    expect(node(doc, 'push-the-baseline').outputs?.render_the_motd_result).toEqual({
      type: 'any',
      from: 'render-the-motd.render_the_motd_result',
    });
  });

  it('imports the other playbooks of the repository cleanly', async () => {
    for (const path of [
      'playbooks/prechecks.yml',
      'playbooks/baseline.yml',
      'playbooks/rollback.yml',
    ]) {
      const { findings, generated } = check(await load(fsSource(NETOPS), path));
      expect(
        findings.filter((f) => f.severity === 'error'),
        path,
      ).toEqual([]);
      expect(generated.ok, path).toBe(true);
    }
  });
});

describe('mappings', () => {
  it('a single play is the top level; facts are gathered by default', async () => {
    const r = await load(
      memory({ 'p.yml': '- name: One\n  hosts: web:db\n  tasks:\n    - ping:\n' }),
      'p.yml',
    );
    const { doc } = check(r);
    expect(doc.flow.name).toBe('One');
    expect(doc.flow.inputs?.devices?.default).toEqual(['web', 'db']);
    expect(doc.nodes.map((n) => n.key)).toEqual(['start', 'gather-facts', 'ping', 'done']);
  });

  it('AFD-210: several plays: the flow is named after the largest, not a helper play first', async () => {
    const book = [
      '- name: Resolve target devices',
      '  hosts: localhost',
      '  tasks:',
      '    - ping:',
      '- name: Health check',
      '  hosts: all',
      '  tasks:',
      '    - ping:',
      '    - block:',
      '        - ping:',
      '      rescue:',
      '        - ping:',
      '',
    ].join('\n');
    const { doc } = check(await load(memory({ 'p.yml': book }), 'p.yml'));
    expect(doc.flow.name).toBe('Health check');
  });

  it('plays settings onto each step, with a note', async () => {
    const r = await load(
      memory({
        'p.yml':
          '- name: P\n  hosts: all\n  gather_facts: no\n  serial: 2\n  any_errors_fatal: true\n  tasks:\n    - ping:\n',
      }),
      'p.yml',
    );
    expect(node(check(r).doc, 'ping').settings).toEqual({ serial: 2, max_fail_percentage: 0 });
    expect(r.notes.join()).toContain(
      'Play "P": serial and max_fail_percentage now apply to each of its steps, not to the play as a whole (any_errors_fatal became max_fail_percentage 0). The playbook took one batch of hosts through all its steps before the next',
    );
  });

  it('a share of failed hosts is of each batch, as Ansible counts it (AFD-562)', async () => {
    const book = (keywords: string) =>
      load(
        memory({
          'p.yml': `- name: P\n  hosts: all\n  gather_facts: no\n${keywords}  tasks:\n    - ping:\n`,
        }),
        'p.yml',
      );
    const r = await book('  serial: 2\n  max_fail_percentage: 49\n');
    expect(node(check(r).doc, 'ping').settings).toEqual({
      serial: 2,
      max_fail_percentage: 49,
      max_fail_per_batch: true,
    });
    expect(r.notes.join()).toContain('max_fail_percentage is a share of each batch');
    const plain = await book('  max_fail_percentage: 49\n');
    expect(node(check(plain).doc, 'ping').settings).toEqual({ max_fail_percentage: 49 });
    expect(plain.notes.join()).not.toContain('share of each batch');
  });

  it('a pause in an any_errors_fatal play gets no limit, so no Problem (AFD-562)', async () => {
    const { doc } = await load(
      memory({
        'p.yml':
          '- name: P\n  hosts: all\n  gather_facts: no\n  any_errors_fatal: true\n  tasks:\n    - {name: Change, ping: }\n    - {name: Go on?, pause: {prompt: Go on?}}\n    - {name: Activate, ping: }\n',
      }),
      'p.yml',
    );
    const limits = () => doc.nodes.map((n) => n.settings?.max_fail_percentage);
    const said = () =>
      validateFlow(doc).findings.filter((f) => f.code === 'fail-limit-not-counted');
    const ask = doc.nodes.find((n) => n.type === 'approval') as FlowNode;
    expect(ask.settings).toBeUndefined();
    expect(limits().filter((l) => l === 0)).toHaveLength(2);
    expect(said()).toEqual([]);
    // As an earlier import left it; a limit someone sets there is named.
    ask.settings = { max_fail_percentage: 0 };
    expect(said()).toEqual([]);
    ask.settings = { max_fail_percentage: 20 };
    expect(said()[0]?.message).toContain('on an approval it does nothing');
  });

  it('a later step that reads every host of the play is named: here failed hosts are left out (AFD-562)', async () => {
    const step = (name: string, text: string) =>
      `    - {name: ${name}, shell: "echo {{ ${text} | join('-') }}"}\n`;
    const { notes } = await load(
      memory({
        'p.yml': `- name: P\n  hosts: all\n  gather_facts: no\n  tasks:\n${step('First', 'ansible_play_hosts_all')}${step('Batch', 'ansible_play_hosts')}${step('Whole', 'ansible_play_hosts_all')}`,
      }),
      'p.yml',
    );
    expect(notes.filter((n) => n.includes('ansible_play_hosts_all'))).toEqual([
      expect.stringMatching(/^whole: .*those that failed or ended earlier in the play/),
    ]);
  });

  it('any_errors_fatal sends every host into the rescue, a share of failed hosts does not (AFD-562)', async () => {
    const window = (keyword: string) => `
- name: Change window
  hosts: all
  gather_facts: false
  ${keyword}
  tasks:
    - name: Change
      block:
        - name: Apply
          command: apply
      rescue:
        - name: Roll back
          command: undo
    - name: Report
      command: report
`;
    const all = await load(memory({ 'p.yml': window('any_errors_fatal: true') }), 'p.yml');
    expect(node(check(all).doc, 'apply').settings).toEqual({ max_fail_percentage: 0 });
    expect(all.notes.join()).toContain('all hosts take the rescue, as in the playbook');
    const share = await load(memory({ 'p.yml': window('max_fail_percentage: 10') }), 'p.yml');
    expect(node(check(share).doc, 'apply').settings).toBeUndefined();
    for (const key of ['roll-back', 'report'])
      expect(node(share.doc, key).settings).toEqual({ max_fail_percentage: 10 });
    expect(share.notes.join()).toContain('Ansible does not count a failure that is rescued');
  });

  it('a later play on other hosts may have none in the run, and the notes name its hosts (AFD-562)', async () => {
    const play = (name: string, hosts: string) => `
- name: ${name}
  hosts: ${hosts}
  gather_facts: false
  tasks:
    - name: ${name} work
      command: work
`;
    const files = {
      'p.yml': play('Web', 'web') + play('Database', 'db') + play('Web again', 'web'),
    };
    const r = await load(memory(files), 'p.yml');
    expect(node(check(r).doc, 'database').settings).toEqual({
      inventory_target: 'db',
      target_optional: true,
      target_mode: 'play',
    });
    expect(node(r.doc, 'web-again').settings).toBeUndefined();
    expect(r.notes.join()).toContain('devices picks the hosts of the first play only');
    expect(r.notes.join()).toContain('Database (db)');
  });

  it('each host of a later play on hosts of its own goes its own way (AFD-562)', async () => {
    const task = (name: string) => `    - name: ${name}\n      command: work\n`;
    const play = (name: string, hosts: string, tasks: string) =>
      `- name: ${name}\n  hosts: ${hosts}\n  gather_facts: false\n  tasks:\n${tasks}`;
    const text =
      play('All', 'all', task('first')) +
      play(
        'Web',
        'web',
        `${task('look')}      register: seen
    - meta: end_host
      when: seen.stdout == 'new'
${task('upgrade')}${task('verify')}${task('close')}`,
      ) +
      play('Again', 'all', task('last'));
    const r = await load(memory({ 'p.yml': text }), 'p.yml');
    const doc = check(r).doc;
    const run = (force: Record<string, Record<string, string[]>>) => {
      const { summary } = simulateRun(doc, {
        inputs: { devices: ['h1', 'h2', 'h3'] },
        groups: { web: ['h1', 'h2'] },
        force: force as never,
      });
      const at = (key: string) =>
        [...new Set(Object.values(summary?.nodes[node(doc, key).id] ?? {}).flat())].sort();
      return { upgrade: at('upgrade'), verify: at('verify'), last: at('again'), summary };
    };
    // The host that needs nothing is spared, and is in the last play as in the playbook.
    const gate = [...buildModel(doc).nodes.values()].find((n) => n.node.type === 'decision')?.node
      .key as string;
    expect(run({ [`web/${gate}`]: { true: ['h1'], false: ['h2'] } })).toMatchObject({
      upgrade: ['h2'],
      last: ['h1', 'h2', 'h3'],
    });
    // One that fails stops alone, and the run says that it failed.
    const failed = run({
      [`web/${gate}`]: { false: ['h1', 'h2'] },
      'web/upgrade': { failed: ['h1'] },
    });
    expect(failed).toMatchObject({ verify: ['h2'], last: ['h2', 'h3'] });
    const outcomes = hostOutcomes(doc, failed.summary as never);
    expect(outcomes.filter((h) => h.outcome === 'failed').map((h) => h.name)).toEqual(['h1']);
  });

  it('a key written twice is named: only the last counts (AFD-562)', async () => {
    const r = await load(
      memory({
        'p.yml': `- hosts: web
  gather_facts: false
  hosts: db
  vars:
    level: 1
    level: 2
  tasks:
    - name: Say
      shell: echo one
      shell: echo two
    - name: Copy
      copy:
        content: a
        dest: /tmp/a
        dest: /tmp/b
    - include_tasks: more.yml
`,
        'more.yml': '- name: More\n  ping:\n  tags: a\n  tags: b\n',
      }),
      'p.yml',
    );
    const said = r.notes.filter((n) => n.includes('is written more than once'));
    expect(said.map((n) => n.split(' is ')[0])).toEqual([
      'p.yml:3: hosts',
      'p.yml:6: level',
      'p.yml:10: shell',
      'p.yml:15: dest',
      'more.yml:4: tags',
    ]);
    expect(node(r.doc, 'copy').impl?.params?.dest).toBe('/tmp/b');
  });

  it('a key Ansible refuses is named, and what it would guard is switched off (AFD-562)', async () => {
    const r = await load(
      memory({
        'p.yml': `
- hosts: all
  gather_facts: false
  tasks:
    - name: Reload
      whne: false
      shell: echo reload
    - name: Old
      ping:
      sudo: yes
    - name: Fine
      ping:
    - name: Guarded
      block:
        - name: Inside
          ping:
      loop: [1, 2]
    - include_tasks: a.yml
      whenn: x
    - import_role: {name: r}
      whn: x
- name: All at once
  hosts: all
  seriel: 1
  gather_facts: false
  tasks:
    - name: Hit
      ping:
`,
        'a.yml': '- name: Read in\n  ping:\n- name: Second\n  ping:\n',
        'roles/r/tasks/main.yml': '- ping:\n',
      }),
      'p.yml',
    );
    const { doc } = check(r);
    expect(node(doc, 'reload').impl?.ref).toBe('ansible.builtin.shell');
    for (const key of ['reload', 'old', 'inside', 'read-in', 'second', 'r'])
      expect([key, node(doc, key).disabled]).toEqual([key, true]);
    for (const key of ['fine', 'hit']) expect(node(doc, key).disabled).toBeUndefined();
    const said = r.notes.filter((n) => n.includes('Ansible does not know there'));
    expect(said.map((n) => /^p\.yml:\d+: (.*?) has (\w+),/.exec(n)?.slice(1))).toEqual([
      ['Reload', 'whne'],
      ['Old', 'sudo'],
      ['Guarded', 'loop'],
      ['a task', 'whenn'],
      ['a task', 'whn'],
      ['the play', 'seriel'],
    ]);
    expect(said[1]).toContain('sudo and su are become');
  });

  it('says that a role runs its handlers when its step ends', async () => {
    const files = {
      'p.yml': '- hosts: all\n  gather_facts: false\n  roles: [web, plain]\n',
      'roles/web/tasks/main.yml': '- ping:\n',
      'roles/web/handlers/main.yml': '- name: Restart\n  ping:\n',
      'roles/plain/tasks/main.yml': '- ping:\n',
    };
    const { notes } = await load(memory(files), 'p.yml');
    expect(notes).toEqual([expect.stringContaining('not at the end of the play: web. Check')]);
  });

  it('every key Ansible has for a play and a block is known (AFD-562)', async () => {
    const base = `name: n
  connection: local
  port: 22
  remote_user: ops
  vars: {}
  module_defaults: {}
  environment: {}
  no_log: false
  run_once: false
  ignore_errors: false
  ignore_unreachable: false
  check_mode: false
  diff: false
  any_errors_fatal: false
  throttle: 1
  timeout: 9
  debugger: never
  become: false
  become_method: sudo
  become_user: root
  become_flags: ''
  become_exe: sudo
  tags: []
  collections: []
`;
    const r = await load(
      memory({
        'p.yml': `
- hosts: all
  ${base}
  gather_facts: false
  gather_subset: min
  gather_timeout: 9
  fact_path: /tmp
  validate_argspec: false
  vars_files: []
  vars_prompt: []
  roles: []
  handlers: []
  pre_tasks: []
  post_tasks: []
  force_handlers: false
  max_fail_percentage: 100
  serial: 1
  strategy: linear
  order: sorted
  tasks:
    - block: [{ping: }]
      rescue: []
      always: []
      when: true
      notify: []
      delegate_to: localhost
      delegate_facts: false
      ${base.replaceAll('\n', '\n    ')}
`,
      }),
      'p.yml',
    );
    expect(r.notes.join()).not.toContain('does not know');
    expect(r.counts.drafts).toBe(0);
  });

  it('turns what has no flow equivalent into drafts with notes', async () => {
    const r = await load(
      memory({
        'p.yml': `
- hosts: all
  gather_facts: false
  tasks:
    - include_tasks: "{{ os }}.yml"
    - name: Odd module
      frobnicate: {x: 1}
    - meta: end_host
    - name: Ask
      pause:
        prompt: Continue?
    - name: Tolerant
      ping:
      ignore_unreachable: true
      throttle: 2
      any_errors_fatal: true
`,
      }),
      'p.yml',
    );
    const { doc, findings } = check(r);
    expect(findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(node(doc, 'include-os-yml').status).toBe('draft');
    // Bound, so implemented in format 2 (AFD-50); the import counts it to check, with a note.
    expect(node(doc, 'odd-module')).toMatchObject({
      status: 'implemented',
      impl: { ref: 'frobnicate' },
    });
    expect(r.counts?.drafts).toBeGreaterThan(0);
    expect(node(doc, 'ask').type).toBe('approval');
    expect(node(doc, 'tolerant')).toMatchObject({
      ports: ['unreachable'],
      impl: { keywords: { throttle: 2 } },
    });
    // Unreachable hosts continue, as with ignore_unreachable.
    const done = node(doc, 'done');
    const into = doc.edges.filter((e) => e.to.node === done.id).map((e) => e.from.port);
    expect(into.sort()).toEqual(['ok_hosts', 'unreachable']);
    expect(r.notes).toEqual([
      'include-os-yml: {{ os }}.yml is not read in because its file name is templated: a draft step.',
      'odd-module: module frobnicate is not fully qualified and not known here; check the binding (draft).',
      // AFD-180: end_host ends those hosts; what follows it never runs for them.
      "ended-end-host: meta end_host became an end node. In the flow it ends these hosts' run.",
      'ended-end-host: the steps after an unconditional meta end_host never run; they stay in the flow without a wire into them.',
      'ask: the pause with a prompt became an approval (approved locally, asked in AWX).',
      'tolerant: any_errors_fatal has no place in a flow and was left out.',
    ]);
  });

  it('keeps per-play values of a shared variable on that play steps', async () => {
    const r = await load(
      memory({
        'p.yml':
          '- hosts: a\n  gather_facts: no\n  vars: {mode: fast}\n  tasks: [{name: A, debug: "msg={{ mode }}"}]\n- hosts: a\n  gather_facts: no\n  vars: {mode: slow}\n  tasks: [{name: B, debug: "msg={{ mode }}"}]\n',
      }),
      'p.yml',
    );
    const { doc } = check(r);
    // AFD-490: not a flow input. That one is an extra var, so B read `fast` whatever its vars said.
    expect(doc.flow.inputs?.mode).toBeUndefined();
    expect(node(doc, 'a').inputs).toEqual({ mode: { type: 'string', default: 'fast' } });
    expect(node(doc, 'b').inputs).toEqual({ mode: { type: 'string', default: 'slow' } });
  });

  it('notes roles generated plays cannot find', async () => {
    const r = await load(
      memory({
        'pb/p.yml': '- hosts: all\n  gather_facts: no\n  roles: [own]\n',
        'pb/roles/own/tasks/main.yml': '- ping:\n',
      }),
      'pb/p.yml',
    );
    expect(r.notes).toEqual([
      'Role own is in pb/roles/own, which runs do not search: move it to roles/ at the top of the project, or add pb/roles to roles_path in ansible.cfg.',
    ]);
  });

  it('AFS-210: a role in the top roles/ is found by runs: implemented, no note', async () => {
    const top = await load(
      memory({
        'motd.yml': '- hosts: all\n  gather_facts: no\n  roles: [motd]\n',
        'roles/motd/tasks/main.yml': '- ping:\n',
      }),
      'motd.yml',
    );
    expect(top.notes).toEqual([]);
    const { doc } = check(top);
    expect(doc.nodes.find((n) => n.impl?.kind === 'role')?.status).toBe('implemented');
    // From a playbook in a folder too: the top roles/ is on the runs' roles path.
    const nested = await load(
      memory({
        'pb/motd.yml': '- hosts: all\n  gather_facts: no\n  roles: [motd]\n',
        'roles/motd/tasks/main.yml': '- ping:\n',
      }),
      'pb/motd.yml',
    );
    expect(nested.notes).toEqual([]);
  });
});

describe('AFD-149: include_tasks with when', () => {
  it('becomes a decision checked once: true runs the file, false goes around it', async () => {
    const r = await load(
      memory({
        'pb/play.yml': [
          '- name: P',
          '  hosts: all',
          '  tasks:',
          '    - name: Checks',
          '      include_tasks: tasks/checks.yml',
          '      when: run_checks',
          '    - name: After',
          '      ansible.builtin.ping:',
          '',
        ].join('\n'),
        'pb/tasks/checks.yml': '- name: Inner\n  ansible.builtin.ping:\n',
      }),
      'pb/play.yml',
    );
    const { doc, findings, generated } = check(r);
    expect(findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(generated.ok).toBe(true);
    const gate = [...buildModel(doc).nodes.values()].find((e) => e.node.type === 'decision')?.node;
    expect(gate?.condition).toBe('run_checks');
    const sub = node(doc, 'checks');
    const after = node(doc, 'after');
    const wires = doc.edges.map((e) => `${e.from.node}.${e.from.port}>${e.to.node}`);
    expect(wires).toContain(`${gate?.id}.true>${sub.id}`);
    expect(wires).toContain(`${gate?.id}.false>${after.id}`);
    expect(wires).toContain(`${sub.id}.ok_hosts>${after.id}`);
    // The inner task does not repeat the condition.
    const inner = sub.subflow?.nodes?.[0];
    expect(inner?.impl?.keywords?.when).toBeUndefined();
  });
});

describe('AFD-494: a play tagged never', () => {
  it('the import and the flow check say that its steps, and what is behind them, do not run', async () => {
    const r = await load(
      memory({
        'pb/play.yml': [
          '- name: P',
          '  hosts: all',
          '  tasks:',
          '    - name: Wipe',
          '      ansible.builtin.ping:',
          '      tags: [never, wipe]',
          '    - name: After',
          '      ansible.builtin.ping:',
          '      tags: nightly',
          '    - name: Files',
          '      include_tasks: in.yml',
          '      tags: never',
          '',
        ].join('\n'),
        'pb/in.yml':
          '- name: Inner\n  ansible.builtin.ping:\n- name: Inner 2\n  ansible.builtin.ping:\n',
      }),
      'pb/play.yml',
    );
    const { findings } = check(r);
    expect(r.notes.filter((n) => n.startsWith('Tagged never'))).toEqual([
      expect.stringContaining('runs: Wipe, Inner, Inner 2. Take'),
    ]);
    const said = findings.filter((f) => f.code === 'tag-never');
    expect(said.map((f) => [f.severity, f.message.split(' has ')[0]])).toMatchInlineSnapshot(`
      [
        [
          "warning",
          ""Wipe"",
        ],
        [
          "warning",
          ""Inner"",
        ],
        [
          "warning",
          ""Inner 2"",
        ],
      ]
    `);
  });
});

describe('hosts added on the way (AFD-562)', () => {
  it('a later play on the hosts of the first is said to miss them, one on its own hosts is not', async () => {
    const play = (name: string, hosts: string, task: string) =>
      `- name: ${name}\n  hosts: ${hosts}\n  gather_facts: false\n  tasks:\n    - ${task}\n`;
    const add = (groups: string) =>
      `{name: Add, ansible.builtin.add_host: {name: h7, groups: ${groups}}}`;
    const ping = '{name: P, ansible.builtin.ping: }';
    const notes = async (hosts: string, groups: string) => {
      const text =
        play('One', hosts, add(groups)) + play('Own', 'made', ping) + play('Again', hosts, ping);
      const r = await load(memory({ 'pb/play.yml': text }), 'pb/play.yml');
      return r.notes.filter((n) => n.includes('add_host'));
    };
    expect(await notes('all', 'made')).toEqual([
      expect.stringMatching(/^Play "Again" is for all\. .* the hosts add adds with add_host/),
    ]);
    expect(await notes('web', '[made, web]')).toHaveLength(1);
    expect(await notes('web', 'made')).toEqual([]);
  });
});
