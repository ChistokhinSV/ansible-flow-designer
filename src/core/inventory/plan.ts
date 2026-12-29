// AFD-394 (server ADR-0040 §1, D1): a batch of inventory changes planned on the files in memory,
// for any host that writes them itself: the inventory tool for AI assistants, and Ansible Flow
// Server's Inventory tab, which writes the result as one commit. Every op works on what the ones
// before it left; nothing is planned unless all of them apply. Pure: the inventory's files in, the
// files to write out.
import {
  editInventory,
  type InventoryOp,
  inlineVars,
  namesOf,
  removalOf,
  removeVarInFile,
  setVarInFile,
  varNameProblem,
} from './edit';
import {
  type InventoryData,
  shownVars,
  targetVars,
  unreadProblem,
  type VarPath,
  type VarPlace,
  varEntry,
  varFileFor,
  varPlace,
  varRenames,
} from './files';
import { isStatic, type SourceKind, sourceEntries } from './origins';

/** An op of the inventory tool: the edit engine's ops, and `where` for a variable. */
export type InventoryChangeOp =
  | Exclude<InventoryOp, { op: 'set_var' }>
  /**
   * `where`: `file` (host_vars/, group_vars/) or `inventory`; default: where the value a run uses
   * is written, else the rule. `file` (of `remove_var` too): the very file, as the model's
   * variable names it, for a variable written in more than one.
   */
  | {
      op: 'set_var';
      host?: string;
      group?: string;
      key: string;
      value: unknown;
      where?: 'file' | 'inventory';
      file?: string;
    };

export interface InventoryPlan {
  /** Whole files to write, new ones too, under their names after the renames. */
  writes: { path: string; text: string }[];
  /** Variables files or folders of a renamed host or group: done before the writes. */
  renames: [from: string, to: string][];
  /** One line per op, in order, saying what it did ("Added sw-edge-03 to edge."). */
  lines: string[];
}

export interface InventoryPlanError {
  /** Why nothing is planned, naming the op ("op 2 (add_host): … Nothing was changed."). */
  error: string;
  /** For an `add_group` several files could hold: pass one of these as its `file`. */
  choose?: string[];
}

/** One line for the answer: what an op did. */
function did(op: InventoryChangeOp, extra = ''): string {
  switch (op.op) {
    case 'add_host':
      return `Added ${op.host} to ${op.group}.`;
    case 'remove_host':
      return `Removed ${op.host} from ${op.group ?? 'every group'}.${extra}`;
    case 'rename_host':
      return `Renamed ${op.host} to ${op.to}.${extra}`;
    case 'move_host':
      return `Moved ${op.host} from ${op.from} to ${op.to}.${extra}`;
    case 'add_group':
      return `Added the group ${op.group}${op.parent ? ` under ${op.parent}` : ''}.`;
    case 'remove_group':
      return `Deleted the group ${op.group}.${extra}`;
    case 'rename_group':
      return `Renamed the group ${op.group} to ${op.to}.${extra}`;
    case 'move_group':
      return `Moved the group ${op.group} ${op.to ? `under ${op.to}` : 'to the top level'}.`;
    case 'set_var':
      return `Set ${op.key} for ${op.host ?? op.group}${extra}.`;
    case 'remove_var':
      return `Removed ${op.key} from ${op.host ?? op.group}${extra}.`;
  }
}

const BUILT_IN = new Set(['all', 'ungrouped']);

/** The entries of host_vars/ and group_vars/ with a new file's. */
function withPath(
  paths: VarPath[],
  { of, name }: Pick<VarPath, 'of' | 'name'>,
  path: string,
): VarPath[] {
  const entry = varEntry({ of, path });
  return paths.some((p) => p.path === entry)
    ? paths
    : [...paths, { of, name, path: entry, dir: entry !== path }];
}

/** The other file whose value of the variable a run uses, or none: said with what was done. */
function winnerNote(
  data: InventoryData,
  target: { host?: string; group?: string },
  op: { op: string; key: string },
  path: string,
): string {
  const used = shownVars(data, target).findLast((v) => v.key === op.key);
  if (!used || (used.file === path && op.op === 'set_var')) return '';
  return op.op === 'set_var'
    ? `; ${used.file} sets it too, and a run uses that`
    : `; ${used.file === path ? 'another line there' : used.file} still sets it`;
}

