// AFD-566: a flow with a playbook step beside another branch that rolls its host back. In Ansible a
// playbook whose hosts all fail ends the run, and that rollback with it.
const ID = (n: number) => `01M6GPM979RJPCDJ0XFF22G${String(n).padStart(3, '0')}`.replace(/0/g, 'B');

/** One task that fails as the test asks, and one that fails for everybody from one host. */
export const UPGRADE = `- name: Upgrade
  hosts: "{{ afd_hosts }}"
  gather_facts: false
  tasks:
    - name: Check the image
      ansible.builtin.command: "true"
      run_once: true
      failed_when: fail_once | default(false) | bool
    - name: Install the image
      ansible.builtin.command: "true"
      failed_when: inventory_hostname in (fail_install | default([]))
`;

/** fw-01 beside the others: `upgrade` (the playbook) with a recovery, and \`change\`, which fails, with a rollback. */
export function playbookFlow(params = '', inputs = ''): string {
  const step = (n: number, key: string, more: string) =>
    `- {id: ${ID(n)}, key: ${key}, title: ${key}, ${more}}`;
  const say = (n: number, key: string) =>
    step(
      n,
      key,
      `type: task, impl: {kind: module, ref: ansible.builtin.debug, params: {msg: "RAN ${key} {{ inventory_hostname }}"}}`,
    );
  const wires: [number, string, number][] = [
    [1, 'ok_hosts', 2],
    [2, 'true', 3],
    [2, 'false', 5],
    [3, 'ok_hosts', 7],
    [3, 'failed_hosts', 4],
    [4, 'ok_hosts', 8],
    [5, 'ok_hosts', 7],
    [5, 'failed_hosts', 6],
    [6, 'ok_hosts', 8],
  ];
  return [
    'schema_version: 2',
    'flow:',
    '  id: 01M6GPM95NZM7QW2BDFB073CNN',
    '  key: upgrade-site',
    '  name: Upgrade the site',
    '  version: 1',
    '  policy: {fail_ports: stop}',
    '  inputs:',
    '    devices: {type: host_list, required: true, targets: true}',
    '    release: {type: string, default: "9.3"}',
    'nodes:',
    step(1, 'start', 'type: start'),
    step(2, 'sites', `type: decision, condition: "inventory_hostname != 'fw-01'"`),
    step(
      3,
      'upgrade',
      `type: task, ${inputs ? `inputs: {${inputs}}, ` : ''}impl: {kind: playbook, ref: playbooks/upgrade.yml${params ? `, params: ${params}` : ''}}`,
    ),
    say(4, 'recover'),
    step(
      5,
      'change',
      'type: task, impl: {kind: module, ref: ansible.builtin.fail, params: {msg: broken}}',
    ),
    say(6, 'rollback'),
    step(7, 'done', 'type: end, outcome: success'),
    step(8, 'failed', 'type: end, outcome: failed'),
    'edges:',
    ...wires.map(
      ([a, port, b], i) =>
        `- {id: ${ID(50 + i)}, from: {node: ${ID(a)}, port: "${port}"}, to: {node: ${ID(b)}, port: in}}`,
    ),
    '',
  ].join('\n');
}
