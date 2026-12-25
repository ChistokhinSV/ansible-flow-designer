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
import { isVaultFile, parseAnsible, parseConfig } from '../../core/import/read';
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

/** Where a list of tasks stands: what its relative paths and roles are looked up from. */
interface Place {
  /** Folders a relative file is looked up in. */
  from: string[];
  playbookDirs: string[];
  /** The role the tasks belong to. */
  role?: string;
}

/** Reads what one step runs. */
class Scan {
  readonly found: string[] = [];
  readonly unknown: string[] = [];
  /** The step's own role, playbook or file is not there. */
  missing = false;
  private readonly seen = new Set<string>();
  private files = 0;
  private readonly custom = new Map<string, string>();

  constructor(
    private readonly root: string,
    private readonly rolesPath: string[],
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

  /** The folders of custom modules: a module there can do what it likes in a check run. */
  private async modulesOf(dir: string): Promise<void> {
    for (const e of await readdir(join(dir, 'library'), { withFileTypes: true }).catch(() => []))
      if (e.isFile() && !e.name.startsWith('.') && !e.name.startsWith('__'))
        this.custom.set(basename(e.name, extname(e.name)), join(dir, 'library', e.name));
  }

  private async customModule(key: string): Promise<void> {
    const file = this.custom.get(key.replace(/^ansible\.legacy\./, ''));
    if (!file) return;
    // Ansible's own module class skips a module that does not support check mode; any other
    // program (a shell script, a binary) runs as in a real run.
    const text = await readFile(file, 'utf8').catch(() => '');
    if (!/AnsibleModule|check_mode/.test(text))
      this.unknown.push(`module ${key} (${this.rel(file)}) is not told about check mode`);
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
      for (const part of [block, rescue, always]) await this.tasks(part, place, file);
      await this.action(own, place, file);
    }
  }

  private async action(task: Map_, place: Place, file?: string): Promise<void> {
    const args = isMap(task.args) ? task.args : {};
    const entries = Object.entries(task);
    // `action:` and `local_action:` name the module inside.
    for (const key of ['action', 'local_action']) {
      const v = task[key];
      if (typeof v === 'string') {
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
      } else await this.customModule(key);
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
      ...this.rolesPath.map((d) => join(d, name)),
      join(this.root, 'roles', name),
      join(this.flowDir, 'roles', name),
      ...(place.role ? [join(dirname(place.role), name)] : []),
    ];
    const [ns, coll, ...rest] = name.split('.');
    if (ns && coll && rest.length)
      dirs.push(join(this.root, 'collections/ansible_collections', ns, coll, 'roles', ...rest));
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
    for (const f of ['main.yml', 'main.yaml', 'main.json']) {
      const file = join(dir, 'meta', f);
      if (!(await isFile(file))) continue;
      const meta = await this.load(file, place);
      if (isMap(meta)) await this.roles(meta.dependencies, place, file);
    }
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
      await this.roles(roles, place, said);
      for (const part of [pre_tasks, tasks, post_tasks, handlers])
        await this.tasks(part, place, said);
    }
  }

  async step(step: ExternalStep): Promise<void> {
    await this.modulesOf(this.root);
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
    else await this.customModule(step.ref);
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
  const rolesPath = parseConfig(cfg, '.').rolesPath.map((p) => resolve(base, p));
  for (const s of steps) {
    const scan = new Scan(base, rolesPath, resolve(flowDir));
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
