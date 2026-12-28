// AFD-476 (AFS-439, Decision 7): what is known of each device's effect after a run, apart from
// what its steps reported to Ansible ("change reported" counts the flow's own tasks too, and a
// shell step reports a change whatever it did). Ansible Flow Server and the designer say it alike;
// the contract fixture `effect.json` holds the cases.
//
//   verified       it passed a step that verifies the change (`verifies_change`), or its recovery
//                  after a rollback, that started after the last thing that may have changed it.
//                  A check that changed the host itself counts among those things (AFD-509)
//   none expected  nothing that may change it ran or started for it: in a check, a module or role
//                  step only reports what it would change; in a real run, every task that ran
//                  reported no change and belongs to a module whose report says so. Not in a check
//                  that skipped a task there (a command, a module that cannot check)
//   unknown        anything else: a step of unknown effect ran (playbook, script, shell, command,
//                  raw, a task whose change is decided by changed_when), a step reported a change,
//                  failed or lost the host, the run stopped inside one, a rollback ran and nothing
//                  verified the recovery, or the run does not say what changed
//
// "Nothing changed" is never inferred where execution is unknown, and nothing is verified where
// the order is. What a step did on a host is read in one place, `readWork` (AFD-483).
import { modelOf } from '../flow/model';
import type { FlowDocument } from '../flow/types';
import type { RunSummary } from './events';
import type { HostOutcome } from './outcome';
import { lastOf, readWork } from './work';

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
  const work = readWork(doc, summary);
  const marked = (mark: 'verifies_change' | 'verifies_recovery') =>
    [...modelOf(doc).nodes.values()]
      .filter(({ node }) => node[mark] === true && !node.disabled)
      .map(({ node }) => node.id);
  const change = marked('verifies_change');
  const recovery = marked('verifies_recovery');
  // A check that skipped a task learned nothing of what it does there.
  const unchecked = new Set(Object.values(summary.unchecked ?? {}).flat());
  return (o) => {
    const host = o.name;
    if (o.rolledBack && o.recovery !== 'verified') return 'unknown';
    // A run that did not record its hosts' work: the step its outcome names may have been under
    // way there. An unreachable host may have been lost after the step had changed it.
    if (!work.told && o.step && work.mayAct(o.step.id, mode)) {
      if (o.outcome === 'stopped' && o.stoppedWhere !== 'at') return 'unknown';
      const seen = work.changes(host, mode).some((w) => w.id === o.step?.id);
      if ((o.outcome === 'unreachable' || o.outcome === 'failed') && !seen) return 'unknown';
    }
    const recovered = o.recovery === 'verified';
    const passed = [...change, ...(recovered ? recovery : [])].filter((v) =>
      work.verifies(v, host, Number.NEGATIVE_INFINITY),
    );
    // What a check that passed did is checked by it: `verifies` refuses one that changed the host
    // and did not look at it again.
    const checks = new Set(passed.flatMap(work.within));
    const all = work.changes(host, mode);
    const changes = all.filter((w) => !checks.has(w.id));
    // Nothing but the check may have changed it, and it looked at the host after that.
    if (!changes.length) {
      // AFD-518: a recovery known only by a ping says that the host is back, and nothing more.
      const answered =
        !passed.length &&
        recovery.some((v) => work.verifies(v, host, Number.NEGATIVE_INFINITY, 'answers'));
      if (all.length || (recovered && !answered)) return 'verified';
      return unchecked.has(host) ? 'unknown' : 'none expected';
    }
    const since = lastOf(changes);
    return passed.some((v) => work.verifies(v, host, since)) ? 'verified' : 'unknown';
  };
}
