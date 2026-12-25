// AFD-398 (ADR-0041), AFD-486: role, playbook and include steps run tasks the flow does not show. A
// task there with `check_mode: false` runs for real in a check run, so before one starts the
// repository's files are read the way Ansible would: plays, blocks, handlers, the roles they use
// (and the roles of those), and every included file. What acts is `found`; what cannot be read (a
// collection that is not in the repository, a file name made at run time) is `unchecked`: not
// known, never "safe".
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  actingLookups,
  checkModeInText,
  checkModeSteps,
  type ExternalStep,
  externalSteps,
  includedFile,
  includedRole,
} from '../../core/ai/runTools';
import type { FlowModel } from '../../core/flow/model';
import { type AnsibleConfig, isVaultFile, parseAnsible, parseConfig } from '../../core/import/read';
import { runsForReal } from '../../core/run/impact';

/** Files read for one step; past it the rest is not known. */
const MAX_FILES = 400;
const MAX_BYTES = 2 * 1024 * 1024;
/** What one step's line says before "and N more". */
const MAX_SAID = 3;

type Map_ = Record<string, unknown>;
const isMap = (v: unknown): v is Map_ => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const templated = (s: string) => /\{\{|\{%/.test(s);
const posix = (p: string) => p.replaceAll('\\', '/');

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

/** The YAML files of a folder and the ones below it, no more than one step reads. */
async function yamlFiles(dir: string, depth = 0): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name);
    if (e.isDirectory() && depth < 6) out.push(...(await yamlFiles(p, depth + 1)));
    else if (e.isFile() && /\.ya?ml$/i.test(e.name)) out.push(p);
  }
  return out.slice(0, MAX_FILES);
}

async function isDir(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() ?? false;
}

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isFile() ?? false;
}

/** `ansible.builtin.include_role`, `ansible.legacy.include_role`, `include_role`: the short name. */
const builtin = (key: string) => key.replace(/^ansible\.(builtin|legacy)\./, '');

/** Files beside plugins that Ansible does not take for one: docs, compiled code, backups. */
const NO_PLUGIN = /^[._]_|^\.|~$|\.(py[co]|swp|bak|rpm|md|txt|rst|ya?ml|ini)$/i;

/**
 * AFD-506: whether a repository with these files (paths from its root) may keep modules or action
 * plugins of its own, so that a step that is only a module has to be scanned too. For a host that
 * has the list of files and wants to know before it takes them out. A folder may be a link, which
 * a list names without what is in it, and `ansible.cfg` can name any folder.
 */
export function mayKeepPlugins(files: Iterable<string>): boolean {
  for (const f of files)
    if (
      /(^|\/)((library|action_plugins|ansible_collections|collections)(\/|$)|ansible\.cfg$)/.test(f)
    )
      return true;
  return false;
}

