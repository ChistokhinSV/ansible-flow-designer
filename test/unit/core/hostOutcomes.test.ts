// AFD-397: one word per host of a run (changed, not changed, failed, unreachable, stopped, not
// reached), where it went wrong and the first error masked and cut, and "put back as it was" for a
// host whose rollback step succeeded (going well only at an end that did not fail). The summarizer
// records what each step's tasks changed, routing left out.
import { describe, expect, it } from 'vitest';
import type { Route } from '../../../src/core/engine/types';
import type { FlowDocument } from '../../../src/core/flow/types';
import { type RunSummary, summarizeRun } from '../../../src/core/run/events';
import {
  hostOutcomes,
  outcomeCounts,
  outcomeCountsText,
  outcomeText,
  recoveryText,
} from '../../../src/core/run/outcome';

const ID = {
  start: '01JD0000000000000000000001',
  apply: '01JD0000000000000000000002',
  rollback: '01JD0000000000000000000003',
  done: '01JD0000000000000000000004',
  putBack: '01JD0000000000000000000005',
  failed: '01JD0000000000000000000006',
  check: '01JD0000000000000000000007',
  inner: '01JD0000000000000000000008',
};

/** Start → Apply config → Check (a rolling subflow) → Done; Apply's failures → Rollback → Put back. */
const doc: FlowDocument = {
  schema_version: 2,
  flow: { key: 'edge-change', name: 'Edge change', version: 1 } as FlowDocument['flow'],
  nodes: [
    { id: ID.start, key: 'start', type: 'start', title: 'Start' },
    { id: ID.apply, key: 'apply', type: 'task', title: 'Apply config' },
    { id: ID.rollback, key: 'undo', type: 'task', title: 'Undo config', purpose: 'rollback' },
    {
      id: ID.check,
      key: 'check',
      type: 'subflow',
      title: 'Check',
      settings: { rolling: 1 },
      subflow: { nodes: [{ id: ID.inner, key: 'ping', type: 'task', title: 'Ping' }] },
    },
    { id: ID.done, key: 'done', type: 'end', title: 'Done', outcome: 'success' },
    { id: ID.putBack, key: 'put_back', type: 'end', title: 'Put back', outcome: 'success' },
    { id: ID.failed, key: 'failed', type: 'end', title: 'Failed', outcome: 'failed' },
  ],
  edges: [
    { id: 'e1', from: { node: ID.start, port: 'ok_hosts' }, to: { node: ID.apply } },
    { id: 'e2', from: { node: ID.apply, port: 'ok_hosts' }, to: { node: ID.check } },
    { id: 'e3', from: { node: ID.apply, port: 'failed_hosts' }, to: { node: ID.rollback } },
    { id: 'e4', from: { node: ID.rollback, port: 'ok_hosts' }, to: { node: ID.putBack } },
    { id: 'e5', from: { node: ID.rollback, port: 'failed_hosts' }, to: { node: ID.failed } },
    { id: 'e6', from: { node: ID.check, port: 'ok_hosts' }, to: { node: ID.done } },
  ] as FlowDocument['edges'],
};

const base = (over: Partial<RunSummary>): RunSummary => ({
  nodes: {},
  outcome: {},
  failures: [],
  unreachable: [],
  hosts: [],
  stoppedEarly: false,
  ...over,
});

