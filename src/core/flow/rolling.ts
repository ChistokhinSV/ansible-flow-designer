// Rolling subflows (AFD-55): `settings.rolling` on a subflow sends its hosts through the whole inner
// level in batches, so one batch finishes every step before the next one starts. The engine
// compiles the inner level into one play with `serial`, which only some steps can live in; the
// validator and the engine ask the same question here.
import { enclosing } from './dataRefs';
import type { FlowModel } from './model';
import type { FlowNode } from './types';

/** Why a step cannot run inside a rolling subflow's one play, or undefined when it can. */
export function rollingObstacle(node: FlowNode): string | undefined {
  switch (node.type) {
    case 'start':
    case 'end':
    case 'decision':
      return undefined;
    case 'task':
      if (node.impl?.kind === 'playbook') return 'a playbook binding runs plays of its own';
      if (node.settings?.inventory_target?.trim())
        return 'it runs on its inventory_target, in plays of its own';
      if (node.settings?.serial !== undefined)
        return 'serial batches a play of its own; the subflow sets the batch';
      if (node.settings?.max_fail_percentage !== undefined)
        return 'max_fail_percentage counts a play of its own';
      return undefined;
    case 'subflow':
      return node.subflow?.nodes?.length ? 'a subflow with steps is a level of its own' : undefined;
    default:
      return `a ${node.type} node needs plays of its own`;
  }
}

/** A batch size as `rolling` takes it: a number of hosts or a percentage. */
export const isBatchSize = (text: string) => /^[1-9][0-9]*%?$/.test(text.trim());

/**
 * AFD-445: what keeps steps of one level from becoming a rolling subflow (Run in batches), before
 * the subflow exists: the steps that need plays of their own, and what is around them.
 */
export function batchObstacles(
  model: FlowModel,
  ids: readonly string[],
): { node: FlowNode; why: string }[] {
  const out: { node: FlowNode; why: string }[] = [];
  const picked = ids.map((id) => model.nodes.get(id)).filter((e) => !!e);
  const level = picked[0]?.level;
  for (const around of level ? enclosing(model, level) : []) {
    if (around.settings?.inventory_target?.trim())
      out.push({ node: around, why: 'the steps inside run on its inventory_target' });
    if (around.settings?.rolling !== undefined)
      out.push({ node: around, why: 'it runs in batches already, and holds these steps' });
  }
  for (const { node } of picked) {
    const why =
      node.type === 'start' || node.type === 'end'
        ? 'start and end nodes stay on their level'
        : rollingObstacle(node);
    if (why) out.push({ node, why });
  }
  return out;
}

/** The steps that keep a rolling subflow from compiling into one play, and why. */
export function rollingObstacles(
  model: FlowModel,
  subflow: FlowNode,
): { node: FlowNode; why: string }[] {
  const out: { node: FlowNode; why: string }[] = [];
  const level = model.nodes.get(subflow.id)?.level;
  const around = level ? enclosing(model, level) : [];
  const target = [subflow, ...around].find((n) => n.settings?.inventory_target?.trim());
  if (target)
    out.push({
      node: subflow,
      why: `its steps run on the inventory_target of ${target.title}, in plays of their own`,
    });
  for (const n of model.levels.get(subflow.id)?.nodes ?? []) {
    if (!n) continue;
    const why = rollingObstacle(n);
    if (why) out.push({ node: n, why });
  }
  return out;
}
