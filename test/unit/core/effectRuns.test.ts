// AFD-483, 484, 487, 488, 497: a host never reads verified, recovered or untouched when the run
// did not prove it, and a run that did prove it still says so. Each case is a real run's events.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { awxEventsToLines, playNodes } from '../../../src/core/awx/events';
import type { AwxJobEvent } from '../../../src/core/awx/types';
import { optionA } from '../../../src/core/engine/optionA';
import { hostEffects } from '../../../src/core/run/effect';
import { type RunSummary, summarizeRun } from '../../../src/core/run/events';
import { hostOutcomes, outcomeText } from '../../../src/core/run/outcome';
import { EFFECT_CASES, type EffectCase } from '../../shared/effectCases';

const eventsOf = (c: EffectCase) =>
  readFileSync(join(__dirname, `../../fixtures/effects/${c.file}.jsonl`), 'utf8');
const summaryOf = (c: EffectCase, events = eventsOf(c)): RunSummary =>
  summarizeRun(events, optionA.generate(c.doc, { source: 'effects.flow.yaml' }).routes);
/** Each host's effect, and its recovery when a rollback ran for it. */
function wordsOf(c: EffectCase, summary: RunSummary) {
  const effect = hostEffects(c.doc, summary, c.mode ?? 'real');
  return Object.fromEntries(
    hostOutcomes(c.doc, summary, { stopped: !!c.cutAt }).map((o) => [
      o.name,
      [effect(o), ...(o.recovery ? [o.recovery] : [])],
    ]),
  );
}
const named = (file: string) => EFFECT_CASES.find((c) => c.file === file) as EffectCase;