describe('hostOutcomes', () => {
  const summary = base({
    hosts: ['fw-01', 'sw-edge-01', 'sw-edge-02', 'sw-edge-04', 'sw-edge-05'],
    nodes: {
      [ID.apply]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'], failed_hosts: ['fw-01', 'sw-edge-04'] },
      [ID.rollback]: { ok_hosts: ['sw-edge-04'], failed_hosts: ['fw-01'] },
      [ID.check]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'] },
    },
    outcome: { 'fw-01': 'Failed at [undo] Undo config (outcome: failed)' },
    unreachable: ['sw-edge-05'],
    timings: { [ID.apply]: { start: 10, end: 20 }, [ID.rollback]: { start: 21, end: 30 } },
    problems: {
      [ID.apply]: {
        'sw-edge-04': { task: 'Push', status: 'failed', msg: 'Login with s3cr3t refused' },
        'fw-01': { task: 'Push', status: 'failed', msg: 'Commit failed' },
        'sw-edge-05': { task: 'Push', status: 'unreachable', msg: 'ssh: connect timed out' },
      },
      [ID.rollback]: { 'fw-01': { task: 'Restore', status: 'failed', msg: 'No backup' } },
    },
    changed: { [ID.apply]: ['sw-edge-01'], [ID.rollback]: ['sw-edge-04'] },
  });

  it('a step whose own target has no host in the run says so for the hosts it sent on (AFD-560)', () => {
    const at = { node: ID.apply, host: 'sw-edge-01', action: 'ansible.builtin.debug' };
    const msg = 'inventory_target core has no host left in this run';
    const events = [
      { event: 'play', name: '[apply] Apply config: route', node: ID.apply },
      {
        ...at,
        event: 'result',
        status: 'ok',
        task: '[apply] target matched no host',
        out: { msg },
      },
      {
        ...at,
        event: 'result',
        status: 'ok',
        task: '[apply] route',
        group: 'flow_apply_failed_hosts',
      },
      { event: 'play', name: '[edge-change] Outcome' },
      {
        event: 'result',
        host: 'sw-edge-01',
        status: 'failed',
        task: '[failed] Failed',
        msg: 'end',
      },
    ];
    const routes: Record<string, Route> = {
      flow_apply_failed_hosts: { node: ID.apply, port: 'failed_hosts' },
    };
    const s = summarizeRun(events.map((e) => JSON.stringify(e)).join('\n'), routes);
    expect(hostOutcomes(doc, s)[0]).toMatchObject({
      ok: false,
      step: { key: 'apply' },
      error: msg,
    });
  });

  it('a word per host, where it went wrong, the first error masked', () => {
    const out = hostOutcomes(doc, summary, { secrets: ['s3cr3t'], hosts: ['sw-edge-03'] });
    const step = { id: ID.apply, key: 'apply', title: 'Apply config' };
    // AFD-459: each also says the end of the flow it reached, and what its rollback left known.
    const end = (id: string, key: string, title: string, failed = false) => ({
      end: { id, key, title, label: title, failed },
    });
    const done = end(ID.done, 'done', 'Done');
    expect(out).toEqual([
      // Its rollback failed too, to a failed end: it failed where it first failed.
      {
        name: 'fw-01',
        outcome: 'failed',
        ok: false,
        step,
        putBack: false,
        error: 'Commit failed',
        ...end(ID.failed, 'failed', 'Failed', true),
        rolledBack: true,
        recovery: 'failed',
      },
      { name: 'sw-edge-01', outcome: 'changed', ok: true, putBack: false, ...done },
      { name: 'sw-edge-02', outcome: 'not changed', ok: true, putBack: false, ...done },
      {
        name: 'sw-edge-04',
        outcome: 'failed',
        ok: true,
        step,
        putBack: true,
        handled: true,
        error: 'Login with ******** refused',
        ...end(ID.putBack, 'put_back', 'Put back'),
        rolledBack: true,
        // The flow has no step that verifies a recovery: a rollback that did not fail proves
        // nothing about the device.
        recovery: 'not verified',
      },
      {
        name: 'sw-edge-05',
        outcome: 'unreachable',
        ok: false,
        step,
        putBack: false,
        error: 'ssh: connect timed out',
      },
      { name: 'sw-edge-03', outcome: 'not reached', ok: false, putBack: false },
    ]);
  });

  it('put back whenever its rollback succeeded; it goes well only at an end that did not fail', () => {
    // The standard Rollback pattern: Undo config's ok_hosts go on to a Failed end.
    const failedEnd = hostOutcomes(doc, {
      ...summary,
      outcome: { ...summary.outcome, 'sw-edge-04': 'Failed at [failed] Failed' },
    });
    expect(failedEnd.find((h) => h.name === 'sw-edge-04')).toMatchObject({
      outcome: 'failed',
      ok: false,
      putBack: true,
    });
  });

  it('a step inside a rolling subflow is the subflow; errors are cut at 300', () => {
    const long = 'x'.repeat(400);
    const out = hostOutcomes(
      doc,
      base({
        hosts: ['sw-edge-01'],
        failures: [{ host: 'sw-edge-01', node: ID.inner, task: 'Ping', msg: long }],
      }),
    );
    expect(out[0]?.step).toEqual({ id: ID.check, key: 'check', title: 'Check' });
    expect(out[0]?.error).toHaveLength(300);
    expect(out[0]?.error?.endsWith('…')).toBe(true);
  });

  it('a run recorded without changes says went well; a stopped run says stopped', () => {
    const old = base({
      hosts: ['sw-edge-01'],
      nodes: { [ID.apply]: { ok_hosts: ['sw-edge-01'] } },
    });
    expect(hostOutcomes(doc, old)[0]?.outcome).toBe('went well');
    const stopped = base({
      hosts: ['sw-edge-01', 'sw-edge-02'],
      nodes: {
        [ID.apply]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'] },
        [ID.check]: { ok_hosts: ['sw-edge-01'] },
      },
      changed: {},
    });
    expect(hostOutcomes(doc, stopped, { stopped: true }).map((h) => h.outcome)).toEqual([
      'not changed',
      'stopped',
    ]);
  });
});

