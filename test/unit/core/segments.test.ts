// AFD-11: AWX workflow segments at top-level approvals. The engine suite chains the segment runs
// like AWX does (test/engine); here: the plan, the shape of the segment playbooks, the validator.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import { buildModel } from '../../../src/core/flow/model';
import { planSegments } from '../../../src/core/flow/segments';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';

const ROOT = join(__dirname, '../../..');
const load = (path: string) => parse(readFileSync(join(ROOT, path), 'utf8')) as FlowDocument;
const SEG = 'test/fixtures/engine/approval-segments.flow.yaml';
type Play = { name?: string; hosts?: string; tasks?: Record<string, unknown>[] };

function plan(doc: FlowDocument) {
  const p = planSegments(buildModel(doc));
  const keys = new Map(doc.nodes.map((n) => [n.id, n.key]));
  return {
    p,
    members: Object.fromEntries(
      (p?.segments ?? []).map((s) => [s.name, [...s.nodes].map((id) => keys.get(id)).sort()]),
    ),
  };
}

describe('segment plan', () => {
  it('flows without approvals have none', () => {
    expect(planSegments(buildModel(load('examples/edge-baseline.flow.yaml')))).toBeUndefined();
  });

  it('a gate splits into start, approved, rejected and finish; shared nodes are in each side', () => {
    const { p, members } = plan(load(SEG));
    expect(p?.problems).toEqual([]);
    expect(members).toEqual({
      start: ['check', 'failed', 'gate', 'notify'],
      'gate-approved': ['change', 'done', 'failed', 'rollback'],
      'gate-rejected': ['failed', 'notify'],
      finish: [],
    });
    const byName = Object.fromEntries((p?.segments ?? []).map((s) => [s.name, s]));
    expect(byName.start?.gate).toBe(load(SEG).nodes.find((n) => n.key === 'gate')?.id);
    expect(byName['gate-rejected']?.entry?.outcome).toBe('rejected');
    expect(byName['gate-approved']?.parent).toBe('start');
  });

  it('the examples split where their approvals are', () => {
    expect(Object.keys(plan(load('examples/os-upgrade.flow.yaml')).members)).toEqual([
      'start',
      'change-approval-approved',
      'change-approval-rejected',
      'finish',
    ]);
    // The M9 import: notify is reachable before the approval and on both sides of it.
    const imported = plan(load('test/fixtures/awx/import/edge-upgrade.flow.yaml')).members;
    for (const seg of ['start', 'approve-approved', 'approve-rejected'])
      expect(imported[seg], seg).toContain('afd-fixture-notify-on-call');
  });

  it('two approvals waiting at once, and approvals inside subflows, are problems', () => {
    const doc = load(SEG);
    const check = doc.nodes.find((n) => n.key === 'check') as FlowNode;
    // A second gate on check's failure path: both can wait at the same time.
    const second: FlowNode = {
      id: '01JCRBN000000000000000000Z',
      key: 'second',
      type: 'approval',
      title: 'Second gate',
    };
    doc.nodes.push(second);
    const edge = doc.edges.find((e) => e.from.node === check.id && e.from.port === 'failed_hosts');
    if (edge) edge.to.node = second.id;
    expect(plan(doc).p?.problems.map((x) => x.message)).toEqual([
      '"Approve the change" and "Second gate" can wait for approval at the same time: a run that waits for a person (AWX workflow, Ansible Flow Server) waits at one approval at a time',
    ]);
    const inner = load('examples/os-upgrade.flow.yaml');
    const sub = inner.nodes.find((n) => n.subflow?.nodes?.length) as FlowNode;
    sub.subflow?.nodes?.push({
      id: '01JCRBN000000000000000000Y',
      key: 'inner-gate',
      type: 'approval',
      title: 'Inner gate',
    });
    expect(plan(inner).p?.problems.map((x) => x.message)).toContain(
      '"Inner gate" is inside a subflow: runs that wait for a person (AWX workflows, Ansible Flow Server) split at top-level approvals only',
    );
  });
});

