// AFD-483, 484, 487, 488, 497: small flows whose runs once read better than they went, each with
// the words its hosts must read. The events of a real run of each (Ansible with the afd_events
// callback, the hosts on local connections) are kept in test/fixtures/effects, so the words are
// held against what Ansible says and not against what a test makes up.
import type { FlowDocument, FlowNode, ImplBinding } from '../../src/core/flow/types';
import type { Effect } from '../../src/core/run/effect';
import type { Recovery } from '../../src/core/run/outcome';

export type Step = Omit<FlowNode, 'id' | 'type' | 'title' | 'key'> & {
  key: string;
  /** Steps of a subflow; each goes on to the next by ok_hosts. */
  steps?: Step[];
  /** The hosts of a subflow leave it as failed, however its last step went. */
  leavesAsFailed?: boolean;
  /** The step a failure goes on to, on the same level. */
  fails?: string;
};

/** Per host: its effect, and its recovery when a rollback ran for it. */
type Words = [Effect, Recovery?];

export interface EffectCase {
  name: string;
  /** The recorded run: test/fixtures/effects/<file>.jsonl. */
  file: string;
  mode?: 'check' | 'real';
  doc: FlowDocument;
  /** The recording keeps the events before this task's result: the run was cut off inside it. */
  cutAt?: string;
  hosts: Record<string, Words>;
}

const all = (...words: Words): Record<string, Words> => ({
  'fw-01': words,
  'fw-02': words,
  'fw-03': words,
});

export const sh = (cmd: string, keywords?: Record<string, unknown>): ImplBinding => ({
  kind: 'module',
  ref: 'ansible.builtin.shell',
  params: { cmd },
  ...(keywords ? { keywords } : {}),
});
export const mod = (
  ref: string,
  params: Record<string, unknown> = {},
  keywords?: Record<string, unknown>,
): ImplBinding => ({
  kind: 'module',
  ref: `ansible.builtin.${ref}`,
  params,
  ...(keywords ? { keywords } : {}),
});
export const role = (ref: string, keywords?: Record<string, unknown>): ImplBinding => ({
  kind: 'role',
  ref,
  ...(keywords ? { keywords } : {}),
});
export const playbook = (ref: string): ImplBinding => ({ kind: 'playbook', ref });

let last = 0;
const id = () => `01JW${String(++last).padStart(22, '0')}`;

/** A flow of steps in a row, ending at Done; a failure goes where `fails` says, else to Failed. */
export function flow(steps: Step[]): FlowDocument {
  last = 0;
  const level = (list: Step[], inner: boolean) => {
    const nodes: FlowNode[] = [];
    const edges: FlowDocument['edges'] = [];
    const wire = (from: string, port: string, to: string) =>
      edges.push({ id: id(), from: { node: from, port }, to: { node: to, port: 'in' } });
    for (const { steps: own, fails: _, leavesAsFailed, ...rest } of list) {
      const sub = own ? level(own, true) : undefined;
      nodes.push({
        id: id(),
        type: sub ? 'subflow' : 'task',
        title: rest.key,
        status: rest.impl || sub ? 'implemented' : 'draft',
        ...rest,
        ...(sub
          ? {
              subflow: {
                nodes: sub.nodes,
                edges: sub.edges,
                boundary: {
                  in: sub.nodes[0]?.id,
                  outputs: leavesAsFailed
                    ? {
                        failed_hosts: ['ok_hosts', 'failed_hosts'].map((port) => ({
                          node: sub.nodes.at(-1)?.id,
                          port,
                        })),
                      }
                    : { ok_hosts: [{ node: sub.nodes.at(-1)?.id, port: 'ok_hosts' }] },
                },
              },
            }
          : {}),
      } as FlowNode);
    }
    const ends = inner
      ? undefined
      : {
          start: { id: id(), key: 'start', type: 'start', title: 'Start' } as FlowNode,
          done: {
            id: id(),
            key: 'done',
            type: 'end',
            title: 'Done',
            outcome: 'success',
          } as FlowNode,
          failed: {
            id: id(),
            key: 'failed',
            type: 'end',
            title: 'Failed',
            outcome: 'failed',
          } as FlowNode,
        };
    if (ends) wire(ends.start.id, 'ok_hosts', nodes[0]?.id as string);
    const byKey = (key: string) => nodes.find((n) => n.key === key)?.id as string;
    list.forEach((s, i) => {
      const at = nodes[i]?.id as string;
      const next = nodes[i + 1]?.id ?? ends?.done.id;
      if (next) wire(at, 'ok_hosts', next);
      if (s.fails) wire(at, 'failed_hosts', byKey(s.fails));
      else if (ends) wire(at, 'failed_hosts', ends.failed.id);
    });
    return { nodes: ends ? [ends.start, ...nodes, ends.done, ends.failed] : nodes, edges };
  };
  const top = level(steps, false);
  return {
    schema_version: 2,
    flow: {
      id: '01JW9999999999999999999999',
      key: 'effects',
      name: 'Effects',
      version: 1,
      inputs: { devices: { type: 'host_list', required: true, targets: true } },
    },
    ...top,
  } as FlowDocument;
}