function plan(
  start: InventoryData,
  ops: readonly InventoryChangeOp[],
): InventoryPlan | InventoryPlanError {
  let data = start;
  const writes = new Map<string, string>();
  const renames: [string, string][] = [];
  const lines: string[] = [];
  const put = (path: string, text: string, isVarFile?: { of: 'host' | 'group'; name: string }) => {
    writes.set(path, text);
    const texts = data.texts.map((f) => (f.path === path ? { ...f, text } : f));
    data = {
      ...data,
      texts,
      // Where things are written, as the texts are now: a host added by an earlier op of the
      // batch is written in the file, so its variable goes on its line, not to a variables file.
      entries: texts.flatMap((f) => sourceEntries(f.path, f.text, f.kind)),
      varFiles: isVarFile
        ? [...data.varFiles.filter((f) => f.path !== path), { ...isVarFile, path, text }]
        : data.varFiles,
      // A variables file made now makes its folder: the next variable goes there too.
      varDirs:
        isVarFile && !data.varDirs[isVarFile.of]
          ? { ...data.varDirs, [isVarFile.of]: path.slice(0, path.lastIndexOf('/')) }
          : data.varDirs,
      varPaths:
        isVarFile && !data.varFiles.some((f) => f.path === path)
          ? withPath(data.varPaths ?? [], isVarFile, path)
          : data.varPaths,
    };
  };
  for (const [i, op] of ops.entries()) {
    const no = (why: string, choose?: string[]): InventoryPlanError => ({
      error: `op ${i + 1} (${op?.op}): ${why} Nothing was changed.`,
      ...(choose ? { choose } : {}),
    });
    if (!op || typeof op !== 'object' || typeof op.op !== 'string') return no('not an op.');
    if (
      (op.op === 'remove_group' || op.op === 'rename_group' || op.op === 'move_group') &&
      BUILT_IN.has(op.group)
    )
      return no(`${op.group} is Ansible's own group.`);
    if (op.op === 'set_var' || op.op === 'remove_var') {
      const bad = varNameProblem(op.key);
      if (bad) return no(`${bad}.`);
      if (!op.host === !op.group) return no('name a host or a group.');
      const target = op.host ? { host: op.host } : { group: op.group };
      const of = op.host ? 'host' : 'group';
      const name = (op.host ?? op.group) as string;
      const written = targetVars(data, target).filter((v) => v.key === op.key);
      const where = op.op === 'set_var' ? op.where : undefined;
      // The last is the one a run uses: without a file named, it is the one changed.
      const now = written.findLast((v) =>
        op.file !== undefined ? v.file === op.file : !where || v.inline === (where === 'inventory'),
      );
      const vaulted = (now ?? (op.file === undefined ? written.at(-1) : undefined))?.vaulted;
      if (vaulted)
        return no(
          `${op.key} is vault-encrypted in ${(now ?? written.at(-1))?.file}: it is changed with ansible-vault.`,
        );
      let place: VarPlace;
      if (op.op === 'remove_var' && !now)
        return no(`${op.key} is not written for ${name}${op.file ? ` in ${op.file}` : ''}.`);
      if (now) place = now.inline ? { inline: true } : { file: now.file };
      else if (op.file !== undefined) {
        const file = op.file;
        if (data.texts.some((f) => f.path === file)) place = { inline: true };
        else if (data.varFiles.some((f) => f.path === file && f.of === of && f.name === name))
          place = { file };
        else return no(`${file} is not a file with variables of ${name}.`);
      } else if (where === 'inventory') place = { inline: true };
      else if (where === 'file') place = varFileFor(data, target);
      else {
        // Both in use: the variables file, as the rule prefers a folder that is there.
        const rule = varPlace(data, target);
        place = 'ask' in rule ? rule.ask[0] : rule;
      }
      if ('inline' in place) {
        const { where: _where, ...plain } = op as InventoryChangeOp & { where?: string };
        const r = editInventory(data.texts, plain as InventoryOp);
        if (!r.ok) return no(`${r.error}.`);
        const texts = data.texts.map((f) => r.files.find((n) => n.path === f.path) ?? f);
        // A range read after the host's own line sets it again: written there, it changed nothing.
        const range =
          op.op === 'set_var' && op.host && op.file === undefined
            ? inlineVars(texts, { host: op.host, ranges: true }).find(
                (v) => v.key === op.key && v.range,
              )
            : undefined;
        if (!range) {
          for (const f of r.files) put(f.path, f.text);
          const path = r.files[0]?.path ?? now?.file;
          lines.push(
            did(
              op,
              ` in ${path ?? 'the inventory file'}${path ? winnerNote(data, target, op, path) : ''}`,
            ),
          );
          continue;
        }
        if (where === 'inventory')
          return no(
            `a host range on line ${range.line + 1} of ${range.file} sets ${op.key} for ${name} after its own line: change it there as text, or set it in host_vars/.`,
          );
        place = varFileFor(data, target);
      }
      const unread = unreadProblem(data, target);
      if (unread) return no(`${unread}.`);
      const path = place.file;
      const before = writes.get(path) ?? data.varFiles.find((f) => f.path === path)?.text;
      const text =
        op.op === 'set_var'
          ? setVarInFile(before, op.key, op.value)
          : removeVarInFile(before ?? '', op.key);
      if (typeof text !== 'string') return no(`${text.error}.`);
      put(path, text, { of, name });
      lines.push(did(op, ` in ${path}${winnerNote(data, target, op, path)}`));
      continue;
    }
    const r = editInventory(data.texts, op);
    if (!r.ok)
      return r.choose
        ? no(
            `several files could hold the new group: pass file, one of ${r.choose.join(', ')}.`,
            r.choose,
          )
        : no(`${r.error}.`);
    let extra = '';
    // Said, as the change itself does not show it: what left the inventory, and what moved up.
    if ((op.op === 'remove_host' || op.op === 'remove_group') && op.group) {
      const host = op.op === 'remove_host' ? op.host : undefined;
      const { children, parents, gone } = removalOf(data.texts, { group: op.group, host });
      if (children.length)
        extra += ` Its child groups stay, ${parents.length ? `under ${parents.join(', ')}` : 'at the top level'}: ${namesOf(children)}.`;
      if (gone.length)
        extra += ` In no other group, so no longer in the inventory: ${namesOf(gone)}.`;
    }
    if (r.note) extra += ` ${r.note}`;
    for (const f of r.files) put(f.path, f.text);
    if (op.op === 'rename_host' || op.op === 'rename_group') {
      const of = op.op === 'rename_host' ? 'host' : 'group';
      const from = op.op === 'rename_host' ? op.host : op.group;
      const moved = varRenames(data, of, from, op.to);
      renames.push(...moved);
      if (moved.length)
        extra = ` Its variables file is renamed too (${moved.map(([, to]) => to).join(', ')}).`;
      data = {
        ...data,
        varFiles: data.varFiles.map((f) => {
          const hit = moved.find(([old]) => f.path === old || f.path.startsWith(`${old}/`));
          return hit && f.of === of && f.name === from
            ? { ...f, name: op.to, path: `${hit[1]}${f.path.slice(hit[0].length)}` }
            : f;
        }),
        varPaths: data.varPaths?.map((p) => {
          const hit = moved.find(([old]) => p.path === old);
          return hit ? { ...p, name: op.to, path: hit[1] } : p;
        }),
      };
    }
    lines.push(did(op, extra));
  }
  // A file renamed in this batch is written under its new name.
  const out = [...writes].map(([path, text]) => {
    const hit = renames.find(([old]) => path === old || path.startsWith(`${old}/`));
    return { path: hit ? `${hit[1]}${path.slice(hit[0].length)}` : path, text };
  });
  return { writes: out, renames, lines };
}