describe('segment playbooks', () => {
  const doc = load(SEG);
  const out = optionA.generate(doc, { source: 'approval-segments.flow.yaml' });
  const file = (name: string) =>
    parse(
      out.files.find((f) => f.name === `approval-segments.seg_${name}.yml`)?.text ?? '',
    ) as Play[];

  it('are generated after the level files, one per segment', () => {
    expect(out.ok).toBe(true);
    expect(out.files.map((f) => f.name)).toEqual([
      'approval-segments.yml',
      'approval-segments.seg_start.yml',
      'approval-segments.seg_gate-approved.yml',
      'approval-segments.seg_gate-rejected.yml',
      'approval-segments.seg_finish.yml',
    ]);
    expect(out.segments?.map((s) => [s.name, !!s.gate, !!s.finish])).toEqual([
      ['start', true, false],
      ['gate-approved', false, false],
      ['gate-rejected', false, false],
      ['finish', false, true],
    ]);
  });

  it('start: the gate parks its hosts; carry, then stop when nobody waits; no outcome', () => {
    const plays = file('start');
    expect(plays.map((p) => p.name)).toEqual([
      '[check] Check the change window',
      '[gate] Approve the change',
      '[notify] Notify on-call',
      '[approval-segments] Segment start: carry host sets',
    ]);
    expect(plays[1]?.tasks).toEqual([
      {
        name: '[gate] wait for a decision',
        'ansible.builtin.group_by': { key: 'flow_gate_waiting' },
      },
    ]);
    const carry = plays[3]?.tasks?.[0]?.['ansible.builtin.set_stats'] as {
      data: { afd_hostsets: Record<string, string> };
    };
    // The hosts at the gate, and every group the outcome fails (failed end, open fail ports).
    expect(Object.keys(carry.data.afd_hostsets).sort()).toEqual([
      'flow_gate_waiting',
      'flow_notify_failed_hosts',
      'flow_notify_ok_hosts',
      'flow_rollback_failed_hosts',
      'flow_rollback_ok_hosts',
    ]);
    expect(plays[3]?.tasks?.[1]?.when).toBe(
      "groups['flow_gate_waiting'] | default([]) | length == 0",
    );
  });

  it('continuations restore, route the waiting hosts, and end in the whole outcome', () => {
    const approved = file('gate-approved');
    expect(approved.map((p) => p.name)).toEqual([
      '[approval-segments] Segment gate-approved: restore host sets',
      '[gate] Approve the change: route',
      '[change] Apply the change',
      '[rollback] Rollback',
      '[approval-segments] Outcome',
    ]);
    expect(approved[1]?.hosts).toBe(
      "{{ 'flow_gate_waiting' if groups['flow_gate_waiting'] | default([]) else 'afd_no_hosts' }}",
    );
    expect(approved[1]?.tasks?.[0]?.['ansible.builtin.group_by']).toEqual({
      key: 'flow_gate_approved',
    });
    const rejected = file('gate-rejected');
    // AFD-272: rejected, or the timeout port when a runner says the gate timed out (AWX never
    // does: afd_gate_outcome is unset there).
    expect(rejected[1]?.tasks?.[0]?.['ansible.builtin.group_by']).toEqual({
      key: "{{ 'flow_gate_timeout' if (afd_gate_outcome | default('rejected')) == 'timeout' else 'flow_gate_rejected' }}",
    });
    // The whole flow's outcome: hosts that failed before the gate fail here too.
    const whole = parse(out.files[0]?.text ?? '') as Play[];
    expect(approved.at(-1)?.hosts).toBe(whole.at(-1)?.hosts);
  });

  it('finish runs only after an empty gate, then the outcome', () => {
    const plays = file('finish');
    expect(plays.map((p) => p.name)).toEqual([
      '[approval-segments] Segment finish: restore host sets',
      '[approval-segments] Outcome',
    ]);
    expect(plays[0]?.tasks?.[1]?.when).toBe('not (afd_gate_empty | default(false) | bool)');
  });

  it('local runs keep the single playbook, auto-approved', () => {
    const whole = parse(out.files[0]?.text ?? '') as Play[];
    expect(whole.find((p) => p.name === '[gate] Approve the change')?.tasks?.[0]?.name).toBe(
      '[gate] local approval',
    );
  });
});