describe('a stopped host says where it stopped as the run header does (AFS-362, AFD-419)', () => {
  const stopped = base({
    hosts: ['sw-edge-01', 'sw-edge-02'],
    nodes: { [ID.apply]: { ok_hosts: ['sw-edge-01', 'sw-edge-02'] } },
    changed: {},
  });

  it('a finished summary names no running step: the step the run was stopped in is used', () => {
    const out = hostOutcomes(doc, stopped, { stopped: true, stoppedAt: ID.check });
    expect(out.map((h) => [h.outcome, h.step?.title, h.stoppedWhere])).toEqual([
      ['stopped', 'Check', 'before'],
      ['stopped', 'Check', 'before'],
    ]);
    expect(outcomeText(out[0] as (typeof out)[number])).toBe('stopped before Check');
  });

  it('after the step at a failure pause; failed hosts there read failed at it', () => {
    const out = hostOutcomes(doc, stopped, {
      stopped: true,
      stoppedAt: ID.check,
      stoppedAfter: true,
    });
    expect(outcomeText(out[0] as (typeof out)[number])).toBe('stopped after Check');
    expect(
      outcomeText({
        outcome: 'failed',
        step: { id: ID.apply, key: 'apply', title: 'Apply config' },
      }),
    ).toBe('failed at Apply config');
    expect(outcomeText({ outcome: 'changed' })).toBe('changed');
  });
});

describe('the summary records what changed', () => {
  const routes: Record<string, Route> = {
    afd_apply_ok: { node: ID.apply, port: 'ok_hosts' },
  };
  const line = (o: object) => JSON.stringify(o);

  it('per step, from task results; routing and the outcome play left out', () => {
    const text = [
      line({ event: 'play', name: '[apply] Apply config', node: ID.apply }),
      line({ event: 'result', status: 'ok', host: 'sw-edge-01', task: 'Push', changed: true }),
      line({ event: 'result', status: 'ok', host: 'sw-edge-02', task: 'Push', changed: false }),
      line({
        event: 'result',
        status: 'ok',
        host: 'sw-edge-01',
        task: 'route',
        group: 'afd_apply_ok',
      }),
      line({
        event: 'result',
        status: 'ok',
        host: 'sw-edge-02',
        task: 'route',
        group: 'afd_apply_ok',
      }),
      line({ event: 'play', name: '[flow] Outcome', node: null }),
      line({ event: 'result', status: 'ok', host: 'sw-edge-02', task: 'end', changed: true }),
    ].join('\n');
    expect(summarizeRun(text, routes).changed).toEqual({ [ID.apply]: ['sw-edge-01'] });
    // Events that never say (an older callback): unknown, not "nothing changed".
    const old = text.replace(/,"changed":(true|false)/g, '');
    expect(summarizeRun(old, routes).changed).toBeUndefined();
  });
});

