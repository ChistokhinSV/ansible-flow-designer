// AFD-258, AFD-261: the files of an inventory, read through a small file interface so the
// Inventory view (VS Code's files) and the agents' tool in the MCP server (Node's) find the same
// sources, the same variables files and the same places for new ones. Pure apart from that
// interface.
import { fileVars, type InventoryFile, inlineVars, isVaultFile, type VarEntry } from './edit';
import {
  cfgValue,
  defaultInventory,
  expandRange,
  type FolderIgnores,
  folderIgnores,
  type InventoryProblem,
  ignoredInFolder,
  iniUndefinedGroups,
  isStatic,
  type OriginEntry,
  OriginIndex,
  readSource,
  repeatedProblems,
  type SourceKind,
  sourceKind,
} from './origins';

/** Files of one repository, by path from its root (`/` separated). */
export interface InventoryFs {
  /** The text; undefined when it is not there, not readable, or over the size limit. */
  read(path: string): Promise<string | undefined>;
  /** The entries of a folder, sorted; undefined when it is not a folder. */
  list(path: string): Promise<{ name: string; dir: boolean }[] | undefined>;
  kind(path: string): Promise<'file' | 'dir' | undefined>;
}

export interface SourceInfo {
  /** As shown: relative to the root. */
  path: string;
  /** `missing`: named but not there. `outside`: not in the repository, so not read. */
  kind: SourceKind | 'missing' | 'outside';
  /** Why it was not read, though it is there. */
  unread?: 'vaulted';
}

/** A file of variables for one host or one group. */
export interface VarFile {
  of: 'host' | 'group';
  name: string;
  path: string;
  text: string;
}

/**
 * A file or a folder in `host_vars/` or `group_vars/`, for one host or one group. Of several with
 * one name Ansible uses one: `<name>`, `<name>.yml`, `<name>.yaml`, `<name>.json`, the first there.
 */
export interface VarPath {
  of: 'host' | 'group';
  name: string;
  path: string;
  dir: boolean;
  /** The one Ansible uses in its place: this one is not read. */
  unused?: string;
  /** Files Ansible reads that were not read here (too large, a link, one of too many). */
  unread?: string[];
}

export interface InventoryData {
  /** What was asked for: the setting, or what ansible.cfg names. */
  named: string[];
  sources: SourceInfo[];
  entries: OriginEntry[];
  /** AFD-262: what Ansible will refuse in the static files, with the line. */
  problems: InventoryProblem[];
  /** The static sources with their text: what the edits work on. */
  texts: InventoryFile[];
  /** Those Ansible uses, in the order it reads them: of one name, a later one wins. */
  varFiles: VarFile[];
  /** What host_vars/ and group_vars/ hold, also what `varFiles` leaves out. */
  varPaths?: VarPath[];
  /**
   * The `host_vars/` and `group_vars/` folders there are (beside a source first, then at the
   * root), and where one would be made: beside the first source.
   */
  varDirs: { host?: string; group?: string; base: string };
}

const MAX_FILES = 200;
/** One for each host is usual, so more of them. */
const MAX_VAR_FILES = 2000;
const join = (base: string, name: string) => (base ? `${base}/${name}` : name);

