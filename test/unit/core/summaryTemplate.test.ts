// AFD-439: an approval's or an end's summary: a template the run renders once for the hosts that
// reached the step. It is set on those steps only, generated before the gate and before the
// outcome, never able to fail a host, and reaches the run's summary by node.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { optionA } from '../../../src/core/engine/optionA';
import { CommandError, planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowDocument } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { recordedSummaries, SUMMARY_MAX, summarizeRun } from '../../../src/core/run/events';

const REPO = join(__dirname, '../../..');
const SEG = readFileSync(join(REPO, 'test/fixtures/engine/approval-segments.flow.yaml'), 'utf8');
const LEVELS = readFileSync(join(REPO, 'test/fixtures/engine/routing-levels.flow.yaml'), 'utf8');
const CHECK = '01JCRBN0000000000000000002';
const GATE = '01JCRBN0000000000000000003';
const DONE = '01JCRBN0000000000000000007';
const doc = (text: string) => parseFlow(text).doc as FlowDocument;
const plan = (text: string, command: Parameters<typeof planCommand>[1]) =>
  planCommand(text, command, { newId: createIdFactory() }).text;
const summary = (text: string, id: string, value: string | null) =>
  plan(text, { kind: 'updateNode', id, patch: { summary: value } });
const ASK = '{{ afd_hosts | length }} hosts will change: {{ afd_hosts | join(", ") }}';
const SAID =
  'Changed **{{ afd_hosts | length }}** hosts.\n\n{% for h in afd_hosts %}- {{ h }}\n{% endfor %}';

