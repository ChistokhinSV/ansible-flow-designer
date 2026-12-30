// AFD-562: a play of a playbook on hosts of its own. A step with an Inventory target works on it once,
// and the hosts that arrived wait and leave together. A whole play is not like that: each of its
// hosts goes its own way through decisions, a rescue or an end, and one that failed earlier in the
// playbook is not in it any more. `settings.target_mode` on a subflow says that its target's hosts go
// through it themselves; the generator, the validator and the run views ask here.
import type { FlowNode } from './types';

/**
 * `play`: after it the hosts that arrived go on, but those that failed in it, as after a play.
 * `job`: when one of its hosts failed they take failed_hosts together, as after an AWX job.
 * `together` in the file is the rule without a mode, written down as meant (target-leaves-together).
 */
export type TargetMode = 'play' | 'job';

/** How the hosts of a subflow's own target go through it, or undefined: its steps work there once. */
export function ownWay(node: FlowNode): TargetMode | undefined {
  const s = node.settings;
  if (!s?.inventory_target?.trim() || !node.subflow?.nodes?.length) return undefined;
  if (s.target_mode === 'together') return undefined;
  // Batches need a play of their own (rolling-unsupported says so).
  return s.rolling === undefined ? s.target_mode : undefined;
}

/**
 * The step or subflow whose Inventory target a step works on once for all the hosts that arrive:
 * its own, or the nearest around it.
 */
export function sharedTarget(node: FlowNode, around: readonly FlowNode[]): FlowNode | undefined {
  const at = [node, ...around].find((n) => n.settings?.inventory_target?.trim());
  const mode = at?.settings?.target_mode;
  // The flow of a rolling one is refused either way.
  return mode && mode !== 'together' && at.subflow?.nodes?.length ? undefined : at;
}
