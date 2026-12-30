// A secret in a step's output does not cross an approval, neither as it is nor as ********: the run
// ends before the approval when a later step reads it, and goes on without it when none does. The
// names of hosts stay as they are, whatever secret has the same text.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { FlowDocument } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { vetCarried } from '../../../src/core/run/carry';
import { redactLine } from '../../../src/core/run/redact';
import { segmentInputs } from '../../../src/node/run/segments';

const id = (n: number) => `01JCRRY00000000000000000${String(n).padStart(2, '0')}`;

/** start -> build (community <key>) -> approval -> apply -> done; rejected -> undo -> stopped. */
function flow(
  o: { params?: string; from?: string; apply?: string; undo?: string; build?: string } = {},
): FlowDocument {
  return parse(`
format: 2
flow:
  id: ${id(0)}
  key: snmp
  title: SNMP
  inputs:
    devices: { type: host_list, targets: true }
    community: { type: string, secret: true }
nodes:
  - { id: ${id(1)}, key: start, type: start, title: Start }
  - id: ${id(2)}
    key: build
    type: task
    title: Build
    inputs: { community: { type: string, from: flow.community } }
    outputs: { line: { type: string, from: impl.register.msg }, made: { type: dict, from: impl.register } }
    impl: ${o.build ?? `{ kind: module, ref: ansible.builtin.debug, params: { msg: 'community {{ community }} ro' } }`}
  - { id: ${id(3)}, key: ok, type: approval, title: Go on }
  - id: ${id(4)}
    key: apply
    type: task
    title: Apply
    inputs: { x: { type: string, from: ${o.from ?? 'build.line'} } }
    impl: ${o.apply ?? `{ kind: module, ref: ansible.builtin.debug, params: { msg: '${o.params ?? '{{ x }}'}' } }`}
  - id: ${id(5)}
    key: undo
    type: task
    title: Undo
    impl: { kind: module, ref: ansible.builtin.debug, params: { msg: '${o.undo ?? 'Nothing'}' } }
  - { id: ${id(6)}, key: done, type: end, title: Done, outcome: success }
  - { id: ${id(7)}, key: stopped, type: end, title: Stopped, outcome: success }
edges:
  - { id: ${id(11)}, from: { node: ${id(1)}, port: ok_hosts }, to: { node: ${id(2)}, port: in } }
  - { id: ${id(12)}, from: { node: ${id(2)}, port: ok_hosts }, to: { node: ${id(3)}, port: in } }
  - { id: ${id(13)}, from: { node: ${id(3)}, port: approved }, to: { node: ${id(4)}, port: in } }
  - { id: ${id(14)}, from: { node: ${id(3)}, port: rejected }, to: { node: ${id(5)}, port: in } }
  - { id: ${id(15)}, from: { node: ${id(4)}, port: ok_hosts }, to: { node: ${id(6)}, port: in } }
  - { id: ${id(16)}, from: { node: ${id(5)}, port: ok_hosts }, to: { node: ${id(7)}, port: in } }
`) as FlowDocument;
}

const hosts = { flow_ok_waiting: ['cisco-sw1', 'fw-01'] };
/** What the callback leaves: the values without their secret parts, and where those were. */
const told = (rest: object, ...paths: unknown[][]) => ({
  afd_hostsets: hosts,
  afd_gate_empty: false,
  afd_carried: { 'fw-01': { build_result: rest } },
  afd_held: { carried: paths.map((p) => ['fw-01', 'build_result', ...p]), stats: [], hosts: [] },
});