describe('validator', () => {
  it('segment problems warn, and fail an awx_workflow runtime; runtime kind follows the plan', () => {
    const doc = load(SEG);
    const second: FlowNode = {
      id: '01JCRBN000000000000000000Z',
      key: 'second',
      type: 'approval',
      title: 'Second gate',
    };
    doc.nodes.push(second);
    const check = doc.nodes.find((n) => n.key === 'check') as FlowNode;
    const edge = doc.edges.find((e) => e.from.node === check.id && e.from.port === 'failed_hosts');
    if (edge) edge.to.node = second.id;
    const sev = (d: FlowDocument) =>
      validateFlow(d)
        .findings.filter((f) => f.code === 'awx-segments')
        .map((f) => f.severity);
    expect(sev(doc)).toEqual(['warning']);
    doc.flow.runtime = { kind: 'awx_workflow', template: 'AFD · approval-segments' };
    expect(sev(doc)).toEqual(['error']);
    const ok = load(SEG);
    ok.flow.runtime = { kind: 'awx_job' };
    expect(validateFlow(ok).findings.find((f) => f.code === 'runtime-kind')?.message).toContain(
      'produces awx_workflow',
    );
  });
});

// AFD-420: a segment is its own ansible-playbook run, so a value a host got before an approval
// was gone after it: the step that read it failed on an undefined variable, on the server only.
describe('step outputs across an approval (AFD-420)', () => {
  const doc = load(SEG);
  const node = (key: string) => doc.nodes.find((n) => n.key === key) as FlowNode;
  node('check').outputs = { window: { type: 'string' } };
  node('change').inputs = { window: { type: 'string', from: 'check.window' } };
  const out = optionA.generate(doc, { source: 'approval-segments.flow.yaml' });
  const file = (name: string) =>
    parse(
      out.files.find((f) => f.name === `approval-segments.seg_${name}.yml`)?.text ?? '',
    ) as Play[];

  it('the segment before carries what is read, per host, ahead of the host sets', () => {
    const plays = file('start');
    const names = plays.map((p) => p.name);
    const at = names.indexOf('[approval-segments] Segment start: carry step outputs');
    expect(at).toBeGreaterThan(-1);
    expect(names[at + 1]).toBe('[approval-segments] Segment start: carry host sets');
    const stats = plays[at]?.tasks?.[0]?.['ansible.builtin.set_stats'] as {
      data: { afd_carried: string };
      aggregate: boolean;
    };
    expect(stats.aggregate).toBe(true);
    expect(stats.data.afd_carried).toContain('inventory_hostname');
    // A null is carried as null; only a value the host never got is left out (AFD-560).
    expect(stats.data.afd_carried).toContain(
      "{'afd_check__window': afd_check__window} if afd_check__window is defined else {}",
    );
    expect(stats.data.afd_carried).not.toContain("'none'");
  });

  it('the segment after restores it as a fact of each host before its steps run', () => {
    for (const seg of ['gate-approved', 'gate-rejected']) {
      const plays = file(seg);
      const names = plays.map((p) => p.name);
      const at = names.indexOf(`[approval-segments] Segment ${seg}: restore step outputs`);
      expect(at, seg).toBe(1);
      expect(plays[at]?.hosts).toContain('afd_carried');
      expect(plays[at]?.tasks).toEqual([
        {
          name: 'restore afd_check__window',
          'ansible.builtin.set_fact': {
            afd_check__window:
              "{{ (((afd_carried | default({}))[inventory_hostname] | default({})).afd_exact | default({}))['afd_check__window'] | from_yaml if 'afd_check__window' in (((afd_carried | default({}))[inventory_hostname] | default({})).afd_exact | default({})) else ((afd_carried | default({}))[inventory_hostname] | default({}))['afd_check__window'] }}",
          },
          when: "'afd_check__window' in ((afd_carried | default({}))[inventory_hostname] | default({}))",
        },
      ]);
    }
    // The step after the approval reads the same variable.
    const whole = out.files.map((f) => f.text).join('\n');
    expect(whole).toContain('window: "{{ afd_check__window }}"');
  });

  it('what JSON would change is carried as YAML beside it, for a later reader (AFD-560)', () => {
    const [plain, exact] =
      file('start').find((p) => p.name?.endsWith('carry step outputs'))?.tasks ?? [];
    // A run whose other part is of an earlier version finds the values where they were.
    expect(JSON.stringify(plain)).not.toContain('afd_exact');
    expect(exact).toMatchObject({
      'ansible.builtin.set_stats': { per_host: false, aggregate: true },
      when: 'afd_exact | length > 0',
    });
    const { afd_unlike_json: unlike } = (exact as { vars: Record<string, string> }).vars;
    const re = new RegExp(unlike as string);
    for (const python of [
      "{443: 'https'}",
      "{'a': [{1.5: 'x'}]}",
      '{True: 1}',
      "{'a': 1, None: 2}",
      "{'a': datetime.date(2026, 12, 28)}",
      '2026-12-28',
      "{'a': b'x'}",
    ])
      expect(re.test(python), python).toBe(true);
    for (const python of ["{'443': 'https'}", "['a', 1, 17.0, True]", '17.0', '-5', 'True'])
      expect(re.test(python), python).toBe(false);
  });

  it('a flow that passes no values between steps carries none', () => {
    const plain = optionA.generate(load(SEG), { source: 'approval-segments.flow.yaml' });
    expect(plain.files.map((f) => f.text).join('\n')).not.toContain('afd_carried');
  });
});

