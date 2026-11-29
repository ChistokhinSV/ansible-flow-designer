// AFD-386: an AWX run that ended is kept like a local run, so Run mode lists it after a reload.
// The run is the recorded AWX job of the awx-e2e flow (fixtures/awx), mapped as the follow does.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { awxEventsToLines, playNodes } from '../../../src/core/awx/events';
import type { AwxJobEvent } from '../../../src/core/awx/types';
import { optionA } from '../../../src/core/engine/optionA';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { RunView } from '../../../src/core/protocol';
import { summarizeRun } from '../../../src/core/run/events';
import { pastRunLabel } from '../../../src/core/run/pastRuns';
import { keepFinishedRun, listRuns, loadRun } from '../../../src/node/run/pastRuns';

const DIR = join(__dirname, '../../fixtures/awx');
const doc = parse(
  readFileSync(join(DIR, 'repo/flows/awx-e2e/awx-e2e.flow.yaml'), 'utf8'),
) as FlowDocument;
const { events } = JSON.parse(readFileSync(join(DIR, 'job-events.json'), 'utf8')) as {
  events: AwxJobEvent[];
};
const summary = summarizeRun(
  awxEventsToLines(events, playNodes(doc)),
  optionA.generate(doc, { source: 'awx-e2e.flow.yaml' }).routes,
);
const job: RunView = {
  id: '20261029T080000Z',
  mode: 'real',
  state: 'done',
  rc: 2,
  startedAt: '2026-10-29T08:00:00Z',
  finishedAt: '2026-10-29T08:01:00Z',
  source: 'awx',
  flowVersion: doc.flow.version,
  environment: 'AWX: AFD · awx-e2e',
  awx: {
    jobId: 31,
    url: 'https://awx.example.com/#/jobs/playbook/31/output',
    template: 'AFD · awx-e2e',
    status: 'failed',
    revision: '53e0448a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e',
  },
  summary,
};

let root = '';
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

describe('kept AWX runs (AFD-386)', () => {
  it('an AWX job that ended is listed after a reload, and shows again with its job', async () => {
    root = mkdtempSync(join(tmpdir(), 'afd-awx-runs-'));
    await keepFinishedRun(root, doc.flow.id, job, 30);
    // A reload reads the list from the storage folder only.
    const runs = await listRuns(root, doc.flow.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.awx).toEqual({ jobId: 31 });
    expect(pastRunLabel(runs[0] as never, 'en-GB')).toMatch(
      new RegExp(`· AWX job #31 · ${summary.hosts.length} hosts?, `),
    );
    const again = await loadRun(root, doc.flow.id, job.id);
    expect(again?.awx?.url).toBe(job.awx?.url);
    expect(again?.awx?.revision).toBe(job.awx?.revision);
    expect(again?.summary?.hosts).toEqual(summary.hosts);
  });

  it('a workflow is listed as a workflow, and the oldest runs beyond the limit go', async () => {
    root = mkdtempSync(join(tmpdir(), 'afd-awx-runs-'));
    const flow = { ...job, awx: { ...(job.awx as NonNullable<RunView['awx']>), workflow: true } };
    await keepFinishedRun(root, doc.flow.id, { ...flow, id: '20261029T070000Z' }, 2);
    await keepFinishedRun(root, doc.flow.id, { ...flow, id: '20261029T080000Z' }, 2);
    await keepFinishedRun(root, doc.flow.id, { ...flow, id: '20261029T090000Z' }, 2);
    const runs = await listRuns(root, doc.flow.id);
    expect(runs.map((r) => r.id)).toEqual(['20261029T090000Z', '20261029T080000Z']);
    expect(pastRunLabel(runs[0] as never, 'en-GB')).toContain('· AWX workflow #31 ·');
  });

  it('a run id that is not a time stamp names no folder', async () => {
    root = mkdtempSync(join(tmpdir(), 'afd-awx-runs-'));
    await keepFinishedRun(root, doc.flow.id, { ...job, id: '../x' }, 30);
    expect(await listRuns(root, doc.flow.id)).toEqual([]);
  });
});
