// AFS-153: a run told in its host's words. VS Code calls a check-mode run a skeleton run and
// shows Ansible's exit code, as its terminal does. A page of Ansible Flow Server says check run,
// went well, failed and stopped, as the pages around the canvas do; the page says so in its
// ViewerEmbed (`words: 'server'`).
import type { RunView } from '../protocol';

export type RunWords = 'designer' | 'server';

/** "1 host", "4 hosts". */
export const hostsWord = (n: number): string => `${n} ${n === 1 ? 'host' : 'hosts'}`;

/** A run nobody sees any more (`errorCode: 'lost'`); its `error` says where, and why. */
export const LOST = 'connection lost, may still go on';

/**
 * AFD-402: failed hosts in words, those that could not be reached apart: "1 failed",
 * "1 unreachable", "2 failed, 1 unreachable". `unreachable` is a part of `failed`.
 */
export function failedWords(failed: number, unreachable = 0): string {
  const out = Math.min(unreachable, failed);
  if (out === 0) return `${failed} failed`;
  return failed > out ? `${failed - out} failed, ${out} unreachable` : `${out} unreachable`;
}

interface FailedOf {
  outcome: Record<string, unknown>;
  failures: { host: string }[];
  unreachable: string[];
  problems?: Record<string, Record<string, { status: string }>>;
}

/** AFD-402: the hosts of a run that could not be reached somewhere. */
export function lostHosts(summary: FailedOf): Set<string> {
  const lost = new Set(summary.unreachable);
  for (const hosts of Object.values(summary.problems ?? {}))
    for (const [host, p] of Object.entries(hosts)) if (p.status === 'unreachable') lost.add(host);
  return lost;
}

/** The hosts lost at a step no fail port took on: they are in neither `outcome` nor `failures`. */
export function lostOnly(summary: FailedOf): string[] {
  const counted = new Set([
    ...Object.keys(summary.outcome),
    ...summary.failures.map((f) => f.host),
  ]);
  // The runs of an older server may not name them.
  return (summary.unreachable ?? []).filter((h) => !counted.has(h));
}

/**
 * AFD-402: of a run's failures as `runVerdict` counts them (its outcome and failures), those of
 * hosts that could not be reached.
 */
export function unreachableFailed(summary: FailedOf): number {
  const lost = lostHosts(summary);
  return (
    lostOnly(summary).length +
    Object.keys(summary.outcome).filter((h) => lost.has(h)).length +
    summary.failures.filter((f) => lost.has(f.host)).length
  );
}

/**
 * AFD-386: an AWX run by what it is: "AWX job #161" or "AWX workflow #162" (a workflow split at
 * approvals has a workflow job id, not a job id).
 */
export const awxRunWord = (awx: { jobId: number; workflow?: boolean }): string =>
  `AWX ${awx.workflow ? 'workflow' : 'job'} #${awx.jobId}`;

/** The run button for a check-mode run. */
export const checkButton = (words: RunWords): string =>
  words === 'server' ? 'Run a Check' : 'Run as Skeleton';

/** A check-mode run in a phrase: "skeleton run" or "check run". */
export const checkRun = (words: RunWords): string =>
  words === 'server' ? 'check run' : 'skeleton run';

/** The run's mode as one word in a list line: "skeleton" or "check". */
export const checkWord = (words: RunWords): string => (words === 'server' ? 'check' : 'skeleton');

/**
 * AFD-359: a run whose failing hosts all ended through an approval's decision (the generator's
 * "Rejected at ..." / "No decision in time at ..." before the failed end) was decided against,
 * not broken: `rejected` or `timed out`; undefined for any other run.
 */
export function decidedAgainst(summary: {
  outcome: Record<string, string>;
  failures: readonly unknown[];
  unreachable?: readonly string[];
}): 'rejected' | 'timed out' | undefined {
  const ends = Object.values(summary.outcome);
  if (!ends.length || summary.failures.length || summary.unreachable?.length) return undefined;
  const rejected = ends.filter((e) => e.startsWith('Rejected at ')).length;
  const late = ends.filter((e) => e.startsWith('No decision in time at ')).length;
  if (rejected + late !== ends.length) return undefined;
  return rejected ? 'rejected' : 'timed out';
}

/**
 * AFD-359: where a host ended, as a server's page says it: step keys in brackets left out, and an
 * end reached by a decision says so ("(outcome: rejected)").
 */
export function outcomeWords(text: string, words: RunWords): string {
  if (words !== 'server') return text;
  const plain = text.replace(/\[[\w.-]+\] (?=\S)/g, '');
  if (plain.startsWith('Rejected at '))
    return plain.replace('(outcome: failed)', '(outcome: rejected)');
  if (plain.startsWith('No decision in time at '))
    return plain.replace('(outcome: failed)', '(outcome: not decided in time)');
  return plain;
}

/**
 * A finished run at a glance, one verdict for the top bar and the run panel (AFD-30): ok when it
 * exited 0, did not stop early and failed no host (a failure routed to a handler still counts).
 */
export function runVerdict(run: RunView): { ok: boolean; failed: number } {
  const s = run.summary;
  // Ansible ends with 0 where a playbook ignored that a host is gone: it did not go well there.
  const failed = s ? Object.keys(s.outcome).length + s.failures.length + lostOnly(s).length : 0;
  const early = s?.stoppedEarly || !!s?.dropped?.length;
  return { ok: run.rc === 0 && failed === 0 && !early && !run.skippedTargets?.length, failed };
}