describe('what a run proves of each host', () => {
  for (const c of EFFECT_CASES)
    it(c.name, () => {
      expect(wordsOf(c, summaryOf(c))).toEqual(c.hosts);
    });

  // Runs kept from before the summary recorded its hosts' work, and events of an older callback.
  describe('an older run never says more than a new one', () => {
    const strength = { unknown: 0, 'none expected': 1, verified: 1 } as Record<string, number>;
    const older = (c: EffectCase) =>
      eventsOf(c)
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const { tells, steps, step, changed_when, real, reads, on, ...e } = JSON.parse(line);
          return JSON.stringify(e);
        })
        .join('\n');
    for (const c of EFFECT_CASES)
      it(c.name, () => {
        const { work, ...kept } = summaryOf(c);
        // AFD-509: one kept before a check's own changes were told apart.
        const before = Object.fromEntries(
          Object.entries(work?.steps ?? {}).map(([id, groups]) => [
            id,
            groups.map(({ open, looked, acts, ...g }) => g),
          ]),
        );
        const rc = { ...kept, work: { ...(work?.told ? { told: true } : {}), steps: before } };
        // Neither says that an item of a loop failed, nor on which machine a task worked, nor what
        // the tasks of a role that changed nothing were.
        const mute = [
          'loop-item-fails',
          'changes-alias',
          'changes-alias-itself',
          'changes-dns-name',
          'changes-controller-address',
          'changes-controller-itself',
          'changes-dns-itself',
          'changes-blind-itself',
          'changes-moved-host',
          'changes-unknown-name',
          'check-network-file',
          'check-pings-asserts',
        ];
        if ([...mute, 'changes-task-address'].includes(c.file)) return;
        // The step a stopped run names is all an older one says of a step that was cut off.
        const again = c.cutAt ? [rc] : [rc, kept, summaryOf(c, older(c))];
        for (const summary of again)
          for (const [host, words] of Object.entries(wordsOf(c, summary as RunSummary))) {
            const [effect, recovery] = c.hosts[host] ?? [];
            if (!strength[effect ?? 'unknown']) expect([host, words[0]]).toEqual([host, 'unknown']);
            if (recovery !== 'verified') expect([host, words[1]]).not.toEqual([host, 'verified']);
          }
      });
    it('a plain change and check keep their words', () => {
      for (const file of [
        'change-checked',
        'rollback-checked',
        'subflow-checked',
        'subflow-changes-looks',
        'check-changes-checked',
      ]) {
        const { work: _, ...kept } = summaryOf(named(file));
        expect(wordsOf(named(file), kept as RunSummary)).toEqual(named(file).hosts);
      }
    });
  });

  it('a step titled like a task of the generator still counts as a change', () => {
    const c = named('change-checked');
    const lines = eventsOf(c).split('\n').filter(Boolean);
    const at = lines.findIndex((l) => JSON.parse(l).changed === true);
    const change = JSON.parse(lines[at] as string);
    const key = /^\[[^\]]+\]/.exec(change.task)?.[0];
    lines[at] = JSON.stringify({ ...change, task: `${key} keep the old config` });
    const groups = summaryOf(c, lines.join('\n')).work?.steps[change.node] ?? [];
    expect(groups.some((g) => g.trace && g.hosts.includes(change.host))).toBe(true);
  });

  it('the work of one segment beside the ports of another verifies nothing', () => {
    // A live view of a run with approvals joins summaries: the work of its last segment only.
    const c = named('change-checked');
    const s = summaryOf(c);
    const [changed, checked] = c.doc.nodes.filter((n) => n.type === 'task').map((n) => n.id);
    const steps = { ...s.work?.steps };
    delete steps[changed as string];
    expect(steps[checked as string]).toBeDefined();
    expect(wordsOf(c, { ...s, work: { told: true, steps } })['fw-01']).toEqual(['unknown']);
  });

  it('a step only the ports know, beside recorded work, may have changed the host', () => {
    // The joined summary keeps the last segment's `changed` too: it does not speak for the others.
    const c = named('nothing-changed');
    const s = summaryOf(c);
    const steps = { ...s.work?.steps };
    delete steps[c.doc.nodes.find((n) => n.key === 'change')?.id as string];
    expect(wordsOf(c, { ...s, work: { told: true, steps } })['fw-01']).toEqual(['unknown']);
  });

  it('a rollback whose hosts leave its subflow as failed reads by how it went itself', () => {
    // AFD-499: both ports of the rollback lead out by failed_hosts, so into one group. Two runs of it
    // are recorded (rolling-rollback-out, rolling-rollback-failed-out); this has batches of two, and
    // a host lost inside the rollback.
    const c = structuredClone(named('rolling-rollback'));
    const batches = c.doc.nodes.find((n) => n.key === 'batches');
    const undo = batches?.subflow?.nodes?.find((n) => n.key === 'undo');
    if (!batches?.subflow || !undo) throw new Error('the case has another shape');
    batches.subflow.boundary = {
      in: batches.subflow.boundary?.in,
      outputs: {
        failed_hosts: ['ok_hosts', 'failed_hosts'].map((port) => ({ node: undo.id, port })),
      },
    };
    const well = eventsOf(c).replaceAll('flow_batches_ok_hosts', 'flow_batches_failed_hosts');
    const words = { 'fw-01': ['unknown', 'not verified'], 'fw-02': ['unknown', 'not verified'] };
    const s = summaryOf(c, well);
    expect(wordsOf(c, s)).toMatchObject(words);
    expect(s.exits?.[undo.id]).toEqual({ ok_hosts: ['fw-01', 'fw-02', 'fw-03'] });
    expect(s.nodes[batches.id]).toEqual({ failed_hosts: ['fw-01', 'fw-02', 'fw-03'] });
    // On fw-01 the rollback fails.
    const bad = well.split('\n').map((line) => {
      if (!line.includes('"host":"fw-01"') || !line.includes('"task":"[undo] ')) return line;
      return line
        .replace(
          '"status":"ok","host":"fw-01","task":"[undo] undo"',
          '"status":"failed","host":"fw-01","task":"[undo] undo"',
        )
        .replace('route ok_hosts, unreachable', 'route failed_hosts');
    });
    const failed = summaryOf(c, bad.join('\n'));
    expect(wordsOf(c, failed)).toMatchObject({ ...words, 'fw-01': ['unknown', 'failed'] });
    // Lost inside the rollback: the task that routes on is the same, and it did not go well.
    const lost = well.replace(
      '"status":"ok","host":"fw-01","task":"[undo] undo"',
      '"status":"unreachable","host":"fw-01","task":"[undo] undo"',
    );
    expect(wordsOf(c, summaryOf(c, lost))['fw-01']).toEqual(['unknown', 'failed']);
  });

  it('a machine a task was delegated to is named beside the hosts of the run', () => {
    // AFD-499
    const step = (c: EffectCase, key: string) => c.doc.nodes.find((n) => n.key === key)?.id;
    const others = (file: string) => summaryOf(named(file)).others;
    const backup = summaryOf(named('backup-server'));
    expect(backup.others).toEqual({
      'backup.example.com': [step(named('backup-server'), 'more')],
    });
    expect(backup.hosts).toEqual(['fw-01', 'fw-02', 'fw-03']);
    // The controller, and a host of the run by whatever name, are not strangers.
    for (const file of ['only-report', 'changes-alias', 'changes-dns-name', 'change-checked'])
      expect(others(file)).toBeUndefined();
  });

  it('a run cut off inside a step says its hosts were in it; one that had not begun it, before', () => {
    // AFD-494
    const c = named('change-cut');
    const cut = summaryOf(c);
    const more = c.doc.nodes.find((n) => n.key === 'more');
    if (!more) throw new Error('the case has another shape');
    const said = (s: RunSummary) =>
      hostOutcomes(c.doc, s, { stopped: true, stoppedAt: more.id }).map(outcomeText);
    expect(said(cut)).toEqual(cut.hosts.map(() => `stopped in ${more.title}`));
    const without = eventsOf(c)
      .split('\n')
      .filter((l) => !(l.includes(more.id) && l.includes('"host":"fw-03"')));
    expect(said(summaryOf(c, without.join('\n')))).toEqual([
      `stopped in ${more.title}`,
      `stopped in ${more.title}`,
      `stopped before ${more.title}`,
    ]);
    // Without the running step's name (a finished summary), by the hosts' own work.
    const { running: _r, ...finished } = cut;
    expect(hostOutcomes(c.doc, finished, { stopped: true }).map(outcomeText)).toEqual(
      cut.hosts.map(() => `stopped in ${more.title}`),
    );
    // A run kept before its hosts' work was recorded claims no more than it did.
    const { work: _w, ...old } = cut;
    expect(said(old)).toEqual(cut.hosts.map(() => `stopped before ${more.title}`));
  });

  it('a retried check counts by its last attempt', () => {
    const c = named('change-checked');
    const check = c.doc.nodes.find((n) => n.key === 'check')?.id;
    const lines = eventsOf(c).split('\n').filter(Boolean);
    const from = lines.findIndex(
      (l) => JSON.parse(l).event === 'play' && JSON.parse(l).node === check,
    );
    const to = lines.findIndex((l, i) => i > from && JSON.parse(l).event === 'play');
    const attempt = lines.slice(from + 1, to < 0 ? -1 : to);
    const failed = attempt
      .filter((l) => JSON.parse(l).event === 'host' || JSON.parse(l).task === '[check] check')
      .map((l) => l.replace('"status":"ok"', '"status":"failed"'));
    const retry = JSON.stringify({ event: 'retry', node: check, hosts: Object.keys(c.hosts) });
    const events = [
      ...lines.slice(0, from + 1),
      ...failed,
      retry,
      ...attempt,
      ...lines.slice(from + 1 + attempt.length),
    ];
    expect(wordsOf(c, summaryOf(c, events.join('\n')))).toEqual(c.hosts);
  });

  it('a check of one command that may change anything keeps its word: the mark says it checks', () => {
    const c = named('change-checked');
    const only = { ...c, doc: { ...c.doc, nodes: [...c.doc.nodes] } };
    const [changed] = c.doc.nodes.filter((n) => n.type === 'task').map((n) => n.id);
    const lines = eventsOf(c)
      .split('\n')
      .filter((l) => l && JSON.parse(l).node !== changed);
    // It ran a command, so "no effect expected" would be too much; it is what looked at the host.
    expect(wordsOf(only, summaryOf(only, lines.join('\n')))).toEqual(c.hosts);
    // Told by changed_when that it changed the host, it is a change nothing looked at.
    const said = lines.map((l) => {
      const e = JSON.parse(l);
      return e.task === '[check] check' ? JSON.stringify({ ...e, changed_when: true }) : l;
    });
    expect(wordsOf(only, summaryOf(only, said.join('\n')))['fw-01']).toEqual(['unknown']);
  });

  it('a change that ran over its timeout is not verified by a check after it (AFD-513)', () => {
    const c = named('change-checked');
    const s = summaryOf(c);
    expect(wordsOf(c, s)['fw-01']).toEqual(['verified']);
    const change = c.doc.nodes.find((n) => n.key === 'change')?.id as string;
    // The host took the timeout port, and the check runs on that path.
    const nodes = { ...s.nodes, [change]: { timeout: ['fw-01'] } };
    expect(wordsOf(c, { ...s, nodes })['fw-01']).toEqual(['unknown']);
    // Without the port, the run's events say it.
    const events = eventsOf(c)
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const e = JSON.parse(l);
        return e.task?.startsWith('[change]') && e.host === 'fw-01' && !e.group
          ? JSON.stringify({ ...e, status: 'failed', ignored: true, going: true })
          : l;
      });
    expect(wordsOf(c, summaryOf(c, events.join('\n')))['fw-01']).toEqual(['unknown']);
  });

  it('AWX says of a task that ran over its timeout that it may go on (AFD-513)', () => {
    const line = (res: Record<string, unknown>) =>
      JSON.parse(
        awxEventsToLines(
          [
            {
              counter: 1,
              event: 'runner_on_failed',
              event_data: { host: 'fw-01', task: '[change] change', res },
              created: '2026-11-12T14:02:00.000Z',
            } as unknown as AwxJobEvent,
          ],
          new Map(),
        ),
      );
    expect(line({ timedout: { period: 3 } }).going).toBe(true);
    expect(line({ rc: 1 }).going).toBeUndefined();
  });

  it('a task delegated to another device leaves that one unknown', () => {
    const c = named('nothing-changed');
    const lines = eventsOf(c)
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const e = JSON.parse(l);
        return e.task === '[change] change' && e.host === 'fw-01'
          ? JSON.stringify({ ...e, changed: true, on: 'fw-02' })
          : l;
      });
    expect(wordsOf(c, summaryOf(c, lines.join('\n')))).toMatchObject({
      // A file is written where the task ran, and nowhere else.
      'fw-01': ['none expected'],
      'fw-02': ['unknown'],
      'fw-03': ['none expected'],
    });
  });
});