describe('a summary template', () => {
  it('is set on an approval and on an end, removed when blank, and refused elsewhere', () => {
    let text = summary(SEG, GATE, ASK);
    expect(doc(text).nodes.find((n) => n?.id === GATE)).toMatchObject({ summary: ASK });
    text = summary(text, DONE, SAID);
    expect(doc(text).nodes.find((n) => n?.id === DONE)).toMatchObject({ summary: SAID });
    expect(validateFlow(doc(text)).findings.map((f) => f.code)).not.toContain('summary-not-shown');
    text = summary(text, GATE, '  ');
    expect(doc(text).nodes.find((n) => n?.id === GATE)).not.toHaveProperty('summary');
    expect(() => summary(SEG, CHECK, ASK)).toThrowError(CommandError);
    expect(() => summary(SEG, GATE, 'x'.repeat(8001))).toThrowError(/at most 8000/);
  });

  it('written by hand where nothing shows it is a warning', () => {
    const onTask = SEG.replace(
      '    title: Check the change window\n',
      (m) => `${m}    summary: nobody reads this\n`,
    );
    expect(onTask).not.toBe(SEG);
    const found = validateFlow(doc(onTask)).findings.filter((f) => f.code === 'summary-not-shown');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: 'warning', node: CHECK });
    // An end inside a subflow is an exit: the run does not end there.
    const levels = doc(LEVELS);
    const sub = levels.nodes.find((n) => n?.subflow?.nodes?.length);
    sub?.subflow?.nodes?.push({
      id: '01JCR2N00000000000000000ZZ',
      key: 'left',
      type: 'end',
      title: 'Left',
      outcome: 'success',
      summary: 'never shown',
    });
    expect(
      validateFlow(levels).findings.find((f) => f.code === 'summary-not-shown')?.message,
    ).toMatch(/exit of a subflow/);
  });

  it('is rendered once before the gate and before the outcome, and cannot fail a host', () => {
    const text = summary(summary(SEG, GATE, ASK), DONE, SAID);
    const code = optionA.generate(doc(text), { source: 'approval.flow.yaml' });
    const local = code.files.map((f) => f.text).join('\n');
    // A local run: before the approval decides.
    const asked = local.indexOf('- name: "[gate] summary"');
    expect(asked).toBeGreaterThan(-1);
    expect(asked).toBeLessThan(local.indexOf('[gate] local approval'));
    // The end: its own play over the hosts that end there, before the outcome play.
    const said = local.indexOf('[done] Done: summary');
    expect(said).toBeGreaterThan(-1);
    expect(said).toBeLessThan(local.indexOf('] Outcome'));
    const tasks = local.slice(asked, local.indexOf('[gate] local approval'));
    expect(tasks).toContain(`${GATE}:`);
    expect(tasks).toContain('run_once: true');
    expect(tasks).toContain('ignore_errors: true');
    expect(tasks).toContain('aggregate: true');
    expect(local).toContain('afd_summary_in');
    // Segments: the job before the gate records it, so who waits for a person has it to show.
    const gated = code.segments?.find((g) => g.gate === GATE);
    const before = code.files.find((f) => f.name === gated?.file)?.text ?? '';
    expect(before).toContain('[gate] wait for a decision');
    expect(before.indexOf('- name: "[gate] summary"')).toBeGreaterThan(-1);
    expect(before.indexOf('- name: "[gate] summary"')).toBeLessThan(
      before.indexOf('[gate] wait for a decision'),
    );
    // Without a summary nothing of it is generated.
    const plain = optionA.generate(doc(SEG), { source: 'approval.flow.yaml' });
    expect(plain.files.map((f) => f.text).join('\n')).not.toContain('afd_summar');
  });

  it('AFD-466: renders an approval message as a summary is, and keeps it by node', () => {
    const MSG = 'Check **{{ afd_hosts | length }}** hosts against the change window';
    const text = plan(SEG, {
      kind: 'updateNode',
      id: GATE,
      patch: { approval: { message: MSG } },
    });
    const code = optionA.generate(doc(text), { source: 'approval.flow.yaml' });
    const gated = code.segments?.find((g) => g.gate === GATE);
    const before = code.files.find((f) => f.name === gated?.file)?.text ?? '';
    // Before the gate, in the job that ends there: who asks a person has it rendered.
    const at = before.indexOf('- name: "[gate] summary"');
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(before.indexOf('[gate] wait for a decision'));
    const tasks = before.slice(at, before.indexOf('[gate] wait for a decision'));
    expect(tasks).toContain('afd_messages:');
    expect(tasks).toContain('{{ afd_hosts | length }}');
    expect(tasks).not.toContain('afd_summaries:');
    const stats = JSON.stringify({
      event: 'stats',
      hosts: { 'fw-01': {} },
      custom: { afd_messages: { [GATE]: 'Check **2** hosts against the change window' } },
    });
    const run = summarizeRun(stats, {});
    expect(run.messages).toEqual({ [GATE]: 'Check **2** hosts against the change window' });
    expect(run.summaries).toBeUndefined();
  });

  it("reaches the run's summary by node, cut when too long", () => {
    const stats = (custom: unknown) =>
      JSON.stringify({ event: 'stats', hosts: { 'fw-01': {} }, custom });
    const run = summarizeRun(
      stats({ afd_summaries: { [GATE]: '2 hosts will change: fw-01, sw-edge-01', [DONE]: '  ' } }),
      {},
    );
    expect(run.summaries).toEqual({ [GATE]: '2 hosts will change: fw-01, sw-edge-01' });
    expect(summarizeRun(stats({ afd_hostsets: {} }), {}).summaries).toBeUndefined();
    const long = recordedSummaries({ afd_summaries: { [DONE]: 'x'.repeat(SUMMARY_MAX + 5) } });
    expect(long[DONE]).toHaveLength(SUMMARY_MAX + 1);
    // A template that renders something Ansible reads as data is still text.
    expect(recordedSummaries({ afd_summaries: { [DONE]: 42 } })).toEqual({ [DONE]: '42' });
    expect(recordedSummaries({ afd_summaries: 'no' })).toEqual({});
    expect(recordedSummaries(undefined)).toEqual({});
  });
});
