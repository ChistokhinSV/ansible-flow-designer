// AFD-460: an end that stops the run for every host: where it may be set, what the generator
// writes (and that a flow without one generates as before), what a scenario and a run say.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { describeFlow } from '../../../src/core/ai/describe';
import { optionA, STOP_GROUP } from '../../../src/core/engine/optionA';
import { CommandError, planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { summarizeRun } from '../../../src/core/run/events';
import { hostOutcomes, stopAllText } from '../../../src/core/run/outcome';
import {
  checkScenarios,
  hostEnds,
  parseScenarios,
  type ScenarioFile,
  STOPPED,
} from '../../../src/core/scenario/scenarios';
import { simulateRun } from '../../../src/core/scenario/simulate';
import { subLine } from '../../../src/core/view/nodeFace';
import { segmentOutcome } from '../../../src/node/run/segments';

const REPO = join(__dirname, '../../..');
const read = (name: string) => readFileSync(join(REPO, 'test/fixtures/engine', name), 'utf8');
const STOP = read('stop-all.flow.yaml');
const doc = (text: string) => parseFlow(text).doc as FlowDocument;
const top = (text: string, key: string) => doc(text).nodes.find((n) => n.key === key) as FlowNode;
const update = (text: string, id: string, patch: Record<string, unknown>) =>
  planCommand(text, { kind: 'updateNode', id, patch }, { newId: createIdFactory() }).text;
const HOSTS = ['fw-01', 'fw-02', 'fw-03'];
const GEN = { source: 'flow.yaml' };
type Play = { name?: string; hosts?: unknown; tasks?: Record<string, unknown>[] };
const plays = (text: string) => (parse(text) as Play[]).filter((p) => p?.name);

describe('setting an end to stop the run', () => {
  it('makes the end failed, comes off with a good outcome, and is refused on a step', () => {
    const done = top(STOP, 'done');
    let text = update(STOP, done.id, { stops_run: true });
    expect(top(text, 'done')).toMatchObject({ outcome: 'failed', stops_run: true });
    expect(subLine(top(text, 'done'))).toContain('stops all');
    expect(describeFlow(buildModel(doc(text)), [], 'r1')).toContain('STOPS THE RUN');
    text = update(text, done.id, { outcome: 'success' });
    expect(top(text, 'done')).not.toHaveProperty('stops_run');
    expect(() => update(STOP, top(STOP, 'precheck').id, { stops_run: true })).toThrowError(
      CommandError,
    );
  });

  it('written by hand on an end that ends well is a warning, and stops nothing', () => {
    const d = doc(STOP);
    const halt = d.nodes.find((n) => n.key === 'halt') as FlowNode;
    halt.outcome = 'success';
    const found = validateFlow(d).findings.filter((f) => f.code === 'stops-not-failed-end');
    expect(found).toMatchObject([{ severity: 'warning', node: halt.id }]);
    expect(
      optionA
        .generate(d, GEN)
        .files.map((f) => f.text)
        .join('\n'),
    ).not.toContain(STOP_GROUP);
  });
});

describe('the generated code', () => {
  const files = optionA.generate(doc(STOP), GEN).files;
  const root = plays(files[0]?.text ?? '');
  const roll = files.find((f) => f.name.endsWith('.roll.yml'))?.text ?? '';

  it('stops right after the step whose failure leads to the end, on the hosts that took it', () => {
    const names = root.map((p) => p.name);
    const stop = names.indexOf('[halt] Halt the change: stop the run');
    expect(stop).toBe(names.indexOf('[precheck] Pre-check') + 1);
    expect(root[stop]?.hosts).toBe('flow_precheck_failed_hosts');
    expect(root[stop]?.tasks?.[0]).toMatchObject({
      'ansible.builtin.group_by': { key: `afd_stopped_at_${top(STOP, 'halt').id}` },
    });
    expect(root[stop]?.tasks?.[1]).toMatchObject({
      'ansible.builtin.add_host': { name: '{{ item }}', groups: STOP_GROUP },
      loop: "{{ groups['all'] }}",
    });
  });

  it('later plays leave the stopped hosts out; the outcome play still fails the end’s hosts', () => {
    const report = root.find((p) => p.name === '[report] Report');
    expect(report?.hosts).toEqual(['flow_roll_ok_hosts', `!${STOP_GROUP}`]);
    const outcome = root.at(-1);
    expect(outcome?.name).toContain('Outcome');
    expect(String(outcome?.hosts)).not.toContain(STOP_GROUP);
    expect(JSON.stringify(outcome?.tasks)).toContain('Ended at [halt]');
  });

  it('a rolling level asks before each step, and a failure in a batch stops the next ones', () => {
    const [play] = plays(roll);
    const tasks = play?.tasks ?? [];
    const going = `groups['${STOP_GROUP}'] | default([]) | length == 0`;
    expect(String(tasks[0]?.when)).toBe(going);
    // The step's failure leaves the subflow by its failed_hosts, which is wired to the end.
    const stop = tasks.find((t) => String(t.name).includes('stop the run for every host'));
    expect(String(stop?.when)).toBe(
      `groups['flow_roll_failed_hosts'] | default([]) | length > 0 and ${going}`,
    );
    expect(String(tasks.find((t) => t.name === '[verify] Verify')?.when)).toContain(going);
  });

  it('a flow with no such end generates without any of it', () => {
    for (const name of ['routing-ports.flow.yaml', 'routing-levels.flow.yaml'])
      for (const f of optionA.generate(doc(read(name)), GEN).files)
        expect(f.text).not.toContain(STOP_GROUP);
  });
});

describe('before an approval', () => {
  // The fixture's failed end, marked: a failed check stops the run before the gate.
  const text = read('approval-segments.flow.yaml').replace(
    /(key: failed\n(?:.*\n)*?\s+outcome: failed\n)/,
    (m) => `${m}    stops_run: true\n`,
  );
  const generated = optionA.generate(doc(text), GEN);
  const start = generated.segments?.find((s) => s.name === 'start');

  it('the segment carries its own word, and nobody is asked though hosts wait', () => {
    expect(top(text, 'failed').stops_run).toBe(true);
    expect(start).toBeDefined();
    const carry = generated.files.find((f) => f.name === start?.file)?.text ?? '';
    expect(carry).toContain('afd_stopped_all');
    const stats = (stoppedAll: boolean, empty: boolean) =>
      `${JSON.stringify({
        event: 'stats',
        custom: {
          afd_hostsets: { flow_gate_waiting: ['fw-01'] },
          afd_gate_empty: empty,
          afd_stopped_all: stoppedAll,
        },
      })}\n`;
    const seg = start as NonNullable<typeof start>;
    expect(segmentOutcome(seg, stats(true, true))).toMatchObject({
      waiting: false,
      empty: true,
      stopped: true,
    });
    expect(segmentOutcome(seg, stats(false, false))).toMatchObject({
      waiting: true,
      stopped: false,
    });
  });
});

describe('a scenario and a run', () => {
  const d = doc(STOP);
  const sim = simulateRun(d, {
    inputs: { devices: HOSTS },
    force: { precheck: { failed: ['fw-02'] } },
  });
  const summary = sim.summary as NonNullable<typeof sim.summary>;

  it('a failed pre-check ends its host at the end and stops the others before the upgrade', () => {
    expect(summary.stoppedAll).toEqual({ node: top(STOP, 'halt').id });
    expect(hostEnds(d, summary)).toEqual({ 'fw-01': STOPPED, 'fw-02': 'halt', 'fw-03': STOPPED });
    expect(summary.nodes[top(STOP, 'roll').id]).toBeUndefined();
    expect(sim.needsAnsible).toEqual([]);
  });

  it('reads: one host failed, the others stopped before the step they were bound for', () => {
    const outcomes = hostOutcomes(d, summary);
    expect(outcomes.map((h) => [h.name, h.outcome, h.step?.key, h.stoppedWhere])).toEqual([
      ['fw-01', 'stopped', 'roll', 'before'],
      // Where it went wrong, as for any failed host: the step, not the end it was sent to.
      ['fw-02', 'failed', 'precheck', undefined],
      ['fw-03', 'stopped', 'roll', 'before'],
    ]);
    expect(stopAllText(d, summary, outcomes)).toBe(
      'Halt the change stopped the run for every host: 2 hosts were still going and went no further.',
    );
  });

  it('a scenario may expect (stopped), only in a flow with such an end', () => {
    const file = (flow: string) =>
      checkScenarios(
        doc(flow),
        parseScenarios(
          [
            'scenarios:',
            '  - name: halt',
            '    inputs: {devices: [fw-01]}',
            `    expect: {fw-01: "${STOPPED}"}`,
          ].join('\n'),
        ).file as ScenarioFile,
      ).map((p) => p.message);
    expect(file(STOP)).toEqual([]);
    expect(file(read('routing-ports.flow.yaml')).join(' ')).toContain('needs an end that stops');
  });

  it('a stop while hosts go in batches is Ansible’s to say', () => {
    const rolling = simulateRun(d, {
      inputs: { devices: HOSTS },
      force: { 'roll/upgrade': { failed: ['fw-01'] } },
    });
    expect(rolling.summary?.stoppedAll).toBeDefined();
    expect(rolling.needsAnsible.map((n) => n.code)).toEqual(['stop-in-batches']);
  });

  it('the run’s events say which end stopped it', () => {
    const events = [
      { event: 'play', name: '[halt] Halt the change: stop the run', node: top(STOP, 'halt').id },
      {
        event: 'result',
        host: 'fw-02',
        status: 'ok',
        task: '[halt] the run stops here',
        group: `afd_stopped_at_${top(STOP, 'halt').id}`,
        // In a rolling play the event's node is the subflow: the group names the end.
        node: top(STOP, 'roll').id,
      },
    ]
      .map((e) => JSON.stringify(e))
      .join('\n');
    expect(summarizeRun(events, {}).stoppedAll).toEqual({ node: top(STOP, 'halt').id });
    expect(summarizeRun(events.replace('"ok"', '"skipped"'), {}).stoppedAll).toBeUndefined();
  });
});
