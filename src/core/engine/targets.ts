// Nodes whose work runs on an inventory_target instead of the arriving hosts (AFD-14): a task, or
// a subflow without inner steps, with its own target or the nearest enclosing subflow's. Shared by
// Option A and the real-run confirmation, which names every target a run touches.
import { enclosing } from '../flow/dataRefs';
import { type FlowModel, ROOT } from '../flow/model';
import { sharedTarget } from '../flow/ownWay';
import type { FlowNode, Ulid } from '../flow/types';

export function effectiveTargets(model: FlowModel): Map<Ulid, string> {
  const out = new Map<Ulid, string>();
  for (const [id, { node, level }] of model.nodes) {
    if (node.type !== 'task' && node.type !== 'subflow') continue;
    // A subflow with inner steps is a level: its target is inherited by those steps.
    if (node.subflow?.nodes?.length) continue;
    let target = node.settings?.inventory_target?.trim();
    for (let at = level; !target && at !== ROOT; ) {
      const parent = model.nodes.get(at);
      if (!parent) break;
      target = parent.node.settings?.inventory_target?.trim();
      at = parent.level;
    }
    if (target) out.set(id, target);
  }
  return out;
}

/** Those of them whose work goes there once for all the hosts that arrive (flow/ownWay). */
export function workTargets(model: FlowModel): Map<Ulid, string> {
  return new Map(
    [...effectiveTargets(model)].filter(([id]) => {
      const at = model.nodes.get(id);
      return !!at && !!sharedTarget(at.node, enclosing(model, at.level));
    }),
  );
}

/** Whether the node passes over its own target when none of it is in the run (AFD-562). */
export function mayBeEmpty(node: FlowNode): boolean {
  return node.settings?.target_optional === true && !!node.settings.inventory_target?.trim();
}

/** Whether the target a step runs on may be empty: its own, or the subflow's it has it from. */
function optionalUse(model: FlowModel, id: Ulid): boolean {
  for (let at = model.nodes.get(id); at; at = model.nodes.get(at.level))
    if (at.node.settings?.inventory_target?.trim()) return mayBeEmpty(at.node);
  return false;
}

/** Each distinct target with the keys of the nodes that run on it, in flow order. */
export function targetUses(
  model: FlowModel,
): { target: string; nodes: string[]; optional?: true }[] {
  const uses = new Map<string, { target: string; nodes: string[]; optional?: true }>();
  for (const [id, target] of effectiveTargets(model)) {
    const key = model.nodes.get(id)?.node.key ?? id;
    const optional = optionalUse(model, id);
    const at = `${optional}|${target}`;
    const use = uses.get(at) ?? { target, nodes: [], ...(optional ? { optional } : {}) };
    use.nodes.push(key);
    uses.set(at, use);
  }
  return [...uses.values()];
}

const HERE = /^\s*(localhost|127\.0\.0\.1|::1|\{\{-?\s*inventory_hostname\s*-?\}\})\s*$/;

/** AFD-587: the hosts steps hand their work to (`delegate_to`), other than the controller. */
export function delegatedTo(model: FlowModel): { target: string; nodes: string[] }[] {
  const uses = new Map<string, string[]>();
  for (const [id, { node }] of model.nodes)
    for (const binding of [node.impl, node.undo]) {
      const to = binding?.keywords?.delegate_to;
      if (typeof to !== 'string' || !to.trim() || HERE.test(to)) continue;
      const nodes = uses.get(to.trim()) ?? [];
      uses.set(to.trim(), nodes);
      if (!nodes.includes(node.key ?? id)) nodes.push(node.key ?? id);
    }
  return [...uses].map(([target, nodes]) => ({ target, nodes }));
}

/**
 * A pattern as the words Ansible reads in it (its split_host_pattern): items between commas, else,
 * when it is not one address, words between blanks and colons.
 */
export function patternWords(pattern: string): string[] {
  const text = pattern.trim();
  if (text.includes(','))
    return text
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
  if (!/\s/.test(text) && (text.match(/:/g)?.length ?? 0) > 1 && /^[0-9a-f:.]+$/i.test(text))
    return [text];
  return text.match(/(?:[^\s:[\]]|\[[^\]]*\])+/g) ?? [];
}

/**
 * Names as one host pattern. Ansible splits a text without a comma at its blanks, so a lone
 * "core 01" would run on the group core: the comma after it keeps it whole.
 */
export const namesPattern = (names: readonly string[]): string =>
  names.join(',') + (names.length === 1 && /\s/.test(names[0]?.trim() ?? '') ? ',' : '');

/** `{{ name }}` and `{{ name | join(',') }}` filled in from the run inputs. */
export function resolvePattern(
  target: string,
  inputs: Record<string, unknown>,
): string | undefined {
  const out = target.replaceAll(
    /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|\s*join\((['"])(.*?)\2\)\s*)?\}\}/g,
    (m, name: string, _q: string | undefined, sep: string | undefined) => {
      const v = inputs[name];
      if (v === undefined) return m;
      return Array.isArray(v) ? v.join(sep ?? ',') : String(v);
    },
  );
  return out.includes('{{') ? undefined : out;
}
