// How a run ended, from its exit code and the events it wrote.
import type { Fate } from '../ssh/hostCopy';

/** Ansible's last event is there. */
export const hasStats = (events: string) => /"event": ?"stats"/.test(events);

/** Why a run that ended did not get to its end, though its exit code reads like an answer. */
export function brokenOff(
  rc: number | undefined,
  events: string,
  fate: Fate | undefined,
  stopped: boolean,
  /** What the process here ended with. */
  code: number | undefined,
): string | undefined {
  if (stopped || rc === undefined || !events.trim()) return undefined;
  if (rc > 128 && rc !== 250)
    return `The run was ended from outside (exit ${rc}), and its step may be half done`;
  // Python's code for an output nobody takes any more: Ansible ends early, last event and all.
  if (rc === 120)
    return 'The connection to the run was lost, and it ended early there (exit 120): later steps may not have run';
  if (hasStats(events)) return undefined;
  // Ansible's own error (exit 1 and such) has no last event either, and says itself what it is.
  if (rc === 0)
    return 'Ansible ended (exit 0), but the record of the steps is not complete: steps may be missing here';
  if (fate?.is === 'gone' && /"event": ?"(start|result)"/.test(events))
    return `The run ended without its last event (exit ${rc}), and its step may be half done`;
  return rc === code
    ? undefined
    : `The connection to the run was lost, and the run ended there (exit ${rc})`;
}
