// AFD-476 (AFS-439, Decision 7): what is known of each device's effect after a run, apart from
// what its steps reported to Ansible ("change reported" counts the flow's own tasks too, and a
// shell step reports a change whatever it did). Ansible Flow Server and the designer say it alike;
// the contract fixture `effect.json` holds the cases.
//
//   verified       it passed a step that verifies the change (`verifies_change`) after every step
//                  that may have changed it, or a step that verifies its recovery after a rollback
//   none expected  no step that ran for it could have changed it: in a check, a module or role step
//                  only reports what it would change; in a real run, it reported no change
//   unknown        anything else: a step of unknown effect ran (playbook, script, shell, command,
//                  raw), a step that runs for real reported a change or failed, the run stopped
//                  inside one, a rollback ran and nothing verified the recovery, or the run does not
//                  say what changed (a run recorded before the designer did)
//
// "Nothing changed" is never inferred where execution is unknown. Steps are ordered by when they
// started (the summary's timings), as a recovery is.
import { modelOf } from '../flow/model';
import { isFailPort } from '../flow/ports';
import type { FlowDocument, Ulid } from '../flow/types';
import type { RunSummary } from './events';
import { impactOf } from './impact';
import type { HostOutcome } from './outcome';

/** Every effect code, in order. A code is added here, never renamed or removed. */
export const EFFECTS = ['verified', 'none expected', 'unknown'] as const;
export type Effect = (typeof EFFECTS)[number];

/** The words a person reads for an effect. */
export function effectText(effect: Effect): string {
  return effect === 'verified'
    ? 'effect verified'
    : effect === 'none expected'
      ? 'no effect expected'
      : 'effect unknown';
}

/** Each host's effect, from the flow the run ran, its mode and its summary. */
export function hostEffects(
  doc: FlowDocument,
  summary: RunSummary,
  mode: 'check' | 'real',
): (
  o: Pick<HostOutcome, 'name' | 'outcome' | 'step' | 'stoppedWhere' | 'rolledBack' | 'recovery'>,
) => Effect {
  const impact = impactOf(doc);
  const ids = (steps: { id: Ulid }[]) => new Set(steps.map((s) => s.id));
  const unknown = ids(impact.unknown);
  const forReal = ids(impact.runsInCheck);
  const steps = [...new Set([...unknown, ...forReal, ...ids(impact.mayChange)])];
  const verifiers = [...modelOf(doc).nodes.values()]
    .filter(({ node }) => node.verifies_change === true && !node.disabled)
    .map(({ node }) => node.id);
  // The steps that run on a device and may leave something behind in this mode.
  const real = (id: Ulid) => mode === 'real' || forReal.has(id);
  const start = (id: Ulid) => summary.timings?.[id]?.start;
  const left = (id: Ulid, host: string, port: (p: string) => boolean = () => true) =>
    [summary.nodes[id], summary.exits?.[id]].some((byPort) =>
      Object.entries(byPort ?? {}).some(([p, hosts]) => port(p) && hosts.includes(host)),
    );
  const failedAt = new Map<string, Set<string>>();
  for (const f of summary.failures ?? [])
    if (f.node) failedAt.set(f.host, (failedAt.get(f.host) ?? new Set()).add(f.node));
  return (o) => {
    if (o.recovery === 'verified') return 'verified';
    if (o.rolledBack) return 'unknown';
    const host = o.name;
    const passed = (id: Ulid) =>
      left(id, host, (p) => !isFailPort(p)) &&
      !summary.skipped?.[id]?.includes(host) &&
      !failedAt.get(host)?.has(id);
    const checks = verifiers.filter(passed);
    // A stopped host may have been inside the step it stopped before.
    const unfinished = o.outcome === 'stopped' && o.stoppedWhere !== 'at' ? o.step?.id : undefined;
    /** The steps that leave its effect unknown unless a later check verified it. */
    const open: Ulid[] = [];
    for (const id of steps) {
      if (checks.includes(id)) continue;
      const failed =
        left(id, host, isFailPort) ||
        !!failedAt.get(host)?.has(id) ||
        (o.outcome === 'failed' && o.step?.id === id);
      const ran = failed || id === unfinished || left(id, host);
      if (!ran || summary.skipped?.[id]?.includes(host)) continue;
      // Ansible could not reach it there: the step did not run on it.
      if (o.outcome === 'unreachable' && o.step?.id === id) continue;
      const mayAct = unknown.has(id) || real(id);
      if (!mayAct) continue;
      // Nothing after a stop can have checked it.
      if (id === unfinished) return 'unknown';
      if (unknown.has(id) || failed || !summary.changed || summary.changed[id]?.includes(host))
        open.push(id);
    }
    if (!open.length) return 'none expected';
    const last = Math.max(...open.map((id) => start(id) ?? 0));
    return checks.some((v) => (start(v) ?? last) >= last) ? 'verified' : 'unknown';
  };
}
