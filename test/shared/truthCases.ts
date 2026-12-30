// Runs whose end Ansible itself decides: it gives up on every host, rescues a failure, waits for a
// device that reboots, or skips a task in a check. Each case is a small flow and the playbooks it
// runs; the events of a real run with each ansible-core (2.19, 2.20, 2.21) are kept in
// test/fixtures/truth, and `hosts` is how each host must read, so the words are held against what
// Ansible says. To
// record them again: generate each flow with root '..', beside its files, and run it with the
// afd_events callback on hosts whose connection plugin can be dead (`dead`) or away for two
// seconds (`/lab/reboot <address>`).
import type { FlowDocument } from '../../src/core/flow/types';
import type { Effect } from '../../src/core/run/effect';
import { flow, mod, playbook, role, type Step, sh } from './effectCases';

export interface TruthCase {
  name: string;
  /** The recorded runs: test/fixtures/truth/<file>.<core>.jsonl. */
  file: string;
  /** The code Ansible ended with; 0 when absent. */
  rc?: number;
  mode?: 'check' | 'real';
  doc: FlowDocument;
  /** The files the flow's steps run, by their path from the repository's root. */
  files?: Record<string, string>;
  /** Hosts nothing answers for. */
  dead?: string[];
  /** Per host: its outcome in words, whether it went well, and its effect. */
  hosts: Record<string, [words: string, ok: boolean, effect: Effect]>;
  /** What a failed host says of why. */
  error?: Record<string, RegExp>;
  /** The run as a whole went well (Ansible's own code, and no host failed). */
  passed?: boolean;
}

const verify: Step = { key: 'verify', impl: sh('true'), verifies_change: true };
const run: Step = { key: 'run', impl: playbook('site.yml') };
const E = '\n';
/** A play on the flow's hosts, with its tasks as they are written. */
const play = (tasks: string, more = '', hosts = '"{{ afd_hosts }}"') =>
  `- hosts: ${hosts}${E}  gather_facts: false${E}${more}  tasks:${E}${tasks}`;
const task = (name: string, cmd: string, indent = 4, more = '') => {
  const p = ' '.repeat(indent);
  return `${p}- name: ${name}${E}${p}  ansible.builtin.shell: ${JSON.stringify(cmd)}${E}${more ? `${p}  ${more}${E}` : ''}`;
};
const failsOn = (host: string) => `test {{ inventory_hostname }} != ${host}`;
const fatal = '  any_errors_fatal: true\n';
const block = (body: string, rescue: string, always = '') =>
  `    - block:${E}${body}      rescue:${E}${rescue}${always ? `      always:${E}${always}` : ''}`;