describe('a secret at an approval', () => {
  it('stops the run when a later step reads it, naming the step, the output and the host', () => {
    const { stop } = vetCarried(flow(), 'start', told({ rc: 0 }, ['msg']));
    expect(stop).toMatch(
      /before the approval.*"Apply" \(apply\).*output line of "Build" \(build\)/,
    );
    expect(stop).toContain('on fw-01');
    // Which one it is, nobody knows here: the names to look at, never a value.
    expect(stop).toContain('The secret inputs of this flow: community.');
  });

  it('is left out when no later step reads it', () => {
    const doc = flow({ from: 'build.made', params: '{{ x.stdout_lines[0] }} {{ x.rc }}' });
    const carried = told({ rc: 0, stdout_lines: ['ok'] }, ['msg'], ['cmd']);
    const vetted = vetCarried(doc, 'start', carried);
    expect(vetted.stop).toBeUndefined();
    expect(vetted.carried).toEqual({
      afd_hostsets: hosts,
      afd_gate_empty: false,
      afd_carried: carried.afd_carried,
    });
  });

  it.each([
    ['a value read whole', { from: 'build.made', params: '{{ x }}' }],
    ['one read through a filter', { from: 'build.made', params: '{{ x | to_json }}' }],
    ['one read as x["msg"]', { from: 'build.made', params: '{{ x["msg"] }}' }],
    ['a role, whose files are not in the flow', { apply: '{ kind: role, ref: acme.snmp }' }],
    ['the result read by its own name', { from: 'flow.devices', params: '{{ build_result.msg }}' }],
    ['the step after a rejection', { from: 'flow.devices', undo: '{{ build_result.msg }}' }],
  ])('counts %s', (_, o) => {
    expect(vetCarried(flow(o), 'start', told({ rc: 0 }, ['msg'])).stop).toContain('"Build"');
  });

  it('data of set_stats with number keys stops the run where a later step reads it (AFD-560)', () => {
    const carried = {
      vlans: { 10: 'users' },
      afd_held: { carried: [], stats: [], hosts: [], changed: ['vlans'] },
    };
    const reads = flow({ from: 'flow.devices', params: '{{ vlans[10] }}' });
    expect(vetCarried(reads, 'start', carried).stop).toMatch(
      /"Apply" \(apply\) comes after it and reads vlans.*keys that are numbers/,
    );
    expect(vetCarried(flow({ from: 'flow.devices' }), 'start', carried).stop).toBeUndefined();
  });

  it('asks nobody, so stops nothing, when no host waits', () => {
    expect(vetCarried(flow(), 'start', told({}, ['msg']), true).stop).toBeUndefined();
  });

  it('is found in what an older callback masked, which never goes on', () => {
    const old = (value: unknown, sets: object = hosts) => ({
      afd_hostsets: sets,
      afd_carried: { 'fw-01': { build_result: value } },
    });
    expect(vetCarried(flow(), 'start', old({ msg: 'community ******** ro' })).stop).toContain(
      'line',
    );
    const unread = vetCarried(flow(), 'start', old({ msg: 'fine', cmd: 'x ********' }));
    expect(unread).toEqual({ carried: old({ msg: 'fine' }) });
    // The name of a variable masked too: what it was cannot be told.
    const lost = { afd_hostsets: hosts, afd_carried: { 'fw-01': { '********_result': 1 } } };
    expect(vetCarried(flow(), 'start', lost).stop).toContain('on fw-01');
    const named = vetCarried(flow(), 'start', old({}, { flow_ok_waiting: ['********-sw1'] }));
    expect(named.stop).toContain('********-sw1');
  });

  it('stops for a host that a step made with a secret in its name', () => {
    const carried = { ...told({}), afd_held: { carried: [], stats: [], hosts: ['made-********'] } };
    expect(vetCarried(flow(), 'start', carried).stop).toContain('made-********');
  });

  it('hands the next part only what it reads', () => {
    const next = segmentInputs({ devices: ['fw-01'] }, { ...told({}), afd_outputs: { a: 1 } });
    expect(Object.keys(next).sort()).toEqual([
      'afd_carried',
      'afd_gate_empty',
      'afd_hostsets',
      'devices',
    ]);
  });
});

describe('the check of a flow', () => {
  const found = (o: Parameters<typeof flow>[0]) =>
    validateFlow(flow(o)).findings.filter((f) => f.code === 'approval-carries-secret');

  it('warns when a step plainly puts a secret input in an output read after an approval', () => {
    expect(found({}).map((f) => [f.severity, f.subject])).toEqual([['warning', 'line']]);
  });

  it('says nothing where it is not certain', () => {
    const debug = (msg: string) =>
      `{ kind: module, ref: ansible.builtin.debug, params: { msg: "${msg}" } }`;
    expect(found({ build: debug("{{ community | hash('sha256') }}") })).toEqual([]);
    expect(found({ build: debug('{{ inventory_hostname }}') })).toEqual([]);
    expect(found({ from: 'flow.community' })).toEqual([]);
    expect(
      found({
        build: '{ kind: module, ref: cisco.ios.ios_config, params: { lines: "{{ community }}" } }',
      }),
    ).toEqual([]);
  });
});

describe('masking the events of a run', () => {
  const hide = (e: object, ...secrets: string[]) =>
    JSON.parse(redactLine(JSON.stringify(e), secrets));

  it('leaves the names of hosts and what the event says, and masks the words', () => {
    const e = {
      event: 'result',
      status: 'failed',
      host: 'cisco-sw1',
      task: '[cisco] route failed',
      action: 'ansible.builtin.group_by',
      group: 'flow_cisco_failed',
      msg: 'cisco-sw1 refused cisco',
    };
    expect(hide(e, 'cisco', 'e')).toMatchObject({
      event: 'result',
      status: 'failed',
      host: 'cisco-sw1',
      task: '[cisco] route failed',
      group: 'flow_cisco_failed',
    });
    expect(hide(e, 'cisco').msg).toBe('********-sw1 refused ********');
    const pause = {
      event: 'pause',
      hosts: ['cisco-sw1'],
      failed: [{ host: 'cisco-sw1', msg: 'cisco' }],
    };
    expect(hide(pause, 'cisco')).toEqual({
      ...pause,
      failed: [{ host: 'cisco-sw1', msg: '********' }],
    });
  });

  it('never masks what the next part of a run starts with, which holds no secret', () => {
    const custom = { ...told({ rc: 'a1' }), afd_outputs: { 'fw-01': { v: 'a1' } } };
    const e = { event: 'stats', hosts: { 'fw-01': { ok: 1 } }, custom };
    expect(hide(e, 'a1', 'fw')).toEqual({
      ...e,
      custom: { ...custom, afd_outputs: { 'fw-01': { v: '********' } } },
    });
    // An older callback: the values are masked, the hosts are not.
    const { afd_held, ...old } = told({ rc: 'a1' });
    expect(hide({ event: 'stats', custom: old }, 'a1').custom).toEqual({
      ...old,
      afd_carried: { 'fw-01': { build_result: { rc: '********' } } },
    });
  });
});
