// How an AWX job or workflow is followed and shown (M7, AFD-11), shared by a launch and by AFD-399:
// a run still going in AWX when VS Code reloaded is kept as unfinished, and followed again from AWX
// when its flow opens, until it ends (an approval it waits at included).
import { awxEventsToLines, playNodes } from '../../core/awx/events';
import type { AwxWorkflowJob } from '../../core/awx/types';
import type { Route, SegmentFile } from '../../core/engine/types';
import type { FlowDocument } from '../../core/flow/types';
import type { AwxRunInfo, RunView } from '../../core/protocol';
import { type RunSummary, summarizeRun } from '../../core/run/events';
import { followWorkflow } from './awxWorkflow';
import { type AwxClient, StoppedFollowing } from './client';
import { type FollowedJob, followJob } from './followJob';

/** What every view of one AWX run shares. */
export type AwxRunBase = Pick<
  RunView,
  'id' | 'startedAt' | 'flowVersion' | 'design' | 'environment'
> & { mode: 'real'; source: 'awx' };

export function baseOf(run: RunView): AwxRunBase {
  return {
    id: run.id,
    mode: 'real',
    source: 'awx',
    startedAt: run.startedAt,
    ...(run.flowVersion !== undefined ? { flowVersion: run.flowVersion } : {}),
    ...(run.design ? { design: run.design } : {}),
    ...(run.environment ? { environment: run.environment } : {}),
  };
}

/** A job's view: its events mapped to nodes, and how it ended once it did. */
export function jobView(
  base: AwxRunBase,
  awx: AwxClient,
  followed: FollowedJob,
  context: { doc: FlowDocument; routes: Record<string, Route>; template: string; sha?: string },
  state: RunView['state'],
): RunView {
  const { job } = followed;
  return {
    ...base,
    state,
    awx: {
      jobId: job.id,
      url: awx.jobUrl(job.id),
      template: context.template,
      status: job.status,
      revision: job.scm_revision || undefined,
      revisionMismatch: !!(job.scm_revision && context.sha && job.scm_revision !== context.sha),
    },
    summary: summarizeRun(
      awxEventsToLines(followed.events, playNodes(context.doc)),
      context.routes,
    ),
    ...(state === 'done'
      ? {
          finishedAt: job.finished ?? new Date().toISOString(),
          rc: job.status === 'successful' ? 0 : 2,
        }
      : {}),
    ...(state === 'error' ? { error: job.job_explanation || `AWX job ${job.status}` } : {}),
    // AFD-406: cancelled in AWX is stopped, as the top bar says of a stopped run.
    ...(state === 'error' && job.status === 'canceled' ? { errorCode: 'cancelled' as const } : {}),
  };
}

/** A workflow that ended: done, or an error when AWX failed or cancelled it. */
export function workflowEnd(
  base: AwxRunBase,
  end: { info: AwxRunInfo; summary: RunSummary; workflow: AwxWorkflowJob },
): RunView {
  const failed = end.workflow.status === 'error' || end.workflow.status === 'canceled';
  return {
    ...base,
    state: failed ? 'error' : 'done',
    awx: end.info,
    summary: end.summary,
    finishedAt: end.workflow.finished ?? new Date().toISOString(),
    rc: end.workflow.status === 'successful' ? 0 : 2,
    ...(failed
      ? { error: end.workflow.job_explanation || `AWX workflow ${end.workflow.status}` }
      : {}),
    ...(end.workflow.status === 'canceled' ? { errorCode: 'cancelled' as const } : {}),
  };
}

/** The view of a run that is still going in AWX, written down while it is followed. */
export function unfinishedView(base: AwxRunBase, awx: NonNullable<RunView['awx']>): RunView {
  return { ...base, state: 'running', awx };
}

/** A kept run that was still going in AWX when it was last followed. */
export function isUnfinishedAwx(run: RunView): boolean {
  return run.source === 'awx' && run.state === 'running' && typeof run.awx?.jobId === 'number';
}

const kindOf = (run: RunView) => (run.awx?.workflow ? 'workflow' : 'job');

/** An AWX address without the page, as URLs compare (the host's case, a default port). */
function awxOf(url: string): string {
  const base = url.split('/#/')[0] as string;
  try {
    return new URL(base).href.replace(/\/+$/, '');
  } catch {
    return base.replace(/\/+$/, '');
  }
}

