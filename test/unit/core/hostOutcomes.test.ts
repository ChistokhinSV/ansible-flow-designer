// AFD-397: one word per host of a run (changed, not changed, failed, unreachable, stopped, not
// reached), where it went wrong and the first error masked and cut, and "put back as it was" for a
// host whose rollback step succeeded (going well only at an end that did not fail). The summarizer
// records what each step's tasks changed, routing left out.
import { describe, expect, it } from 'vitest';
import type { Route } from '../../../src/core/engine/types';
import type { FlowDocument } from '../../../src/core/flow/types';
import { type RunSummary, summarizeRun } from '../../../src/core/run/events';
import { hostOutcomes, outcomeText } from '../../../src/core/run/outcome';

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

  it('a word per host, where it went wrong, the first error masked', () => {
    const out = hostOutcomes(doc, summary, { secrets: ['s3cr3t'], hosts: ['sw-edge-03'] });
    const step = { id: ID.apply, key: 'apply', title: 'Apply config' };
    expect(out).toEqual([
      // Its rollback failed too, to a failed end: it failed where it first failed.
      { name: 'fw-01', outcome: 'failed', ok: false, step, putBack: false, error: 'Commit failed' },
      { name: 'sw-edge-01', outcome: 'changed', ok: true, putBack: false },
      { name: 'sw-edge-02', outcome: 'not changed', ok: true, putBack: false },
      {
        name: 'sw-edge-04',
        outcome: 'failed',
        ok: true,
        step,
        putBack: true,
        handled: true,
        error: 'Login with ******** refused',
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