const change = (key = 'change', over: Partial<Step> = {}): Step => ({
  key,
  impl: sh('true'),
  ...over,
});
/** Changes the host and fails, for the rollback `to`. */
const breaks = (to = 'undo'): Step => ({ key: 'break', impl: sh('false'), fails: to });
const undo = (key = 'undo', over: Partial<Step> = {}): Step => ({
  key,
  purpose: 'rollback',
  impl: sh('true'),
  ...over,
});
const checks = (what: 'change' | 'recovery', over: Partial<Step> = {}): Step => ({
  key: 'check',
  ...(what === 'change' ? { verifies_change: true } : { verifies_recovery: true }),
  impl: sh('true'),
  ...over,
});
const inside = (impl: ImplBinding = sh('true')) => ({
  impl: undefined,
  steps: [{ key: 'probe', impl }],
});
/** A module that says whether it changed the host: here it always did. */
const touch = (keywords?: Record<string, unknown>) =>
  mod('file', { path: '/tmp/afd-x', state: 'touch' }, keywords);
const look = () => mod('stat', { path: '/tmp' });
/** A step that is only a stop on the way: `break` needs a step whose ok_hosts lead past it. */
const recovery = (over: Partial<Step>, more: Step[] = []) =>
  flow([breaks(), undo(), checks('recovery', over), ...more]);