// AFD-459: hosts counted once each by the end they reached, a rollback said as what it is, and a
// recovery called verified only when a step that checks it passed.
describe('where hosts ended and what a rollback left known', () => {
  const N = {
    start: '01JE0000000000000000000001',
    precheck: '01JE0000000000000000000002',
    upgrade: '01JE0000000000000000000003',
    rollback: '01JE0000000000000000000004',
    verify: '01JE0000000000000000000005',
    upgraded: '01JE0000000000000000000006',
    skipped: '01JE0000000000000000000007',
    restored: '01JE0000000000000000000008',
    broken: '01JE0000000000000000000009',
  };
  /**
   * Start → Pre-check → Upgrade → Upgraded. Pre-check's unchanged → Skipped. Upgrade's failures →
   * Roll back → Verify (verifies the recovery) → Restored; a failure of either → Broken.
   */
  const flow: FlowDocument = {
    schema_version: 2,
    flow: { key: 'os-upgrade', name: 'OS upgrade', version: 1 } as FlowDocument['flow'],
    nodes: [
      { id: N.start, key: 'start', type: 'start', title: 'Start' },
      { id: N.precheck, key: 'precheck', type: 'task', title: 'Pre-check' },
      { id: N.upgrade, key: 'upgrade', type: 'task', title: 'Upgrade' },
      {
        id: N.rollback,
        key: 'roll_back',
        type: 'task',
        title: 'Roll back',
        purpose: 'rollback',
        impl: { kind: 'module', ref: 'cisco.ios.ios_config' },
      },
      {
        id: N.verify,
        key: 'verify',
        type: 'task',
        title: 'Verify',
        verifies_recovery: true,
        // A step bound to nothing checks nothing (AFD-488).
        impl: { kind: 'module', ref: 'cisco.ios.ios_command' },
      },
      {
        id: N.upgraded,
        key: 'upgraded',
        type: 'end',
        title: 'Done',
        outcome: 'success',
        result: 'upgraded',
      },
      {
        id: N.skipped,
        key: 'skipped',
        type: 'end',
        title: 'Already current',
        outcome: 'success',
        result: 'skipped',
      },
      { id: N.restored, key: 'restored', type: 'end', title: 'Restored', outcome: 'success' },
      { id: N.broken, key: 'broken', type: 'end', title: 'Broken', outcome: 'failed' },
    ],
    edges: [
      { id: 'e1', from: { node: N.start, port: 'ok_hosts' }, to: { node: N.precheck } },
      { id: 'e2', from: { node: N.precheck, port: 'ok_hosts' }, to: { node: N.upgrade } },
      { id: 'e3', from: { node: N.precheck, port: 'unchanged' }, to: { node: N.skipped } },
      { id: 'e4', from: { node: N.upgrade, port: 'ok_hosts' }, to: { node: N.upgraded } },
      { id: 'e5', from: { node: N.upgrade, port: 'failed_hosts' }, to: { node: N.rollback } },
      { id: 'e6', from: { node: N.rollback, port: 'ok_hosts' }, to: { node: N.verify } },
      { id: 'e7', from: { node: N.rollback, port: 'failed_hosts' }, to: { node: N.broken } },
      { id: 'e8', from: { node: N.verify, port: 'ok_hosts' }, to: { node: N.restored } },
      { id: 'e9', from: { node: N.verify, port: 'failed_hosts' }, to: { node: N.broken } },
    ] as FlowDocument['edges'],
  };
  const problem = (msg: string) => ({ task: 'Upgrade', status: 'failed' as const, msg });
  /** Five hosts: two upgraded, two skipped, one rolled back; `over` says how the one fared. */
  const run = (
    over: Partial<RunSummary> = {},
    verify: Record<string, string[]> = { ok_hosts: ['fw-03'] },
  ) =>
    base({
      hosts: ['fw-01', 'fw-02', 'fw-03', 'fw-04', 'fw-05'],
      nodes: {
        [N.precheck]: { ok_hosts: ['fw-01', 'fw-02', 'fw-03'], unchanged: ['fw-04', 'fw-05'] },
        [N.upgrade]: { ok_hosts: ['fw-01', 'fw-02'], failed_hosts: ['fw-03'] },
        [N.rollback]: { ok_hosts: ['fw-03'] },
        [N.verify]: verify,
      },
      timings: {
        [N.upgrade]: { start: 10, end: 20 },
        [N.rollback]: { start: 21, end: 30 },
        [N.verify]: { start: 31, end: 40 },
      },
      problems: { [N.upgrade]: { 'fw-03': problem('Image rejected') } },
      ...over,
    });
  const of = (s: RunSummary, d = flow) => hostOutcomes(d, s);
  const host = (s: RunSummary, name: string, d = flow) =>
    of(s, d).find((h) => h.name === name) as ReturnType<typeof hostOutcomes>[number];

  it("counts each host once by the end it reached, by the end's label, adding up to the total", () => {
    const counts = outcomeCounts(flow, of(run()));
    expect(outcomeCountsText(counts, 'device')).toBe(
      '5 devices: 2 upgraded · 2 skipped · 1 rolled back',
    );
    expect(counts.map((c) => [c.key, c.hosts])).toEqual([
      [`end:${N.upgraded}`, ['fw-01', 'fw-02']],
      [`end:${N.skipped}`, ['fw-04', 'fw-05']],
      ['rolled back', ['fw-03']],
    ]);
    // An end without a label counts by its title; the key is the end, so two ends that share a
    // word stay apart.
    expect(host(run(), 'fw-03').end).toMatchObject({ key: 'restored', label: 'Restored' });
    expect(host(run(), 'fw-04').end).toMatchObject({ key: 'skipped', label: 'skipped' });
  });

  it('a recovery is verified only when the host passed the step that checks it', () => {
    expect(host(run(), 'fw-03')).toMatchObject({ rolledBack: true, recovery: 'verified' });
    expect(recoveryText(host(run(), 'fw-03'))).toBe('rollback ran · recovery verified');
    // A host no rollback ran for says nothing of one.
    expect(host(run(), 'fw-01').recovery).toBeUndefined();
    expect(recoveryText(host(run(), 'fw-01'))).toBeUndefined();
  });

  it('the check failed: recovery failed, and counted as that, not as rolled back (AFD-559)', () => {
    const s = run(
      {
        outcome: { 'fw-03': 'Failed at [verify] Verify (outcome: failed)' },
        problems: {
          [N.upgrade]: { 'fw-03': problem('Image rejected') },
          [N.verify]: { 'fw-03': problem('BGP down') },
        },
      },
      { failed_hosts: ['fw-03'] },
    );
    expect(host(s, 'fw-03')).toMatchObject({
      outcome: 'failed',
      ok: false,
      recovery: 'failed',
      end: { key: 'broken', failed: true },
    });
    const failed = '5 hosts: 2 upgraded · 2 skipped · 1 recovery failed';
    expect(outcomeCountsText(outcomeCounts(flow, of(s)))).toBe(failed);
    // The rollback itself failed.
    const broke = run(
      {
        nodes: {
          [N.precheck]: { ok_hosts: ['fw-01', 'fw-02', 'fw-03'], unchanged: ['fw-04', 'fw-05'] },
          [N.upgrade]: { ok_hosts: ['fw-01', 'fw-02'], failed_hosts: ['fw-03'] },
          [N.rollback]: { failed_hosts: ['fw-03'] },
        },
        outcome: { 'fw-03': 'Failed at [rollback] Rollback (outcome: failed)' },
        problems: {
          [N.upgrade]: { 'fw-03': problem('Image rejected') },
          [N.rollback]: { 'fw-03': problem('No backup') },
        },
      },
      {},
    );
    expect(outcomeCounts(flow, of(broke)).at(-1)).toEqual({
      key: 'recovery failed',
      label: 'recovery failed',
      hosts: ['fw-03'],
    });
    expect(outcomeCountsText(outcomeCounts(flow, of(broke)))).toBe(failed);
  });

  it('the check was skipped for the host, or ran before the rollback: not verified', () => {
    expect(host(run({ skipped: { [N.verify]: ['fw-03'] } }), 'fw-03').recovery).toBe(
      'not verified',
    );
    const early = run({
      timings: {
        [N.verify]: { start: 5, end: 9 },
        [N.upgrade]: { start: 10, end: 20 },
        [N.rollback]: { start: 21, end: 30 },
      },
    });
    expect(host(early, 'fw-03').recovery).toBe('not verified');
    // A flow whose rollback goes straight to an end has nothing that checks.
    const plain: FlowDocument = {
      ...flow,
      nodes: flow.nodes.map((n) =>
        n.id === N.verify ? { ...n, verifies_recovery: undefined } : n,
      ),
    };
    expect(host(run(), 'fw-03', plain).recovery).toBe('not verified');
  });

  // AFD-477: Roll back → Verify → a second rollback with no check after it.
  it('a rollback after the check: the check no longer speaks for the device', () => {
    const again = '01JE000000000000000000000A';
    const chained: FlowDocument = {
      ...flow,
      nodes: [
        ...flow.nodes,
        { id: again, key: 'undo_more', type: 'task', title: 'Undo more', purpose: 'rollback' },
      ],
    };
    const second = (over: Partial<RunSummary> = {}, start: number | undefined = 41) =>
      run({
        nodes: {
          [N.precheck]: { ok_hosts: ['fw-01', 'fw-02', 'fw-03'], unchanged: ['fw-04', 'fw-05'] },
          [N.upgrade]: { ok_hosts: ['fw-01', 'fw-02'], failed_hosts: ['fw-03'] },
          [N.rollback]: { ok_hosts: ['fw-03'] },
          [N.verify]: { ok_hosts: ['fw-03'] },
          [again]: { ok_hosts: ['fw-03'] },
        },
        timings: {
          [N.upgrade]: { start: 10, end: 20 },
          [N.rollback]: { start: 21, end: 30 },
          [N.verify]: { start: 31, end: 40 },
          ...(start === undefined ? {} : { [again]: { start, end: start + 5 } }),
        },
        ...over,
      });
    expect(host(second(), 'fw-03', chained)).toMatchObject({
      rolledBack: true,
      recovery: 'not verified',
    });
    // The check ran after both: verified, also when they are listed the other way round.
    expect(host(second({}, 15), 'fw-03', chained).recovery).toBe('verified');
    // The second rollback was skipped for the host: it changed nothing, the check stands.
    expect(host(second({ skipped: { [again]: ['fw-03'] } }), 'fw-03', chained).recovery).toBe(
      'verified',
    );
    // No time for the second rollback: their order is not known, so nothing verifies.
    expect(host(second({}, undefined), 'fw-03', chained).recovery).toBe('not verified');
  });

  it('hosts without an end are counted by a fixed word', () => {
    const s = base({
      hosts: ['fw-01', 'fw-02', 'fw-03'],
      nodes: { [N.precheck]: { ok_hosts: ['fw-01'] }, [N.upgrade]: { ok_hosts: ['fw-01'] } },
      failures: [{ host: 'fw-02', node: N.precheck, task: 'Pre-check', msg: 'No route' }],
      unreachable: ['fw-03'],
    });
    const counts = outcomeCounts(flow, hostOutcomes(flow, s, { hosts: ['fw-09'] }));
    expect(outcomeCountsText(counts)).toBe(
      '4 hosts: 1 upgraded · 1 failed · 1 unreachable · 1 not reached',
    );
  });
});