/** AFD-564: whether the run is of this AWX. A job number means another job on another AWX. */
export function isOfAwx(run: RunView, base: string): boolean {
  return !!run.awx?.url && awxOf(run.awx.url) === awxOf(base);
}

/** AFD-564: why a run of another AWX is left alone. */
export function otherAwxWords(run: RunView, base: string): string {
  const at = awxOf(run.awx?.url ?? '') || 'another AWX';
  return `AWX ${kindOf(run)} #${run.awx?.jobId} was launched on ${at}, and afd.awx.url is ${awxOf(base)} now, so it is not followed or cancelled from here. It may still be running: open it in AWX, or set the address back and reopen the flow.`;
}

/**
 * AFD-405: how Stop Run cancels a run followed again after a reload: its workflow or its job in
 * AWX, as for a run launched in this window.
 */
export function cancelOf(awx: AwxClient, run: RunView): () => Promise<void> {
  const id = run.awx?.jobId as number;
  if (!isOfAwx(run, awx.base)) return () => Promise.reject(new Error(otherAwxWords(run, awx.base)));
  return run.awx?.workflow ? () => awx.cancelWorkflow(id) : () => awx.cancel(id);
}

/**
 * AFD-399: why an unfinished run could not be followed again, in words that say it may well go on
 * in AWX (an approval may still wait there) and how to try again.
 */
export function unreachableWords(run: RunView, why: string): string {
  return `Could not reach AWX to follow ${kindOf(run)} #${run.awx?.jobId} again: ${why}. It may still be running in AWX (an approval may wait there): open it in AWX, or reopen the flow to try again.`;
}

export type FollowAgain =
  /** It ended: the final view, to keep and show. */
  | { ended: true; run: RunView }
  /** Following stopped (Stop following, the follow limit): it keeps running in AWX. */
  | { ended: false; run: RunView; stopped: StoppedFollowing }
  /** AWX could not be read: the kept view with the reason; tried again on the next open. */
  | { ended: false; run: RunView; unreachable: true };

/**
 * AFD-399: follows a kept unfinished AWX run again, from AWX's own record of it, reporting each
 * change, until it ends.
 */
export async function followAgain(context: {
  awx: AwxClient;
  doc: FlowDocument;
  run: RunView;
  routes: Record<string, Route>;
  segments?: SegmentFile[];
  sha?: string;
  stop: () => 'cancelled' | 'timeout' | undefined;
  report(run: RunView): void;
}): Promise<FollowAgain> {
  const { awx, doc, run } = context;
  const base = baseOf(run);
  const jobId = run.awx?.jobId as number;
  const template = run.awx?.template ?? '';
  const unreachable = (e: unknown): FollowAgain => ({
    ended: false,
    unreachable: true,
    run: { ...run, state: 'error', error: unreachableWords(run, (e as Error).message) },
  });
  if (!isOfAwx(run, awx.base))
    return {
      ended: false,
      unreachable: true,
      run: { ...run, state: 'error', error: otherAwxWords(run, awx.base) },
    };
  if (run.awx?.workflow) {
    try {
      const end = await followWorkflow(
        {
          awx,
          doc,
          segments: context.segments ?? [],
          routes: context.routes,
          sha: context.sha,
          stop: context.stop,
          update: (s) =>
            context.report({ ...base, state: 'running', awx: s.info, summary: s.summary }),
        },
        jobId,
      );
      return { ended: true, run: workflowEnd(base, end) };
    } catch (e) {
      if (e instanceof StoppedFollowing)
        return { ended: false, stopped: e, run: { ...run, state: 'error', error: e.message } };
      return unreachable(e);
    }
  }
  let followed: FollowedJob;
  try {
    followed = { job: await awx.job(jobId), events: [] };
  } catch (e) {
    return unreachable(e);
  }
  const view = (state: RunView['state']) =>
    jobView(
      base,
      awx,
      followed,
      { doc, routes: context.routes, template, sha: context.sha },
      state,
    );
  context.report(view('running'));
  const stopped = await followJob(awx, followed, {
    stop: context.stop,
    changed: () => context.report(view('running')),
  });
  if (stopped instanceof StoppedFollowing)
    return { ended: false, stopped, run: { ...view('error'), error: stopped.message } };
  if (stopped) return unreachable(stopped);
  const status = followed.job.status;
  return { ended: true, run: view(status === 'error' || status === 'canceled' ? 'error' : 'done') };
}