export const EFFECT_CASES: EffectCase[] = [
  // What did go well still says so.
  {
    name: 'a change, then a check that passed',
    file: 'change-checked',
    doc: flow([change(), checks('change')]),
    hosts: all('verified'),
  },
  {
    name: 'a change left running in the background, then a check that passed',
    file: 'change-background',
    doc: flow([{ key: 'change', impl: sh('sleep 1', { async: 60, poll: 0 }) }, checks('change')]),
    hosts: all('unknown'),
  },
  {
    name: 'a change in the background that the run waited for, then a check that passed',
    file: 'background-awaited',
    doc: flow([{ key: 'change', impl: role('awaited') }, checks('change')]),
    hosts: all('verified'),
  },
  {
    name: 'a rollback, then a check that passed',
    file: 'rollback-checked',
    doc: recovery({}),
    hosts: all('verified', 'verified'),
  },
  {
    name: 'a check that is a subflow, after the change',
    file: 'subflow-checked',
    doc: flow([change(), checks('change', inside())]),
    hosts: all('verified'),
  },
  {
    name: 'a check that is a role, after the rollback',
    file: 'role-checked',
    doc: recovery({ impl: role('looks') }),
    hosts: all('verified', 'verified'),
  },
  {
    name: 'a check that is a playbook, after a playbook that changed the hosts',
    file: 'playbook-checked',
    doc: flow([
      change('change', { impl: playbook('playbooks/all.yml') }),
      checks('change', { impl: playbook('playbooks/all.yml') }),
    ]),
    hosts: all('verified'),
  },
  {
    name: 'modules, a role and a fact step that report no change',
    file: 'nothing-changed',
    doc: flow([
      change('facts', { impl: mod('setup', { gather_subset: ['!all', '!min'] }) }),
      change('change', { impl: mod('file', { path: '/tmp', state: 'directory' }) }),
      change('quiet', { impl: role('unchanged') }),
    ]),
    hosts: all('none expected'),
  },
  {
    name: 'a rolling subflow that changes and then checks',
    file: 'rolling-checked',
    doc: flow([{ key: 'batches', settings: { rolling: 1 }, steps: [change(), checks('change')] }]),
    hosts: all('verified'),
  },
  // AFD-483
  {
    name: 'a second rollback cut off after the check',
    file: 'rollback-cut',
    doc: recovery({}, [undo('undo_more')]),
    cutAt: '[undo_more] undo_more',
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a second change cut off after the check',
    file: 'change-cut',
    doc: flow([change(), checks('change'), change('more')]),
    cutAt: '[more] more',
    hosts: all('unknown'),
  },
  {
    name: 'a recovery check that is a subflow and ran before the rollback',
    file: 'subflow-before-rollback',
    doc: flow([change(), checks('recovery', inside()), breaks(), undo()]),
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a change after a check that is a subflow',
    file: 'change-after-subflow',
    doc: flow([change(), checks('change', inside()), change('more')]),
    hosts: all('unknown'),
  },
  {
    name: 'a recovery check that failed and ignored it',
    file: 'recovery-ignored',
    doc: recovery({ impl: sh('exit 3', { ignore_errors: true }) }),
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a check inside a subflow that failed and ignored it',
    file: 'change-ignored',
    doc: flow([change(), checks('change', inside(sh('exit 3', { ignore_errors: true })))]),
    hosts: all('unknown'),
  },
  // AFD-509: a check that changed the host itself.
  {
    name: 'a check that changes the host, and nothing else',
    file: 'check-changes',
    doc: flow([checks('change', { impl: touch() })]),
    hosts: all('unknown'),
  },
  {
    name: 'a change, then a check that changes the host again',
    file: 'change-check-changes',
    doc: flow([change(), checks('change', { impl: touch() })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check whose module changes the host and is told to say it did not',
    file: 'check-changes-quietly',
    doc: flow([change(), checks('change', { impl: touch({ changed_when: false }) })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that is a role: it looks, then changes the host',
    file: 'role-looks-changes',
    doc: flow([change(), checks('change', { impl: role('looks_changes') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that is a role: it changes the host, then looks',
    file: 'role-changes-looks',
    doc: flow([change(), checks('change', { impl: role('changes_looks') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check that is a role whose handler changes the host after its last look',
    file: 'role-handler',
    doc: flow([change(), checks('change', { impl: role('handled') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that is a subflow: it looks, then runs a command',
    file: 'subflow-looks-changes',
    doc: flow([
      change(),
      checks('change', {
        impl: undefined,
        steps: [
          { key: 'look', impl: look() },
          { key: 'again', impl: sh('true') },
        ],
      }),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that is a subflow: it runs a command, then looks',
    file: 'subflow-changes-looks',
    doc: flow([
      change(),
      checks('change', {
        impl: undefined,
        steps: [
          { key: 'again', impl: sh('true') },
          { key: 'look', impl: look() },
        ],
      }),
    ]),
    hosts: all('verified'),
  },
  {
    name: 'a check that is a playbook whose last play changes the hosts',
    file: 'playbook-looks-changes',
    doc: flow([change(), checks('change', { impl: playbook('playbooks/looks_changes.yml') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that is a playbook whose last play looks at the hosts',
    file: 'playbook-changes-looks',
    doc: flow([change(), checks('change', { impl: playbook('playbooks/changes_looks.yml') })]),
    hosts: all('verified'),
  },
  {
    name: 'a rolling subflow whose check changes the hosts',
    file: 'rolling-check-changes',
    doc: flow([
      {
        key: 'batches',
        settings: { rolling: 1 },
        steps: [change(), checks('change', { impl: touch() })],
      },
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a recovery check that changes the hosts itself',
    file: 'recovery-changes',
    doc: recovery({ impl: touch() }),
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a check that changed the hosts, then another that looked',
    file: 'check-changes-checked',
    doc: flow([
      change(),
      checks('change', { impl: touch() }),
      { ...checks('change', { impl: look() }), key: 'second' },
    ]),
    hosts: all('verified'),
  },
  {
    name: 'a check that is a role of commands said to change nothing',
    file: 'role-commands',
    doc: flow([change(), checks('change', { impl: role('commands') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check that is a role: facts, one command, an assert',
    file: 'role-asserts',
    doc: flow([change(), checks('change', { impl: role('asserts') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check left running in the background and waited for',
    file: 'check-awaited',
    doc: flow([change(), checks('change', { impl: role('awaited') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check left running in the background',
    file: 'check-background',
    doc: flow([change(), checks('change', { impl: sh('sleep 1', { async: 60, poll: 0 }) })]),
    hosts: all('unknown'),
  },
  // AFD-509: what a check does on another machine is neither its look nor its change.
  {
    name: 'a check that changes the host, then looks at the controller',
    file: 'check-looks-elsewhere',
    doc: flow([change(), checks('change', { impl: role('changes_looks_away') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that looks, then writes a report on the controller',
    file: 'check-reports',
    doc: flow([change(), checks('change', { impl: role('looks_reports') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check whose report on the controller comes first',
    file: 'check-reports-first',
    doc: flow([change(), checks('change', { impl: role('reports_looks') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check that only writes a file on the controller',
    file: 'check-only-reports',
    doc: flow([
      change(),
      checks('change', {
        impl: mod('file', { path: '/tmp/afd-y', state: 'touch' }, { delegate_to: 'localhost' }),
      }),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that looks, then runs a command on the controller',
    file: 'check-command-away',
    doc: flow([change(), checks('change', { impl: role('looks_command_away') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that asks the device from the controller',
    file: 'check-asks-away',
    doc: flow([change(), checks('change', { impl: role('changes_asks_away') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check that fetches a file',
    file: 'check-fetches',
    doc: flow([
      change(),
      checks('change', { impl: mod('fetch', { src: '/etc/hosts', dest: '/tmp/afd-got/' }) }),
    ]),
    hosts: all('verified'),
  },
  {
    name: 'a check that shows what a change would do',
    file: 'check-shows',
    doc: flow([
      change(),
      checks('change', {
        impl: mod('file', { path: '/tmp/afd-z', state: 'touch' }, { check_mode: true }),
      }),
    ]),
    hosts: all('verified'),
  },
  // These hosts are not the controller: their connection is not a local one (AFD-509).
  {
    name: 'a check that changes the hosts, then looks over a local connection',
    file: 'check-looks-here',
    doc: flow([change(), checks('change', { impl: role('changes_looks_here') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that looks, then writes a report over a local connection',
    file: 'check-reports-here',
    doc: flow([change(), checks('change', { impl: role('looks_reports_here') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check that only looks at the controller',
    file: 'check-only-elsewhere',
    doc: flow([
      change(),
      checks('change', { impl: mod('stat', { path: '/tmp' }, { delegate_to: 'localhost' }) }),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that changes the hosts, then pings them',
    file: 'check-pings',
    doc: flow([change(), checks('change', { impl: role('changes_pings') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that changes the hosts, then only waits',
    file: 'check-waits',
    doc: flow([change(), checks('change', { impl: role('changes_waits') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that looks, then changes the hosts by their addresses',
    file: 'check-changes-address',
    doc: flow([change(), checks('change', { impl: role('looks_changes_address') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that changes the hosts, then looks at them by their addresses',
    file: 'check-looks-address',
    doc: flow([change(), checks('change', { impl: role('changes_looks_address') })]),
    hosts: all('verified'),
  },
  {
    name: 'a command for each host from one of them, that fails on one',
    file: 'loop-item-fails',
    doc: flow([change('change', { impl: role('spreads') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a file written on another host by its address',
    file: 'changes-other-address',
    doc: flow([change('change', { impl: role('writes_other') })]),
    hosts: { 'fw-01': ['none expected'], 'fw-02': ['none expected'], 'fw-03': ['unknown'] },
  },
  {
    name: 'a report on the controller and nothing else',
    file: 'only-report',
    doc: flow([
      change('change', {
        impl: mod('file', { path: '/tmp/afd-y', state: 'touch' }, { delegate_to: 'localhost' }),
      }),
    ]),
    hosts: all('none expected'),
  },
  {
    name: 'a report on the controller after the check',
    file: 'report-after-check',
    doc: flow([
      change(),
      checks('change'),
      change('report', {
        impl: mod('file', { path: '/tmp/afd-y', state: 'touch' }, { delegate_to: 'localhost' }),
      }),
    ]),
    hosts: all('verified'),
  },
  {
    name: 'a check whose role says it connects to the controller',
    file: 'check-looks-by-var',
    doc: flow([change(), checks('change', { impl: role('changes_looks_by_var') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that sets the controller as its connection, then looks',
    file: 'check-looks-by-fact',
    doc: flow([change(), checks('change', { impl: role('changes_looks_by_fact') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a change on the hosts by a role whose variable wins over connection: local',
    file: 'changes-by-var',
    doc: flow([change(), checks('change'), change('more', { impl: role('writes_by_var') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a report over a loop of the controller alone, after the check',
    file: 'check-reports-loop',
    doc: flow([change(), checks('change', { impl: role('looks_reports_loop') })]),
    hosts: all('verified'),
  },
  {
    name: 'a report on the controller, which is one of the hosts',
    file: 'controller-managed',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod('file', { path: '/tmp/afd-y', state: 'touch' }, { delegate_to: 'localhost' }),
      }),
    ]),
    hosts: { 'fw-01': ['verified'], 'fw-02': ['verified'], 'fw-03': ['unknown'] },
  },
  {
    name: 'a change from another host by a second name of the device',
    file: 'changes-alias',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { delegate_to: 'fw-02', when: "inventory_hostname == 'fw-03'" },
        ),
      }),
    ]),
    hosts: { 'fw-01': ['unknown'], 'fw-02': ['unknown'], 'fw-03': ['verified'] },
  },
  {
    name: 'a change on a machine by a name the inventory does not have',
    file: 'changes-unknown-name',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { delegate_to: 'device.example.com', run_once: true },
        ),
      }),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a change that another address in the task sends to another host',
    file: 'changes-task-address',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { vars: { ansible_host: '192.0.2.13' }, when: "inventory_hostname == 'fw-01'" },
        ),
      }),
    ]),
    hosts: { 'fw-01': ['verified'], 'fw-02': ['verified'], 'fw-03': ['unknown'] },
  },
  {
    name: 'a copy to a backup server the inventory does not have, after the check',
    file: 'backup-server',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { delegate_to: 'backup.example.com' },
        ),
      }),
    ]),
    hosts: all('verified'),
  },
  {
    name: 'a change by the name the controller has for the address of a host',
    file: 'changes-dns-name',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { delegate_to: 'edge.example.com', when: "inventory_hostname == 'fw-03'" },
        ),
      }),
    ]),
    hosts: { 'fw-01': ['unknown'], 'fw-02': ['verified'], 'fw-03': ['verified'] },
  },
  // AFD-516. Recorded over real ssh, each address a machine of its own. The inventory of each is
  // said beside it.
  // fw-01 on ansible_connection=local; fw-02 192.0.2.12; fw-03 192.0.2.13
  {
    name: 'a change on the controller, one of the hosts, over ssh by an address of its own',
    file: 'changes-controller-address',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          {
            delegate_to: '127.0.1.1',
            when: "inventory_hostname == 'fw-03'",
          },
        ),
      }),
    ]),
    hosts: { 'fw-01': ['unknown'], 'fw-02': ['verified'], 'fw-03': ['verified'] },
  },
  // fw-01 on ansible_connection=local; fw-02 127.0.1.1 over ssh; fw-03 192.0.2.13
  {
    name: 'the controller among the hosts twice, changed over ssh',
    file: 'changes-controller-itself',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { when: "inventory_hostname == 'fw-02'" },
        ),
      }),
    ]),
    hosts: { 'fw-01': ['unknown'], 'fw-02': ['unknown'], 'fw-03': ['verified'] },
  },
  // fw-01 192.0.2.11; fw-02 edge.example.com, which is 192.0.2.11; fw-03 192.0.2.13
  {
    name: 'a device in the run by its address and by its name, changed by the name itself',
    file: 'changes-dns-itself',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { when: "inventory_hostname == 'fw-02'" },
        ),
      }),
    ]),
    hosts: { 'fw-01': ['unknown'], 'fw-02': ['unknown'], 'fw-03': ['verified'] },
  },
  // fw-01 192.0.2.11; fw-02 blind-11, which only a ProxyCommand of ssh reaches; fw-03 192.0.2.13
  {
    name: 'a change by a name nobody can look up may be on any host',
    file: 'changes-blind-itself',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { when: "inventory_hostname == 'fw-02'" },
        ),
      }),
    ]),
    hosts: all('unknown'),
  },
  // the hosts by names only a ProxyCommand of ssh reaches
  {
    name: 'hosts nobody can look up, changed and then checked',
    file: 'change-blind-checked',
    doc: flow([change(), checks('change')]),
    hosts: all('verified'),
  },
  // fw-01 192.0.2.11; fw-02 192.0.2.12; fw-03 192.0.2.13
  {
    name: 'a change on a host that an add_host moved to the address of another',
    file: 'changes-moved-host',
    doc: flow([
      change(),
      checks('change'),
      change('move', {
        impl: mod('add_host', { name: 'fw-02', ansible_host: '192.0.2.11' }),
      }),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { when: "inventory_hostname == 'fw-02'" },
        ),
      }),
    ]),
    hosts: { 'fw-01': ['unknown'], 'fw-02': ['unknown'], 'fw-03': ['verified'] },
  },
  {
    name: 'a change on a device under its second name, by that name itself',
    file: 'changes-alias-itself',
    doc: flow([
      change(),
      checks('change'),
      change('more', {
        impl: mod(
          'file',
          { path: '/tmp/afd-y', state: 'touch' },
          { when: "inventory_hostname == 'fw-02'" },
        ),
      }),
    ]),
    hosts: { 'fw-01': ['unknown'], 'fw-02': ['unknown'], 'fw-03': ['verified'] },
  },
  {
    name: 'a check that looks, then writes in a loop and says it changes nothing',
    file: 'check-loop-quiet',
    doc: flow([change(), checks('change', { impl: role('looks_loop_quiet') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check over a network connection its role sets, then a report on the controller',
    file: 'check-network-reports',
    doc: flow([change(), checks('change', { impl: role('network_look_reports') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check over a network connection that looks at a file, which is on the controller',
    file: 'check-network-file',
    doc: flow([change(), checks('change', { impl: role('network_look_file') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that is a subflow: it looks, then writes a report on the controller',
    file: 'subflow-reports',
    doc: flow([
      change(),
      {
        ...checks('change'),
        impl: undefined,
        steps: [
          { key: 'see', impl: look() },
          {
            key: 'report',
            impl: mod('file', { path: '/tmp/afd-y', state: 'touch' }, { delegate_to: 'localhost' }),
          },
        ],
      },
    ]),
    hosts: all('verified'),
  },
  // AFD-484
  {
    name: 'the connection lost in the step that changes',
    file: 'connection-lost',
    doc: flow([
      change('change', { impl: mod('command', { cmd: 'true' }, { vars: { lose_link: true } }) }),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a rolling subflow that changes the hosts',
    file: 'rolling-change',
    doc: flow([{ key: 'batches', settings: { rolling: 1 }, steps: [change()] }]),
    hosts: all('unknown'),
  },
  {
    name: 'a rollback inside a rolling subflow',
    file: 'rolling-rollback',
    doc: flow([{ key: 'batches', settings: { rolling: 2 }, steps: [breaks(), undo()] }]),
    hosts: all('unknown', 'not verified'),
  },
  // AFD-499: both ports of the rollback lead out by one port, so into one group.
  {
    name: 'a rollback that went well, whose hosts leave the rolling subflow as failed',
    file: 'rolling-rollback-out',
    doc: flow([
      {
        key: 'batches',
        settings: { rolling: 1 },
        steps: [breaks(), undo()],
        leavesAsFailed: true,
      },
    ]),
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a rollback that failed on one host, whose hosts leave the rolling subflow as failed',
    file: 'rolling-rollback-failed-out',
    doc: flow([
      {
        key: 'batches',
        settings: { rolling: 1 },
        steps: [
          breaks(),
          undo('undo', { impl: sh('exit {{ 1 if inventory_hostname == "fw-01" else 0 }}') }),
        ],
        leavesAsFailed: true,
      },
    ]),
    hosts: {
      'fw-01': ['unknown', 'failed'],
      'fw-02': ['unknown', 'not verified'],
      'fw-03': ['unknown', 'not verified'],
    },
  },
  {
    name: 'a rolling subflow stopped in its first batch',
    file: 'rolling-cut',
    doc: flow([
      { key: 'batches', settings: { rolling: 1 }, steps: [change('first'), change('second')] },
    ]),
    cutAt: '[first] first',
    hosts: { 'fw-01': ['unknown'] },
  },
  // AFD-487
  {
    name: 'a module whose change is decided by changed_when',
    file: 'changed-when',
    doc: flow([
      change('change', {
        impl: mod('file', { path: '/tmp/afd-x', state: 'touch' }, { changed_when: false }),
      }),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a role with a shell task that reports no change',
    file: 'role-quiet',
    doc: flow([change('change', { impl: role('quiet') })]),
    hosts: all('unknown'),
  },
  {
    name: 'an included task file that changes the hosts',
    file: 'include-tasks',
    doc: flow([
      change('change', {
        impl: mod('include_tasks', { file: '{{ afd_repo_root }}/tasks/write.yml' }),
      }),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a check run of a role with a task that runs for real',
    file: 'check-real-inside',
    mode: 'check',
    doc: flow([change('change', { impl: role('real') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check run of a role that only reports',
    file: 'check-role',
    mode: 'check',
    doc: flow([change('change', { impl: role('changes') })]),
    hosts: all('none expected'),
  },
  {
    name: 'a task that changes the hosts and hides its output',
    file: 'no-log',
    doc: flow([
      change('change', {
        impl: mod('file', { path: '/tmp/afd-x', state: 'touch' }, { no_log: true }),
      }),
    ]),
    hosts: all('unknown'),
  },
  // AFD-488
  {
    name: 'a check that is a role whose tasks were all skipped',
    file: 'role-skipped',
    doc: recovery({ impl: role('skips') }),
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a check that is a role skipped by its when',
    file: 'role-when',
    doc: recovery({ impl: role('looks', { when: 'false' }) }),
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a check bound to nothing',
    file: 'check-draft',
    doc: recovery({ impl: undefined }),
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a check that is a playbook for no host',
    file: 'playbook-nobody',
    doc: recovery({ impl: playbook('playbooks/nobody.yml') }),
    hosts: all('unknown', 'not verified'),
  },
  {
    name: 'a check that runs on its own target',
    file: 'check-target',
    doc: recovery({ settings: { inventory_target: 'fw-03' } }),
    hosts: {
      'fw-01': ['unknown', 'not verified'],
      'fw-02': ['unknown', 'not verified'],
      'fw-03': ['verified', 'verified'],
    },
  },
  {
    name: 'a rollback skipped on every host',
    file: 'rollback-skipped',
    doc: flow([
      breaks(),
      undo('undo', { impl: sh('true', { when: 'false' }) }),
      checks('recovery'),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a rollback that is a role, skipped on every host',
    file: 'rollback-role-skipped',
    doc: flow([
      breaks(),
      undo('undo', { impl: role('quiet', { when: 'false' }) }),
      checks('recovery'),
    ]),
    hosts: all('unknown'),
  },
  {
    name: 'a change after the recovery was verified',
    file: 'change-after-recovery',
    doc: recovery({}, [change('more')]),
    hosts: all('unknown', 'verified'),
  },
  // AFD-497
  {
    name: 'a check that ran once',
    file: 'check-once',
    doc: flow([change(), checks('change', { impl: sh('true', { run_once: true }) })]),
    hosts: { 'fw-01': ['verified'], 'fw-02': ['unknown'], 'fw-03': ['unknown'] },
  },
  {
    name: 'a recovery check that ran once',
    file: 'recovery-once',
    doc: recovery({ impl: sh('true', { run_once: true }) }),
    hosts: {
      'fw-01': ['verified', 'verified'],
      'fw-02': ['unknown', 'not verified'],
      'fw-03': ['unknown', 'not verified'],
    },
  },
  // AFD-518: a host that answers is not a change that took effect.
  {
    name: 'a check that only pings the hosts',
    file: 'check-only-pings',
    doc: flow([change(), checks('change', { impl: mod('ping') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that only waits',
    file: 'check-only-waits',
    doc: flow([change(), checks('change', { impl: mod('wait_for', { timeout: 1 }) })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that pings the hosts and judges the answer',
    file: 'check-pings-asserts',
    doc: flow([change(), checks('change', { impl: role('pings_asserts') })]),
    hosts: all('unknown'),
  },
  {
    name: 'a check that pings the hosts, then reads their facts',
    file: 'check-pings-facts',
    doc: flow([change(), checks('change', { impl: role('pings_facts') })]),
    hosts: all('verified'),
  },
  {
    name: 'a check that is a subflow: a ping, then a command',
    file: 'subflow-pings-asks',
    doc: flow([
      change(),
      {
        ...checks('change'),
        impl: undefined,
        steps: [
          { key: 'answers', impl: mod('ping') },
          { key: 'probe', impl: sh('true') },
        ],
      },
    ]),
    hosts: all('verified'),
  },
  {
    name: 'a rollback, then a ping: the hosts are back, and what is on them nobody saw',
    file: 'rollback-pinged',
    doc: recovery({ impl: mod('ping') }),
    hosts: all('unknown', 'verified'),
  },
];
