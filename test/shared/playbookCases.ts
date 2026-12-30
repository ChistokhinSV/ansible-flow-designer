// Playbooks whose hosts part ways: ansible-playbook and the flow imported from each must do the same
// work on the same hosts (test/engine/importPlays.test.ts). Every task that counts adds a line to a
// log of its host.

export interface PlaybookCase {
  name: string;
  playbook: string;
  /** Files beside it, by path: roles. */
  files?: Record<string, string>;
  /** What the flow runs on: the hosts of the first play (default: all). */
  devices?: string;
  /** More arguments of both runs, such as a limit. */
  args?: string;
  /** Work of the playbook's run that the flow's leaves out on purpose, or adds: the flow's logs. */
  flow?: Record<string, string[]>;
  /** What every case must show, so that two runs that do nothing are no success. */
  logs: Record<string, string[]>;
  /** What the run view says of each host of the flow's run. */
  said?: Record<string, string>;
  /** What the run view says of the play the flow passed over; no play is, without it. */
  over?: string;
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

/** Plays on the web hosts, then on others, then on the web hosts again. */
const plays = (hosts: string, first = '') =>
  [
    ['Web', 'web', 'one'],
    ['Others', hosts, 'two'],
    ['Web again', 'web', 'three'],
  ]
    .map(
      ([name, on, word], i) =>
        `- name: ${name}\n  hosts: "${on}"\n  gather_facts: false\n${i === 1 ? first : ''}  tasks:\n    ${does(word as string)}\n    ${does(`${word}b`)}\n`,
    )
    .join('');
const both = ['one', 'oneb', 'three', 'threeb'];
const other = ['two', 'twob'];

const play = (name: string, on: string, tasks: string[], keywords: string[] = []) =>
  `- name: ${name}\n  hosts: "${on}"\n  gather_facts: false\n${lines(2, keywords)}  tasks:\n${lines(4, tasks)}`;
/** The host says its own name: a value of another host shows. */
const look =
  '- {name: Look, ansible.builtin.shell: "echo v-{{ inventory_hostname }}", register: seen}';
const tell =
  '- {name: Tell, ansible.builtin.shell: "echo {{ seen.stdout }} >> {{ out }}/{{ inventory_hostname }}"}';
const notOn = (host: string, more = '') =>
  `- {name: Check, ansible.builtin.shell: "test {{ inventory_hostname }} != ${host}"${more}}`;
const onlyH1 = "seen.stdout == 'v-h1'";

/** AFD-562: a play on the web hosts between two on all, whose hosts part ways in it. */
const between = (tasks: string[], keywords: string[] = [], on = 'web') =>
  play('First', 'all', [does('a')]) +
  play('Web', on, tasks, keywords) +
  play('Last', 'all', [does('z')]);
const rest = { h3: ['a', 'z'], h4: ['a', 'z'] };

/** Does it, and fails on that host. */
const doesBut = (word: string, host: string) =>
  `- {name: "${word}", ansible.builtin.shell: "echo ${word} >> {{ out }}/{{ inventory_hostname }}; test {{ inventory_hostname }} != ${host}"}`;
const IN_ROLE = '- {name: Up, ansible.builtin.include_role: {name: up}}';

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
  ...[doesBut('a', 'h2'), IN_ROLE].map((task, i) => ({
    name: `max_fail_percentage in batches: a batch over it stops the ones behind${i ? ', in a role' : ''} (AFD-562)`,
    playbook: play('Roll out', 'all', [task], ['serial: 2', 'max_fail_percentage: 49']),
    ...(i ? { files: { 'roles/up/tasks/main.yml': `${doesBut('a', 'h2')}\n` } } : {}),
    logs: { h1: ['a'], h2: ['a'] },
  })),
  {
    name: 'max_fail_percentage in batches: the second of four, in a role (AFD-562)',
    playbook: play('Roll out', 'all', [IN_ROLE], ['serial: 1', 'max_fail_percentage: 49']),
    files: { 'roles/up/tasks/main.yml': `${doesBut('a', 'h2')}\n` },
    logs: { h1: ['a'], h2: ['a'] },
  },
  {
    name: 'max_fail_percentage in batches: each batch counts for itself (AFD-562)',
    playbook: play(
      'Roll out',
      'all',
      [doesBut('a', 'h1'), does('z')],
      ['serial: "50%"', 'max_fail_percentage: 50'],
    ),
    logs: { h1: ['a'], h2: ['a', 'z'], h3: ['a', 'z'], h4: ['a', 'z'] },
  },
  {
    name: 'max_fail_percentage in batches: the last batch is over it (AFD-562)',
    playbook: play(
      'Roll out',
      'all',
      [doesBut('a', 'h4'), does('z')],
      ['serial: 3', 'max_fail_percentage: 60'],
    ),
    logs: { h1: ['a', 'z'], h2: ['a', 'z'], h3: ['a', 'z'], h4: ['a'] },
    // Each step takes all batches: the run stops at the first one.
    flow: { h1: ['a'], h2: ['a'], h3: ['a'], h4: ['a'] },
  },
  {
    name: 'a play on other hosts runs on them',
    playbook: plays('db'),
    devices: 'web',
    logs: { h1: both, h2: both, h3: other, h4: other },
  },
  {
    name: 'a play whose hosts the limit leaves out is passed over',
    playbook: plays('db'),
    devices: 'web',
    args: '--limit web',
    logs: { h1: both, h2: both },
    over: 'Passed over: the hosts of db are left out of this run',
  },
  {
    name: 'a play on a group the inventory does not have is passed over, and named',
    playbook: plays('dbb'),
    devices: 'web',
    logs: { h1: both, h2: both },
    over: 'Passed over: dbb matches no host in the inventory',
  },
  {
    name: 'a pattern with an exclusion of the hosts that arrive',
    playbook: plays('all:!web:!h3'),
    devices: 'web',
    logs: { h1: both, h2: both, h4: other },
  },
  {
    name: 'a limit that leaves some of the hosts',
    playbook: plays('db'),
    devices: 'web',
    args: '--limit web,h3',
    logs: { h1: both, h2: both, h3: other },
  },
  {
    name: 'own hosts: each has the value it registered, and its own when',
    playbook: between([look, tell, does('up', `, when: "${onlyH1}"`)]),
    logs: { h1: ['a', 'v-h1', 'up', 'z'], h2: ['a', 'v-h2', 'z'], ...rest },
  },
  {
    name: 'own hosts: end_host ends the play for that host only',
    playbook: between([
      look,
      `- {name: Leave, ansible.builtin.meta: end_host, when: "${onlyH1}"}`,
      does('up'),
    ]),
    logs: { h1: ['a', 'z'], h2: ['a', 'up', 'z'], ...rest },
  },
  ...[[], [', tags: [install]']].map(
    ([tags = '']): PlaybookCase => ({
      name: `own hosts: a role that ends a host itself does not fail it${tags && ', with a tag'} (AFD-560)`,
      playbook: between([
        `- {name: Upgrade, ansible.builtin.include_role: {name: upgrade}${tags}}`,
        does('up'),
      ]),
      files: {
        'roles/upgrade/tasks/main.yml': `- {name: Already there, ansible.builtin.meta: end_host, when: inventory_hostname == 'h1'}\n${does('new')}\n`,
      },
      logs: { h1: ['a', 'z'], h2: ['a', 'new', 'up', 'z'], ...rest },
      said: { h1: 'changed', h2: 'changed', h3: 'changed', h4: 'changed' },
    }),
  ),
  {
    name: 'own hosts: end_play asks one host and ends it for all',
    playbook: between([
      look,
      `- {name: Leave, ansible.builtin.meta: end_play, when: "${onlyH1}"}`,
      does('up'),
    ]),
    logs: { h1: ['a', 'z'], h2: ['a', 'z'], ...rest },
  },
  {
    name: 'own hosts: only the failed host rolls back',
    playbook: between([
      `- name: Change\n      block:\n${lines(8, [does('up'), notOn('h1'), does('ok')]).trimEnd()}\n      rescue:\n${lines(8, [does('back')]).trimEnd()}\n      always:\n${lines(8, [does('unlock')]).trimEnd()}`,
      does('b'),
    ]),
    logs: {
      h1: ['a', 'up', 'back', 'unlock', 'b', 'z'],
      h2: ['a', 'up', 'ok', 'unlock', 'b', 'z'],
      ...rest,
    },
  },
  {
    name: 'own hosts: one fails, the others go on and the later play is without it',
    playbook: between([notOn('h1'), does('b')]),
    logs: { h1: ['a'], h2: ['a', 'b', 'z'], ...rest },
    said: { h1: 'failed at Check', h2: 'changed', h3: 'changed', h4: 'changed' },
  },
  {
    name: 'own hosts: all of them fail, and the playbook ends',
    playbook: between([notOn('h1'), notOn('h2'), does('b')]),
    logs: { h1: ['a'], h2: ['a'], h3: ['a'], h4: ['a'] },
  },
  {
    name: 'own hosts: over max_fail_percentage the playbook ends',
    playbook: between([notOn('h1'), does('b')], ['max_fail_percentage: 20']),
    logs: { h1: ['a'], h2: ['a'], h3: ['a'], h4: ['a'] },
  },
  {
    name: 'own hosts: an ignored failure is the failed host’s own',
    playbook: between([
      notOn('h1', ', register: r, ignore_errors: true'),
      does('fix', ', when: r is failed'),
      does('b'),
    ]),
    logs: { h1: ['a', 'fix', 'b', 'z'], h2: ['a', 'b', 'z'], ...rest },
  },
  {
    name: 'own hosts: a handler runs on the host that changed',
    playbook: `${play('First', 'all', [does('a')])}${play('Web', 'web', [
      does('set', ', changed_when: "inventory_hostname == \'h2\'", notify: Restart'),
    ])}  handlers:\n    ${does('Restart')}\n`,
    logs: { h1: ['a', 'set'], h2: ['a', 'set', 'Restart'], h3: ['a'], h4: ['a'] },
  },
  {
    name: 'own hosts: a host that failed in an earlier play is not worked on again',
    playbook:
      play('First', 'all', [does('s'), notOn('h1'), does('a')]) + play('Web', 'web', [does('b')]),
    logs: { h1: ['s'], h2: ['s', 'a', 'b'], h3: ['s', 'a'], h4: ['s', 'a'] },
  },
  {
    name: 'own hosts: none of them arrived, one fails',
    playbook:
      play('Here', 'localhost', [does('here')]) +
      play('Web', 'web', [does('w'), notOn('h1'), does('once', ', run_once: true'), does('b')]) +
      play('Rest', 'all:!ungrouped', [does('z')]),
    devices: 'localhost',
    logs: { h1: ['w'], h2: ['w', 'once', 'b', 'z'], h3: ['z'], h4: ['z'], localhost: ['here'] },
    said: {
      h1: 'failed at Check',
      h2: 'changed',
      h3: 'changed',
      h4: 'changed',
      localhost: 'changed',
    },
  },
];
