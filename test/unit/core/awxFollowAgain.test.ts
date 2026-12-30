// AFD-399: an AWX run still going when VS Code reloaded (a workflow waiting at its approval, a job)
// is kept as unfinished, followed again from AWX when its flow opens, and kept as any ended run
// once it ends; where AWX cannot be reached the run says so and stays unfinished. AWX's answers
// are the recorded job of fixtures/awx and the workflow answers of workflow-approval.json.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { awxEventsToLines, playNodes } from '../../../src/core/awx/events';
import type { AwxJob, AwxJobEvent, AwxWorkflowJobNode } from '../../../src/core/awx/types';
import { engineFor } from '../../../src/core/engine/engines';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { RunView } from '../../../src/core/protocol';
import { summarizeRun } from '../../../src/core/run/events';
import {
  baseOf,
  cancelOf,
  followAgain,
  isUnfinishedAwx,
  unfinishedView,
  workflowEnd,
} from '../../../src/node/awx/awxFollow';
import { type AwxClient, AwxError } from '../../../src/node/awx/client';
import {
  forgetRun,
  keepFinishedRun,
  listRuns,
  unfinishedRuns,
} from '../../../src/node/run/pastRuns';
import { TIMEOUTS } from '../../../src/node/timeouts';

const DIR = join(__dirname, '../../fixtures/awx');
const read = (file: string) => readFileSync(join(DIR, file), 'utf8');
const recorded = JSON.parse(read('job-events.json')) as { job: AwxJob; events: AwxJobEvent[] };
const answers = JSON.parse(read('workflow-approval.json')) as {
  polls: { workflow: Record<string, unknown>; nodes: AwxWorkflowJobNode[] }[];
  jobs: Record<string, Partial<AwxJob>>;
};
const flow = (key: string) => parse(read(`repo/flows/${key}/${key}.flow.yaml`)) as FlowDocument;
const BASE = 'https://awx.example.com';
const never = () => undefined;