/** The name a file had before these renames of files and folders. */
export function pathBefore(path: string, renames: readonly [string, string][]): string {
  const move = renames.find(([, to]) => path === to || path.startsWith(`${to}/`));
  return move ? `${move[0]}${path.slice(move[1].length)}` : path;
}

/**
 * The files a batch of ops writes (`data` as `readInventory` reads it), or why it cannot be done.
 * Variables go where they are written, else by the product owner's rule (`varPlace`), or where
 * `where` says. A host or group renamed takes its `host_vars/` or `group_vars/` file or folder
 * with it (`renames`). Nothing is written here: the host writes `renames` first, then `writes`.
 */
export function planInventoryChanges(
  data: InventoryData,
  ops: readonly InventoryChangeOp[],
): InventoryPlan | InventoryPlanError {
  if (!Array.isArray(ops) || ops.length === 0)
    return { error: 'edit needs ops: a list of at least one change' };
  if (!data.texts.length && ops.some((o) => o?.op !== 'set_var' && o?.op !== 'remove_var'))
    return {
      error: `The inventory has no YAML or INI file to change${data.sources.some((s) => !isStatic(s.kind as SourceKind)) ? ' (its sources are dynamic or not found: read-only)' : ''}. Only variables in host_vars/ and group_vars/ can be set.`,
    };
  try {
    return plan(data, ops);
  } catch (e) {
    return { error: `The inventory was not changed: ${(e as Error).message}` };
  }
}
