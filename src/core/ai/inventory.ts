// The inventory tool (AFD-261): the inventory a repository uses, for AI assistants. `list` shows
// its files, groups, hosts and variables as they are written (AFD-394: from inventoryModel); `edit`
// changes them with the same engine as the Inventory view (AFD-394: planInventoryChanges), so the
// same things are read-only: a host of a range, a dynamic source, vaulted values. Values that are
// vaulted, or whose name looks like a secret, or that hold such a name or vault text inside
// (AFD-400), are never shown (maskedValue).
import { isVaultFile, maskedValue, showValue, type VarEntry } from '../inventory/edit';
import type { InventoryData } from '../inventory/files';
import { type InventoryModel, inventoryModel, type ModelVar } from '../inventory/model';
import { isStatic, SOURCE_LABEL, type SourceKind } from '../inventory/origins';
import { type InventoryChangeOp, planInventoryChanges } from '../inventory/plan';
import type { VarIndex } from '../inventory/varIndex';
import type { ToolResult } from './handlers';

/** What a host gives the tool: the inventory's files, and a way to write them. */
export interface InventoryIO {
  /**
   * The inventory in use (`inventory`: another one, a path in the repository), or why there is
   * none. `label` says which one it is.
   */
  read(inventory?: string): Promise<{ data: InventoryData; label: string } | string>;
  /**
   * Renames first (variables files of a renamed host or group), then writes whole files, new ones
   * too, under their names after the renames. `before`: the files the edit was made from, by
   * their names before the renames; one that reads otherwise now, or is there and not in it, is
   * not written over (AFD-491). Notes for the answer.
   */
  write(
    writes: { path: string; text: string }[],
    renames: [string, string][],
    before: ReadonlyMap<string, string>,
  ): Promise<string[]>;
  /**
   * AFD-340: the repository's variables for a flow that runs these roles, playbooks and task
   * files, with the inventory in use (core/inventory/varIndex). Absent where the host has none.
   */
  varIndex?(inputs: { roles: string[]; files: string[] }): Promise<VarIndex>;
}

/** The tool's ops: the planner's (core/inventory/plan). */
export type InventoryToolOp = InventoryChangeOp;

export interface InventoryInput {
  action?: 'list' | 'edit';
  inventory?: string;
  host?: string;
  group?: string;
  ops?: InventoryToolOp[];
}

const fail = (text: string): ToolResult => ({ text, isError: true });

