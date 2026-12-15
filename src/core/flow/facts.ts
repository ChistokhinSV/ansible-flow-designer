// AFD-287: the facts a step sets (set_fact's parameters' keys), and the step before a reader that
// sets a name. Steps pass data through declared inputs and outputs; a fact that is no output yet
// is still a value a later step may want, so the @ list, the unknown-variable warning and the Data
// lens offer it, and `useFact` declares it on both steps in one edit.
import { takesFreeKeys } from '../catalog/freeKeys';
import { registerName, registersResult } from './dataNames';
import { upstreamNodes } from './dataRefs';
import type { FlowModel } from './model';
import type { FlowNode } from './types';

/** The facts a set_fact step sets: its parameters' keys (`cacheable` is an option). */
export function setFactNames(impl: FlowNode['impl']): string[] {
  if (impl?.kind !== 'module' || !takesFreeKeys(impl.ref)) return [];
  return Object.keys(impl.params ?? {}).filter(
    (k) => k !== 'cacheable' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k),
  );
}

/** The nearest step that runs before `reader` and sets `name` with set_fact. */
export function factSetter(model: FlowModel, reader: FlowNode, name: string): FlowNode | undefined {
  // upstreamNodes lists the nearest first.
  return upstreamNodes(model, reader.id).find((up) => setFactNames(up.impl).includes(name));
}

/**
 * AFD-308: where a name a step reads without an input for it comes from, nearest first: an earlier
 * step's declared output (a subflow's too, a library copy's among them), a fact an earlier step sets
 * with set_fact, or a fact a step inside an earlier subflow sets (at any depth).
 */
export type FactSource =
  | { how: 'output'; node: FlowNode }
  | { how: 'set_fact'; node: FlowNode }
  | { how: 'inside'; node: FlowNode; inner: FlowNode };

export function factSource(
  model: FlowModel,
  reader: FlowNode,
  name: string,
): FactSource | undefined {
  const inside = (sub: FlowNode): FlowNode | undefined => {
    for (const step of sub.subflow?.nodes ?? []) {
      if (!step) continue;
      if (setFactNames(step.impl).includes(name) || step.outputs?.[name]) return step;
      const deeper = step.subflow ? inside(step) : undefined;
      if (deeper) return deeper;
    }
    return undefined;
  };
  for (const up of upstreamNodes(model, reader.id)) {
    if (up.outputs?.[name]) return { how: 'output', node: up };
    if (setFactNames(up.impl).includes(name)) return { how: 'set_fact', node: up };
    const inner = up.type === 'subflow' ? inside(up) : undefined;
    if (inner) return { how: 'inside', node: up, inner };
  }
  return undefined;
}

/** Whether a step registers its result under `name` and has not made it an output yet. */
export function registersAs(step: FlowNode, name: string): boolean {
  return (
    registersResult(step.impl) &&
    registerName(step) === name &&
    !Object.values(step.outputs ?? {}).some((f) => f?.from === 'impl.register')
  );
}

/**
 * AFD-443: the nearest earlier step whose registered result is `name` (`ver` of a typed
 * `{{ ver.stdout }}`), at any depth of an earlier subflow: what the @ list offers as "result of",
 * for a reader that typed the name by hand.
 */
export function registerSource(
  model: FlowModel,
  reader: FlowNode,
  name: string,
): FlowNode | undefined {
  const inside = (sub: FlowNode): FlowNode | undefined => {
    for (const step of sub.subflow?.nodes ?? []) {
      if (!step) continue;
      if (registersAs(step, name)) return step;
      const deeper = step.subflow ? inside(step) : undefined;
      if (deeper) return deeper;
    }
    return undefined;
  };
  for (const up of upstreamNodes(model, reader.id)) {
    if (registersAs(up, name)) return up;
    const inner = up.type === 'subflow' ? inside(up) : undefined;
    if (inner) return inner;
  }
  return undefined;
}
