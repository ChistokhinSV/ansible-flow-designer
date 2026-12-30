// AFD-560: what the files a step runs (a template, a role, a playbook, a task file) read by name:
// groups, gathered facts and variables. A run that waited at an approval goes on without them
// (flow/lostInFiles). Read with the variable index, through the same file interface, so the
// extension, the MCP tools and the server ask for the same files. Only names and the file they are
// in are kept, no values.
import { factIn, groupsIn, jinjaOf, patternNames } from '../flow/carried';
import { exprRefs, parseRefs, tags } from '../flow/jinja';
import { localFileOf } from '../flow/localFiles';
import type { FlowNode } from '../flow/types';
import { parseAnsibleValue } from '../yaml/ansible';

/** Names with the file each is read in. */
export type NamesIn = Record<string, string>;

export interface FileReads {
  groups?: NamesIn;
  /** One is enough: the facts are lost together. */
  facts?: NamesIn;
  names?: NamesIn;
  /** What the files may set themselves: variables, gathered facts, groups. */
  sets?: string[];
  gathers?: true;
  makes?: true;
  /** Variables of any name: include_vars, vars_files, a name made at run time. */
  any?: true;
  /** Not everything could be read (a computed name, a collection's role): nothing is certain. */
  open?: true;
}

type Map_ = Record<string, unknown>;
const isMap = (v: unknown): v is Map_ => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const computed = (s: string) => /\{[{%]/.test(s);
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
/** Keys whose text is an expression without braces. */
const BARE = /^(until|when|that|failed_when|changed_when|var)$/;
const ROOTED = /^\s*\{\{\s*afd_repo_root\s*\}\}\//;
/** What Jinja does not run: comments, and what is between `raw` tags. */
const UNREAD = /\{#[\s\S]*?#\}|\{%[-+]?\s*raw\s*[-+]?%\}[\s\S]*?\{%[-+]?\s*endraw\s*[-+]?%\}/g;
/** Modules that render the file their `src` names: network ones do too (ansible.netcommon). */
const RENDERS = /(^|\.)((win_)?template|\w+_config)$/;
const LOOKUP =
  /\b(?:lookup|query|q)\(\s*['"](?:ansible\.builtin\.)?template['"]\s*,\s*((?:'[^']*'|"[^"]*"|[^,)'"])*)/g;

/** The files `lookup('template', …)` names in a text, where the name is written out. */
function lookupsIn(text: string): string[] {
  return [...text.matchAll(LOOKUP)].flatMap((m) => {
    const one = /^\s*(?:(?:afd_repo_root|role_path)\s*[~+]\s*)?(?:'([^']+)'|"([^"]+)")\s*$/.exec(
      m[1] ?? '',
    );
    const path = one?.[1] ?? one?.[2];
    return path && !computed(path) ? [path.replace(/^\//, '')] : [];
  });
}

/** The templates a template takes in, with its variables, where the name is written out. */
function includedIn(text: string): string[] {
  return tags(text).flatMap(({ statement, body }) => {
    const [, kind, rest] =
      (statement && /^[-+]?\s*(include|extends|import|from)\b([\s\S]*)/.exec(body)) || [];
    if (!kind || !rest || /\bwithout\s+context\b/.test(rest)) return [];
    // An import sees the variables only when it is told to.
    if (/import|from/.test(kind) && !/\bwith\s+context\b/.test(rest)) return [];
    const names = /^\s*(\[[^\]]*\]|'[^']*'|"[^"]*")/.exec(rest)?.[1] ?? '';
    return [...names.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => (m[1] ?? m[2]) as string);
  });
}

/** The template files a step reads itself, from the repository root. */
export function stepTemplates(node: Pick<FlowNode, 'impl' | 'undo'>): string[] {
  const out: string[] = [];
  for (const b of [node.impl, node.undo]) {
    if (b?.kind !== 'module' || !RENDERS.test(b.ref ?? '')) continue;
    const src = b.params?.src;
    const params = typeof src === 'string' ? { ...b.params, src: src.replace(ROOTED, '') } : {};
    // A network device's own file is a URL (`flash:…`): not one of the repository.
    if (/^\w+:/.test(String(src ?? ''))) continue;
    const file = localFileOf('template', params);
    if (file && !file.folder) out.push(file.path);
  }
  for (const text of jinjaOf(node as FlowNode)) out.push(...lookupsIn(text));
  return [...new Set(out)];
}

export interface ReadsIo {
  /** The text of a file; undefined when it is not there, or a limit is reached. */
  read(path: string): Promise<string | undefined>;
  over(): boolean;
  /** The path inside the repository, or undefined. */
  inside(path: string): string | undefined;
  roleDir(name: string): Promise<string | undefined>;
  /** The YAML files of a folder and below it. */
  yamlIn(dir: string): Promise<string[]>;
}

/** Where a list of tasks stands: what its relative names are looked up from. */
interface Place {
  file: string;
  dirs: string[];
  role?: string;
  /** Files chosen at run time: what they set counts, what they read is not certain. */
  maybe?: boolean;
}

class Scan {
  private readonly groups = new Map<string, string>();
  private readonly facts = new Map<string, string>();
  private readonly names = new Map<string, string>();
  private readonly sets = new Set<string>();
  /** Variables of roles and plays: their text counts only when something reads them. */
  private readonly vars: { name: string; value: unknown; at: Place }[] = [];
  private readonly seen = new Set<string>();
  private gathers = false;
  private makes = false;
  private any = false;
  private open = false;

  constructor(private readonly io: ReadsIo) {}

  done(): FileReads {
    const of = (m: Map<string, string>) => (m.size ? Object.fromEntries(m) : undefined);
    const names = new Map([...this.names].filter(([n]) => !this.sets.has(n)));
    if (this.open || this.io.over()) return { open: true };
    const [groups, facts, read] = [of(this.groups), of(this.facts), of(names)];
    return {
      ...(groups ? { groups } : {}),
      ...(facts ? { facts } : {}),
      ...(read ? { names: read } : {}),
      ...(this.sets.size ? { sets: [...this.sets].sort() } : {}),
      ...(this.gathers ? { gathers: true } : {}),
      ...(this.makes ? { makes: true } : {}),
      ...(this.any ? { any: true } : {}),
    };
  }

  /** Reads the variables that are read, and what they read. */
  async settle(): Promise<void> {
    for (let i = 0; i < this.vars.length; ) {
      const v = this.vars[i] as (typeof this.vars)[number];
      if (!this.names.has(v.name)) {
        i++;
        continue;
      }
      this.vars.splice(i, 1);
      await this.value(v.value, v.at);
      i = 0;
    }
  }

  private put(into: Map<string, string>, names: Iterable<string>, file: string): void {
    for (const n of names) if (!into.has(n)) into.set(n, file);
  }

  private async text(written: string, at: Place, bare: boolean): Promise<void> {
    const text = written.replace(UNREAD, '');
    if (!at.maybe) {
      const pieces = bare && !computed(text) ? [text] : undefined;
      this.put(this.names, pieces ? exprRefs(text) : parseRefs(text), at.file);
      this.put(this.groups, groupsIn(pieces ?? jinjaOfText(text)), at.file);
      const fact = factIn(pieces ?? jinjaOfText(text));
      if (fact) this.put(this.facts, [fact], at.file);
    }
    for (const name of lookupsIn(text)) await this.template(name, at);
    for (const name of includedIn(text))
      await this.template(name, { ...at, dirs: [dirOf(at.file), ...at.dirs] });
  }

  private async value(value: unknown, at: Place, bare = false): Promise<void> {
    if (typeof value === 'string') await this.text(value, at, bare);
    else if (Array.isArray(value)) for (const v of value) await this.value(v, at, bare);
    else if (isMap(value))
      for (const [k, v] of Object.entries(value)) await this.value(v, at, BARE.test(k));
  }

  /** The first of the places that has the file, not read here before. */
  private async find(
    paths: string[],
  ): Promise<{ file: string; text: string } | 'seen' | undefined> {
    for (const p of paths) {
      const file = this.io.inside(p);
      if (!file) continue;
      if (this.seen.has(file)) return 'seen';
      const text = await this.io.read(file);
      if (text === undefined) continue;
      this.seen.add(file);
      return { file, text };
    }
    return undefined;
  }

  /** A template sets nothing, so one that cannot be read leaves the rest as certain as it was. */
  async template(name: string, at?: Place): Promise<void> {
    const dirs = at ? [...(at.role ? [`${at.role}/templates`, at.role] : []), ...at.dirs] : [''];
    const got = await this.find(dirs.flatMap((d) => [`${d}/templates/${name}`, `${d}/${name}`]));
    if (!got || got === 'seen') return;
    await this.text(got.text, { ...at, dirs, file: got.file }, false);
  }

  private yaml(text: string): unknown {
    try {
      if (!text.startsWith('$ANSIBLE_VAULT')) return parseAnsibleValue(text, true);
    } catch {}
    this.open = true;
    return undefined;
  }

  /** The names of a vars mapping; their texts wait until something reads them. */
  private hold(value: unknown, at: Place): void {
    if (!isMap(value)) return;
    for (const [name, v] of Object.entries(value)) {
      this.sets.add(name);
      if (!at.maybe) this.vars.push({ name, value: v, at });
    }
  }

  async tasks(value: unknown, at: Place): Promise<void> {
    for (const task of list(value)) {
      if (!isMap(task) || this.io.over()) continue;
      const { block, rescue, always, name: _title, vars, ...own } = task;
      this.hold(vars, at);
      await this.value(own, at);
      for (const part of [block, rescue, always]) await this.tasks(part, at);
      if (typeof task.register === 'string') this.sets.add(task.register);
      const loop = isMap(task.loop_control) ? task.loop_control : {};
      for (const v of [loop.loop_var, loop.index_var]) if (typeof v === 'string') this.sets.add(v);
      for (const [key, args] of Object.entries(own)) await this.module(key, args, task, at);
    }
  }

  private async module(key: string, args: unknown, task: Map_, at: Place): Promise<void> {
    const short = key.replace(/^.*\./, '');
    const more = isMap(task.args) ? task.args : {};
    const given: Map_ = isMap(args) ? { ...more, ...args } : more;
    const free = typeof args === 'string' ? args.trim() : undefined;
    const of = (name: string): unknown =>
      given[name] ?? (free ? new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(free)?.[1] : undefined);
    if (key === 'action' || key === 'local_action') {
      const name = free?.split(/\s+/)[0] ?? given.module;
      const rest = free?.slice(free.search(/\s|$/)) ?? given;
      if (typeof name !== 'string' || computed(name)) this.open = true;
      else await this.module(name, rest, task, at);
    } else if (short === 'set_fact')
      // A name made at run time can be any.
      for (const n of [
        ...Object.keys(given),
        ...[...(free ?? '').matchAll(/(\w+)=/g)].map((m) => m[1] as string),
      ])
        if (computed(n)) this.any = true;
        else this.sets.add(n);
    else if (short === 'group_by' || short === 'add_host') this.makes = true;
    else if (/^(setup|gather_facts|\w+_facts)$/.test(short)) this.gathers = true;
    else if (short === 'include_vars') this.any = true;
    else if (short === 'meta' && free === 'refresh_inventory') this.makes = true;
    else if (RENDERS.test(short)) {
      const src = of('src');
      if (typeof src === 'string') {
        const name = src.replace(/^\s*\{\{\s*role_path\s*\}\}\//, '').replace(ROOTED, '');
        if (!computed(name)) await this.template(name, at);
      }
    } else if (/^(include|import)_tasks$/.test(short) || key === 'include')
      await this.include(of('file') ?? free, at);
    else if (/^(include|import)_role$/.test(short)) {
      const role = of('name') ?? of('role');
      this.hold(task.vars, at);
      await this.role(role, of('tasks_from'), at);
    }
  }

  private async include(written: unknown, at: Place): Promise<void> {
    const name =
      typeof written === 'string' ? written.replace(/^\{\{\s*role_path\s*\}\}\//, '') : '';
    if (!name || computed(name)) {
      // Mostly one of the role's own files: what any of them sets counts.
      if (!name || !at.role) this.open = true;
      else
        for (const file of await this.io.yamlIn(`${at.role}/tasks`)) {
          const text = this.seen.has(file) ? undefined : await this.io.read(file);
          if (text === undefined) continue;
          this.seen.add(file);
          await this.tasks(this.yaml(text), { ...at, file, maybe: true });
        }
      return;
    }
    const got = await this.find([
      ...[dirOf(at.file), ...(at.role ? [`${at.role}/tasks`, at.role] : []), ...at.dirs].map(
        (d) => `${d}/${name}`,
      ),
    ]);
    if (!got) this.open = true;
    else if (got !== 'seen') await this.tasks(this.yaml(got.text), { ...at, file: got.file });
  }

  async role(name: unknown, from: unknown, at?: Place): Promise<void> {
    const dir =
      typeof name === 'string' && !computed(name) ? await this.io.roleDir(name) : undefined;
    const main = typeof from === 'string' ? from.replace(/\.ya?ml$/, '') : 'main';
    if (!dir || computed(main)) {
      this.open = true;
      return;
    }
    const here: Place = {
      file: dir,
      dirs: at?.dirs ?? [''],
      role: dir,
      ...(at?.maybe ? { maybe: true } : {}),
    };
    const part = async (path: string) => {
      const got = await this.find([`${dir}/${path}.yml`, `${dir}/${path}.yaml`]);
      return got && got !== 'seen'
        ? { value: this.yaml(got.text), at: { ...here, file: got.file } }
        : undefined;
    };
    for (const p of ['defaults/main', 'vars/main']) {
      const got = await part(p);
      if (got) this.hold(got.value, got.at);
      // A folder in its place: every file of it is loaded.
      for (const file of await this.io.yamlIn(`${dir}/${p}`)) {
        const text = await this.io.read(file);
        if (text !== undefined) this.hold(this.yaml(text), { ...here, file });
      }
    }
    const meta = await part('meta/main');
    if (isMap(meta?.value)) await this.roles(meta.value.dependencies, here);
    for (const p of [`tasks/${main}`, 'handlers/main']) {
      const got = await part(p);
      if (got) await this.tasks(got.value, got.at);
    }
  }

  private async roles(value: unknown, at: Place): Promise<void> {
    for (const r of list(value)) {
      const { role, name, tasks_from, vars, ...more } = isMap(r) ? r : { role: r };
      this.hold(vars, at);
      this.hold(more, at);
      await this.role(role ?? name, tasks_from, at);
    }
  }

  /** A playbook, a task file or a template: told by what is in it. */
  async file(path: string): Promise<void> {
    if (!/\.(ya?ml|json)$/i.test(path)) return this.template(path);
    const got = await this.find([path]);
    if (!got || got === 'seen') {
      if (!got) this.open = true;
      return;
    }
    const dir = dirOf(got.file);
    const at: Place = { file: got.file, dirs: [dir] };
    const value = this.yaml(got.text);
    if (!Array.isArray(value) || !value.every(isMap))
      return this.open ? undefined : this.text(got.text, at, false);
    if (!value.some((p) => 'hosts' in p || Object.keys(p).some((k) => /import_playbook$/.test(k))))
      return this.tasks(value, at);
    for (const play of value) {
      const next = Object.entries(play).find(([k]) => /(^|\.)import_playbook$/.test(k))?.[1];
      if (next !== undefined) {
        if (typeof next !== 'string' || computed(next)) this.open = true;
        else await this.file(`${dir}/${next}`);
        continue;
      }
      const { hosts, vars, vars_files, vars_prompt, roles, ...own } = play;
      const pattern = list(hosts).join(',');
      if (!computed(pattern)) this.put(this.groups, patternNames(pattern).filter(Boolean), at.file);
      if (!/^(no|false)$/i.test(String(own.gather_facts))) this.gathers = true;
      if (list(vars_files).length) this.any = true;
      this.hold(vars, at);
      for (const p of list(vars_prompt))
        if (isMap(p) && typeof p.name === 'string') this.sets.add(p.name);
      const { pre_tasks, tasks, post_tasks, handlers, name: _title, ...rest } = own;
      await this.value({ hosts, ...rest }, at);
      await this.tasks(pre_tasks, at);
      await this.roles(roles, at);
      for (const part of [tasks, post_tasks, handlers]) await this.tasks(part, at);
    }
  }
}

/** What the tags of a text hold: the words round them name no group. */
const jinjaOfText = (text: string): string[] => tags(text).map((t) => t.body);

/** What each role, playbook, task file and template of a flow's steps reads. */
export async function buildFileReads(
  io: ReadsIo,
  roles: readonly string[],
  files: readonly string[],
): Promise<Record<string, FileReads>> {
  const out: Record<string, FileReads> = Object.create(null);
  const run = async (key: string, scan: (s: Scan) => Promise<void>) => {
    const s = new Scan(io);
    await scan(s);
    await s.settle();
    out[key] = s.done();
  };
  for (const role of roles) await run(role, (s) => s.role(role, undefined));
  for (const file of files) await run(file, (s) => s.file(file));
  return out;
}