describe('the same runs in AWX', () => {
  /** The recorded events as AWX keeps them: no word on steps or on what a report leaves out. */
  const awx = (c: EffectCase) => {
    let play = '';
    const events = eventsOf(c)
      .split('\n')
      .filter(Boolean)
      .flatMap((line, i): AwxJobEvent[] => {
        const e = JSON.parse(line);
        if (e.event === 'play') play = e.name;
        const kind =
          e.event === 'play'
            ? 'playbook_on_play_start'
            : e.event === 'host'
              ? 'runner_on_start'
              : e.event === 'stats'
                ? 'playbook_on_stats'
                : e.event === 'result'
                  ? `runner_on_${e.status}`
                  : e.event === 'item'
                    ? `runner_item_on_${e.status}`
                    : '';
        if (!kind) return [];
        const res = {
          ...(e.group ? { add_group: e.group } : {}),
          ...(e.changed === undefined ? {} : { changed: e.changed }),
          ...(e.on ? { _ansible_delegated_vars: { ansible_delegated_host: e.on } } : {}),
          // What Ansible's own results say of a background job.
          ...(e.going ? { ansible_job_id: e.going, started: 1, finished: 0 } : {}),
          ...(e.ended ? { ansible_job_id: e.ended, started: 1, finished: 1 } : {}),
        };
        return [
          {
            id: i,
            counter: i,
            event: kind,
            event_data: {
              play,
              ...(e.host ? { host: e.host } : {}),
              ...(e.task ? { task: e.task, task_action: e.action } : {}),
              ...(e.ignored ? { ignore_errors: true } : {}),
              res,
            },
            created: new Date(1_750_000_000_000 + e.ts * 1000).toISOString(),
          } as unknown as AwxJobEvent,
        ];
      });
    return summaryOf(c, awxEventsToLines(events, playNodes(c.doc)));
  };
  // AWX does not say that two names are one device, that a host is the controller, or over which
  // connection a task ran.
  const unsaid = [
    'changes-alias',
    'changes-alias-itself',
    'changes-controller-itself',
    'changes-dns-itself',
    'changes-blind-itself',
    'changes-moved-host',
    'controller-managed',
    'check-network-file',
  ];
  for (const c of EFFECT_CASES.filter(({ file }) => !unsaid.includes(file)))
    it(`${c.name}: no more than is known`, () => {
      for (const [host, words] of Object.entries(wordsOf(c, awx(c)))) {
        const [effect, recovery] = c.hosts[host] ?? [];
        if (effect === 'unknown') expect([host, words[0]]).toEqual([host, 'unknown']);
        expect([host, words[1]]).toEqual([host, recovery]);
      }
    });
  it('a change that was checked is verified there too, also by a playbook or in batches', () => {
    for (const file of [
      'change-checked',
      'subflow-checked',
      'playbook-checked',
      'rolling-checked',
      'background-awaited',
    ])
      expect(wordsOf(named(file), awx(named(file)))).toEqual(named(file).hosts);
  });
});
