// AFD-245: the runs kept of a flow, as the Run panel lists them. A finished local run is stored
// whole beside its events (run.json: the summary the canvas showed, no input values), so an
// earlier run can be shown again on the canvas as it was.
import type { RunView } from '../protocol';
import { awxRunWord, checkWord, failedWords, hostsWord, lostHosts, type RunWords } from './words';

export interface PastRun {
  /** The run id: its start time, sortable. */
  id: string;
  mode: 'check' | 'real';
  startedAt: string;
  /** Finished without an error of the run itself (hosts may still have failed). */
  ok: boolean;
  hosts: number;
  failed: number;
  /** AFD-402: of `failed`, the hosts that could not be reached. */
  unreachable?: number;
  /** The flow version it ran. */
  flowVersion?: number;
  /** How many hosts and groups it was started for that its inventory did not have. */
  missing?: number;
  /** AFD-244: what a partial run ran. */
  partial?: string;
  /** Which flow it ran, when the host says it: a server's "branch lab, commit 9111590ab3d4". */
  place?: string;
  /** AFS-139: a run of a host (Ansible Flow Server) that has not ended yet. */
  running?: boolean;
  /**
   * AFS-147: how a run that did not finish ended, in a word, when its host knows it (stopped,
   * failed, lost); without it the list says "did not finish".
   */
  ended?: string;
  /** AFD-385: a debug run (ADR-0040), listed as one, not as a skeleton or real run. */
  debug?: boolean;
  /** AFD-386: a run of an AWX job or workflow, listed by its AWX id. */
  awx?: { jobId: number; workflow?: boolean };
}

/**
 * The hosts of a run, as the Run panel and the kept runs count them. The summary learns its hosts
 * at the end of a play, so a step-by-step run counts the hosts held at its pause (AFD-378, while
 * running) and those it was stopped with (AFD-393): a debug run stopped before its first step
 * said "0 hosts" while its hosts waited there.
 */
export function runHosts(run: RunView): string[] {
  const paused = run.state === 'running' ? run.step?.paused : undefined;
  const stopped = run.step?.stopped;
  return [
    ...new Set([
      ...(run.summary?.hosts ?? []),
      ...(paused?.hosts ?? []),
      ...(paused?.failed ?? []).map((f) => f.host),
      ...(stopped?.hosts ?? []),
      ...(stopped?.failed ?? []),
    ]),
  ];
}

/** What the list shows of a stored run; undefined for one that never got going. */
export function pastRunOf(run: RunView): PastRun | undefined {
  if (run.state === 'running') return undefined;
  // AFD-393: a run stopped before its first play ended may have no summary, yet it held hosts.
  if (!run.summary && !run.step?.stopped?.hosts.length) return undefined;
  const failedHosts = new Set([
    ...Object.keys(run.summary?.outcome ?? {}),
    ...(run.summary?.failures ?? []).map((f) => f.host),
  ]);
  const failed = failedHosts.size;
  const lost = run.summary ? lostHosts(run.summary) : new Set<string>();
  const unreachable = [...failedHosts].filter((h) => lost.has(h)).length;
  return {
    id: run.id,
    mode: run.mode,
    startedAt: run.startedAt,
    ok: run.state === 'done',
    hosts: runHosts(run).length,
    failed,
    ...(unreachable ? { unreachable } : {}),
    ...(run.skippedTargets?.length ? { missing: run.skippedTargets.length } : {}),
    ...(run.flowVersion !== undefined ? { flowVersion: run.flowVersion } : {}),
    ...(run.partial ? { partial: run.partial.line } : {}),
    ...(run.step?.debug ? { debug: true } : {}),
    // AFD-418: a run someone stopped says so, not "did not finish".
    ...(run.errorCode === 'cancelled' ? { ended: 'stopped' } : {}),
    ...(run.awx
      ? { awx: { jobId: run.awx.jobId, ...(run.awx.workflow ? { workflow: true } : {}) } }
      : {}),
  };
}

/**
 * "12 Nov 14:02 · skeleton · 12 hosts, 1 failed": one line of the list. AFS-153: in a server's
 * words, "18 Nov, 15:48 CET · check · 4 hosts, went well": the time with its zone.
 */
export function pastRunLabel(run: PastRun, locale?: string, words: RunWords = 'designer'): string {
  const server = words === 'server';
  const when = new Date(run.startedAt);
  const at = Number.isNaN(when.getTime())
    ? run.id
    : when.toLocaleString(locale, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        ...(server ? { timeZoneName: 'short' as const } : {}),
      });
  const kind = run.awx
    ? awxRunWord(run.awx)
    : run.partial
      ? 'part of the flow'
      : run.debug
        ? 'debug run'
        : run.mode === 'check'
          ? checkWord(words)
          : 'real run';
  const hosts = hostsWord(run.hosts);
  // AFS-139: a run still going has no result yet, and its hosts are not counted until it goes.
  const place = run.place ? ` · ${run.place}` : '';
  if (run.running) return `${at} · ${kind} · running${place}`;
  const result = !run.ok
    ? (run.ended ?? (server ? 'failed' : 'did not finish'))
    : run.failed
      ? failedWords(run.failed, run.unreachable)
      : run.missing
        ? `${run.missing} not in the inventory`
        : server
          ? 'went well'
          : 'all passed';
  return `${at} · ${kind} · ${hosts}, ${result}${place}`;
}
