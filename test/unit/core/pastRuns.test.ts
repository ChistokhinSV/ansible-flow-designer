// AFD-245: what the Run panel lists of a kept run.
import { describe, expect, it } from 'vitest';
import type { RunView } from '../../../src/core/protocol';
import { pastRunLabel, pastRunOf, runHosts } from '../../../src/core/run/pastRuns';

const run = (more: Partial<RunView> = {}): RunView =>
  ({
    id: '20261112T140200Z',
    mode: 'check',
    state: 'done',
    startedAt: '2026-11-12T14:02:00.000Z',
    flowVersion: 7,
    summary: {
      hosts: ['sw1', 'sw2', 'sw3'],
      nodes: {},
      outcome: { sw2: 'failed' },
      failures: [{ host: 'sw2' }, { host: 'sw3' }],
    },
    ...more,
  }) as unknown as RunView;

describe('kept runs (AFD-245)', () => {
  it('a finished run: hosts, the hosts that failed counted once, the version it ran', () => {
    expect(pastRunOf(run())).toEqual({
      id: '20261112T140200Z',
      mode: 'check',
      startedAt: '2026-11-12T14:02:00.000Z',
      ok: true,
      hosts: 3,
      failed: 2,
      flowVersion: 7,
    });
  });

  it('AFD-402: a host that could not be reached is said unreachable, not failed', () => {
    const lost = pastRunOf(
      run({
        summary: {
          hosts: ['fw-01', 'sw-edge-01', 'far-01'],
          nodes: {},
          outcome: {},
          failures: [{ host: 'far-01' }],
          unreachable: [],
          problems: { n1: { 'far-01': { task: 'Ping', status: 'unreachable' } } },
        } as never,
      }),
    );
    expect(lost?.unreachable).toBe(1);
    expect(lost && pastRunLabel(lost, 'en-GB')).toMatch(/· 3 hosts, 1 unreachable$/);
    const both = pastRunOf(run({ summary: { ...run().summary, unreachable: ['sw3'] } as never }));
    expect(both && pastRunLabel(both, 'en-GB')).toMatch(/· 3 hosts, 1 failed, 1 unreachable$/);
  });

  it('a run still going, or one that never got events, is not listed', () => {
    expect(pastRunOf(run({ state: 'running' }))).toBeUndefined();
    expect(pastRunOf(run({ summary: undefined }))).toBeUndefined();
  });

  it('the line says the kind and the result', () => {
    const past = pastRunOf(run());
    expect(past && pastRunLabel(past, 'en-GB')).toMatch(/· skeleton · 3 hosts, 2 failed$/);
    const real = pastRunOf(
      run({
        mode: 'real',
        rc: 0,
        summary: { hosts: ['sw1'], nodes: {}, outcome: {}, failures: [], unreachable: [] } as never,
      }),
    );
    expect(real && pastRunLabel(real, 'en-GB')).toMatch(/· real run · 1 host, all passed$/);
    const part = pastRunOf(
      run({ partial: { node: 'n', only: true, line: 'Ran "Validate" alone', stubbed: [] } }),
    );
    expect(part?.partial).toBe('Ran "Validate" alone');
    expect(part && pastRunLabel(part, 'en-GB')).toContain('· part of the flow ·');
    const stopped = pastRunOf(run({ state: 'error' }));
    expect(stopped && pastRunLabel(stopped, 'en-GB')).toMatch(/did not finish$/);
    // AFD-418: a run the user stopped says so.
    const byUser = pastRunOf(run({ state: 'error', errorCode: 'cancelled' }));
    expect(byUser && pastRunLabel(byUser, 'en-GB')).toMatch(/· skeleton · 3 hosts, stopped$/);
  });

  it('says "all passed" only of a run Ansible itself ended well', () => {
    const clean = { hosts: ['sw1'], nodes: {}, outcome: {}, failures: [], unreachable: [] };
    const label = (more: Partial<RunView>) => {
      const past = pastRunOf(run({ mode: 'real', summary: clean as never, ...more }));
      return past && pastRunLabel(past, 'en-GB').replace(/^.*1 host, /, '');
    };
    expect(label({ rc: 0 })).toBe('all passed');
    for (const rc of [1, 5, 99, 250]) expect(label({ rc })).toBe(`exit ${rc}`);
    expect(label({ rc: 0, summary: { ...clean, stoppedEarly: true } as never })).toBe(
      'stopped early',
    );
    expect(label({})).not.toBe('all passed');
    expect(label({ state: 'error', errorCode: 'lost' })).toBe('connection lost, may still go on');
    expect(label({ rc: 2, awx: { jobId: 7 } as never })).toBe('failed');
  });

  it('a debug run is listed as a debug run, not a skeleton (AFD-385)', () => {
    const debug = pastRunOf(
      run({ state: 'error', step: { debug: true } as unknown as RunView['step'] }),
    );
    expect(debug?.debug).toBe(true);
    expect(debug && pastRunLabel(debug, 'en-GB')).toMatch(/· debug run · 3 hosts, did not finish$/);
  });

  it('a debug run stopped before its first step counts the hosts stopped there (AFD-393)', () => {
    const step = {
      debug: true,
      every: false,
      points: [],
      pauses: 1,
      stopped: { node: 'n1', hosts: ['fw-01', 'sw-edge-01'], reason: 'driver', failed: ['fw-02'] },
    } as unknown as RunView['step'];
    const empty = { hosts: [], nodes: {}, outcome: {}, failures: [] } as never;
    const withEmpty = pastRunOf(run({ state: 'error', summary: empty, step }));
    expect(withEmpty?.hosts).toBe(3);
    expect(withEmpty && pastRunLabel(withEmpty, 'en-GB')).toMatch(/· debug run · 3 hosts,/);
    // Stopped before any event made a summary: still listed, with its hosts.
    expect(pastRunOf(run({ state: 'error', summary: undefined, step }))?.hosts).toBe(3);
    expect(runHosts(run({ state: 'error', summary: empty, step }))).toEqual([
      'fw-01',
      'sw-edge-01',
      'fw-02',
    ]);
  });

  it('a run of the server still going says so, not "did not finish" (AFS-139)', () => {
    const going = { id: 'r5', mode: 'check' as const, startedAt: '2026-11-12T14:02:00.000Z' };
    expect(
      pastRunLabel({ ...going, ok: false, hosts: 0, failed: 0, running: true }, 'en-GB'),
    ).toMatch(/· skeleton · running$/);
  });

  it('a run of the server that ended early says how, when the server knows (AFS-147)', () => {
    const ended = { id: 'r6', mode: 'real' as const, startedAt: '2026-11-12T14:02:00.000Z' };
    expect(
      pastRunLabel({ ...ended, ok: false, hosts: 2, failed: 0, ended: 'stopped' }, 'en-GB'),
    ).toMatch(/· real run · 2 hosts, stopped$/);
    // AFS-575: and which flow it ran, when the server says it.
    const place = 'branch lab, commit 999999999999';
    expect(
      pastRunLabel({ ...ended, ok: true, hosts: 2, failed: 0, place }, 'en-GB', 'server'),
    ).toMatch(/· real run · 2 hosts, went well · branch lab, commit 999999999999$/);
  });

  it("in a server's words: check, went well, failed, and the time with its zone (AFS-153)", () => {
    const base = { id: 'r7', mode: 'check' as const, startedAt: '2026-11-18T14:48:00.000Z' };
    const well = pastRunLabel({ ...base, ok: true, hosts: 4, failed: 0 }, 'en-GB', 'server');
    expect(well).toMatch(/· check · 4 hosts, went well$/);
    expect(well).toMatch(/[A-Z]{2,5}|GMT|UTC/);
    expect(well).not.toBe(pastRunLabel({ ...base, ok: true, hosts: 4, failed: 0 }, 'en-GB'));
    expect(pastRunLabel({ ...base, ok: false, hosts: 1, failed: 0 }, 'en-GB', 'server')).toMatch(
      /· check · 1 host, failed$/,
    );
  });
});