/** An AWX that answers from the recordings; `polls` counts the reads of the workflow job. */
function recordedAwx(options: { down?: string; workflow?: boolean } = {}) {
  let polls = -1;
  const poll = () => answers.polls[Math.min(polls, answers.polls.length - 1)];
  const job = (id: number): AwxJob =>
    id === recorded.job.id
      ? ({ ...recorded.job, ...(options.workflow ? answers.jobs[String(id)] : {}) } as AwxJob)
      : (answers.jobs[String(id)] as AwxJob);
  const events = (id: number, counter: number) =>
    id === recorded.job.id ? recorded.events.filter((e) => e.counter > counter) : [];
  const fail = () => {
    if (options.down) throw new AwxError(options.down, undefined, 'ECONNREFUSED');
  };
  const awx = {
    base: BASE,
    jobUrl: (id: number) => `${BASE}/#/jobs/playbook/${id}/output`,
    async get(path: string) {
      fail();
      if (/workflow_jobs\/162\/$/.test(path)) {
        polls += 1;
        return poll()?.workflow;
      }
      throw new Error(`not recorded: ${path}`);
    },
    async all(path: string) {
      fail();
      if (/workflow_jobs\/162\/workflow_nodes\//.test(path)) return poll()?.nodes ?? [];
      throw new Error(`not recorded: ${path}`);
    },
    async job(id: number) {
      fail();
      return job(id);
    },
    async events(id: number, counter: number) {
      fail();
      return events(id, counter);
    },
  };
  return { awx: awx as unknown as AwxClient, polls: () => polls };
}

const kept = (doc: FlowDocument, awx: NonNullable<RunView['awx']>): RunView =>
  unfinishedView(
    {
      id: '20261029T120000Z',
      mode: 'real',
      source: 'awx',
      startedAt: '2026-10-29T12:00:00Z',
      flowVersion: doc.flow.version,
      environment: `AWX: ${awx.template}`,
    },
    awx,
  );

// Polls without waiting: the answers are recorded.
const timeouts = TIMEOUTS as { awxPoll: number; awxEventsGrace: number };
const { awxPoll, awxEventsGrace } = TIMEOUTS;
beforeAll(() => {
  timeouts.awxPoll = 0;
  timeouts.awxEventsGrace = 0;
});
afterAll(() => {
  timeouts.awxPoll = awxPoll;
  timeouts.awxEventsGrace = awxEventsGrace;
});

let root = '';
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

describe('AWX runs followed again after a reload (AFD-399)', () => {
  it('a workflow waiting at its approval is followed again until it ends', async () => {
    const doc = flow('awx-gate');
    const plan = engineFor(doc).generate(doc, { source: 'awx-gate.flow.yaml' });
    const gate = plan.segments?.find((s) => s.gate)?.gate as string;
    const run = kept(doc, {
      jobId: 162,
      url: `${BASE}/#/jobs/workflow/162/output`,
      template: 'AFD · awx-gate',
      status: 'pending',
      workflow: true,
    });
    const reported: RunView[] = [];
    const { awx } = recordedAwx({ workflow: true });
    const outcome = await followAgain({
      awx,
      doc,
      run,
      routes: plan.routes,
      segments: plan.segments,
      stop: never,
      report: (r) => reported.push(r),
    });
    // While it waited, the canvas showed the approval waiting in AWX.
    expect(
      reported.some((r) => r.state === 'running' && r.awx?.approvals?.[gate]?.status === 'waiting'),
    ).toBe(true);
    expect(outcome.ended).toBe(true);
    expect(outcome.run).toMatchObject({
      id: run.id,
      state: 'done',
      rc: 0,
      source: 'awx',
      finishedAt: '2026-10-29T12:14:02.000000Z',
      awx: { jobId: 162, workflow: true, status: 'successful' },
    });
    expect(outcome.run.awx?.approvals?.[gate]?.status).toBe('approved');
    expect(outcome.run.awx?.segments?.map((s) => s.name)).toEqual(['start', 'gate-approved']);
    expect(outcome.run.summary?.hosts.length).toBeGreaterThan(0);
  });

  it('a job is read again from its first event and ends as the recorded job did', async () => {
    const doc = flow('awx-e2e');
    const plan = engineFor(doc).generate(doc, { source: 'awx-e2e.flow.yaml' });
    const run = kept(doc, {
      jobId: 31,
      url: `${BASE}/#/jobs/playbook/31/output`,
      template: 'AFD · awx-e2e',
      status: 'running',
    });
    const outcome = await followAgain({
      awx: recordedAwx().awx,
      doc,
      run,
      routes: plan.routes,
      stop: never,
      report: () => undefined,
    });
    const summary = summarizeRun(awxEventsToLines(recorded.events, playNodes(doc)), plan.routes);
    expect(outcome.ended).toBe(true);
    // The recorded job failed hosts; the run itself ended (AWX status failed, exit 2).
    expect(outcome.run).toMatchObject({
      state: 'done',
      rc: 2,
      awx: { jobId: 31, status: 'failed' },
    });
    expect(outcome.run.summary).toEqual(summary);
  });

  it('AWX out of reach: the run says so in words and stays unfinished', async () => {
    const doc = flow('awx-gate');
    const run = kept(doc, {
      jobId: 162,
      url: `${BASE}/#/jobs/workflow/162/output`,
      template: 'AFD · awx-gate',
      status: 'pending',
      workflow: true,
    });
    const outcome = await followAgain({
      awx: recordedAwx({ down: 'connect ECONNREFUSED 192.0.2.10:443' }).awx,
      doc,
      run,
      routes: {},
      stop: never,
      report: () => undefined,
    });
    expect(outcome.ended).toBe(false);
    expect('unreachable' in outcome && outcome.unreachable).toBe(true);
    expect(outcome.run.state).toBe('error');
    expect(outcome.run.error).toBe(
      'Could not reach AWX to follow workflow #162 again: connect ECONNREFUSED 192.0.2.10:443. It may still be running in AWX (an approval may wait there): open it in AWX, or reopen the flow to try again.',
    );
    // Its link to AWX stays, for Open in AWX.
    expect(outcome.run.awx?.url).toBe(`${BASE}/#/jobs/workflow/162/output`);
  });

  it('Stop following lets it go: following stops, the job keeps running in AWX', async () => {
    const doc = flow('awx-e2e');
    const run = kept(doc, {
      jobId: 31,
      url: `${BASE}/#/jobs/playbook/31/output`,
      template: 'AFD · awx-e2e',
      status: 'running',
    });
    const outcome = await followAgain({
      awx: recordedAwx().awx,
      doc,
      run,
      routes: {},
      stop: () => 'cancelled',
      report: () => undefined,
    });
    expect(outcome.ended).toBe(false);
    expect('stopped' in outcome).toBe(true);
    expect(outcome.run.error).toBe('Stopped following AWX job 31: it keeps running in AWX');
  });

  it('an unfinished run is kept apart from the list, replaced when it ends, or forgotten', async () => {
    root = mkdtempSync(join(tmpdir(), 'afd-awx-unfinished-'));
    const doc = flow('awx-gate');
    const run = kept(doc, {
      jobId: 162,
      url: `${BASE}/#/jobs/workflow/162/output`,
      template: 'AFD · awx-gate',
      status: 'pending',
      workflow: true,
    });
    await keepFinishedRun(root, doc.flow.id, run, 30);
    // After a reload: found as unfinished, and not listed as an ended run.
    const found = await unfinishedRuns(root, doc.flow.id, isUnfinishedAwx);
    expect(found.map((r) => r.awx?.jobId)).toEqual([162]);
    expect(await listRuns(root, doc.flow.id)).toEqual([]);
    // It ended: kept in place of the unfinished record.
    await keepFinishedRun(
      root,
      doc.flow.id,
      {
        ...baseOf(run),
        state: 'done',
        rc: 0,
        awx: { ...run.awx, status: 'successful' },
        summary: { hosts: ['fw-01'], nodes: {}, outcome: {}, failures: [] },
      } as unknown as RunView,
      30,
    );
    expect(await unfinishedRuns(root, doc.flow.id, isUnfinishedAwx)).toEqual([]);
    expect((await listRuns(root, doc.flow.id)).map((r) => r.awx)).toEqual([
      { jobId: 162, workflow: true },
    ]);
    await forgetRun(root, doc.flow.id, run.id);
    expect(await listRuns(root, doc.flow.id)).toEqual([]);
  });

  it('AFD-405: Stop Run on a run followed again cancels its workflow or its job in AWX', async () => {
    const cancelled: string[] = [];
    const awx = {
      base: BASE,
      cancel: async (id: number) => {
        cancelled.push(`job ${id}`);
      },
      cancelWorkflow: async (id: number) => {
        cancelled.push(`workflow ${id}`);
      },
    } as unknown as AwxClient;
    const base = { id: 'r1', mode: 'real', startedAt: '', source: 'awx' } as const;
    const url = `${BASE}/#/jobs/x`;
    await cancelOf(
      awx,
      unfinishedView(base, { jobId: 179, url, template: 't', status: 'running', workflow: true }),
    )();
    await cancelOf(
      awx,
      unfinishedView(base, { jobId: 42, url, template: 't', status: 'running' }),
    )();
    expect(cancelled).toEqual(['workflow 179', 'job 42']);
  });

  it('AFD-564: a run of another AWX is not read or cancelled on the one set now', async () => {
    const doc = flow('awx-e2e');
    const run = kept(doc, {
      jobId: 31,
      url: 'https://awx-lab.example.com/#/jobs/playbook/31/output',
      template: 'AFD · awx-e2e',
      status: 'running',
    });
    const outcome = await followAgain({
      awx: recordedAwx().awx,
      doc,
      run,
      routes: {},
      stop: never,
      report: () => undefined,
    });
    // Job 31 exists on this AWX too: its result is not this run's.
    expect(outcome.ended).toBe(false);
    expect(outcome.run.awx).toEqual(run.awx);
    expect(outcome.run.error).toContain('was launched on https://awx-lab.example.com');
    const cancelled: number[] = [];
    const awx = { base: BASE, cancel: async (id: number) => void cancelled.push(id) };
    await expect(cancelOf(awx as unknown as AwxClient, run)()).rejects.toThrow(/set the address/);
    expect(cancelled).toEqual([]);
    // The same AWX, its address written another way.
    const same = kept(doc, { ...(run.awx as object), url: 'https://awx.example.com/#/x' } as never);
    await cancelOf({ ...awx, base: 'https://AWX.example.com:443' } as never, same)();
    expect(cancelled).toEqual([31]);
  });

  it('AFD-406: a workflow cancelled in AWX ends as stopped, as the top bar says it', () => {
    const base = { id: 'r1', mode: 'real', startedAt: '', source: 'awx' } as const;
    const info = { jobId: 195, url: BASE, template: 't', status: 'canceled', workflow: true };
    const end = (status: string) =>
      workflowEnd(base, {
        info,
        summary: summarizeRun('', {}),
        workflow: { id: 195, status, finished: '2026-11-30T18:20:00Z' },
      } as unknown as Parameters<typeof workflowEnd>[1]);
    expect(end('canceled')).toMatchObject({ state: 'error', errorCode: 'cancelled' });
    expect(end('failed').errorCode).toBeUndefined();
  });
});
