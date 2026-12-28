// AFD-394 (server ADR-0040 §1, D2): what an inventory's files write, as data: its sources and
// whether each can be changed, the groups as a tree, the hosts with their groups, the variables
// with where each is written, the read-only places with the reason, and the problems Ansible
// would have. The inventory tool's list text is built from it, and Ansible Flow Server's
// Inventory tab shows it. Values are masked by `maskedValue`: a model never holds a vaulted value
// or one whose name looks like a secret. Static YAML and INI only: the hosts of a dynamic source
// are known when a run starts, so they are not here.
import { groupTree, isVaultFile, maskedValue, showValue, written } from './edit';
import {
  type InventoryData,
  type ShownVar,
  type SourceInfo,
  shownVars,
  targetVars,
  varEntry,
} from './files';
import {
  expandRange,
  type InventoryProblem,
  OriginIndex,
  SOURCE_LABEL,
  type SourceKind,
} from './origins';

/** A place in a file. `line` is zero-based, as everywhere in the core. */
export interface WrittenAt {
  file: string;
  line: number;
}

export interface ModelSource {
  path: string;
  kind: SourceInfo['kind'];
  /** Its hosts and groups can be changed here: a static YAML or INI file that was read. */
  changeable: boolean;
  /** Why not, in words. */
  reason?: string;
}

export interface ModelVar {
  key: string;
  /** The value on one line (cut), or the mask ("(vaulted)", "(hidden: …)"). */
  text: string;
  /** The value as data: absent when masked, or when the options leave values out. */
  value?: unknown;
  /** Why the value is not shown. */
  masked?: string;
  file: string;
  /** Zero-based. */
  line: number;
  /** `inventory`: written in the inventory file; else in a variables file of that folder. */
  where: 'inventory' | 'host_vars' | 'group_vars';
  /** Why it cannot be changed here (vaulted, written on a range's line). */
  readOnly?: string;
}

export interface ModelGroup {
  name: string;
  /** Written in a file (else: Ansible's own `all` or `ungrouped`, or only a group_vars/ file). */
  written: boolean;
  /** Where it is first written. */
  at?: WrittenAt;
  /** Its parents as Ansible links them: a top group is a child of `all`. */
  parents: string[];
  children: string[];
  /** The hosts written right under it, ranges expanded, in order. */
  hosts: string[];
  /** The host lines as written (a range as one line), in order. */
  hostLines: string[];
  /** The hosts in it and in the groups under it. */
  hostCount: number;
  vars: ModelVar[];
}

export interface ModelHost {
  name: string;
  /** Written in a file (else only a host_vars/ file names it). */
  written: boolean;
  /** The groups it is written under, in order. */
  groups: string[];
  at?: WrittenAt;
  /** It is one of a range (`sw-edge-0[1:4]`): its line is not edited. */
  range?: string;
  /** Why its line cannot be changed (one of a range). */
  readOnly?: string;
  /** Why its variables cannot be changed here (a variables file and a folder both). */
  varsReadOnly?: string;
  /**
   * In the order Ansible reads them: of one name, the last is the one a run uses. Absent when the
   * options leave this host's variables out.
   */
  vars?: ModelVar[];
}

export interface InventoryModel {
  named: string[];
  sources: ModelSource[];
  /** In the order first written; then `all` and `ungrouped` where no file writes them. */
  groups: ModelGroup[];
  /** In the order first written; then hosts only a host_vars/ file names. */
  hosts: ModelHost[];
  /** The variables files, with the read-only ones (vault-encrypted) said. */
  varFiles: { path: string; of: 'host' | 'group'; name: string; readOnly?: string }[];
  varDirs: InventoryData['varDirs'];
  /** Sources whose hosts come from elsewhere (an inventory plugin, a script): not listed here. */
  dynamic: string[];
  /** What Ansible will refuse in the static files. */
  problems: InventoryProblem[];
}

export interface InventoryModelOptions {
  /** Put each value's data in `value` (masked ones never). Default true. */
  values?: boolean;
  /** Longest `text` of a value before it is cut. Default 200. */
  cut?: number;
  /**
   * Whose variables to read: every host (default), none (`false`: a large inventory's overview),
   * or these hosts. Groups' variables are always read.
   */
  hostVars?: boolean | readonly string[];
}

