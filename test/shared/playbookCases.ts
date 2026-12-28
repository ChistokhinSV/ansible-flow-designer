// Playbooks whose hosts part ways: ansible-playbook and the flow imported from each must do the same
// work on the same hosts (test/engine/importPlays.test.ts). Every task that counts adds a line to a
// log of its host.

export interface PlaybookCase {
  name: string;
  playbook: string;
  /** More arguments of both runs, such as a limit. */
  args?: string;
  /** Work of the playbook's run that the flow's leaves out on purpose, or adds: the flow's logs. */
  flow?: Record<string, string[]>;
  /** What every case must show, so that two runs that do nothing are no success. */
  logs: Record<string, string[]>;
  /** What the run view says of each host of the flow's run. */
  said?: Record<string, string>;
}

const does = (word: string, more = '') =>
  `- {name: "${word}", ansible.builtin.shell: "echo ${word} >> {{ out }}/{{ inventory_hostname }}"${more}}`;
const lines = (indent: number, list: string[]) =>
  list.map((l) => `${' '.repeat(indent)}${l}\n`).join('');

/** A change window: h2 fails the check behind the change; a rollback, then the lock comes off. */
const window = (keywords: string[], check = "inventory_hostname != 'h2'") =>
  `- name: Change window\n  hosts: all\n  gather_facts: false\n${lines(2, keywords)}  tasks:\n    - name: Change\n      block:\n${lines(
    8,
    [does('apply'), `- {name: Verify, ansible.builtin.assert: {that: "${check}"}}`, does('commit')],
  )}      rescue:\n${lines(8, [does('rollback')])}      always:\n${lines(8, [does('unlock')])}${lines(
    4,
    [does('report')],
  )}`;
const good = ['apply', 'commit', 'unlock', 'report'];
const back = ['apply', 'rollback', 'unlock', 'report'];

export const PLAYBOOK_CASES: PlaybookCase[] = [
  {
    name: 'any_errors_fatal: one failed host rolls all of them back',
    playbook: window(['any_errors_fatal: true']),
    logs: { h1: back, h2: back, h3: back, h4: back },
  },
  {
    name: 'max_fail_percentage: a rescued failure is not counted, the failed host rolls back',
    playbook: window(['max_fail_percentage: 10']),
    logs: { h1: good, h2: back, h3: good, h4: good },
  },
  {
    name: 'neither: only the failed host rolls back',
    playbook: window([]),
    logs: { h1: good, h2: back, h3: good, h4: good },
  },
  {
    name: 'any_errors_fatal in batches: the batches behind the failure do not start the change',
    playbook: window(['any_errors_fatal: true', 'serial: 2']),
    logs: { h1: back, h2: back, h3: good, h4: good },
    // Each step takes all batches: h3 and h4 had the change when h2 failed its check.
    flow: { h1: back, h2: back, h3: back, h4: back },
  },
];
