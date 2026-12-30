// AFD-81: the run summary line by line while the run goes. Pushed line by line, the summarizer
// matches the batch summary of every prefix; a partial summary holds back failures the play may
// still rescue, names the running node and never says the run stopped early.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import type { FlowDocument } from '../../../src/core/flow/types';
import { createSummarizer, splitLines, summarizeRun } from '../../../src/core/run/events';
import { runStates, runVerdict } from '../../../src/core/run/view';

const dir = join(__dirname, '../../fixtures/engine');
const doc = parse(readFileSync(join(dir, 'routing-ports.flow.yaml'), 'utf8')) as FlowDocument;
const { routes } = optionA.generate(doc, { source: 'routing-ports.flow.yaml' });
const lines = readFileSync(join(dir, 'routing-ports.events.jsonl'), 'utf8').split('\n');
const id = (key: string) => doc.nodes.find((n) => n.key === key)?.id ?? '';

describe('createSummarizer', () => {
  it('pushed line by line, its summary is the batch summary of every prefix', () => {
    const s = createSummarizer(routes);
    for (let i = 0; i < lines.length; i++) {
      s.push(lines[i] as string);
      // Asking for a summary, partial or full, changes nothing that follows.
      s.summary({ partial: true });
      expect(s.summary()).toEqual(summarizeRun(lines.slice(0, i + 1).join('\n'), routes));
    }
  });

  it('a partial summary names the running node and holds back what a rescue may route', () => {
    const s = createSummarizer(routes);
    const play = (key: string) =>
      JSON.stringify({ event: 'play', name: `[x] ${key}`, node: id(key), ts: 1 });
    const failed = JSON.stringify({
      event: 'result',
      status: 'failed',
      host: 'h01',
      task: 'Work',
      node: id('work'),
      msg: 'boom',
      ts: 2,
    });
    s.push(play('work'));
    s.push(failed);
    const live = s.summary({ partial: true });
    expect(live.running).toBe(id('work'));
    // Not yet lost: the block's rescue comes next in the same play.
    expect(live.failures).toEqual([]);
    expect(live.stoppedEarly).toBe(false);
    expect(live.problems?.[id('work')]?.h01?.msg).toBe('boom');
    // The full summary of the same lines calls it lost, as a finished run would.
    expect(s.summary().failures).toHaveLength(1);
    expect(s.summary().running).toBeUndefined();
    expect(runStates(doc, live)[id('work')]?.state).toBe('running');
  });

  it('after the stats, no node is running', () => {
    const s = createSummarizer(routes);
    for (const line of lines) s.push(line);
    expect(s.summary({ partial: true }).running).toBeUndefined();
  });

  it("counts Ansible's implicit localhost as a host when a step runs on it, not for bookkeeping", () => {
    const s = createSummarizer(routes);
    const result = (node?: string) =>
      JSON.stringify({ event: 'result', status: 'ok', host: 'localhost', task: 't', ts: 2, node });
    // A play of the generator's own (restore host sets, outcome): no node.
    s.push(JSON.stringify({ event: 'play', name: '[x] Segment 1: restore host sets', ts: 1 }));
    s.push(result());
    expect(s.summary().hosts).toEqual([]);
    s.push(JSON.stringify({ event: 'play', name: '[x] work', node: id('work'), ts: 3 }));
    s.push(result(id('work')));
    expect(s.summary().hosts).toEqual(['localhost']);
  });
});

describe('splitLines', () => {
  it('keeps a line cut between two reads until its end arrives', () => {
    const a = splitLines('', '{"a":1}\n{"b"');
    expect(a).toEqual({ lines: ['{"a":1}'], carry: '{"b"' });
    expect(splitLines(a.carry, ':2}\n')).toEqual({ lines: ['{"b":2}'], carry: '' });
    expect(splitLines('', 'no end yet')).toEqual({ lines: [], carry: 'no end yet' });
  });
});

// AFD-353: the last step of a subflow routes its hosts straight into the subflow's port group;
// the run view still counts them at that step (it read "not reached" though it ran).
describe('a step whose port leaves its subflow', () => {
  const levels = parse(readFileSync(join(dir, 'routing-levels.flow.yaml'), 'utf8')) as FlowDocument;
  const generated = optionA.generate(levels, { source: 'routing-levels.flow.yaml' });
  const stage = '01JCR2N0000000000000000002';
  const connect = '01JCR2N0000000000000000008';
  const event = (e: Record<string, unknown>) => JSON.stringify({ ts: 1, ...e });

  it('the route names the step on the way', () => {
    const [group, route] =
      Object.entries(generated.routes).find(([, r]) => r.node === stage && r.port === 'ok_hosts') ??
      [];
    expect(group).toBeDefined();
    expect(route?.via?.[connect]).toEqual([{ node: connect, port: 'ok_hosts' }]);
  });

  it('counts the host at the step whose play routed it, and at the subflow', () => {
    const group = Object.entries(generated.routes).find(
      ([, r]) => r.node === stage && r.port === 'ok_hosts',
    )?.[0];
    const text = [
      event({ event: 'play', name: '[connect] Connect', node: connect }),
      event({ event: 'result', status: 'ok', host: 'h01', task: 'Ping', node: connect }),
      event({ event: 'result', status: 'ok', host: 'h01', task: 'route', node: connect, group }),
    ].join('\n');
    const s = summarizeRun(text, generated.routes);
    expect(s.nodes[stage]).toEqual({ ok_hosts: ['h01'] });
    // Apart from where hosts ended (scenarios read `nodes`): connect is no end of the flow.
    expect(s.nodes[connect]).toBeUndefined();
    expect(s.exits?.[connect]).toEqual({ ok_hosts: ['h01'] });
    const states = runStates(levels, s);
    expect(states[connect]).toMatchObject({ state: 'ok', hosts: 1 });
    expect(states[stage]).toMatchObject({ state: 'ok', hosts: 1 });
  });
});