// A host that waits at an approval on one branch of a parallel is on the other branch too. The
// steps where the branches meet ran before the decision, twice, or (behind an "all" join) never.
describe('an approval beside another branch', () => {
  const id = (key: string) =>
    `01JCRBQ${key
      .toUpperCase()
      .replace(/[ILOU]/g, 'X')
      .padStart(19, '0')}`;
  const node = (key: string, type = 'task', more: object = {}) =>
    ({ id: id(key), key, type, title: key, ...more }) as FlowNode;
  const flow = (nodes: FlowNode[], wires: string[]): FlowDocument =>
    ({
      schema_version: 1,
      flow: {
        id: id('f'),
        key: 'beside',
        name: 'Beside',
        version: 1,
        inputs: { devices: { type: 'host_list', required: true, targets: true } },
      },
      nodes: [
        node('start', 'start'),
        ...nodes,
        node('done', 'end', { outcome: 'success' }),
        node('failed', 'end', { outcome: 'failed' }),
      ],
      edges: wires.map((w, i) => {
        const [from, port, to] = w.split(' ') as [string, string, string];
        return {
          id: id(`w${i}`),
          from: { node: id(from), port },
          to: { node: id(to), port: 'in' },
        };
      }),
    }) as unknown as FlowDocument;
  it('says of a step that works once that it does so on both sides (AFD-560)', () => {
    const sides = (ticket: object, wires: string[] = []) => {
      const doc = flow(
        [
          node('split', 'decision', { condition: 'big' }),
          node('approve', 'approval'),
          node('ticket', 'task', ticket),
        ],
        [
          'start ok_hosts split',
          'split true approve',
          ...(wires.length ? wires : ['split false ticket']),
          'approve approved ticket',
          'approve rejected failed',
          'ticket ok_hosts done',
          'ticket failed_hosts failed',
        ],
      );
      return validateFlow(doc).findings.filter((f) => f.code === 'once-per-part');
    };
    const impl = { kind: 'module', ref: 'ansible.builtin.command', params: { cmd: 'true' } };
    const [said] = sides({ impl, settings: { inventory_target: 'desk' } });
    expect(said).toMatchObject({ severity: 'warning', node: id('ticket') });
    expect(said?.message).toContain('inventory_target');
    expect(sides({ impl: { ...impl, keywords: { run_once: true } } })).toHaveLength(1);
    // Work per host is done once per host; and all through the approval is one part.
    expect(sides({ impl })).toEqual([]);
    const all = sides({ impl, settings: { inventory_target: 'desk' } }, ['split false approve']);
    expect(all).toEqual([]);
  });

  const joined = (mode: string, upgrade: FlowNode = node('upgrade')) =>
    flow(
      [
        node('par', 'parallel', { branches: 2 }),
        node('approve', 'approval'),
        node('drain'),
        node('both', 'join', { join_mode: mode }),
        upgrade,
      ],
      [
        'start ok_hosts par',
        'par branch_1 approve',
        'par branch_2 drain',
        'approve approved both',
        'approve rejected failed',
        'drain ok_hosts both',
        'drain failed_hosts failed',
        'both ok_hosts upgrade',
        'upgrade ok_hosts done',
        'upgrade failed_hosts failed',
      ],
    );
  const built = (doc: FlowDocument) => {
    const out = optionA.generate(doc, { source: 'beside.flow.yaml' });
    expect(out.ok).toBe(true);
    const plays = (name: string) =>
      parse(out.files.find((f) => f.name === `beside.${name}yml`)?.text ?? '') as Play[];
    return { out, plays: (seg: string) => plays(`seg_${seg}.`), level: plays };
  };
  const hosts = (plays: Play[], key: string) =>
    plays.find((p) => p.name?.startsWith(`[${key}]`))?.hosts;

  it('holds the join and what follows it until the decision, whichever it is', () => {
    for (const mode of ['all', 'any']) {
      const { out, plays } = built(joined(mode));
      expect(new Set(out.segments?.[0]?.held)).toEqual(
        new Set(['both', 'upgrade', 'done', 'failed'].map(id)),
      );
      const start = plays('start');
      // The other branch first: a host it loses is not asked for.
      expect(start.map((p) => p.name)).toEqual([
        '[par] par',
        '[drain] drain',
        '[approve] approve',
        '[both] both',
        '[upgrade] upgrade',
        '[beside] Segment start: carry host sets',
      ]);
      expect(hosts(start, 'drain')).toBe('flow_par_branch_2');
      expect(hosts(start, 'both')).toEqual([
        'flow_approve_approved:flow_drain_ok_hosts',
        '!flow_approve_held',
      ]);
      expect(hosts(start, 'upgrade')).toEqual(['flow_both_ok_hosts', '!flow_approve_held']);
      const carried = start.at(-1)?.tasks?.[0]?.['ansible.builtin.set_stats'] as {
        data: { afd_hostsets: Record<string, string> };
      };
      expect(carried.data.afd_hostsets.flow_drain_ok_hosts).toBe(
        "{{ groups['flow_drain_ok_hosts'] | default([]) | intersect(groups['flow_approve_waiting'] | default([])) }}",
      );
      for (const seg of ['approve-approved', 'approve-rejected']) {
        const next = plays(seg);
        expect(hosts(next, 'both'), seg).toBe('flow_approve_approved:flow_drain_ok_hosts');
        expect(hosts(next, 'upgrade'), seg).toBe('flow_both_ok_hosts');
        // Host sets of a version that did not carry the branch would let the wrong hosts on.
        expect(next[0]?.tasks?.[0]?.when).toBe(
          '["flow_drain_ok_hosts"] | difference((afd_hostsets | default({})) | list) | length > 0',
        );
      }
      // The one playbook of a local run has nobody to hold.
      expect(out.files[0]?.text).not.toContain('_held');
    }
  });

  it('holds the steps inside a subflow behind the join: its level file is every segment’s', () => {
    const stage = node('upgrade', 'subflow', {
      subflow: {
        nodes: [node('write')],
        edges: [],
        boundary: {
          in: id('write'),
          outputs: { ok_hosts: [{ node: id('write'), port: 'ok_hosts' }] },
        },
      },
    });
    const { level } = built(joined('all', stage));
    expect(hosts(level('upgrade.'), 'write')).toEqual(['flow_both_ok_hosts', '!flow_approve_held']);
  });

  it('a flow with no way to be in two places is as it was', () => {
    const out = optionA.generate(load(SEG), { source: 'approval-segments.flow.yaml' });
    expect(out.segments?.map((s) => s.held)).toEqual([[], undefined, undefined, undefined]);
    expect(out.files.map((f) => f.text).join('')).not.toContain('_held');
  });

  // Without its notifiers' results a handler step is skipped for everybody, and nothing says so.
  it('carries to a handler step behind the approval that its notifier changed something', () => {
    const change = node('change', 'task', {
      notify: ['restart'],
      impl: { kind: 'module', ref: 'ansible.builtin.command', params: { cmd: 'true' } },
    });
    const doc = flow(
      [change, node('approve', 'approval'), node('restart', 'task', { notified: {} })],
      [
        'start ok_hosts change',
        'change ok_hosts approve',
        'approve approved restart',
        'restart ok_hosts done',
      ],
    );
    const { plays } = built(doc);
    expect(JSON.stringify(plays('start'))).toContain(
      "{'change_result': {'changed': true}} if change_result | default({}) is changed else {}",
    );
    expect(JSON.stringify(plays('approve-approved'))).toContain('restore change_result');
  });

  it('the always port of a step is another branch too', () => {
    const doc = flow(
      [node('change', 'task', { ports: ['always'] }), node('approve', 'approval'), node('report')],
      [
        'start ok_hosts change',
        'change ok_hosts approve',
        'change always report',
        'approve approved report',
        'report ok_hosts done',
      ],
    );
    const { p } = plan(doc);
    expect(p?.segments[0]?.held).toEqual(new Set([id('report'), id('done')]));
    expect(p?.segments.find((s) => s.name === 'approve-rejected')?.nodes).toContain(id('report'));
  });
});