// AFD-459: the summarizer records the hosts a step's own task was skipped for.
describe('skipped steps in the run summary', () => {
  const play = (node: string, name: string) => JSON.stringify({ event: 'play', node, name, ts: 1 });
  const result = (host: string, task: string, status: string, extra: object = {}) =>
    JSON.stringify({ event: 'result', host, task, status, ts: 2, ...extra });
  it('a host whose own task was skipped is recorded; a helper task or a later result is not', () => {
    const name = '[verify] Verify';
    const events = [
      play(ID.apply, name),
      result('fw-01', name, 'skipped', { changed: false }),
      result('fw-02', name, 'ok', { changed: false }),
      result('fw-02', '[verify] keep output count', 'skipped', { changed: false }),
      // Skipped, then run again (a retry of the step): it did its work.
      result('fw-03', name, 'skipped', { changed: false }),
      result('fw-03', name, 'ok', { changed: true }),
    ].join('\n');
    expect(summarizeRun(events, {}).skipped).toEqual({ [ID.apply]: ['fw-01'] });
    expect(summarizeRun(play(ID.apply, name), {}).skipped).toBeUndefined();
  });
});

describe('AFD-493: parallel branches that reach different ends', () => {
  const nodes = [
    { id: 'start', key: 'start', type: 'start', title: 'Start' },
    { id: 'fork', key: 'fork', type: 'parallel', title: 'Fork' },
    { id: 'a', key: 'a', type: 'task', title: 'A' },
    { id: 'b', key: 'b', type: 'task', title: 'B' },
    { id: 'failed', key: 'failed', type: 'end', title: 'Failed', outcome: 'failed' },
    { id: 'skipped', key: 'skipped', type: 'end', title: 'Skipped', outcome: 'success' },
    { id: 'done', key: 'done', type: 'end', title: 'Done', outcome: 'success' },
  ];
  const wire = (from: string, port: string, to: string) => ({
    id: `${from}.${port}`,
    from: { node: from, port },
    to: { node: to },
  });
  const edges = [
    wire('start', 'ok_hosts', 'fork'),
    wire('fork', 'branch_1', 'a'),
    wire('fork', 'branch_2', 'b'),
    wire('a', 'failed_hosts', 'failed'),
    wire('a', 'ok_hosts', 'done'),
    wire('b', 'ok_hosts', 'done'),
  ];
  const flow = (over: Partial<FlowDocument> = {}) =>
    ({ ...doc, nodes, edges, ...over }) as unknown as FlowDocument;
  const all = ['sw-01', 'sw-02', 'sw-03'];
  const failedAt = {
    failures: [],
    problems: { a: { 'sw-02': { task: 'A', status: 'failed' as const, msg: 'No' } } },
  };
  const ran = base({
    hosts: all,
    nodes: {
      fork: { branch_1: all, branch_2: all },
      a: { ok_hosts: ['sw-01', 'sw-03'], failed_hosts: ['sw-02'] },
      b: { ok_hosts: all },
    },
    outcome: { 'sw-02': 'Failed at A' },
    changed: { b: all },
    ...failedAt,
  });
  const read = (d: FlowDocument, s: RunSummary, o = {}) => {
    const out = hostOutcomes(d, s, o);
    return {
      text: outcomeCountsText(outcomeCounts(d, out)),
      host: out.find((h) => h.name === 'sw-02'),
    };
  };

  it('a failed end counts before one that did not fail, whatever the order of the wires', () => {
    for (const e of [edges, [...edges].reverse()]) {
      const { text, host } = read(flow({ edges: e } as never), ran);
      expect(text).toBe('3 hosts: 1 Failed · 2 Done');
      expect(host).toMatchObject({ outcome: 'failed', ok: false, end: { key: 'failed' } });
      expect(host?.ends?.map((x) => x.key)).toEqual(['failed', 'done']);
    }
  });

  describe('the hosts of a step on a target of its own (AFS-571, AFD-559)', () => {
    // An imported playbook: certificates on every device, for the controller the run was started on.
    const d = {
      ...doc,
      nodes: [
        { id: 'start', key: 'start', type: 'start', title: 'Start' },
        {
          id: 'install',
          key: 'install',
          type: 'task',
          title: 'Install',
          settings: { inventory_target: 'all' },
          impl: { kind: 'module', ref: 'ansible.builtin.copy', params: { dest: '/etc/app/cert' } },
        },
        { id: 'done', key: 'done', type: 'end', title: 'Done', outcome: 'success' },
        { id: 'failed', key: 'failed', type: 'end', title: 'Failed', outcome: 'failed' },
      ],
      edges: [
        wire('start', 'ok_hosts', 'install'),
        wire('install', 'ok_hosts', 'done'),
        wire('install', 'failed_hosts', 'failed'),
      ],
    } as unknown as FlowDocument;
    const work = (hosts: string[]) => ({
      told: true as const,
      ends: true as const,
      steps: { install: [{ hosts, first: 1, last: 1, did: true as const, trace: true as const }] },
    });
    const said = (s: RunSummary) => outcomeCountsText(outcomeCounts(d, hostOutcomes(d, s)));

    it('they count at the good end of the run, not as unknown', () => {
      const s = base({
        hosts: ['localhost', ...all],
        nodes: { install: { ok_hosts: ['localhost'] } },
        changed: { install: all },
        work: work(all),
      });
      expect(said(s)).toBe('4 hosts: 4 Done');
      // One that did nothing in it is not known to be through.
      expect(said({ ...s, work: work(['sw-01', 'sw-02']) })).toBe('4 hosts: 3 Done · 1 unknown');
      expect(said({ ...s, unreachable: ['sw-03'] })).toBe('4 hosts: 3 Done · 1 unreachable');
      // The run came to no good end: nothing to count them at.
      const bad = { ...s, nodes: { install: { failed_hosts: ['localhost'] } } };
      expect(said(bad)).not.toContain('Done');
    });

    it('a target nobody is named of has no empty list in the error', () => {
      const s = base({
        hosts: ['sw-01'],
        nodes: { install: { failed_hosts: ['sw-01'] } },
        outcome: { 'sw-01': 'Failed at Install' },
        targetFailed: { install: [] },
      });
      expect(hostOutcomes(d, s)[0]?.error).toBe('It failed there');
      expect(hostOutcomes(d, { ...s, targetFailed: { install: ['localhost'] } })[0]?.error).toBe(
        'It failed on localhost',
      );
    });
  });

  it('a failure that led to no end is counted as failed, not at the other branch’s end', () => {
    const open = flow({ edges: edges.filter((e) => e.id !== 'a.failed_hosts') } as never);
    const { text, host } = read(open, ran);
    expect(text).toBe('3 hosts: 2 Done · 1 failed');
    expect(host?.end).toBeUndefined();
    expect(host?.ends?.map((x) => x.key)).toEqual(['done']);
  });

  it('a handled failure to an end that did not fail still went well; both ends are listed', () => {
    const handled = flow({
      edges: edges.map((e) => (e.id === 'a.failed_hosts' ? wire('a', e.from.port, 'skipped') : e)),
    } as never);
    const { host } = read(handled, { ...ran, outcome: {} });
    expect(host).toMatchObject({ ok: true, handled: true });
    expect(host?.ends?.map((x) => x.key)).toEqual(['skipped', 'done']);
    // One end by every branch says it all.
    expect(hostOutcomes(handled, ran)[0]).not.toHaveProperty('ends');
  });

  it('a run stopped before the second branch: its hosts stopped, though the first reached Done', () => {
    const half = base({
      hosts: all,
      nodes: { fork: { branch_1: all, branch_2: all }, a: { ok_hosts: all } },
      changed: { a: all },
    });
    expect(read(flow(), half, { stopped: true })).toMatchObject({
      text: '3 hosts: 3 stopped',
      host: { outcome: 'stopped', ok: false, step: { key: 'b' }, stoppedWhere: 'before' },
    });
    // The second branch is switched off: the first one's end is the host's.
    const off = flow({
      nodes: nodes.map((n) => (n.id === 'b' ? { ...n, disabled: true } : n)),
    } as never);
    expect(read(off, half, { stopped: true }).text).toBe('3 hosts: 3 Done');
  });
});
