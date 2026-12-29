// R1T8-4: Ansible ends the whole run when a play loses every host it has (all failed inside an
// imported playbook, or all unreachable in the middle of a role). Hosts waiting for a later step on
// another branch, a rollback above all, then never get there. The generator keeps such a run going
// where Ansible allows it; the validator names the steps where it does not. Both ask here.
import { enclosing } from './dataRefs';
import type { FlowModel } from './model';
import type { FlowNode, ImplBinding, Ulid } from './types';

/** A binding that runs a task file at run time (its tasks are not known to the flow). */
export function isIncludeTasks(ref: string | undefined): boolean {
  return /^(ansible\.(builtin|legacy)\.)?include_tasks$/.test(ref ?? '');
}

/** A role or a task file: tasks the flow does not see, which can fail or leave in their own ways. */
export function runsHiddenTasks(impl: ImplBinding | null | undefined): boolean {
  return (
    !!impl?.ref && (impl.kind === 'role' || (impl.kind === 'module' && isIncludeTasks(impl.ref)))
  );
}

const isStep = (n: FlowNode | undefined) => !!n && n.type !== 'start' && n.type !== 'end';

/** Whether a step after this one, or beside it, is for hosts that need not come through it. */
export function othersWait(model: FlowModel, id: Ulid): boolean {
  const at = model.nodes.get(id);
  const level = at && model.levels.get(at.level);
  if (!at || !level) return false;
  const edges = level.edges.filter((e) => !!e?.from && !!e.to);
  const walk = (from: Ulid[], back: boolean, not?: Ulid) => {
    const seen = new Set<Ulid>();
    for (const stack = [...from]; stack.length > 0; ) {
      const n = stack.pop() as Ulid;
      if (n === not || seen.has(n)) continue;
      seen.add(n);
      for (const e of edges)
        if ((back ? e.to.node : e.from.node) === n) stack.push(back ? e.from.node : e.to.node);
    }
    return seen;
  };
  const step = (n: Ulid) => n !== id && isStep(model.nodes.get(n)?.node);
  const parent = level.parent ? model.nodes.get(level.parent)?.node : undefined;
  const into = parent
    ? [parent.subflow?.boundary?.in]
    : level.nodes.filter((n) => n?.type === 'start').map((n) => n.id);
  const enter = into.filter((n): n is Ulid => !!n);
  const past = [...walk(enter, false, id)].filter(step);
  const before = walk([id], true);
  // An approval also when it leads here, unless it is the only way: in a run that asks, its hosts
  // still wait there when this step runs for those that came another way.
  const waits = (n: Ulid) =>
    model.nodes.get(n)?.node.type === 'approval' && walk(enter, false, n).has(id);
  if (past.some((n) => !before.has(n) || waits(n))) return true;
  if (!parent) return false;
  // Hosts that left the subflow before this step, and a step of the level around it.
  const outer = model.nodes.get(parent.id);
  const around = outer && model.levels.get(outer.level);
  const follows = (around?.edges ?? []).some(
    (e) => e?.from?.node === parent.id && isStep(model.nodes.get(e.to?.node)?.node),
  );
  return (past.length > 0 && follows) || othersWait(model, parent.id);
}

/** Whether a step follows this one, by any port, on its level or on one around it. */
function goesOn(model: FlowModel, id: Ulid): boolean {
  const at = model.nodes.get(id);
  const level = at && model.levels.get(at.level);
  if (!level) return false;
  return (
    level.edges.some(
      (e) => e?.from?.node === id && isStep(model.nodes.get(e.to?.node as Ulid)?.node),
    ) ||
    (!!level.parent && goesOn(model, level.parent))
  );
}

/**
 * Why the run ends when this step loses all its hosts although others wait, or undefined: a
 * playbook's plays are its own, and batches (`serial`, a rolling subflow) end with the first one
 * lost, also for the hosts of the batches before and after it (R4T1-5).
 */
export function endsTheRun(model: FlowModel, node: FlowNode): 'playbook' | 'batches' | undefined {
  if (!node.impl?.ref || node.subflow?.nodes?.length) return undefined;
  const level = model.nodes.get(node.id)?.level;
  const around = level ? enclosing(model, level) : [];
  const playbook = node.impl.kind === 'playbook';
  const batches =
    runsHiddenTasks(node.impl) &&
    (node.settings?.serial !== undefined || around.some((n) => n.settings?.rolling !== undefined));
  if (!playbook && !batches) return undefined;
  // On an inventory_target the arriving hosts themselves wait for the step's result.
  const target = [node, ...around].some((n) => !!n.settings?.inventory_target?.trim());
  return target || othersWait(model, node.id) || (batches && goesOn(model, node.id))
    ? playbook
      ? 'playbook'
      : 'batches'
    : undefined;
}