/** A value as a model reads it: masked (maskedValue), else on one line, cut at 200. */
export function shownToAgent(v: VarEntry): string {
  const text = maskedValue(v) ?? showValue(v);
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

/** Why a file is not written over (AFD-491): `seen` is whether the edit was made from its text. */
export const changedMeanwhile = (path: string, seen: boolean): Error =>
  new Error(
    seen
      ? `${path} changed while the tool worked; list the inventory again`
      : `${path} is there but was not read (made meanwhile, too large, or one of too many files); change it in the file`,
  );

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const few = (names: string[], max = 40) =>
  names.length > max
    ? `${names.slice(0, max).join(', ')}, … (${names.length - max} more)`
    : names.join(', ');

function varLines(vars: readonly ModelVar[] | undefined): string[] {
  return vars?.length
    ? vars.map((v) => `  - ${v.key} = ${v.text}  (${v.file}:${v.line + 1})`)
    : ['  (none written for it)'];
}

/** AFD-406: its variables files encrypted whole with ansible-vault: none of their variables show. */
function vaultedFiles(data: InventoryData, of: 'host' | 'group', name: string): string[] {
  return data.varFiles
    .filter((f) => f.of === of && f.name === name && isVaultFile(f.text))
    .map(
      (f) =>
        `  - ${f.path}: encrypted with ansible-vault, its variables are not shown (a run needs the vault password)`,
    );
}

function list(data: InventoryData, label: string, input: InventoryInput): ToolResult {
  const model: InventoryModel = inventoryModel(data, {
    values: false,
    hostVars: input.host ? [input.host] : false,
  });
  const writtenGroups = model.groups.filter((g) => g.written);
  if (input.host) {
    const host = model.hosts.find((h) => h.name === input.host);
    if (!host || (!host.groups.length && !host.vars?.length))
      return fail(
        `${input.host} is not written in a file of ${label}${model.dynamic.length ? ' (a dynamic source may still provide it; its variables can go to host_vars/)' : ''}.`,
      );
    return {
      text: [
        `Host ${host.name} in ${label}`,
        `Groups: ${host.groups.length ? host.groups.join(', ') : '(none written)'}`,
        ...(host.range
          ? [
              `Written as one of the range ${host.range}: its line is not edited; variables go to host_vars/.`,
            ]
          : []),
        'Variables written for it:',
        ...varLines(host.vars),
        ...vaultedFiles(data, 'host', host.name),
      ].join('\n'),
    };
  }
  if (input.group) {
    const group = model.groups.find((g) => g.name === input.group);
    if (!group || (!group.written && !group.vars.length))
      return fail(`The group ${input.group} is not written in a file of ${label}.`);
    const hosts = group.hostLines;
    return {
      text: [
        `Group ${group.name} in ${label}`,
        `Hosts as written (${hosts.length}): ${hosts.length ? few(hosts) : '(none)'}`,
        'Variables written for it:',
        ...varLines(group.vars),
        ...vaultedFiles(data, 'group', group.name),
      ].join('\n'),
    };
  }
  const lines = [`Inventory: ${label}`, 'Sources:'];
  for (const s of model.sources)
    lines.push(
      `- ${s.path}: ${
        s.kind === 'missing'
          ? 'not found'
          : s.kind === 'outside'
            ? 'outside the repository (not read)'
            : SOURCE_LABEL[s.kind as SourceKind]
      }`,
    );
  if (!model.sources.length)
    lines.push('- (none: ansible.cfg names no inventory in the repository)');
  const said = (head: string, problems: typeof model.problems) => {
    if (problems.length) lines.push(head);
    for (const p of problems.slice(0, 20)) lines.push(`- ${p.file}:${p.line + 1}: ${p.message}`);
  };
  said(
    'Problems (Ansible stops reading the file here, so hosts are left out):',
    model.problems.filter((p) => !p.goesOn),
  );
  said(
    'Notes (Ansible reads on, but not as written):',
    model.problems.filter((p) => p.goesOn),
  );
  lines.push('Groups as written in the files:');
  for (const g of writtenGroups) {
    const hosts = g.hostLines;
    const vars = g.vars.length;
    lines.push(
      `- ${g.name}: ${plural(hosts.length, 'host line')}${hosts.length ? `: ${few(hosts, 12)}` : ''}${vars ? `; ${plural(vars, 'variable')}` : ''}`,
    );
  }
  if (!writtenGroups.length) lines.push('- (none)');
  if (model.dynamic.length)
    lines.push(
      `Hosts of ${model.dynamic.join(', ')} come from elsewhere and are not listed; they are read-only here.`,
    );
  // The folder paths say which they are (inv/host_vars); a missing one is named (AFD-402).
  const { host, group } = model.varDirs;
  const missing = [host ? '' : 'host_vars', group ? '' : 'group_vars'].filter(Boolean);
  lines.push(
    `Variables folders: ${[host, group].filter(Boolean).join(', ') || 'none'}${missing.length ? ` (no ${missing.join(' or ')} folder)` : ''}.`,
    'Details: action list with host or group. Changes: action edit with ops.',
  );
  return { text: lines.join('\n') };
}

async function edit(
  io: InventoryIO,
  data: InventoryData,
  label: string,
  ops: InventoryToolOp[],
): Promise<ToolResult> {
  const plan = planInventoryChanges(data, ops);
  if ('error' in plan) return fail(plan.error);
  // AFD-419: a file the ops leave as it was is not written, and when none changes the answer says
  // so (set_var with the value already written reported "1 change" and wrote nothing).
  const before = new Map([...data.texts, ...data.varFiles].map((f) => [f.path, f.text]));
  const writes = plan.writes.filter((w) => before.get(w.path) !== w.text);
  if (!writes.length && !plan.renames.length)
    return { text: `${label}: no change: it already reads as asked. Nothing was written.` };
  const notes = await io.write(writes, plan.renames, before);
  return {
    text: [
      `${label}: ${plural(ops.length, 'change')}.`,
      ...plan.lines.map((l) => `- ${l}`),
      ...notes,
    ].join('\n'),
  };
}

export async function inventoryTool(
  io: InventoryIO | undefined,
  input: InventoryInput,
): Promise<ToolResult> {
  if (!io) return fail('The inventory is not available here');
  const action = input.action ?? 'list';
  if (action !== 'list' && action !== 'edit') return fail('action is list or edit');
  // AFD-419: ops sent without action edit were answered with the list and nothing written.
  if (action === 'list' && input.ops !== undefined)
    return fail('ops are applied with action "edit"; nothing was changed. Send action: "edit".');
  const read = await io.read(input.inventory);
  if (typeof read === 'string') return fail(read);
  if (action === 'list') return list(read.data, read.label, input);
  if (!Array.isArray(input.ops) || input.ops.length === 0)
    return fail('edit needs ops: a list of at least one change');
  // AFD-419: the variable's field is named, not only "Enter a variable name".
  const keyless = input.ops.findIndex(
    (o) => (o?.op === 'set_var' || o?.op === 'remove_var') && typeof o.key !== 'string',
  );
  if (keyless >= 0)
    return fail(
      `op ${keyless + 1} (${input.ops[keyless]?.op}): missing field "key" (the variable name). Nothing was changed.`,
    );
  if (!read.data.texts.length && input.ops.some((o) => o.op !== 'set_var' && o.op !== 'remove_var'))
    return fail(
      `${read.label} has no YAML or INI file to change${read.data.sources.some((s) => !isStatic(s.kind as SourceKind)) ? ' (its sources are dynamic or not found: read-only)' : ''}. Only variables in host_vars/ and group_vars/ can be set.`,
    );
  try {
    return await edit(io, read.data, read.label, input.ops);
  } catch (e) {
    return fail(`The inventory was not changed: ${(e as Error).message}`);
  }
}