export const TRUTH_CASES: TruthCase[] = [
  {
    name: 'any_errors_fatal and a host that cannot be reached: Ansible gives up on the others too',
    file: 'fatal-dead',
    rc: 4,
    doc: flow([run, verify]),
    files: { 'site.yml': play(task('a1', 'true') + task('a2', 'true'), fatal) },
    dead: ['fw-02'],
    hosts: {
      'fw-01': ['stopped in run', false, 'unknown'],
      'fw-02': ['unreachable', false, 'unknown'],
      'fw-03': ['stopped in run', false, 'unknown'],
    },
  },
  {
    name: 'the same at a first ping: nothing of the playbook is known to have been done',
    file: 'fatal-dead-ping',
    rc: 4,
    doc: flow([run, verify]),
    files: { 'site.yml': play(`    - ansible.builtin.ping:${E}${task('a1', 'true')}`, fatal) },
    dead: ['fw-02'],
    hosts: {
      'fw-01': ['stopped in run', false, 'unknown'],
      'fw-02': ['unreachable', false, 'unknown'],
      'fw-03': ['stopped in run', false, 'unknown'],
    },
  },
  {
    name: 'the same in a check run',
    file: 'fatal-dead-check',
    rc: 4,
    mode: 'check',
    doc: flow([run, verify]),
    files: { 'site.yml': play(`    - ansible.builtin.ping:${E}${task('a1', 'true')}`, fatal) },
    dead: ['fw-02'],
    hosts: {
      'fw-01': ['stopped in run', false, 'unknown'],
      'fw-02': ['unreachable', false, 'unknown'],
      'fw-03': ['stopped in run', false, 'unknown'],
    },
  },
  {
    name: 'any_errors_fatal and a host that fails',
    file: 'fatal-fails',
    rc: 2,
    doc: flow([run, verify]),
    files: { 'site.yml': play(task('a1', 'true') + task('a2', failsOn('fw-02')), fatal) },
    hosts: {
      'fw-01': ['stopped in run', false, 'unknown'],
      'fw-02': ['failed', false, 'unknown'],
      'fw-03': ['stopped in run', false, 'unknown'],
    },
  },
  {
    name: 'a run_once task that fails takes every host of its play with it',
    file: 'once-fails',
    rc: 2,
    doc: flow([run, verify]),
    files: { 'site.yml': play(task('a1', 'true') + task('a2', 'false', 4, 'run_once: true')) },
    hosts: {
      'fw-01': ['failed', false, 'unknown'],
      'fw-02': ['stopped in run', false, 'unknown'],
      'fw-03': ['stopped in run', false, 'unknown'],
    },
  },
  {
    name: 'one host fails without any_errors_fatal: the others go on, hosts the flow is not for too',
    file: 'plain-fails',
    rc: 2,
    doc: flow([run, verify]),
    files: { 'site.yml': play(task('a1', 'true') + task('a2', failsOn('fw-02')), '', 'all') },
    hosts: {
      'sw-edge-01': ['changed', true, 'unknown'],
      'sw-edge-02': ['changed', true, 'unknown'],
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['failed', false, 'unknown'],
      'fw-03': ['changed', true, 'verified'],
    },
  },
  {
    name: 'one host in each batch, one cannot be reached: the batches after it never start',
    file: 'serial-dead',
    rc: 4,
    doc: flow([run, verify]),
    files: {
      'site.yml': play(task('a1', 'true'), '  serial: 1\n  max_fail_percentage: 0\n'),
    },
    dead: ['fw-02'],
    hosts: {
      'fw-01': ['stopped in run', false, 'unknown'],
      'fw-02': ['unreachable', false, 'unknown'],
      'fw-03': ['not reached', false, 'none expected'],
    },
  },
  {
    name: 'a failure percentage, and a host that cannot be reached: it does not count, the others go on',
    file: 'percent-dead',
    rc: 4,
    doc: flow([run, verify]),
    files: { 'site.yml': play(task('a1', 'true'), '  max_fail_percentage: 0\n') },
    dead: ['fw-02'],
    hosts: {
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['unreachable', false, 'unknown'],
      'fw-03': ['changed', true, 'verified'],
    },
  },
  {
    name: 'fewer hosts fail than the percentage lets: the others go on, hosts the flow is not for too',
    file: 'percent-under',
    rc: 2,
    doc: flow([run, verify]),
    files: {
      'site.yml': play(
        task('a1', failsOn('fw-02')) + task('a2', 'true'),
        '  max_fail_percentage: 50\n',
        'all',
      ),
    },
    hosts: {
      'sw-edge-01': ['changed', true, 'unknown'],
      'sw-edge-02': ['changed', true, 'unknown'],
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['failed', false, 'unknown'],
      'fw-03': ['changed', true, 'verified'],
    },
  },
  {
    name: 'more hosts fail than the percentage lets: Ansible gives up on the others too',
    file: 'percent-over',
    rc: 2,
    doc: flow([run, verify]),
    files: {
      'site.yml': play(
        task('a1', failsOn('fw-02')) + task('a2', 'true'),
        '  max_fail_percentage: 10\n',
      ),
    },
    hosts: {
      'fw-01': ['stopped in run', false, 'unknown'],
      'fw-02': ['failed', false, 'unknown'],
      'fw-03': ['stopped in run', false, 'unknown'],
    },
  },
  {
    // Ansible runs the rescue for every host and counts no failure, then goes on with one only.
    name: 'any_errors_fatal and a rescue: the hosts that had not failed are left behind',
    file: 'fatal-rescued',
    rc: 2,
    doc: flow([run, verify]),
    files: {
      'site.yml': play(block(task('test', failsOn('fw-02'), 8), task('undo', 'true', 8)), fatal),
    },
    hosts: {
      'fw-01': ['stopped in run', false, 'unknown'],
      'fw-02': ['changed', true, 'verified'],
      'fw-03': ['stopped in run', false, 'unknown'],
    },
  },
  {
    name: 'the playbook rescues its own failure and goes on',
    file: 'rescued',
    doc: flow([run, verify]),
    files: {
      'site.yml': play(
        block(
          task('new', 'true', 8) + task('test', failsOn('fw-02'), 8),
          task('undo', 'true', 8),
          task('tidy', 'true', 8),
        ),
      ),
    },
    hosts: {
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['changed', true, 'verified'],
      'fw-03': ['changed', true, 'verified'],
    },
    passed: true,
  },
  {
    name: 'a rescued failure, then one that nothing rescues: the last one is why it failed',
    file: 'rescued-then-fails',
    rc: 2,
    doc: flow([run, verify]),
    files: {
      'site.yml': play(
        block(task('test', failsOn('fw-02'), 8), task('undo', 'true', 8)) +
          task('later', `echo the later one >&2; ${failsOn('fw-02')}`),
      ),
    },
    hosts: {
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['failed', false, 'unknown'],
      'fw-03': ['changed', true, 'verified'],
    },
  },
  {
    name: 'a rescue that fails, and an always after it: the host failed',
    file: 'rescue-fails',
    rc: 2,
    doc: flow([run, verify]),
    files: {
      'site.yml': play(
        block(
          task('test', failsOn('fw-02'), 8),
          `        - ansible.builtin.fail: { msg: undone }${E}`,
          `${task('tidy', 'true', 8)}        - ansible.builtin.group_by: { key: tidied }${E}`,
        ),
      ),
    },
    hosts: {
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['failed', false, 'unknown'],
      'fw-03': ['changed', true, 'verified'],
    },
  },
  {
    name: 'the playbook clears the failure and goes on',
    file: 'cleared',
    doc: flow([run, verify]),
    files: {
      'site.yml':
        play(
          `${task('a1', 'true')}${task('a2', failsOn('fw-02'))}    - ansible.builtin.meta: clear_host_errors${E}`,
        ) + play(task('b1', 'true')),
    },
    hosts: {
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['changed', true, 'verified'],
      'fw-03': ['changed', true, 'verified'],
    },
    passed: true,
  },
  {
    name: 'a reboot with ignore_unreachable: the host answers again',
    file: 'reboot',
    doc: flow([run, verify]),
    files: {
      'site.yml': play(
        `${task('firmware', 'true')}${task('reboot', '/lab/reboot {{ ansible_host }}', 4, 'ignore_unreachable: true')}    - ansible.builtin.wait_for_connection: { timeout: 30, delay: 1, sleep: 1 }${E}${task('after', 'true')}`,
      ),
    },
    hosts: {
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['changed', true, 'verified'],
      'fw-03': ['changed', true, 'verified'],
    },
    passed: true,
  },
  {
    name: 'a reboot at the end of a role, and nothing asks the host again',
    file: 'reboot-last',
    doc: flow([{ key: 'boot', impl: role('boot') }]),
    files: {
      'roles/boot/tasks/main.yml': task(
        'reboot',
        '/lab/reboot {{ ansible_host }}',
        0,
        'ignore_unreachable: true',
      ),
    },
    hosts: {
      'fw-01': ['unreachable', false, 'unknown'],
      'fw-02': ['unreachable', false, 'unknown'],
      'fw-03': ['unreachable', false, 'unknown'],
    },
  },
  {
    name: 'a play with ignore_unreachable: the host that never answers did not go well',
    file: 'ignored-dead',
    doc: flow([run]),
    files: {
      'site.yml': play(
        `${task('i1', 'true')}    - ansible.builtin.debug: { msg: on the controller }${E}    - ansible.builtin.group_by: { key: seen }${E}`,
        '  ignore_unreachable: true\n',
      ),
    },
    dead: ['fw-02'],
    hosts: {
      'fw-01': ['changed', true, 'unknown'],
      'fw-02': ['unreachable', false, 'unknown'],
      'fw-03': ['changed', true, 'unknown'],
    },
  },
  {
    name: 'a role that rescues its own failure',
    file: 'role-rescued',
    doc: flow([{ key: 'apply', impl: role('apply') }, verify]),
    files: {
      'roles/apply/tasks/main.yml': `- block:${E}${task('new', failsOn('fw-02'), 4)}  rescue:${E}${task('undo', 'true', 4)}`,
    },
    hosts: {
      'fw-01': ['changed', true, 'verified'],
      'fw-02': ['changed', true, 'verified'],
      'fw-03': ['changed', true, 'verified'],
    },
    passed: true,
  },
  {
    name: 'a step on hosts of its own fails on one of them',
    file: 'target-fails',
    rc: 2,
    doc: flow([
      {
        key: 'drain',
        impl: sh(failsOn('sw-edge-01')),
        settings: { inventory_target: 'core' },
      },
      { key: 'apply', impl: sh('true') },
    ]),
    hosts: {
      'fw-01': ['failed at drain', false, 'none expected'],
      'fw-02': ['failed at drain', false, 'none expected'],
      'fw-03': ['failed at drain', false, 'none expected'],
      'sw-edge-01': ['failed at drain', false, 'unknown'],
      'sw-edge-02': ['changed', true, 'unknown'],
    },
    error: { 'fw-01': /sw-edge-01/ },
  },
  {
    name: 'a step on hosts of its own cannot reach one of them',
    file: 'target-dead',
    rc: 2,
    doc: flow([
      { key: 'apply', impl: sh('true') },
      { key: 'undrain', impl: sh('true'), settings: { inventory_target: 'core' } },
    ]),
    dead: ['sw-edge-01'],
    hosts: {
      'fw-01': ['failed at undrain', false, 'unknown'],
      'fw-02': ['failed at undrain', false, 'unknown'],
      'fw-03': ['failed at undrain', false, 'unknown'],
      'sw-edge-01': ['unreachable', false, 'unknown'],
      'sw-edge-02': ['changed', true, 'unknown'],
    },
    error: { 'fw-01': /sw-edge-01/ },
  },
  {
    name: 'a step on hosts of its own goes well on them',
    file: 'target-well',
    doc: flow([
      { key: 'drain', impl: sh('true'), settings: { inventory_target: 'core' } },
      { key: 'apply', impl: sh('true') },
    ]),
    hosts: {
      'fw-01': ['changed', true, 'unknown'],
      'fw-02': ['changed', true, 'unknown'],
      'fw-03': ['changed', true, 'unknown'],
      'sw-edge-01': ['changed', true, 'unknown'],
      'sw-edge-02': ['changed', true, 'unknown'],
    },
    passed: true,
  },
  {
    name: 'a check run skips a shell step',
    file: 'check-shell',
    mode: 'check',
    doc: flow([{ key: 'one', impl: sh('true') }]),
    hosts: {
      'fw-01': ['went well', true, 'unknown'],
      'fw-02': ['went well', true, 'unknown'],
      'fw-03': ['went well', true, 'unknown'],
    },
    passed: true,
  },
  {
    name: 'a check run skips a loop of commands, also one that hides its output',
    file: 'check-loop',
    mode: 'check',
    doc: flow([
      { key: 'one', impl: sh('echo {{ item }}', { loop: [1, 2] }) },
      { key: 'two', impl: sh('true', { no_log: true }) },
    ]),
    hosts: {
      'fw-01': ['went well', true, 'unknown'],
      'fw-02': ['went well', true, 'unknown'],
      'fw-03': ['went well', true, 'unknown'],
    },
    passed: true,
  },
  {
    name: 'a check run skips a module that cannot check',
    file: 'check-unsupported',
    mode: 'check',
    doc: flow([{ key: 'one', impl: { kind: 'module', ref: 'set_banner', params: {} } }]),
    files: {
      'library/set_banner.py':
        'from ansible.module_utils.basic import AnsibleModule\n\nmodule = AnsibleModule(argument_spec={})\nmodule.exit_json(changed=True)\n',
    },
    hosts: {
      'fw-01': ['went well', true, 'unknown'],
      'fw-02': ['went well', true, 'unknown'],
      'fw-03': ['went well', true, 'unknown'],
    },
    passed: true,
  },
  {
    name: 'a check run of a playbook that pings, then runs a command',
    file: 'check-ping-shell',
    mode: 'check',
    doc: flow([run]),
    files: { 'site.yml': play(`    - ansible.builtin.ping:${E}${task('a1', 'true')}`) },
    hosts: {
      'fw-01': ['went well', true, 'unknown'],
      'fw-02': ['went well', true, 'unknown'],
      'fw-03': ['went well', true, 'unknown'],
    },
    passed: true,
  },
  {
    name: 'a check run of a module that can check, and steps their `when` leaves out',
    file: 'check-when',
    mode: 'check',
    doc: flow([
      { key: 'one', impl: mod('file', { path: '/tmp', state: 'directory' }) },
      { key: 'two', impl: sh('true', { when: 'false' }) },
      { key: 'three', impl: sh('echo {{ item }}', { when: 'false', loop: [1, 2] }) },
    ]),
    hosts: {
      'fw-01': ['not changed', true, 'none expected'],
      'fw-02': ['not changed', true, 'none expected'],
      'fw-03': ['not changed', true, 'none expected'],
    },
    passed: true,
  },
];