/** What a plugin's code says, without the comments and texts of a Python file, which do nothing. */
function code(file: string, text: string): string {
  if (!/\.py$/i.test(file) && !/^#!.*python/.test(text)) return text;
  return text.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, "''").replace(/^\s*#.*$/gm, '');
}

/** Where a list of tasks stands: what its relative paths and roles are looked up from. */
interface Place {
  /** Folders a relative file is looked up in. */
  from: string[];
  playbookDirs: string[];
  /** The role the tasks belong to. */
  role?: string;
  /** `collections:` of the play, the role or the task: where a short name is looked up first. */
  collections?: string[];
}

type PluginKind = 'modules' | 'action';

/** The names in a `collections:` list. */
const names = (v: unknown) => list(v).filter((c): c is string => typeof c === 'string');

/** Where a collection's `meta/runtime.yml` sends a plugin of this name. */
function redirectOf(runtime: unknown, kind: PluginKind, name: string): string | undefined {
  const routing = isMap(runtime) ? runtime.plugin_routing : undefined;
  const all = isMap(routing) ? routing[kind] : undefined;
  const one = isMap(all) ? all[name] : undefined;
  return isMap(one) && typeof one.redirect === 'string' ? one.redirect : undefined;
}

/** Reads what one step runs. */
class Scan {
  readonly found: string[] = [];
  readonly unknown: string[] = [];
  /** The step's own role, playbook or file is not there. */
  missing = false;
  private readonly seen = new Set<string>();
  private files = 0;
  /** The files of the repository's own modules and action plugins, by the short name of each. */
  private readonly own = {
    modules: new Map<string, Set<string>>(),
    action: new Map<string, Set<string>>(),
  };

  constructor(
    private readonly root: string,
    private readonly config: AnsibleConfig,
    private readonly flowDir: string,
  ) {}

  private rel(path: string): string {
    return posix(relative(this.root, path));
  }

  private hit(value: unknown, file?: string): void {
    // Said as `check_mode: false`, then the file when it is not in the step itself.
    this.found.push(`check_mode: ${String(value)}${file ? ` in ${this.rel(file)}` : ''}`);
  }

  private checkMode(map: Map_, file?: string): void {
    if ('check_mode' in map && runsForReal(map.check_mode)) this.hit(map.check_mode, file);
  }

  /** The plugins of a folder by name, with those of the folders in it, as Ansible looks. */
  private async pluginsIn(dir: string, kind: PluginKind, depth = 0): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, e.name);
      if (await isDir(path)) {
        if (depth < 2) await this.pluginsIn(path, kind, depth + 1);
      } else if (!NO_PLUGIN.test(e.name)) {
        const name = basename(e.name, extname(e.name));
        const files = this.own[kind].get(name) ?? new Set<string>();
        this.own[kind].set(name, files.add(path));
      }
    }
  }

  /** The modules and action plugins kept beside a playbook or in a role. */
  private async modulesOf(dir: string): Promise<void> {
    await this.pluginsIn(join(dir, 'library'), 'modules');
    await this.pluginsIn(join(dir, 'action_plugins'), 'action');
  }

  /** The repository's folder of a collection: the first there is, as Ansible takes it. */
  private async collection(ns: string, name: string, place: Place): Promise<string | undefined> {
    for (const base of [
      ...this.config.collectionsPath,
      join(this.root, 'collections'),
      ...place.playbookDirs.map((d) => join(d, 'collections')),
    ]) {
      const top =
        basename(base) === 'ansible_collections' ? base : join(base, 'ansible_collections');
      const dir = join(top, ns, name);
      if (inside(this.root, dir) && (await isDir(dir))) return dir;
    }
    return undefined;
  }

  /**
   * AFD-506: the files a collection has for a plugin, by its full name, through the renames of its
   * `meta/runtime.yml`. Undefined: neither it nor a rename is in a collection of the repository.
   */
  private async inCollection(
    fullName: string,
    kind: PluginKind,
    place: Place,
    hops = 0,
  ): Promise<string[] | undefined> {
    const [ns = '', name = '', ...rest] = fullName.split('.');
    const dir = rest.length ? await this.collection(ns, name, place) : undefined;
    if (!dir) return undefined;
    const runtime = await readFile(join(dir, 'meta', 'runtime.yml'), 'utf8').catch(() => '');
    const to = redirectOf(runtime ? parseAnsible(runtime).value : undefined, kind, rest.join('.'));
    if (to && hops < 5) return this.inCollection(to, kind, place, hops + 1);
    const last = rest.pop() as string;
    const folder = join(dir, 'plugins', kind, ...rest);
    const found: string[] = [];
    for (const e of await readdir(folder).catch(() => []))
      if (!NO_PLUGIN.test(e) && basename(e, extname(e)) === last && !(await isDir(join(folder, e))))
        found.push(join(folder, e));
    return found;
  }

  /** What is not known of a module or action plugin the repository keeps itself. */
  private async customModule(key: string, place: Place): Promise<void> {
    const name = key.replace(/^ansible\.legacy\./, '');
    if (name.startsWith('ansible.builtin.')) return;
    if (name.includes('.')) {
      const modules = await this.inCollection(name, 'modules', place);
      const action = await this.inCollection(name, 'action', place);
      if (modules?.length || action?.length) await this.judge(key, modules ?? [], action ?? []);
      else if (modules && action)
        this.unknown.push(`module ${key} is not in the collection this repository keeps`);
      return;
    }
    for (const c of place.collections ?? []) {
      const modules = (await this.inCollection(`${c}.${name}`, 'modules', place)) ?? [];
      const action = (await this.inCollection(`${c}.${name}`, 'action', place)) ?? [];
      if (modules.length || action.length) return this.judge(key, modules, action);
    }
    await this.judge(
      key,
      [...(this.own.modules.get(name) ?? [])],
      [...(this.own.action.get(name) ?? [])],
    );
  }

  private async judge(key: string, modules: string[], action: string[]): Promise<void> {
    const read = async (f: string) => code(f, await readFile(f, 'utf8').catch(() => ''));
    // An action plugin runs on the controller, in a check too, and does there what it likes. One
    // that looks at check mode, or says it does not support it, names it.
    for (const f of action)
      if (!/check_mode/.test((await read(f)).replace(/_supports_check_mode\s*=\s*True/g, '')))
        this.unknown.push(`action plugin ${key} (${this.rel(f)}) does not look at check mode`);
    // Ansible's own module class skips a module that does not support check mode; any other
    // program (a shell script, a binary) runs as in a real run.
    for (const f of modules) {
      const text = await read(f);
      if (/Ansible\w*Module|check_mode/.test(text)) continue;
      // Beside an action plugin, a module of texts alone is there for its documentation.
      if (
        action.length &&
        /\.py$/i.test(f) &&
        text &&
        !/^\s*(import|from(?! __future__))\s/m.test(text)
      )
        continue;
      this.unknown.push(`module ${key} (${this.rel(f)}) is not told about check mode`);
    }
  }

  private lookups(value: unknown): void {
    for (const name of actingLookups(value))
      this.unknown.push(`lookup ${name} runs on the controller in a check too`);
  }

  /** The parsed file, once per place; undefined when it was read already or cannot be. */
  private async load(file: string, place: Place): Promise<unknown> {
    const key = `${file}\n${place.role ?? ''}`;
    if (this.seen.has(key)) return undefined;
    this.seen.add(key);
    if (++this.files > MAX_FILES) {
      if (this.files === MAX_FILES + 1) this.unknown.push(`more than ${MAX_FILES} files`);
      return undefined;
    }
    const s = await stat(file).catch(() => undefined);
    const text =
      s && s.size <= MAX_BYTES ? await readFile(file, 'utf8').catch(() => undefined) : undefined;
    if (text === undefined) {
      this.unknown.push(`${this.rel(file)} ${s ? 'is too large to read' : 'cannot be read'}`);
      return undefined;
    }
    if (isVaultFile(text)) {
      this.unknown.push(`${this.rel(file)} is encrypted`);
      return undefined;
    }
    const parsed = parseAnsible(text);
    if (parsed.error) {
      for (const v of checkModeInText(text)) this.hit(v, file);
      this.unknown.push(`${this.rel(file)} is not readable YAML`);
      return undefined;
    }
    return parsed.value;
  }

  /** The path with the folders Ansible knows by name written out, or undefined for a template. */
  private paths(written: string, place: Place): string[] | undefined {
    const name =
      /^\s*\{\{\s*(afd_repo_root|playbook_dir|role_path)\s*(?:\|\s*(?:default|d)\([^}]*\)\s*)?\}\}\s*/;
    const lead = name.exec(written);
    const rest = lead ? written.slice(lead[0].length).replace(/^[\\/]+/, '') : written.trim();
    if (templated(rest)) return undefined;
    if (!lead) return isAbsolute(rest) ? [rest] : place.from.map((d) => join(d, rest));
    const dirs =
      lead[1] === 'afd_repo_root'
        ? [this.root]
        : lead[1] === 'role_path'
          ? [place.role]
          : place.playbookDirs;
    return dirs.filter((d): d is string => !!d).map((d) => join(d, rest));
  }

  /** An include of a task file: every file the name may mean (Ansible takes the first it finds). */
  async include(written: string | undefined, place: Place, top = false): Promise<void> {
    const paths = written ? this.paths(written, place) : undefined;
    if (!paths) {
      this.unknown.push(`tasks ${written ?? ''} are chosen at run time`.replace('  ', ' '));
      // The choice is mostly among the role's own files: any of them that acts is named.
      if (place.role)
        for (const f of await yamlFiles(join(place.role, 'tasks'))) await this.taskFile(f, place);
      return;
    }
    let any = false;
    for (const path of new Set(paths.map((p) => resolve(p)))) {
      if (!inside(this.root, path) || !(await isFile(path))) continue;
      any = true;
      await this.taskFile(path, { ...place, from: [dirname(path), ...place.from] }, top);
    }
    if (any) return;
    if (top) this.missing = true;
    else this.unknown.push(`tasks ${written} are not in this repository`);
  }

  private async taskFile(file: string, place: Place, top = false): Promise<void> {
    await this.tasks(await this.load(file, place), place, top ? undefined : file);
  }

  async tasks(value: unknown, place: Place, file?: string): Promise<void> {
    for (const task of list(value)) {
      if (!isMap(task)) continue;
      this.checkMode(task, file);
      const { block, rescue, always, ...own } = task;
      this.lookups(own);
      const here = task.collections ? { ...place, collections: names(task.collections) } : place;
      for (const part of [block, rescue, always]) await this.tasks(part, here, file);
      await this.action(own, here, file);
    }
  }

  private async action(task: Map_, place: Place, file?: string): Promise<void> {
    const args = isMap(task.args) ? task.args : {};
    const entries = Object.entries(task);
    // `action:` and `local_action:` name the module inside.
    for (const key of ['action', 'local_action']) {
      const v = task[key];
      const chosen = isMap(v) ? v.module : v;
      if (typeof chosen === 'string' && /^\s*\{[{%]/.test(chosen))
        this.unknown.push(`module ${chosen.trim()} is chosen at run time`);
      else if (typeof v === 'string') {
        const [name = '', ...rest] = v.trim().split(/\s+/);
        entries.push([name, rest.join(' ')]);
      } else if (isMap(v) && typeof v.module === 'string') entries.push([v.module, v]);
    }
    for (const [key, value] of entries) {
      const short = builtin(key);
      if (short === 'include_tasks' || short === 'import_tasks' || short === 'include') {
        const inc = includedFile(value, args);
        if (inc.apply) this.checkMode(inc.apply, file);
        for (const f of looped(inc.file, task)) await this.include(f, place);
      } else if (short === 'include_role' || short === 'import_role') {
        const inc = includedRole(value, args);
        if (inc.apply) this.checkMode(inc.apply, file);
        for (const name of looped(inc.name, task)) await this.role(name, place, inc);
      } else await this.customModule(key, place);
    }
  }

  /** A role by name: its tasks, handlers, dependencies, and the lookups of its variables. */
  async role(
    name: string | undefined,
    place: Place,
    use: { tasksFrom?: string; handlersFrom?: string } = {},
    top = false,
  ): Promise<void> {
    if (!name || templated(name)) {
      this.unknown.push(`role ${name ?? ''} is chosen at run time`.replace('  ', ' '));
      return;
    }
    const dirs = [
      ...place.playbookDirs.flatMap((d) => [join(d, 'roles', name), join(d, name)]),
      ...this.config.rolesPath.map((d) => join(d, name)),
      join(this.root, 'roles', name),
      join(this.flowDir, 'roles', name),
      ...(place.role ? [join(dirname(place.role), name)] : []),
    ];
    const [ns, coll, ...rest] = name.split('.');
    const kept = ns && coll && rest.length ? await this.collection(ns, coll, place) : undefined;
    if (kept) dirs.push(join(kept, 'roles', ...rest));
    for (const c of name.includes('.') ? [] : (place.collections ?? [])) {
      const [from = '', its = ''] = c.split('.');
      const dir = await this.collection(from, its, place);
      if (dir) dirs.push(join(dir, 'roles', name));
    }
    let any = false;
    for (const dir of new Set(dirs.map((d) => resolve(d)))) {
      if (!inside(this.root, dir) || !(await isRole(dir))) continue;
      any = true;
      await this.roleDir(dir, place, use, top);
    }
    if (any) return;
    if (top) this.missing = true;
    else this.unknown.push(`role ${name} is not in this repository`);
  }

  private async roleDir(
    dir: string,
    outer: Place,
    use: { tasksFrom?: string; handlersFrom?: string },
    top: boolean,
  ): Promise<void> {
    await this.modulesOf(dir);
    const place: Place = {
      from: [join(dir, 'tasks'), dir],
      playbookDirs: outer.playbookDirs,
      role: dir,
    };
    const metas: [file: string, meta: Map_][] = [];
    for (const f of ['main.yml', 'main.yaml', 'main.json']) {
      const file = join(dir, 'meta', f);
      const meta = (await isFile(file)) ? await this.load(file, place) : undefined;
      if (isMap(meta)) metas.push([file, meta]);
    }
    // A role looks in its own collection first, then in those its meta names, not in the play's.
    const home = /\/ansible_collections\/([^/]+)\/([^/]+)\/roles\//.exec(posix(dir));
    place.collections = [
      ...(home ? [`${home[1]}.${home[2]}`] : []),
      ...metas.flatMap(([, meta]) => names(meta.collections)),
    ];
    for (const [part, from] of [
      ['tasks', use.tasksFrom],
      ['handlers', use.handlersFrom],
    ] as const) {
      if (from && templated(from)) {
        this.unknown.push(`${part} ${from} are chosen at run time`);
        continue;
      }
      const base = join(dir, part, from ?? 'main');
      const files = [base, `${base}.yml`, `${base}.yaml`, `${base}.json`];
      let any = false;
      for (const f of files)
        if (await isFile(f)) {
          any = true;
          const here = { ...place, from: [dirname(f), join(dir, part), ...place.from] };
          await this.taskFile(f, here, top);
        }
      if (!any && from) this.unknown.push(`${part} ${from} are not in this repository`);
    }
    for (const part of ['defaults', 'vars'])
      for (const e of await readdir(join(dir, part), { withFileTypes: true }).catch(() => []))
        if (
          e.isFile() &&
          /\.(ya?ml|json)$/i.test(e.name) &&
          !(await vaulted(join(dir, part, e.name)))
        )
          this.lookups(await this.load(join(dir, part, e.name), place));
    for (const [file, meta] of metas) await this.roles(meta.dependencies, place, file);
  }

  /** `roles:` of a play, `dependencies:` of a role. */
  private async roles(value: unknown, place: Place, file?: string): Promise<void> {
    for (const entry of list(value)) {
      if (typeof entry === 'string') await this.role(entry, place);
      else if (isMap(entry)) {
        this.checkMode(entry, file);
        this.lookups(entry);
        const name = entry.role ?? entry.name ?? entry.src;
        await this.role(typeof name === 'string' ? name : undefined, place, {
          ...(typeof entry.tasks_from === 'string' ? { tasksFrom: entry.tasks_from } : {}),
        });
      }
    }
  }

  async playbook(written: string, dirs: string[], top = false): Promise<void> {
    const candidates = isAbsolute(written) ? [written] : dirs.map((d) => resolve(d, written));
    let file: string | undefined;
    if (!templated(written))
      for (const c of candidates) if (inside(this.root, c) && (await isFile(c))) file = file ?? c;
    if (!file) {
      if (top) this.missing = true;
      else this.unknown.push(`playbook ${written} is not in this repository`);
      return;
    }
    const dir = dirname(file);
    await this.modulesOf(dir);
    const place: Place = { from: [dir, join(dir, 'tasks')], playbookDirs: [dir] };
    const said = top ? undefined : file;
    for (const play of list(await this.load(file, place))) {
      if (!isMap(play)) continue;
      const next = play.import_playbook ?? play['ansible.builtin.import_playbook'];
      if (typeof next === 'string') {
        await this.playbook(next, [dir]);
        continue;
      }
      this.checkMode(play, said);
      const { roles, tasks, pre_tasks, post_tasks, handlers, ...own } = play;
      this.lookups(own);
      const here = { ...place, collections: names(play.collections) };
      await this.roles(roles, here, said);
      for (const part of [pre_tasks, tasks, post_tasks, handlers])
        await this.tasks(part, here, said);
    }
  }

  async step(step: ExternalStep): Promise<void> {
    await this.modulesOf(this.root);
    for (const d of this.config.libraryPath ?? []) await this.pluginsIn(d, 'modules');
    for (const d of this.config.actionPluginsPath ?? []) await this.pluginsIn(d, 'action');
    const generated = join(this.flowDir, 'generated');
    // A relative file is looked up beside the generated play; the others are where one may mean it.
    const place: Place = {
      from: [generated, join(generated, 'tasks'), this.flowDir, this.root],
      playbookDirs: [generated],
    };
    for (const name of step.lookups ?? [])
      this.unknown.push(`lookup ${name} runs on the controller in a check too`);
    if (step.apply) this.checkMode(step.apply);
    if (step.kind === 'role') await this.role(step.ref, place, step, true);
    else if (step.kind === 'tasks') await this.include(step.ref, place, true);
    else if (step.kind === 'playbook')
      await this.playbook(step.ref, [this.root, this.flowDir], true);
    else await this.customModule(step.ref, place);
  }
}

/** A name that is the loop's item, for a loop whose items are written out: each of them. */
function looped(name: string | undefined, task: Map_): (string | undefined)[] {
  if (!name || !/^\s*\{\{\s*item\s*\}\}\s*$/.test(name)) return [name];
  const items = task.loop ?? task.with_items ?? task['with_community.general.flattened'];
  return Array.isArray(items) && items.length && items.every((i) => typeof i === 'string')
    ? (items as string[])
    : [name];
}

/** Whether the folder is a role, not just any folder of that name beside a playbook. */
async function isRole(dir: string): Promise<boolean> {
  if (!(await isDir(dir))) return false;
  for (const part of ['tasks', 'handlers', 'meta', 'defaults', 'vars'])
    if (await isDir(join(dir, part))) return true;
  return false;
}

/** Vaulted variables hold secrets, not tasks: nothing to say about them. */
async function vaulted(file: string): Promise<boolean> {
  return isVaultFile((await readFile(file, 'utf8').catch(() => '')).slice(0, 64));
}

/** The first few, and how many more. */
function said(parts: string[]): string {
  const all = [...new Set(parts)];
  const more = all.length - MAX_SAID;
  return `${all.slice(0, MAX_SAID).join('; ')}${more > 0 ? `; and ${more} more` : ''}`;
}

/**
 * The steps whose tasks run for real in a check run (`found`, as "key (role x: check_mode:
 * false)"), and those it cannot be known of (`unchecked`: "key (role x)" when the role itself is
 * not in the repository, "key (role x: why)" when part of it cannot be read). A step may be in both.
 */
export async function scanExternal(
  root: string,
  flowDir: string,
  steps: ExternalStep[],
): Promise<{ found: string[]; unchecked: string[] }> {
  const found: string[] = [];
  const unchecked: string[] = [];
  if (!steps.length) return { found, unchecked };
  const base = resolve(root);
  const cfg = await readFile(join(base, 'ansible.cfg'), 'utf8').catch(() => '');
  const written = parseConfig(cfg, '.');
  const at = (paths: string[] = []) => paths.map((p) => resolve(base, p));
  const config: AnsibleConfig = {
    ...written,
    rolesPath: at(written.rolesPath),
    collectionsPath: at(written.collectionsPath),
    libraryPath: at(written.libraryPath),
    actionPluginsPath: at(written.actionPluginsPath),
  };
  for (const s of steps) {
    const scan = new Scan(base, config, resolve(flowDir));
    await scan.step(s);
    const what = s.kind === 'task' ? s.ref || 'step' : `${s.kind} ${s.ref}`.trim();
    if (scan.found.length) found.push(`${s.path} (${what}: ${said(scan.found)})`);
    if (scan.missing) unchecked.push(`${s.path} (${what})`);
    else if (scan.unknown.length) unchecked.push(`${s.path} (${what}: ${said(scan.unknown)})`);
  }
  return { found, unchecked };
}

/** What a check run of the flow does for real (`steps`) and what is not known (`unchecked`). */
export async function realInCheckRun(
  model: FlowModel,
  root: string,
  flowDir: string,
): Promise<{ steps: string[]; unchecked: string[] }> {
  const ext = await scanExternal(root, flowDir, externalSteps(model));
  return { steps: [...checkModeSteps(model), ...ext.found], unchecked: ext.unchecked };
}