// AFS-208: an include_role that cannot find its role fails inside the step's block; the rescue
// routes the host to the open failed_hosts port, but Ansible keeps it failed: no later play runs on
// it (the outcome play never fails it) and Ansible ends with 0. The run still failed that host.
describe('a host Ansible left out of the outcome play', () => {
  const event = (e: Record<string, unknown>) => JSON.stringify({ ts: 1, ...e });
  const lines = [
    event({ event: 'play', name: '[probe] Probe', node: id('probe') }),
    event({
      event: 'result',
      status: 'failed',
      host: 'h01',
      task: '[probe] Apply role',
      node: id('probe'),
      msg: "The role 'motd' was not found",
    }),
    event({
      event: 'result',
      status: 'ok',
      host: 'h01',
      task: '[probe] route failed_hosts',
      node: id('probe'),
      group: 'flow_probe_failed_hosts',
    }),
  ];

  it('the route of an open fail port says what the outcome play fails it with', () => {
    expect(routes.flow_probe_failed_hosts?.fails).toBe(
      'Stopped at [probe] Probe: failed_hosts is not wired',
    );
    expect(routes.flow_probe_ok_hosts?.fails).toBeUndefined();
  });

  it('fails it once the run has ended, not while it goes', () => {
    const ended = summarizeRun([...lines, event({ event: 'stats' })].join('\n'), routes);
    expect(ended.outcome).toEqual({ h01: 'Stopped at [probe] Probe: failed_hosts is not wired' });
    expect(ended.failures).toEqual([]);
    expect(
      runVerdict({ id: 'r', mode: 'check', state: 'done', rc: 0, summary: ended } as never),
    ).toEqual({ ok: false, failed: 1 });
    // While the run goes, the outcome play may still come.
    const s = createSummarizer(routes);
    for (const l of lines) s.push(l);
    expect(s.summary({ partial: true }).outcome).toEqual({});
  });

  it('keeps the message of the outcome play when it did fail the host', () => {
    const text = [
      ...lines,
      event({ event: 'play', name: '[routing-ports] Outcome' }),
      event({ event: 'result', status: 'failed', host: 'h01', task: 'x', msg: 'said by Ansible' }),
      event({ event: 'stats' }),
    ].join('\n');
    expect(summarizeRun(text, routes).outcome).toEqual({ h01: 'said by Ansible' });
  });

  it('leaves it out of a run that stopped early: its hosts failed where it stopped', () => {
    const text = [
      ...lines,
      event({
        event: 'result',
        status: 'failed',
        host: 'h01',
        task: '[probe] max_fail_percentage 40 exceeded',
        node: id('probe'),
        msg: 'Flow stopped at [probe]: 1 of 1 hosts failed',
      }),
      event({ event: 'stats' }),
    ].join('\n');
    const s = summarizeRun(text, routes);
    expect(s.stoppedEarly).toBe(true);
    expect(s.outcome).toEqual({});
  });
});

describe('hosts nobody can tell apart (AFD-559)', () => {
  const run = (count: number, steps: number) => {
    const s = createSummarizer({});
    const push = (e: object) => s.push(JSON.stringify(e));
    const all = Array.from({ length: count }, (_, i) => `sw-${i}`);
    push({ event: 'start', tells: 2 });
    for (const host of all) push({ event: 'blind', host });
    for (let i = 0; i < steps; i++) {
      push({ event: 'play', node: `s${i}`, name: `[x] s${i}`, ts: i });
      for (const host of all)
        push({
          event: 'result',
          status: 'ok',
          changed: true,
          host,
          node: `s${i}`,
          task: 'Push',
          action: 'ansible.builtin.copy',
        });
    }
    return s;
  };

  it('each of them may have been changed by any step on another, one by one or in a crowd', () => {
    // The step on the host itself is told by its own work.
    const few = run(3, 2).summary({ partial: true }).work?.steps[''];
    expect(few?.flatMap((g) => g.hosts).sort()).toEqual(['sw-0', 'sw-1', 'sw-2']);
    expect(few?.every((g) => g.trace)).toBe(true);
    const many = run(300, 2).summary({ partial: true }).work?.steps[''];
    expect(many?.map(({ hosts: _hosts, ...g }) => g)).toEqual(
      few?.map(({ hosts: _hosts, ...g }) => g),
    );
  });

  it('a summary takes about as much more time as there are more hosts', () => {
    const time = (count: number) => {
      const s = run(count, 10);
      const took = [0, 1, 2].map(() => {
        const from = performance.now();
        s.summary({ partial: true });
        return performance.now() - from;
      });
      return Math.min(...took);
    };
    time(200);
    // Eight times the hosts: pair by pair this was over 40 times the work.
    expect(time(1600)).toBeLessThan(25 * time(200) + 50);
  });
});