/** Ansible's order of names: by their characters, not by a language. */
const byName = <T extends { name: string }>(list: readonly T[] | undefined): T[] =>
  [...(list ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

async function filesUnder(
  fs: InventoryFs,
  dir: string,
  depth: number,
  out: string[],
  ignores: FolderIgnores,
) {
  if (depth > 4 || out.length >= MAX_FILES) return;
  for (const entry of byName(await fs.list(dir))) {
    const path = `${dir}/${entry.name}`;
    if (ignoredInFolder(path, ignores)) continue;
    if (entry.dir) await filesUnder(fs, path, depth + 1, out, ignores);
    else if (out.length < MAX_FILES) out.push(path);
  }
}

/** The endings of a variables file, in the order Ansible looks for them: a bare name is first. */
const VAR_ENDINGS = ['', '.yml', '.yaml', '.json'];
/** Beside variables files, names that end so are no host's, unless the inventory writes that host. */
const NO_HOST =
  /(~|\.(ya?ml|json|md|txt|rst|bak|orig|old|save|swp|retry|cfg|ini|j2|sh|py|sample|example|dist|disabled|off|tmp|rpm\w*))$/i;

/** The ending of a name as Ansible takes it: from its last dot. */
const endingOf = (name: string) => (name.includes('.') ? name.slice(name.lastIndexOf('.')) : '');

/** The files of a host's or group's own folder, those in folders of it too, as Ansible reads them. */
async function varFolder(fs: InventoryFs, dir: string, depth: number, out: string[]) {
  if (depth > 8) return;
  for (const entry of byName(await fs.list(dir))) {
    const ending = endingOf(entry.name);
    if (entry.name.startsWith('.') || entry.name.endsWith('~')) continue;
    if (entry.dir && !ending) await varFolder(fs, `${dir}/${entry.name}`, depth + 1, out);
    else if (!entry.dir && VAR_ENDINGS.includes(ending)) out.push(`${dir}/${entry.name}`);
  }
}

/** The variables files of one `host_vars/` or `group_vars/` folder, found as Ansible finds them. */
async function varFilesIn(
  fs: InventoryFs,
  dir: string,
  of: VarFile['of'],
  known: ReadonlySet<string>,
  out: VarFile[],
  paths: VarPath[],
) {
  /** By name: what is there for it, by the turn Ansible looks for it. */
  const names = new Map<string, (VarPath | undefined)[]>();
  const add = (name: string, turn: number, entry: { name: string; dir: boolean }) => {
    const list = names.get(name) ?? [];
    list[turn] = { of, name, path: `${dir}/${entry.name}`, dir: entry.dir };
    names.set(name, list);
  };
  for (const entry of byName(await fs.list(dir))) {
    if (entry.name.startsWith('.')) continue;
    const ending = endingOf(entry.name);
    const turn = VAR_ENDINGS.indexOf(ending);
    if (turn > 0) add(entry.name.slice(0, -ending.length), turn, entry);
    // `fw-01.example.com`, `192.0.2.10`: a name with dots, and no ending.
    if (known.has(entry.name) || turn === 0 || (turn < 0 && !NO_HOST.test(entry.name)))
      add(entry.name, 0, entry);
  }
  for (const list of names.values()) {
    const [used, ...others] = list.filter((p) => !!p);
    if (!used) continue;
    paths.push(used, ...others.map((p) => ({ ...p, unused: used.path })));
    const files: string[] = [];
    if (used.dir) await varFolder(fs, used.path, 0, files);
    else files.push(used.path);
    for (const path of files) {
      const text = out.length < MAX_VAR_FILES ? await fs.read(path) : undefined;
      if (text === undefined) used.unread = [...(used.unread ?? []), path];
      else out.push({ of, name: used.name, path, text });
    }
  }
}

/**
 * The inventory a repository uses: `setting` (afd.run.inventory) when set, else what its
 * ansible.cfg names. A folder is its files, as Ansible reads a directory inventory.
 */
export async function readInventory(fs: InventoryFs, setting: string): Promise<InventoryData> {
  const cfg = (await fs.read('ansible.cfg')) ?? '';
  const named = setting ? [setting] : defaultInventory(cfg);
  const ignores = folderIgnores(cfg);
  const sources: SourceInfo[] = [];
  const entries: OriginEntry[] = [];
  const problems: InventoryProblem[] = [];
  const texts: InventoryFile[] = [];
  /** Folders that may hold host_vars/ and group_vars/: where each source is, then the root. */
  const bases: string[] = [];
  for (const raw of named) {
    const path = raw.split('\\').join('/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!path || path.startsWith('/') || path.startsWith('~') || path.split('/').includes('..')) {
      sources.push({ path: raw, kind: 'outside' });
      continue;
    }
    const kind = await fs.kind(path);
    if (!kind) {
      sources.push({ path, kind: 'missing' });
      continue;
    }
    const files: string[] = [];
    if (kind === 'dir') {
      await filesUnder(fs, path, 0, files, ignores);
      bases.push(path);
    } else {
      files.push(path);
      bases.push(path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
    }
    for (const file of files) {
      const body = await fs.read(file);
      // Too large to read: listed by its name, not searched and not edited.
      const what = sourceKind(file, body ?? '');
      // Its hosts are known to a run that has the password, and not here.
      const vaulted = body !== undefined && isVaultFile(body);
      sources.push({ path: file, kind: what, ...(vaulted ? { unread: 'vaulted' } : {}) });
      if (body === undefined || vaulted) continue;
      const source = readSource(file, body, what);
      if (what === 'ini' && sources.every((s) => s.kind === 'yaml' || s.kind === 'ini')) {
        const known = new Set(entries.filter((e) => e.type === 'group').map((e) => e.name));
        problems.push(...iniUndefinedGroups(file, body, known));
      }
      for (const e of source.entries) entries.push(e);
      problems.push(...source.problems);
      if (isStatic(what)) texts.push({ path: file, kind: what, text: body });
    }
  }
  const places = [...new Set([...bases, ''])];
  const varFiles: VarFile[] = [];
  const varPaths: VarPath[] = [];
  const known = {
    host: new Set(
      entries.filter((e) => e.type === 'host').flatMap((e) => expandRange(e.name) ?? [e.name]),
    ),
    group: new Set(entries.filter((e) => e.type === 'group').map((e) => e.name)),
  };
  const varDirs: InventoryData['varDirs'] = { base: places[0] ?? '' };
  for (const base of places)
    for (const of of ['host', 'group'] as const) {
      const dir = join(base, `${of}_vars`);
      if (!varDirs[of] && (await fs.kind(dir)) === 'dir') varDirs[of] = dir;
    }
  // A run loads the root's as a playbook's: after those beside any source, so they win.
  for (const base of [...places.filter((p) => p !== ''), ''])
    for (const of of ['host', 'group'] as const) {
      const dir = join(base, `${of}_vars`);
      await varFilesIn(fs, dir, of, known[of], varFiles, varPaths);
    }
  for (const p of varPaths)
    if (p.unused)
      problems.push({
        goesOn: true,
        file: p.path,
        line: 0,
        message: `Ansible does not read ${p.dir ? 'this folder' : 'this file'}: it uses ${p.unused} for ${p.name}`,
      });
  const unread = varPaths.flatMap((p) => p.unread ?? []);
  for (const f of varFiles)
    if (!isVaultFile(f.text)) problems.push(...repeatedProblems(f.path, f.text));
  // AFS-569: ansible.cfg may ask for an error in place of the warning.
  if (cfgValue(cfg, 'defaults', 'duplicate_dict_key') === 'error')
    problems.forEach((p, i) => {
      if (!p.repeated) return;
      const { goesOn: _, ...rest } = p;
      problems[i] = {
        ...rest,
        message: `${p.repeated} is written more than once here, and ansible.cfg has Ansible refuse that (duplicate_dict_key = error)`,
      };
    });
  if (unread.length)
    problems.push({
      goesOn: true,
      file: unread[0] as string,
      line: 0,
      message: `${unread.length === 1 ? 'This file was' : `This file and ${unread.length - 1} more variables files were`} not read here (too large, a link, or one of too many files): the variables are not shown, a run uses them`,
    });
  return { named, sources, entries, problems, texts, varFiles, varPaths, varDirs };
}

export interface ShownVar extends VarEntry {
  /** Written in the inventory file itself, not in a variables file. */
  inline: boolean;
  /** AFD-402: written on a host range line: shown for the host, not changed for it alone. */
  fromRange?: boolean;
}

/**
 * What a reader is shown of a host or group: its own variables, and for a host (AFD-402) what a
 * range line it is one of gives it (`sw-[01:04] site=lab-a`), after its own.
 */
export function shownVars(
  files: Pick<InventoryData, 'texts' | 'varFiles'>,
  target: { host?: string; group?: string },
): ShownVar[] {
  const own = targetVars(files, target);
  if (!target.host) return own;
  // A range line read after the host's own line wins over it, and is what is shown then.
  const ranges = inlineVars(files.texts, { host: target.host, ranges: true }).filter(
    (v) => v.range,
  );
  const shown = own.filter((o) => !o.inline || !ranges.some((r) => r.key === o.key));
  return [
    ...shown,
    ...ranges
      .filter((r) => !shown.some((o) => o.key === r.key))
      .map((v) => ({ ...v, inline: true, fromRange: true })),
  ];
}

type Target = { host?: string; group?: string };

/**
 * A host's or a group's own variables, the inventory file's first, then its variables files', in the
 * order Ansible reads them: of one name, the last is the one a run uses.
 */
export function targetVars(
  files: Pick<InventoryData, 'texts' | 'varFiles'>,
  target: Target,
): ShownVar[] {
  const out: ShownVar[] = inlineVars(files.texts, target).map((v) => ({ ...v, inline: true }));
  const of = target.host ? 'host' : 'group';
  const name = target.host ?? target.group;
  for (const f of files.varFiles)
    if (f.of === of && f.name === name)
      for (const v of fileVars(f.path, f.text)) out.push({ ...v, inline: false });
  return out;
}

/** The variables files of a target that can be written to (not vault-encrypted). */
export function writableVarFiles(
  files: Pick<InventoryData, 'varFiles'>,
  target: Target,
): VarFile[] {
  const of = target.host ? 'host' : 'group';
  const name = target.host ?? target.group;
  return files.varFiles.filter((f) => f.of === of && f.name === name && !isVaultFile(f.text));
}

/** Why no variable of a target is written to a file: one of its files was not read. */
export function unreadProblem(
  files: Pick<InventoryData, 'varPaths'>,
  target: Target,
): string | undefined {
  const of = target.host ? 'host' : 'group';
  const name = target.host ?? target.group;
  const unread = (files.varPaths ?? []).find(
    (p) => p.of === of && p.name === name && !p.unused && p.unread,
  )?.unread;
  return unread
    ? `${unread[0]} was not read (too large, a link, or one of too many files): change it in the file`
    : undefined;
}

/**
 * The variables file a new variable of a target goes to: the one it has, else one Ansible reads
 * beside what is there (in its folder, though that holds only encrypted files), else a new one.
 */
export function varFileFor(
  data: Pick<InventoryData, 'varFiles' | 'varPaths' | 'varDirs'>,
  target: Target,
): { file: string; text?: string } {
  const of = target.host ? 'host' : 'group';
  const name = (target.host ?? target.group) as string;
  const existing = writableVarFiles(data, target)[0];
  if (existing) return { file: existing.path, text: existing.text };
  const there = (data.varPaths ?? []).find((p) => p.of === of && p.name === name && !p.unused);
  const file = !there ? undefined : there.dir ? `${there.path}/vars.yml` : there.path;
  const held = data.varFiles.find((f) => f.path === file)?.text;
  if (file) return { file, ...(held === undefined ? {} : { text: held }) };
  const base = data.varDirs.base ? `${data.varDirs.base}/` : '';
  return { file: `${data.varDirs[of] ?? `${base}${of}_vars`}/${name}.yml` };
}

export type VarPlace =
  | { inline: true }
  /** `text` undefined: the file is new. */
  | { file: string; text?: string };

/**
 * Where a new variable of a host or a group goes (the product owner's rule): the variables folder
 * when the repository has one, the inventory file otherwise. `ask` when the target already has
 * variables in the inventory file and a variables folder is there too: both are in use.
 */
export function varPlace(
  data: Pick<InventoryData, 'texts' | 'varFiles' | 'varPaths' | 'varDirs' | 'entries'>,
  target: Target,
): VarPlace | { ask: [VarPlace & { file: string }, { inline: true }] } {
  const of = target.host ? 'host' : 'group';
  const name = (target.host ?? target.group) as string;
  const index = new OriginIndex(data.entries);
  const existing = data.varFiles.some((f) => f.of === of && f.name === name);
  const dir = data.varDirs[of];
  const origin = target.host ? index.host(name) : index.group(name);
  const written = !!origin && !origin.range;
  const inFile = varFileFor(data, target);
  // Not written as a plain name in a file (a dynamic source, a range): only a variables file can
  // hold its variables.
  if (!written) return inFile;
  if (!dir && !existing) return { inline: true };
  return targetVars(data, target).some((v) => v.inline)
    ? { ask: [inFile, { inline: true }] }
    : inFile;
}

/** The entry of host_vars/ or group_vars/ a variables file is in: itself, or its host's folder. */
export function varEntry(f: Pick<VarFile, 'of' | 'path'>): string {
  const parts = f.path.split('/');
  return parts.slice(0, parts.lastIndexOf(`${f.of}_vars`) + 2).join('/');
}

/** The variables files to rename with a host or a group: `<name>.yml`, or the folder `<name>/`. */
export function varRenames(
  data: Pick<InventoryData, 'varFiles' | 'varPaths'>,
  of: 'host' | 'group',
  from: string,
  to: string,
): [string, string][] {
  const out = new Map<string, string>();
  for (const f of [...data.varFiles, ...(data.varPaths ?? [])]) {
    if (f.of !== of || f.name !== from) continue;
    // In the folder <name>/: the folder is renamed once, not each file.
    const entry = varEntry(f);
    const dir = entry.slice(0, entry.lastIndexOf('/'));
    out.set(entry, `${dir}/${to}${entry.slice(dir.length + 1 + from.length)}`);
  }
  return [...out];
}
