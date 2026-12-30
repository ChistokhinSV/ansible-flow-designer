// What a changed role flow holds that the role has no place for (AFD-544). A rule over the changed
// fields, not a list of known ones: a field is written into the role, or it is the designer's own
// (a status, a position), or it is refused by its name. So one added to the format later is refused
// too, and one that did not change never is.
import { setFactNames } from '../flow/facts';
import type { ContractField, ContractType, FlowDocument, FlowNode } from '../flow/types';
import { walkNodes } from '../flow/walk';
import type { RoleMap } from './roleFlow';
import { BLOCK_SETTINGS, SETTING_KEYS, same } from './roleWrite';

type Json = Record<string, unknown>;

/** What patchTask and newTask write of a step, beside its settings. */
const TASK_FIELDS = ['title', 'impl', 'settings', 'notify', 'notified'];
const IMPL_FIELDS = ['kind', 'ref', 'params', 'register', 'keywords'];
/** The designer sets these itself; `subflow` is compared step by step. */
const OWN_FIELDS = ['id', 'status', 'subflow'];

/** Why, or what to do instead, for the fields people meet. */
const WHY: Record<string, string> = {
  disabled: 'delete the step, or give it when: false',
  undo: 'a rollback belongs to a flow that uses the role',
  key: 'a role names its tasks by their titles',
  inputs: "a role's tasks read variables by their own names",
  outputs: 'later tasks read what a task registers by its name',
  'settings.serial': 'the play that runs the role sets its batches',
  decisions: 'accepted findings are not kept',
};

const why = (field: string) => {
  const say = WHY[field] ?? WHY[field.split('.')[0] ?? ''];
  return say ? `${field} (${say})` : field;
};

/** A value that says nothing (`disabled: false`, `inputs: {}`) is the same as none. */
function said(v: unknown): unknown {
  if (v === undefined || v === false || v === '') return null;
  return v && typeof v === 'object' && !Object.keys(v).length ? null : v;
}

/** The fields that differ, apart from those that have their place. */
function changed(was: object | null | undefined, now: object | null | undefined, placed: string[]) {
  const a = (was ?? {}) as Json;
  const b = (now ?? {}) as Json;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) => !placed.includes(k) && !same(said(a[k]), said(b[k])),
  );
}

export function typeOf(v: unknown): ContractType {
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number' && Number.isInteger(v)) return 'integer';
  if (Array.isArray(v)) return 'list';
  if (v && typeof v === 'object') return 'dict';
  return 'string';
}

/** A default of the role as the flow's input. */
export const defaultInput = (value: unknown): ContractField => ({
  type: typeOf(value),
  ...(value !== null && value !== undefined ? { default: value } : {}),
});

/**
 * An output or input that only names what a role's tasks read by the same name anyway: `@` adds them
 * for a default of the role, a registered result and a fact.
 */
function namesOutput(step: FlowNode, name: string): boolean {
  const field = step.outputs?.[name];
  if (changed(field, undefined, ['type', 'from']).length) return false;
  if (field?.from === 'impl.register') return step.impl?.register === name;
  return !field?.from && setFactNames(step.impl).includes(name);
}
function namesInput(doc: FlowDocument, name: string, field: ContractField | undefined): boolean {
  if (changed(field, undefined, ['type', 'from']).length) return false;
  if (field?.from === `flow.${name}`) return name in (doc.flow.inputs ?? {});
  return [...walkNodes(doc.nodes)].some(
    (n) => field?.from === `${n.key}.${name}` && namesOutput(n, name),
  );
}

export interface Placed {
  node: FlowNode;
  /** The step whose level it is on. */
  level: string;
}

/** The changed fields of a step that have no place in the role, in one sentence. */
export function stepMisfits(
  edited: FlowDocument,
  map: RoleMap,
  was: Placed | undefined,
  now: Placed,
): string | undefined {
  const { node } = now;
  const old = was?.node;
  const part = map.parts[node.id];
  const task = node.type === 'task';
  // The rescue and always subflows have no name in the YAML, only their block has.
  const named = part?.kind === 'block' || part?.kind === 'include';
  const settings: readonly string[] = task
    ? SETTING_KEYS
    : part?.kind === 'block'
      ? BLOCK_SETTINGS
      : [];
  const fields = [
    ...changed(old, node, [
      ...OWN_FIELDS,
      ...(task ? TASK_FIELDS : named ? ['title', 'settings'] : ['settings']),
      'inputs',
      'outputs',
      // A new step's key is the designer's; so is the one it gives a step moved to another level.
      // One changed with the title says what the title says.
      ...(!old || was?.level !== now.level || old.title !== node.title ? ['key'] : []),
      ...(old ? [] : ['type']),
    ]).filter(
      // A pasted task says this of itself.
      (k) => k !== 'intent' || !!old || node.intent !== `Runs ${node.impl?.ref}`,
    ),
    ...changed(old?.inputs, node.inputs, [])
      .filter((k) => !(task && namesInput(edited, k, node.inputs?.[k])))
      .map((k) => `inputs.${k}`),
    ...changed(old?.outputs, node.outputs, [])
      .filter((k) => !(task && namesOutput(node, k)))
      .map((k) => `outputs.${k}`),
    ...(task ? changed(old?.impl, node.impl, IMPL_FIELDS).map((k) => `impl.${k}`) : []),
    ...changed(old?.settings, node.settings, [...settings]).map((k) => `settings.${k}`),
    ...(task ? changed(old?.notified, node.notified, ['listen']).map((k) => `notified.${k}`) : []),
    ...changed(old?.subflow, node.subflow, [
      'nodes',
      'edges',
      'layout',
      'boundary',
      'annotations',
    ]).map((k) => `subflow.${k}`),
  ];
  return fields.length
    ? `"${node.title}" has changes a role has no place for: ${fields.map(why).join(', ')}`
    : undefined;
}

/** The same for the flow itself; its inputs are the role's defaults. */
export function flowMisfits(edited: FlowDocument, map: RoleMap): string[] {
  const { base } = map;
  const fields = [
    ...changed(base.flow, edited.flow, ['id', 'version', 'inputs']),
    // Notes have words of their own.
    ...changed(base, edited, ['flow', 'nodes', 'edges', 'layout', 'annotations']),
  ];
  const out = fields.length
    ? [`The flow has changes a role has no place for: ${fields.map(why).join(', ')}`]
    : [];
  const was = base.flow.inputs ?? {};
  for (const [name, now] of Object.entries(edited.flow.inputs ?? {})) {
    const old = was[name];
    if (same(old, now)) continue;
    if (old && now?.default === undefined && old.default !== undefined) {
      out.push(
        `Input ${name} has no default any more: a role's default always has a value. Give it one, or delete the input`,
      );
      continue;
    }
    // Read again, the input is what its default is; without one, nothing of an input is written.
    const read = old && now?.default === undefined ? old : defaultInput(now?.default);
    const differs = changed(old, now, []);
    const lost = changed(read, now, []).filter((k) => !old || differs.includes(k));
    if (lost.length)
      out.push(
        `Input ${name} has changes a role has no place for: ${lost.map((k) => (k === 'type' ? 'type (it is that of the default)' : k)).join(', ')}`,
      );
  }
  return out;
}