const DYNAMIC: ReadonlySet<string> = new Set(['plugin', 'script']);

function sourceOf(s: SourceInfo, read: boolean): ModelSource {
  const out = (reason?: string): ModelSource => ({
    path: s.path,
    kind: s.kind,
    changeable: !reason,
    ...(reason ? { reason } : {}),
  });
  switch (s.kind) {
    case 'missing':
      return out(`${s.path} is not there.`);
    case 'outside':
      return out(`${s.path} is outside the repository: not read.`);
    case 'plugin':
    case 'script':
      return out(
        `Dynamic source ${s.path} (${s.kind === 'plugin' ? 'an inventory plugin' : 'a script'}): its hosts are known when a run starts.`,
      );
    case 'toml':
      return out(`${s.path} is TOML: ${SOURCE_LABEL.toml}.`);
    default:
      if (s.unread === 'vaulted')
        return out(`${s.path} is encrypted with Ansible Vault: its hosts are not shown here.`);
      return read ? out() : out(`${s.path} is too large to read.`);
  }
}

/** The inventory's files as data (`data` as `readInventory` reads it). */
export function inventoryModel(
  data: InventoryData,
  options: InventoryModelOptions = {},
): InventoryModel {
  const cut = options.cut ?? 200;
  const withValues = options.values !== false;
  const index = new OriginIndex(data.entries);
  const tree = groupTree(data.texts);
  const varOf = (v: ShownVar | (ShownVar & { readOnly?: string }), of: 'host' | 'group') => {
    const masked = maskedValue(v);
    const shown = masked ?? showValue(v);
    const out: ModelVar = {
      key: v.key,
      text: shown.length > cut ? `${shown.slice(0, cut - 1)}…` : shown,
      file: v.file,
      line: v.line,
      where: v.inline ? 'inventory' : of === 'host' ? 'host_vars' : 'group_vars',
    };
    if (masked) out.masked = masked;
    else if (withValues) out.value = v.value;
    if (v.vaulted) out.readOnly = `${v.key} is vault-encrypted: it is changed with ansible-vault.`;
    if ('readOnly' in v && v.readOnly) out.readOnly = v.readOnly;
    return out;
  };

  // Groups and host lines as the files write them, in order.
  const groupOrder: string[] = [];
  const hostLines = new Map<string, string[]>();
  for (const file of data.texts) {
    const w = written(file);
    for (const g of w.groups) if (!groupOrder.includes(g)) groupOrder.push(g);
    for (const [g, list] of w.hosts)
      hostLines.set(g, [...new Set([...(hostLines.get(g) ?? []), ...list])]);
  }
  for (const e of data.entries)
    if (e.type === 'group' && !groupOrder.includes(e.name)) groupOrder.push(e.name);
  const writtenGroups = new Set(groupOrder);

  // Hosts in order, with the groups they are written under.
  const hostGroups = new Map<string, string[]>();
  for (const g of groupOrder)
    for (const line of hostLines.get(g) ?? [])
      for (const h of expandRange(line) ?? [line]) {
        const list = hostGroups.get(h) ?? [];
        if (!list.includes(g)) list.push(g);
        hostGroups.set(h, list);
      }
  for (const f of data.varFiles)
    if (f.of === 'host' && !hostGroups.has(f.name)) hostGroups.set(f.name, []);

  const children = new Map<string, string[]>();
  for (const [name, g] of tree)
    for (const p of g.parents) children.set(p, [...(children.get(p) ?? []), name]);
  const ungrouped = [...hostGroups]
    .filter(([h, groups]) => groups.every((g) => g === 'all') && index.host(h))
    .map(([h]) => h);

  const names = [...groupOrder];
  for (const own of ['all', 'ungrouped']) if (!names.includes(own)) names.push(own);
  for (const f of data.varFiles)
    if (f.of === 'group' && !names.includes(f.name)) names.push(f.name);

  const under = (name: string, seen = new Set<string>()): Set<string> => {
    const out = new Set<string>();
    if (seen.has(name)) return out;
    seen.add(name);
    const direct =
      name === 'ungrouped' && !writtenGroups.has('ungrouped')
        ? ungrouped
        : name === 'all'
          ? [...hostGroups.keys()].filter((h) => index.host(h))
          : [...(tree.get(name)?.hosts ?? [])];
    for (const h of direct) out.add(h);
    for (const c of children.get(name) ?? []) for (const h of under(c, seen)) out.add(h);
    return out;
  };

  const groups: ModelGroup[] = names.map((name) => {
    const at = index.group(name);
    const lines = hostLines.get(name) ?? [];
    const own =
      name === 'ungrouped' && !writtenGroups.has(name)
        ? ungrouped
        : [...new Set(lines.flatMap((l) => expandRange(l) ?? [l]))];
    const parents =
      name === 'all'
        ? []
        : name === 'ungrouped' && !writtenGroups.has(name)
          ? ['all']
          : [...(tree.get(name)?.parents ?? new Set(['all']))];
    return {
      name,
      written: writtenGroups.has(name),
      ...(at ? { at: { file: at.file, line: at.line } } : {}),
      parents,
      children: [
        ...(children.get(name) ?? []),
        ...(name === 'all' && !writtenGroups.has('ungrouped') ? ['ungrouped'] : []),
      ].filter((c, i, all) => c !== name && all.indexOf(c) === i),
      hosts: own,
      hostLines: lines,
      hostCount: under(name).size,
      vars: targetVars(data, { group: name }).map((v) => varOf(v, 'group')),
    };
  });

  const wantVars = (h: string) =>
    options.hostVars === undefined || options.hostVars === true
      ? true
      : options.hostVars === false
        ? false
        : options.hostVars.includes(h);
  const hosts: ModelHost[] = [...hostGroups].map(([name, groupsOf]) => {
    const origin = index.host(name);
    const host: ModelHost = {
      name,
      written: !!origin,
      groups: groupsOf,
      ...(origin ? { at: { file: origin.file, line: origin.line } } : {}),
    };
    if (origin?.range) {
      host.range = origin.range;
      host.readOnly = `From a range: ${origin.range} in ${origin.file}. Its line is not edited; its variables go to host_vars/.`;
    }
    const files = data.varFiles.filter((f) => f.of === 'host' && f.name === name);
    // One beside the inventory and one at the root: of two in one place Ansible uses one.
    const inFolder = files.some((f) => varEntry(f) !== f.path);
    if (inFolder && files.some((f) => varEntry(f) === f.path))
      host.varsReadOnly = `${name} has a host_vars/ file and a folder both: change them as text.`;
    if (wantVars(name)) {
      // What a range line gives the host: shown, but not changed for one host of the range.
      const shown = shownVars(data, { host: name }).map((v) =>
        v.fromRange
          ? {
              ...v,
              readOnly: `Written on the range line of ${origin?.range ?? 'its range'}: change it as text, or set it in host_vars/ for this host.`,
            }
          : v.inName
            ? {
                ...v,
                readOnly: `The port in the name it is written with (${v.inName}): change it as text.`,
              }
            : v,
      );
      host.vars = shown.map((v) => {
        const out = varOf(v, 'host');
        if (host.varsReadOnly && !out.readOnly) out.readOnly = host.varsReadOnly;
        return out;
      });
    }
    return host;
  });

  const read = new Set(data.texts.map((t) => t.path));
  return {
    named: data.named,
    sources: data.sources.map((s) => sourceOf(s, read.has(s.path))),
    groups,
    hosts,
    varFiles: data.varFiles.map((f) => ({
      path: f.path,
      of: f.of,
      name: f.name,
      ...(isVaultFile(f.text) ? { readOnly: `Vaulted file: ${f.path}` } : {}),
    })),
    varDirs: data.varDirs,
    dynamic: data.sources.filter((s) => DYNAMIC.has(s.kind as SourceKind)).map((s) => s.path),
    problems: data.problems,
  };
}
