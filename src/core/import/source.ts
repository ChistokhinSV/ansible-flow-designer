// Playbooks, task files and roles as import sources (AFD-26): one normalized tree per playbook.
// Tasks take their module and arguments apart (action:, local_action:, free-form and k=v forms),
// inherit their play's and blocks' keywords as Ansible does, and literal includes and imports are
// read in. What a flow cannot hold is listed per item, so the mapper can say so.
// Ansible's own loader (the probe, ADR-0012) needs an environment, flattens blocks and drops
// arguments, conditions and loops; this reader works anywhere and keeps them.
import { templated } from '../flow/jinja';
import { isAllowedKeyword } from '../flow/keywords';
import { LOCAL_FILES, localFileOf, NETWORK_FILE } from '../flow/localFiles';
import { builtinFqcn, shortName } from './builtins';
import { fromRoot } from './paths';
import {
  type AnsibleConfig,
  basename,
  dirname,
  exists,
  isMapping,
  isTemplated,
  isVaultFile,
  join,
  lineOf,
  normalize,
  type Plain,
  type PlainMap,
  parseAnsible,
  parseConfig,
  repeatedNotes,
  type SourceIO,
  toValue,
} from './read';

export interface Origin {
  path: string;
  line?: number;
}

export interface TaskForm {
  kind: 'task';
  name: string;
  /** As written (`copy`, `cisco.ios.ios_config`). */
  module: string;
  /** Fully qualified when known. */
  fqcn?: string;
  params: Record<string, unknown>;
  /** Task keywords a binding carries (impl.keywords), inherited ones included. */
  keywords: Record<string, unknown>;
  register?: string;
  notify: string[];
  /** Handlers: the topics they listen to besides their name. */
  listen: string[];
  tags: string[];
  become?: boolean;
  /** Whole seconds, or a template given at run time (AFD-112). */
  timeout?: number | string;
  retries?: number | string;
  delay?: number | string;
  until?: string;
  ignoreUnreachable?: boolean;
  /** Keywords with no place in a flow. */
  dropped: string[];
  /** It, its block or its include has a key Ansible refuses: it is switched off (AFD-562). */
  strange?: true;
  /** Local files the task reads (template src, ...): where Ansible finds them, or missing. */
  files: LocalFile[];
  origin: Origin;
}

export interface LocalFile {
  /** The parameter, or `cmd` for a script's first word. */
  param: string;
  written: string;
  /** Repository path, when found. */
  path?: string;
  /** Another folder the file may be in: Ansible takes it from there when `path` has none. */
  also?: string;
  /** Only a run knows where it is: the path begins with a template. */
  templated?: boolean;
}

export interface VarsFile {
  file: string;
  path?: string;
  /** `file` names several, of which Ansible takes the first it finds; none is known to be there. */
  several?: boolean;
  /** Top-level variable names in it (none when encrypted or missing). */
  keys: string[];
}

export interface BlockForm {
  kind: 'block';
  name: string;
  items: Item[];
  rescue: Item[];
  always: Item[];
  origin: Origin;
}

export interface IncludeForm {
  kind: 'include';
  name: string;
  /** The file as written. */
  file: string;
  /** Read in: the file's items (a literal path that exists). */
  path?: string;
  items?: Item[];
  /** Why it is not read in (a templated path, a loop, missing). */
  dynamic?: string;
  /**
   * AFD-149: an include_tasks' own `when`, which Ansible checks once for the include (not on each
   * task in the file, as for import_tasks). Its parts are ANDed.
   */
  when?: unknown[];
  keywords: Record<string, unknown>;
  tags: string[];
  /** AFD-527: of the play, the block or its `apply`: the tasks of a file not read in run with it. */
  become?: boolean;
  timeout?: number | string;
  strange?: true;
  /** What of it has no place in a step that runs the file. */
  dropped?: string[];
  /** Local files its loop looks for (`with_fileglob`, ...). */
  files?: LocalFile[];
  /** AFD-187: the include's own vars (they also reach every task read in). */
  vars?: Record<string, unknown>;
  /**
   * AFD-177: what keeps a file that runs as include_tasks from working in generated/ (it reads
   * playbook_dir, or includes files found only next to the playbook).
   */
  portability?: string[];
  origin: Origin;
}

/** A task file of a split role: one step per file (decision 2). */
export interface RoleStep {
  /** include_role tasks_from: the file under tasks/ without its extension. */
  tasksFrom: string;
  name: string;
  keywords: Record<string, unknown>;
  tags: string[];
}

export interface RoleForm {
  kind: 'role';
  name: string;
  /** What include_role names: the role name, or an FQCN for a collection role. */
  ref: string;
  /** Folder of the role, when found. */
  dir?: string;
  /** Whether generated plays find it (roles_path of the repository's ansible.cfg, collections). */
  onRolesPath: boolean;
  /** Role variables and include options (tasks_from, vars_from, ...). */
  params: Record<string, unknown>;
  keywords: Record<string, unknown>;
  tags: string[];
  become?: boolean;
  timeout?: number | string;
  files?: LocalFile[];
  split?: RoleStep[];
  /** Variables the role registers or sets (read statically), so later steps can read them. */
  outputs: string[];
  strange?: true;
  /** It has handlers: they run when its step ends, not when the play does. */
  handlers?: true;
  dropped: string[];
  origin: Origin;
}

export interface MetaForm {
  kind: 'meta';
  name: string;
  action: string;
  keywords: Record<string, unknown>;
  origin: Origin;
}

export type Item = TaskForm | BlockForm | IncludeForm | RoleForm | MetaForm;

export interface VarPrompt {
  name: string;
  private: boolean;
  default?: unknown;
  prompt?: string;
}

/**
 * A variable something in a play sets besides the play's own vars (AFD-490): play vars give way to
 * all of these in Ansible, while a flow input, an extra var, wins over them.
 */
export interface SetVar {
  name: string;
  /** `vars` of a task, block, include or loop; a role's own vars; or a value kept for the host. */
  kind: 'vars' | 'role' | 'host';
  /** In words, for the notes: `set_fact in site.yml:12`. */
  by: string;
}

export interface PlayForm {
  kind: 'play';
  name: string;
  hosts: string;
  gatherFacts: boolean;
  gatherParams: Record<string, unknown>;
  become?: boolean;
  /** What the play hands to every task: the step that gathers its facts runs with it too. */
  keywords: Record<string, unknown>;
  timeout?: number | string;
  ignoreUnreachable?: boolean;
  serial?: string | number;
  /** `serial` as a list of more than one batch size, as text (`1, 100%`): a flow has no such thing. */
  batches?: string;
  maxFailPercentage?: number;
  anyErrorsFatal?: boolean;
  collections: string[];
  vars: Record<string, unknown>;
  varsFiles: VarsFile[];
  varsPrompt: VarPrompt[];
  preTasks: Item[];
  roles: Item[];
  tasks: Item[];
  postTasks: Item[];
  handlers: Item[];
  dropped: string[];
  /** AFD-490: variables set besides `vars`. */
  sets: SetVar[];
  /** What may set more of them and could not be read, in words. */
  unread: string[];
  /** Variables of the vars/ of roles under `roles:` and import_role: every task of the play sees them. */
  roleVars: Record<string, unknown>;
  /** Roles Ansible runs once in the play though it is told to more than once. */
  repeated: string[];
  origin: Origin;
}

export interface ImportPlaybookForm {
  kind: 'import_playbook';
  name: string;
  file: string;
  playbook?: PlaybookForm;
  /** Why it is not read in. */
  missing?: string;
  keywords: Record<string, unknown>;
  origin: Origin;
}

export interface PlaybookForm {
  path: string;
  plays: (PlayForm | ImportPlaybookForm)[];
}

export interface ReadOptions {
  /** Short module name + the play's collections → FQCN (the catalog, when the host has one). */
  resolveModule?(name: string, collections: string[]): string | undefined;
  /**
   * AFD-524: the tasks came from the clipboard, so nothing says which folder their relative paths
   * start from: no file is looked for next to them. Roles are still found by name.
   */
  pasted?: boolean;
}

export interface ReadResult {
  playbook?: PlaybookForm;
  /** What did not read one to one, for the user. */
  notes: string[];
  /** Every file read, repository paths. */
  files: string[];
  config?: AnsibleConfig;
}

// ---- keywords ------------------------------------------------------------------------------------

/** Every key a task may have besides its module (Ansible's Task attributes). */
const TASK_KEYS = new Set([
  'name',
  'action',
  'local_action',
  'args',
  'async',
  'poll',
  'become',
  'become_exe',
  'become_flags',
  'become_method',
  'become_user',
  'changed_when',
  'check_mode',
  'collections',
  'connection',
  'debugger',
  'delay',
  'delegate_facts',
  'delegate_to',
  'diff',
  'environment',
  'failed_when',
  'ignore_errors',
  'ignore_unreachable',
  'loop',
  'loop_control',
  'module_defaults',
  'no_log',
  'notify',
  'listen',
  'port',
  'register',
  'remote_user',
  'retries',
  'run_once',
  'tags',
  'throttle',
  'timeout',
  'until',
  'vars',
  'when',
  'any_errors_fatal',
  'block',
  'rescue',
  'always',
]);

export const isTaskKey = (k: string) => TASK_KEYS.has(k) || /^with_[a-z_]+$/.test(k);

/** What blocks and plays hand down to their tasks. */
interface Scope {
  keywords: Record<string, unknown>;
  when: unknown[];
  tags: string[];
  become?: boolean;
  ignoreUnreachable?: boolean;
  timeout?: number | string;
  /** Handlers a block or a static import notifies for the tasks in it that name none. */
  notify?: string[];
  /** Keywords that have no place, inherited. */
  dropped: string[];
  /** Something above has a key Ansible refuses (AFD-562). */
  strange?: true;
}

const EMPTY_SCOPE: Scope = { keywords: {}, when: [], tags: [], dropped: [] };

/** Keywords a block or play hands down (their own `when`, tags and become are kept apart). */
const INHERITED = new Set([
  'become_user',
  'become_method',
  'become_flags',
  'become_exe',
  'environment',
  'connection',
  'remote_user',
  'port',
  'ignore_errors',
  'no_log',
  'check_mode',
  'diff',
  'delegate_to',
  'delegate_facts',
  'run_once',
  'throttle',
  'module_defaults',
  'debugger',
  'vars',
]);

/** What a block may have besides the above and its lists; a loop or a register it may not. */
const BLOCK_KEYS = new Set([
  ...INHERITED,
  ...['name', 'block', 'rescue', 'always', 'when', 'tags', 'become', 'notify', 'timeout'],
  ...['ignore_unreachable', 'any_errors_fatal', 'collections'],
]);

/** Every key of a play (Ansible's Play attributes; `user` is the old name of remote_user). */
const PLAY_KEYS = new Set([
  ...[...INHERITED].filter((k) => k !== 'delegate_to' && k !== 'delegate_facts'),
  ...['name', 'hosts', 'user', 'tags', 'become', 'timeout', 'ignore_unreachable', 'collections'],
  ...['any_errors_fatal', 'max_fail_percentage', 'serial', 'strategy', 'order', 'force_handlers'],
  ...['gather_facts', 'gather_subset', 'gather_timeout', 'fact_path', 'validate_argspec'],
  ...['vars_files', 'vars_prompt', 'roles', 'pre_tasks', 'tasks', 'post_tasks', 'handlers'],
]);

/** Names as Ansible takes them: a comma in a text is a part of the name. */
const names = (v: unknown): string[] =>
  v === undefined || v === null
    ? []
    : [v]
        .flat()
        .map((x) => String(x).trim())
        .filter(Boolean);

const asList = (v: unknown): string[] =>
  v === undefined || v === null
    ? []
    : (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean);

const asBool = (v: unknown): boolean | undefined =>
  typeof v === 'boolean'
    ? v
    : v === 1 || v === 0
      ? v === 1
      : typeof v === 'string' && /^(yes|true|on|1)$/i.test(v)
        ? true
        : typeof v === 'string' && /^(no|false|off|0)$/i.test(v)
          ? false
          : undefined;

const asInt = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isInteger(v)
    ? v
    : typeof v === 'string' && /^[0-9]+$/.test(v.trim())
      ? Number(v)
      : undefined;

/**
 * A number, or a whole template the flow keeps as a value given at run time (AFD-112: a templated
 * retries, delay or timeout used to be dropped on import).
 */
const asIntOrTemplate = (v: unknown): number | string | undefined =>
  asInt(v) ?? (templated(v) ? v.trim() : undefined);

/** A share of hosts: `25`, `33.3` or `30%`. */
const asPercent = (v: unknown): number | undefined => {
  const m = /^\s*(\d+(?:\.\d+)?)\s*%?\s*$/.exec(String(v ?? ''));
  return m ? Number(m[1]) : undefined;
};

/** Keywords that are there and that the flow cannot read: a template where it has a fixed value. */
const unreadable = (raw: PlainMap): string[] => [
  ...['become', 'ignore_unreachable'].flatMap((k) =>
    raw[k] !== undefined && raw[k] !== null && asBool(raw[k]) === undefined
      ? [`a templated ${k}`]
      : [],
  ),
  ...(raw.timeout !== undefined &&
  raw.timeout !== null &&
  asIntOrTemplate(raw.timeout) === undefined
    ? ['timeout']
    : []),
];

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
const last = (name: string) => name.split('.').pop();

/**
 * Keywords over those handed down. `vars`, `environment` and `module_defaults` add up in Ansible,
 * the inner value of a name winning; any other keyword replaces. The last two are lists there: one
 * map says the same unless a template gives the names or one module has two spellings.
 */
function overKeywords(
  outer: Record<string, unknown>,
  own: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...outer, ...own };
  for (const k of ['vars', 'environment', 'module_defaults']) {
    const [a, b] = [outer[k], own[k]];
    if (a === undefined || a === null || b === undefined) continue;
    if (b === null) out[k] = a;
    else if (
      isMapping(a) &&
      isMapping(b) &&
      (k === 'vars' ||
        ![...Object.keys(a), ...Object.keys(b)].some(
          (x) => isTemplated(x) || Object.keys(b).some((y) => x !== y && last(x) === last(y)),
        ))
    )
      out[k] = { ...a, ...b };
    else if (k !== 'vars') out[k] = [...list(a), ...list(b)];
  }
  return out;
}

/** The step's keywords on top of a task's own: `when`s add up, the task's own win otherwise. */
export function mergeKeywords(
  outer: Record<string, unknown>,
  own: Record<string, unknown>,
): Record<string, unknown> {
  const out = overKeywords(outer, own);
  if (outer.when !== undefined && own.when !== undefined)
    out.when = [
      ...(Array.isArray(outer.when) ? outer.when : [outer.when]),
      ...(Array.isArray(own.when) ? own.when : [own.when]),
    ];
  return out;
}

/** A block's or play's own keys added to what its parent handed down. */
function narrow(parent: Scope, raw: PlainMap, own: 'block' | 'play'): Scope {
  const keywords: Record<string, unknown> = {};
  // A play's vars become flow inputs; a block's vars reach its tasks.
  for (const k of INHERITED)
    if (raw[k] !== undefined && !(own === 'play' && k === 'vars'))
      keywords[k] = toValue(raw[k] as Plain);
  const dropped = [...parent.dropped];
  if (own === 'block') {
    if (raw.any_errors_fatal !== undefined) dropped.push('any_errors_fatal');
    if (raw.collections !== undefined) dropped.push('collections');
    dropped.push(...unreadable(raw));
  }
  // `user` is Ansible's old name of the play's remote_user.
  if (own === 'play' && raw.user !== undefined) keywords.remote_user ??= toValue(raw.user);
  return {
    keywords: overKeywords(parent.keywords, keywords),
    when: own === 'block' && raw.when !== undefined ? [...parent.when, raw.when] : parent.when,
    tags: [...parent.tags, ...asList(raw.tags)],
    become: asBool(raw.become) ?? parent.become,
    ignoreUnreachable: asBool(raw.ignore_unreachable) ?? parent.ignoreUnreachable,
    timeout: asIntOrTemplate(raw.timeout) ?? parent.timeout,
    notify: own === 'block' && raw.notify !== undefined ? names(raw.notify) : parent.notify,
    dropped,
    ...(parent.strange ? { strange: true } : {}),
  };
}

/**
 * AFD-490: a list `loop` runs through as `with_items` does: no list in it and no template that may
 * give one. with_items flattens one level, so anything else keeps the keyword as it is written.
 */
const flatItems = (v: unknown): boolean =>
  Array.isArray(v) &&
  v.every((x) => !Array.isArray(x) && x !== null && !(typeof x === 'string' && isTemplated(x)));

/** A task's keywords over what it inherits; `when` lists are ANDed in order. */
function taskKeywords(
  scope: Scope,
  raw: PlainMap,
): { keywords: Record<string, unknown>; dropped: string[] } {
  const own: Record<string, unknown> = {};
  const dropped = [...scope.dropped];
  for (const [k, v] of Object.entries(raw)) {
    if (!isTaskKey(k) || k === 'when') continue;
    if (
      [
        'name',
        'action',
        'local_action',
        'args',
        'register',
        'notify',
        'listen',
        'tags',
        'become',
        'timeout',
        'retries',
        'delay',
        'until',
        'ignore_unreachable',
        'block',
        'rescue',
        'always',
        'collections',
      ].includes(k)
    )
      continue;
    if (k === 'with_list' || (k === 'with_items' && flatItems(v))) own.loop = toValue(v);
    else if (isAllowedKeyword(k)) own[k] = toValue(v);
    else dropped.push(k);
  }
  if (raw.collections !== undefined) dropped.push('collections');
  dropped.push(...unreadable(raw));
  const keywords = overKeywords(scope.keywords, own);
  const when = [...scope.when, ...(raw.when !== undefined ? [raw.when] : [])]
    .flatMap((w) => (Array.isArray(w) ? w : [w]))
    .map((w) => toValue(w as Plain));
  if (when.length === 1) keywords.when = when[0];
  else if (when.length > 1) keywords.when = when;
  return { keywords, dropped: [...new Set(dropped)] };
}

// ---- module arguments ----------------------------------------------------------------------------

const JINJA = [
  ['{{', '}}'],
  ['{%', '%}'],
  ['{#', '#}'],
] as const;

/**
 * The words of a free-form text as Ansible's split_args has them: a word keeps its quotes and the
 * line break or further spaces after it, and a quoted text or a template is one word. Undefined when
 * a quote or a template is not closed: Ansible does not run such a playbook.
 */
export function splitArgs(text: string): string[] | undefined {
  const words: string[] = [];
  if (!text) return words;
  const depth = [0, 0, 0];
  let quote = '';
  const append = (s: string) => {
    if (!words.length) words.push('');
    words[words.length - 1] += s;
  };
  const lines = text.split('\n');
  lines.forEach((line, n) => {
    let joined = false;
    for (const [i, token] of line.split(' ').entries()) {
      if (!token && i) {
        append(' ');
        continue;
      }
      if (token === '\\' && !quote) {
        joined = true;
        continue;
      }
      const inside = !!quote || depth.some(Boolean);
      for (let c = 0; c < token.length; c++) {
        const ch = token[c] as string;
        if ((ch !== '"' && ch !== "'") || token[c - 1] === '\\') continue;
        if (!quote) quote = ch;
        else if (quote === ch) quote = '';
      }
      JINJA.forEach(([open, close], k) => {
        const by = token.split(open).length - token.split(close).length;
        depth[k] = Math.max(0, (depth[k] as number) + by);
      });
      if (inside) append((i ? ' ' : '') + token);
      else if (token) words.push(token);
    }
    if (n < lines.length - 1 && !joined) append('\n');
  });
  return quote || depth.some(Boolean) ? undefined : words;
}

/** Ansible's _decode_escapes; `\N{name}` stays as written (it needs the names of all characters). */
const decodeEscapes = (s: string) =>
  s.replace(
    /\\(?:U([\da-fA-F]{8})|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([\\'"abfnrtv]))/g,
    (all, u8?: string, u4?: string, x2?: string, c = '') => {
      const at = 'abfnrtv'.indexOf(c);
      const code = c ? [7, 8, 12, 10, 13, 9, 11][at] : Number.parseInt(u8 ?? u4 ?? x2 ?? '', 16);
      if (code === undefined) return c;
      return code > 0x10ffff ? all : String.fromCodePoint(code);
    },
  );

/** Options Ansible takes out of a command line; every other `k=v` in it is part of the command. */
const FREE_OPTIONS = new Set([
  'chdir',
  'creates',
  'removes',
  'executable',
  'stdin',
  'warn',
  'stdin_add_newline',
  'strip_empty_ends',
]);

/**
 * Ansible's parse_kv: `src=a dest="b c"` → {src, dest}, and what is no `k=v` as `rest`, with its
 * line breaks, spaces and quotes. `command`: only the options of a command line are taken out.
 */
export function parseKv(
  text: string,
  command = false,
): { args: Record<string, string>; rest: string } {
  const args: Record<string, string> = {};
  const words = splitArgs(text);
  if (!words) return { args, rest: text };
  let rest = '';
  const keep = (word: string) => {
    rest += (rest && !rest.endsWith('\n') ? ' ' : '') + word;
  };
  for (const word of words) {
    const x = decodeEscapes(word);
    // The first `=` that no backslash stands before; one at the very start is no option.
    const at = x.search(/[^\\]=/) + 1;
    const name = x.slice(0, at);
    if (!x.includes('=')) keep(word);
    else if (!at) keep(x.replaceAll('\\=', '='));
    else if (command && !FREE_OPTIONS.has(name)) keep(word);
    else {
      const v = x.slice(at + 1).trim();
      args[name.trim()] = /^(["']).*\1$/s.test(v) && v.at(-2) !== '\\' ? v.slice(1, -1) : v;
    }
  }
  return { args, rest };
}

/** Modules whose arguments are a command line, and the parameter that holds it. */
const FREE_FORM: Record<string, string> = {
  command: 'cmd',
  shell: 'cmd',
  script: 'cmd',
  raw: '_raw_params',
  win_command: '_raw_params',
  win_shell: '_raw_params',
};

const FILE_MODES =
  /^(ansible\.(builtin|legacy)\.)?(assemble|blockinfile|copy|file|get_url|lineinfile|replace|template|unarchive)$/;

/** Module arguments from the task value: a map, k=v text, or a free-form command line. */
export function moduleArgs(
  module: string,
  value: unknown,
  extra: unknown,
): Record<string, unknown> {
  const short = shortName(module).replace(/^ansible\.windows\./, '');
  let params: Record<string, unknown> = {};
  if (isMapping(value)) params = toValue(value) as Record<string, unknown>;
  else if (typeof value === 'string' && value.trim()) {
    const free = FREE_FORM[short];
    const { args, rest } = parseKv(value, !!free);
    const line = free ?? (short === 'include_vars' ? 'file' : '_raw_params');
    params = rest ? { [line]: free ? rest : rest.trim(), ...args } : args;
  }
  // What the text itself says wins over `args`.
  if (isMapping(extra)) params = { ...params, ...(toValue(extra) as object), ...params };
  else if (templated(extra)) params = { ...params, _variable_params: extra };
  // AFD-496: `mode: 0600` is the number 384 to Ansible. These modules take the text '0600' for the
  // same, and that is what a reader knows.
  if (FILE_MODES.test(module))
    for (const k of ['mode', 'directory_mode'])
      if (Number.isInteger(params[k]) && (params[k] as number) >= 0)
        params[k] = (params[k] as number).toString(8).padStart(4, '0');
  return params;
}

/** The module key and its value: a lone non-keyword key, or action / local_action. */
export function moduleOf(
  raw: PlainMap,
): { module: string; value: unknown; local: boolean } | undefined {
  for (const key of ['action', 'local_action'] as const) {
    const a = raw[key];
    if (a === undefined) continue;
    const local = key === 'local_action';
    const split = (text: string) => {
      const [module = '', ...rest] = splitArgs(text) ?? text.trim().split(/ (.*)/s, 2);
      return { module: module.trim(), value: rest.join(' ') };
    };
    if (typeof a === 'string') return { ...split(a), local };
    if (isMapping(a) && typeof a.module === 'string') {
      const { module: named, args, ...rest } = a;
      const { module, value } = split(named as string);
      const own = isMapping(args) ? args : typeof args === 'string' ? parseKv(args).args : {};
      return { module, value: { ...rest, ...moduleArgs(module, value, undefined), ...own }, local };
    }
  }
  const keys = Object.keys(raw).filter((k) => !isTaskKey(k));
  // A misspelt keyword may stand before the module.
  const module = keys.find((k) => k.includes('.') || builtinFqcn(k)) ?? keys[0];
  if (!module) return undefined;
  return { module, value: raw[module], local: false };
}

/** A lookup that reads a local file by a relative path (`lookup('file', 'files/a.txt')`). */
const LOOKUP =
  /\b(?:lookup|query|q)\(\s*\\?["'](?:ansible\.builtin\.|community\.general\.)?(?:file|template|unvault|fileglob|first_found|password|filetree)\\?["']\s*,\s*\\?["']([^"'\\{}/][^"'\\{}]*)/g;
/** The same for `ini` and `csvfile`, which name the file inside their text. */
const LOOKUP_IN =
  /\b(?:lookup|query|q)\(\s*\\?["'](?:ansible\.builtin\.)?(?:ini|csvfile)\\?["']\s*,[^)]*?\bfile\s*=\s*\\?["']?([^"'\\{}/\s][^"'\\{}\s,)]*)/g;
/** Loops over local files, and the folder Ansible looks in besides the path as written. */
const FILE_LOOPS: Record<string, string> = {
  with_fileglob: 'files',
  with_first_found: 'files',
  with_file: 'files',
  with_unvault: 'files',
  with_filetree: 'files',
  with_template: 'templates',
};
/** A path that begins with a variable that names a folder: absolute, or written from one. */
const FROM_FOLDER = /^\s*\{\{-?\s*(\w*(dir|path|root|home))\b/;
const templateAt = (path: string) => path.search(/\{[{%]/);
/** `*`, `?` and `[a-z]` as a file name glob has them. */
const globbed = (glob: string, name: string) =>
  new RegExp(
    `^${glob.replaceAll(/\[!?[^\][\\]+\]|[*?]|[^\w]/g, (m) =>
      m === '*' ? '.*' : m === '?' ? '.' : m.length > 1 ? m.replace('[!', '[^') : `\\${m}`,
    )}$`,
  ).test(name);

/** An entry of `roles:`, and what Ansible tells two of the same name apart by. */
const roleEntry = (entry: Plain): { name: string; params: string } => {
  if (!isMapping(entry)) return { name: String(entry ?? ''), params: '{}' };
  const { role, name, ...rest } = entry;
  return { name: String(role ?? name ?? ''), params: JSON.stringify(rest) };
};

const INCLUDES = new Set(['include_tasks', 'import_tasks', 'include']);

const ROLE_INCLUDES = new Set(['include_role', 'import_role']);
const place = (o: Origin) => (o.line ? `${o.path}:${o.line}` : o.path);

// ---- the reader ----------------------------------------------------------------------------------

interface RoleInfo {
  dir?: string;
  onRolesPath: boolean;
  split?: RoleStep[];
  outputs: string[];
  /** AFD-490: vars/main of the role, what its tasks set, and what could not be read of either. */
  vars: Record<string, unknown>;
  sets: SetVar[];
  unread: string[];
  /** The roles its meta depends on; undefined entries cannot be told. */
  needs?: { name: string; params: string }[];
  /** `allow_duplicates` in its meta: it runs as often as it is named. */
  often?: boolean;
  handlers?: true;
}

class Reader {
  readonly notes: string[] = [];
  readonly files = new Set<string>();
  private readonly roles = new Map<string, Promise<RoleInfo>>();
  /** Task files being read in, to stop an include cycle. */
  private readonly including: string[] = [];
  /** AFD-179: task files that include themselves, at any depth; they run as include_tasks. */
  private readonly cyclic = new Set<string>();
  private config?: AnsibleConfig;
  private collections: string[] = [];
  /** What the play being read sets besides its vars (AFD-490). */
  private sets: SetVar[] = [];
  private unread: string[] = [];
  private roleVars: Record<string, unknown> = {};

  constructor(
    private readonly io: SourceIO,
    private readonly opts: ReadOptions,
  ) {}

  /** The repository's ansible.cfg (the one runs use, ADR-0005). */
  async loadConfig(): Promise<AnsibleConfig | undefined> {
    const text = await this.io.read('ansible.cfg');
    if (text !== undefined) this.config = parseConfig(text, '');
    return this.config;
  }

  /** `held`: what is in the file goes into the flow, so what the flow cannot hold is noted. */
  private async readYaml(path: string, held = false): Promise<Plain | undefined> {
    const text = await this.io.read(path);
    if (text === undefined) return undefined;
    const first = !this.files.has(path);
    this.files.add(path);
    if (isVaultFile(text)) {
      this.notes.push(`${path} is encrypted with Ansible Vault as a whole: not read.`);
      return undefined;
    }
    const parsed = parseAnsible(text);
    const { value, error, inexact } = parsed;
    if (error) {
      this.notes.push(`${path} is not valid YAML (${error}): not read.`);
      return undefined;
    }
    if (first) this.notes.push(...repeatedNotes(path, parsed));
    if (held && first && inexact)
      this.notes.push(
        `${path}: ${inexact.slice(0, 5).join('; ')}${inexact.length > 5 ? `; and ${inexact.length - 5} more` : ''}. A flow has no such numbers, dates or keys: where the exact form matters (a version such as 1.0, a long number), write it in quotes.`,
      );
    return value;
  }

  /** Whether a file named relative to the source is there (never known for pasted tasks). */
  private async beside(path: string): Promise<boolean> {
    return !this.opts.pasted && (await exists(this.io, path));
  }

  async playbook(path: string, stack: string[] = []): Promise<PlaybookForm | undefined> {
    const data = await this.readYaml(path, true);
    if (data === undefined) return undefined;
    if (!Array.isArray(data)) {
      this.notes.push(`${path} is not a playbook (no list of plays).`);
      return undefined;
    }
    const plays: PlaybookForm['plays'] = [];
    for (const raw of data) {
      if (!isMapping(raw)) continue;
      const origin = { path, line: lineOf(raw) };
      const imp = raw.import_playbook ?? raw['ansible.builtin.import_playbook'];
      if (imp !== undefined) {
        plays.push(await this.importPlaybook(raw, String(imp), path, origin, stack));
        continue;
      }
      if (raw.hosts === undefined) {
        this.notes.push(`${path}:${origin.line ?? '?'}: a play without hosts was skipped.`);
        continue;
      }
      plays.push(await this.play(raw, path, origin));
    }
    return { path, plays };
  }

  private async importPlaybook(
    raw: PlainMap,
    file: string,
    from: string,
    origin: Origin,
    stack: string[],
  ): Promise<ImportPlaybookForm> {
    const keywords: Record<string, unknown> = {};
    if (raw.vars !== undefined) keywords.vars = toValue(raw.vars);
    if (raw.when !== undefined) keywords.when = toValue(raw.when);
    for (const [k, v] of Object.entries(raw))
      if (!/^(name|vars|when|(ansible\.builtin\.)?import_playbook)$/.test(k))
        keywords[k] = toValue(v as Plain);
    const form: ImportPlaybookForm = {
      kind: 'import_playbook',
      name: typeof raw.name === 'string' ? raw.name : basename(file).replace(/\.ya?ml$/, ''),
      file,
      keywords,
      origin,
    };
    if (isTemplated(file)) {
      form.missing = 'its path is templated';
      return form;
    }
    if (this.opts.pasted) {
      form.missing = 'pasted text does not say which folder it is in';
      return form;
    }
    const path = join(dirname(from), file);
    if (stack.includes(path) || stack.length >= 8) {
      form.missing = stack.includes(path) ? 'it imports itself' : 'imports nest deeper than 8';
      return form;
    }
    form.playbook = await this.playbook(path, [...stack, from]);
    if (!form.playbook) form.missing = `${path} was not found or not read`;
    return form;
  }

  private async play(raw: PlainMap, path: string, origin: Origin): Promise<PlayForm> {
    this.collections = asList(raw.collections);
    this.sets = [];
    this.unread = [];
    this.roleVars = {};
    const scope = narrow(EMPTY_SCOPE, raw, 'play');
    const refused = Object.keys(raw).filter((k) => !PLAY_KEYS.has(k));
    if (refused.length)
      this.refused(refused, `${place(origin)}: the play`, 'its steps run without what it says');
    const { vars, environment, module_defaults } = raw;
    this.lookups([vars, environment, module_defaults], `${place(origin)}: the play`);
    const dropped = [
      ...['strategy', 'order', 'force_handlers', 'fact_path', 'validate_argspec'].filter(
        (k) => raw[k] !== undefined,
      ),
      ...(raw.any_errors_fatal !== undefined && asBool(raw.any_errors_fatal) === undefined
        ? ['a templated any_errors_fatal']
        : []),
      ...(raw.max_fail_percentage !== undefined && asPercent(raw.max_fail_percentage) === undefined
        ? ['a templated max_fail_percentage']
        : []),
      ...(raw.gather_facts !== undefined && asBool(raw.gather_facts) === undefined
        ? ['a templated gather_facts']
        : []),
      ...unreadable(raw),
    ];
    const batches = Array.isArray(raw.serial) ? raw.serial.map((x) => String(x)) : undefined;
    const serial = batches ? (raw.serial as Plain[])[0] : raw.serial;
    const gather = asBool(raw.gather_facts);
    const gatherParams: Record<string, unknown> = {};
    if (raw.gather_subset !== undefined) gatherParams.gather_subset = toValue(raw.gather_subset);
    if (raw.gather_timeout !== undefined) gatherParams.gather_timeout = toValue(raw.gather_timeout);
    const dir = dirname(path);
    const section = async (key: string) =>
      this.items(Array.isArray(raw[key]) ? (raw[key] as Plain[]) : [], scope, dir, dir, path);
    const prompts = Array.isArray(raw.vars_prompt) ? raw.vars_prompt : [];
    const form: PlayForm = {
      kind: 'play',
      name: typeof raw.name === 'string' ? raw.name : '',
      hosts: Array.isArray(raw.hosts)
        ? raw.hosts.map(String).join(',')
        : String(raw.hosts ?? 'all'),
      gatherFacts: gather ?? this.config?.gathering !== 'explicit',
      gatherParams,
      become: scope.become,
      keywords: scope.keywords,
      timeout: scope.timeout,
      ignoreUnreachable: scope.ignoreUnreachable,
      ...(batches && batches.length > 1
        ? { batches: batches.join(', ') }
        : {
            serial: typeof serial === 'number' || typeof serial === 'string' ? serial : undefined,
          }),
      maxFailPercentage: asPercent(raw.max_fail_percentage),
      anyErrorsFatal: asBool(raw.any_errors_fatal),
      collections: this.collections,
      vars: isMapping(raw.vars) ? (toValue(raw.vars) as Record<string, unknown>) : {},
      varsFiles: await this.varsFiles(raw.vars_files, dir),
      varsPrompt: prompts.filter(isMapping).map((p) => ({
        name: String(p.name ?? ''),
        private: asBool(p.private) ?? true,
        ...(p.default !== undefined ? { default: toValue(p.default) } : {}),
        ...(typeof p.prompt === 'string' ? { prompt: p.prompt } : {}),
      })),
      preTasks: await section('pre_tasks'),
      roles: await this.playRoles(raw.roles, scope, path),
      tasks: await section('tasks'),
      postTasks: await section('post_tasks'),
      handlers: await section('handlers'),
      dropped: [...new Set([...dropped, ...scope.dropped])],
      sets: [],
      unread: [],
      roleVars: {},
      repeated: await this.repeated(raw.roles, dir),
      origin,
    };
    form.sets = this.sets;
    form.unread = [...new Set(this.unread)];
    form.roleVars = this.roleVars;
    return form;
  }

  /**
   * Roles named twice alike under `roles:`, there or as a dependency: Ansible runs each once. The
   * role step runs the dependencies of its own role, so in a flow every one of them runs again.
   */
  private async repeated(value: Plain | undefined, dir: string): Promise<string[]> {
    const times = new Map<string, { name: string; n: number }>();
    const often = new Set<string>();
    const visit = async (name: string, params: string, above: string[]): Promise<void> => {
      if (above.includes(name) || above.length > 8) return;
      const id = `${name} ${params}`;
      const seen = times.get(id);
      times.set(id, { name, n: (seen?.n ?? 0) + 1 });
      const info = await this.roleInfo(name, dir);
      if (info.often) often.add(name);
      for (const d of info.needs ?? []) await visit(d.name, d.params, [...above, name]);
    };
    for (const entry of Array.isArray(value) ? value : []) {
      const { name, params } = roleEntry(entry);
      if (name) await visit(name, params, []);
    }
    return [...times.values()].filter((t) => t.n > 1 && !often.has(t.name)).map((t) => t.name);
  }

  /** A lookup with a relative path starts from another folder in the flow, and its file is missing. */
  private lookups(value: unknown, where: string): void {
    const text = JSON.stringify(value ?? null);
    const found = [LOOKUP, LOOKUP_IN].flatMap((re) => [...text.matchAll(re)].map((m) => m[1]));
    if (found.length)
      this.notes.push(
        `${where} reads ${[...new Set(found)].join(', ')} in a lookup. The path starts from the folder of the source there, and the flow runs from another one: write the same lookup in the step that needs it, with afd_repo_root ~ '/<path in the repository>' for the path.`,
      );
  }

  /** Notes the `vars` and loop names of a task, block or include. */
  private varsOf(raw: PlainMap, origin: Origin): void {
    const by = `vars in ${place(origin)}`;
    if (isMapping(raw.vars))
      for (const name of Object.keys(raw.vars)) this.sets.push({ name, kind: 'vars', by });
    if (isMapping(raw.loop_control))
      for (const k of ['loop_var', 'index_var'])
        if (typeof raw.loop_control[k] === 'string')
          this.sets.push({ name: raw.loop_control[k], kind: 'vars', by });
  }

  /** What one task sets for its host: register, set_fact, include_vars. */
  private async setsOf(
    raw: PlainMap,
    module: string,
    value: unknown,
    dir: string,
    origin: Origin,
  ): Promise<{ sets: SetVar[]; unread: string[] }> {
    const sets: SetVar[] = [];
    const unread: string[] = [];
    const add = (name: string, what: string) =>
      sets.push({ name, kind: 'host', by: `${what} in ${place(origin)}` });
    const short = shortName(module);
    if (typeof raw.register === 'string' && raw.register) add(raw.register, 'register');
    if (short === 'set_fact')
      for (const k of Object.keys(moduleArgs(module, value, raw.args)))
        if (isTemplated(k)) unread.push(`set_fact with a templated name in ${place(origin)}`);
        else if (k !== 'cacheable') add(k, 'set_fact');
    if (short === 'include_vars') {
      const args = moduleArgs(module, value, raw.args);
      const file = args.file ?? args._raw_params;
      if (typeof args.name === 'string') add(args.name, 'include_vars');
      else {
        const data =
          typeof file === 'string' && !isTemplated(file) && !args.dir
            ? await this.varsFileFor(file, dir)
            : undefined;
        if (data) for (const k of Object.keys(data)) add(k, 'include_vars');
        else unread.push(`include_vars in ${place(origin)}`);
      }
    }
    return { sets, unread };
  }

  /** The file an include_vars names, where Ansible looks: vars/ first, a role's folder too. */
  private async varsFileFor(file: string, dir: string): Promise<PlainMap | undefined> {
    if (this.opts.pasted) return undefined;
    const inRole = /(^|\/)(tasks|handlers)$/.test(dir) ? [dirname(dir)] : [];
    for (const base of [...inRole, dir])
      for (const path of [join(base, 'vars', file), join(base, file)]) {
        const text = await this.io.read(path);
        if (text === undefined || isVaultFile(text)) continue;
        const { value } = parseAnsible(text);
        return isMapping(value) ? value : undefined;
      }
    return undefined;
  }

  /** The `roles:` section: strings or maps with role/name, vars, keywords and old-style vars. */
  private async playRoles(value: Plain | undefined, scope: Scope, path: string): Promise<Item[]> {
    const out: Item[] = [];
    for (const entry of Array.isArray(value) ? value : []) {
      const raw: PlainMap = isMapping(entry) ? entry : { role: entry as Plain };
      const name = String(raw.role ?? raw.name ?? '');
      if (!name) continue;
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw))
        if (!['role', 'name'].includes(k) && !isTaskKey(k)) params[k] = toValue(v);
      if (isMapping(raw.vars)) Object.assign(params, toValue(raw.vars));
      out.push(
        await this.role(name, params, { ...raw, vars: null } as PlainMap, scope, path, {
          path,
          line: lineOf(entry),
        }),
      );
    }
    return out;
  }

  /** AFD-562: Ansible does not run a file with such a key; to go on without it is a guess. */
  private refused(keys: string[], where: string, so: string): void {
    const one = keys.length === 1;
    const old = keys.some((k) => /^(sudo|su)(_user)?$/.test(k)) ? ' (sudo and su are become)' : '';
    this.notes.push(
      `${where} has ${keys.join(', ')}, ${one ? 'a key' : 'keys'} Ansible does not know there${old}: it refuses such a file. Left out here, so ${so}: correct the file and ${this.opts.pasted ? 'paste' : 'import'} again, or check what it means${so.includes('off') ? ' and switch on' : ''}.`,
    );
  }

  async items(
    list: Plain[],
    scope: Scope,
    dir: string,
    playDir: string,
    file: string,
    depth = 0,
  ): Promise<Item[]> {
    const out: Item[] = [];
    for (const raw of list) {
      if (!isMapping(raw)) continue;
      const item = await this.item(raw, scope, dir, playDir, file, depth);
      if (item) out.push(item);
    }
    return out;
  }

  private async item(
    raw: PlainMap,
    above: Scope,
    dir: string,
    playDir: string,
    file: string,
    depth: number,
  ): Promise<Item | undefined> {
    const origin = { path: file, line: lineOf(raw) };
    const name = typeof raw.name === 'string' ? raw.name : '';
    const found = moduleOf(raw);
    const refused = Object.keys(raw).filter((k) =>
      Array.isArray(raw.block) ? !BLOCK_KEYS.has(k) : !isTaskKey(k) && k !== found?.module,
    );
    const scope: Scope = refused.length ? { ...above, strange: true } : above;
    if (refused.length)
      this.refused(
        refused,
        `${place(origin)}: ${name || (raw.block ? 'a block' : 'a task')}`,
        raw.block ? 'its steps are switched off' : 'it is switched off',
      );
    this.varsOf(raw, origin);
    const { block: _b, rescue: _r, always: _a, ...rest } = raw;
    this.lookups(rest, `${place(origin)}: ${name || 'a task'}`);
    if (Array.isArray(raw.block)) {
      const inner = narrow(scope, raw, 'block');
      const list = async (key: string) =>
        this.items(
          Array.isArray(raw[key]) ? (raw[key] as Plain[]) : [],
          inner,
          dir,
          playDir,
          file,
          depth,
        );
      return {
        kind: 'block',
        name,
        items: await list('block'),
        rescue: await list('rescue'),
        always: await list('always'),
        origin,
      };
    }
    if (!found) {
      this.notes.push(`${file}:${origin.line ?? '?'}: a task without a module was skipped.`);
      return undefined;
    }
    const short = shortName(found.module);
    const { keywords, dropped } = taskKeywords(scope, raw);
    if (found.local) keywords.delegate_to = 'localhost';
    const loopFiles = await this.loopFiles(keywords, short, dir, playDir);
    const tags = [...scope.tags, ...asList(raw.tags)];
    if (INCLUDES.has(short))
      return this.include(
        raw,
        found.value,
        name,
        keywords,
        tags,
        dir,
        playDir,
        origin,
        scope,
        depth,
        short === 'import_tasks',
        loopFiles,
      );
    if (ROLE_INCLUDES.has(short)) {
      const args = moduleArgs(found.module, found.value, raw.args);
      const roleName = String(args.name ?? '');
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(args)) if (k !== 'name' && k !== 'apply') params[k] = v;
      if (isMapping(raw.vars)) Object.assign(params, toValue(raw.vars));
      const apply = isMapping(args.apply) ? (args.apply as PlainMap) : {};
      const role = await this.role(
        roleName,
        params,
        { ...raw, ...apply, vars: null } as PlainMap,
        scope,
        file,
        origin,
        short === 'import_role' && asBool(args.public) !== false,
      );
      if (short === 'include_role' && asBool(args.public))
        this.unread.push(`include_role with public in ${place(origin)}`);
      role.name = name || role.name;
      if (loopFiles.length) role.files = loopFiles;
      return role;
    }
    if (short === 'meta') {
      return { kind: 'meta', name, action: String(found.value ?? '').trim(), keywords, origin };
    }
    const params = moduleArgs(found.module, found.value, raw.args);
    if (typeof found.value === 'string' && !splitArgs(found.value))
      this.notes.push(
        `${place(origin)}: a quote or a template in the text of ${found.module} is not closed, so Ansible does not run the source. The step has the text as it is written: check it.`,
      );
    const own = await this.setsOf(raw, found.module, found.value, dir, origin);
    this.sets.push(...own.sets);
    this.unread.push(...own.unread);
    const fqcn =
      builtinFqcn(found.module) ?? this.opts.resolveModule?.(found.module, this.collections);
    const become = asBool(raw.become) ?? scope.become;
    const timeout = asIntOrTemplate(raw.timeout) ?? scope.timeout;
    const until = [raw.until ?? []].flat();
    return {
      kind: 'task',
      name,
      module: found.module,
      ...(fqcn ? { fqcn } : {}),
      params,
      keywords,
      ...(typeof raw.register === 'string' && raw.register ? { register: raw.register } : {}),
      notify: raw.notify === undefined ? (scope.notify ?? []) : names(raw.notify),
      listen: names(raw.listen),
      tags,
      ...(become !== undefined ? { become } : {}),
      ...(timeout ? { timeout } : {}),
      ...(asIntOrTemplate(raw.retries) !== undefined
        ? { retries: asIntOrTemplate(raw.retries) }
        : {}),
      ...(asIntOrTemplate(raw.delay) !== undefined ? { delay: asIntOrTemplate(raw.delay) } : {}),
      ...(until.length
        ? {
            until:
              until.length === 1
                ? String(until[0])
                : until.map((u) => `(${String(u)})`).join(' and '),
          }
        : {}),
      ...((asBool(raw.ignore_unreachable) ?? scope.ignoreUnreachable)
        ? { ignoreUnreachable: true }
        : {}),
      dropped: [
        ...dropped,
        ...(raw.retries !== undefined && asIntOrTemplate(raw.retries) === undefined
          ? ['retries']
          : []),
        ...(raw.delay !== undefined && asIntOrTemplate(raw.delay) === undefined ? ['delay'] : []),
      ],
      ...(scope.strange ? { strange: true } : {}),
      files: [...(await this.localFiles(found.module, params, dir, playDir)), ...loopFiles],
      origin,
    };
  }

  /** Where Ansible would find the local files a task names, searched as it does. */
  private async localFiles(
    module: string,
    params: Record<string, unknown>,
    dir: string,
    playDir: string,
  ): Promise<LocalFile[]> {
    const short = shortName(module).replace(/^ansible\.windows\./, '');
    if (short === 'include_vars' && typeof params.dir === 'string') {
      // From the task file's folder; in a role from the role's, then its vars/.
      const written = params.dir;
      if (written.startsWith('/') || FROM_FOLDER.test(written)) return [];
      if (templateAt(written) >= 0) return [{ param: 'dir', written, templated: true }];
      const role = dirname(dir);
      const inRole = /(^|\/)(tasks|handlers)$/.test(dir)
        ? [join(role, written), join(role, 'vars', written)]
        : [];
      for (const path of [...inRole, join(dir, written)])
        if (await this.folder(path)) return [{ param: 'dir', written, path }];
      return [{ param: 'dir', written }];
    }
    const spec = LOCAL_FILES[short];
    if (!spec || asBool(params.remote_src)) return [];
    let written = params[spec.param];
    if (short === 'script' && typeof written === 'string')
      written = /^\s*(?:(["'])(.*?)\1|(\S+))/s.exec(written)?.slice(2).find(Boolean);
    if (typeof written !== 'string' || !written || written.startsWith('/')) return [];
    // `configs/{{ inventory_hostname }}.cfg`: the folder says where.
    const template = templateAt(written);
    const end = template < 0 ? written.length : written.lastIndexOf('/', template);
    if (end < 1 || FROM_FOLDER.test(written)) return [];
    // AFD-293: a role's task file finds templates/ and files/ in the role's folder first.
    const inRole = /(^|\/)(tasks|handlers)$/.test(dir) ? [dirname(dir)] : [];
    const bases = [...new Set([...inRole, dir, playDir])];
    // A network module looks in the role or beside the play, not beside a file of tasks, and in
    // templates/ of the folder the run starts in: the repository root.
    const role = inRole[0] !== playDir ? inRole[0] : undefined;
    const network = [
      ...(role === undefined ? [] : [join(role, 'templates', written), join(dir, written)]),
      ...(role === undefined ? [join(playDir, 'templates', written)] : []),
      join('templates', written),
      ...(role === undefined ? [] : [join(role, written), join(playDir, 'templates', written)]),
      join(playDir, written),
    ];
    const candidates =
      spec === NETWORK_FILE
        ? network
        : bases.flatMap((b) => [join(b, spec.sub, written), join(b, written)]);
    if (template >= 0) {
      const found: string[] = [];
      for (const path of new Set(candidates))
        if (await this.folder(path.slice(0, path.lastIndexOf('/', templateAt(path)))))
          found.push(path);
      // Of two folders the first: a host without a file there fails, and never gets the other one.
      const where = found[0] ? { path: found[0] } : { templated: true };
      return [{ param: spec.param, written, ...where, ...(found[1] ? { also: found[1] } : {}) }];
    }
    for (const path of candidates)
      if (await this.beside(path)) return [{ param: spec.param, written, path }];
    return [{ param: spec.param, written }];
  }

  /** Whether a folder named relative to the source is there. */
  private async folder(path: string): Promise<boolean> {
    return !this.opts.pasted && (await this.io.list(path)).length > 0;
  }

  /**
   * A loop over local files (`with_fileglob`, `with_first_found`, `with_file`) starts from the
   * folder of the source: the paths found are written from the repository root, in place. What was
   * not found is returned, to be said: a glob that finds nothing is no failure, only a step that
   * does nothing.
   */
  private async loopFiles(
    keywords: Record<string, unknown>,
    module: string,
    dir: string,
    playDir: string,
  ): Promise<LocalFile[]> {
    const param = Object.keys(FILE_LOOPS).find((k) => keywords[k] !== undefined);
    if (!param) return [];
    const inRole = /(^|\/)(tasks|handlers)$/.test(dir) ? [dirname(dir)] : [];
    const bases = [...new Set([...inRole, dir, playDir])];
    const missing: LocalFile[] = [];
    const first = param === 'with_first_found';
    const sub = first
      ? `${['template', 'var'].find((k) => module.includes(k)) ?? 'file'}s`
      : (FILE_LOOPS[param] as string);
    /** Where a relative path may be, in the order Ansible looks: the ones there now. */
    const places = async (path: string): Promise<string[]> => {
      const out: string[] = [];
      for (const place of bases.flatMap((b) => [join(b, sub, path), join(b, path)])) {
        const at = templateAt(place);
        const folder = dirname(at < 0 ? place : `${place.slice(0, at)}x`);
        const there =
          at >= 0 || (param === 'with_fileglob' && path.includes('/'))
            ? await this.folder(folder)
            : param === 'with_fileglob'
              ? (await this.io.list(folder)).some((e) => !e.dir && globbed(basename(place), e.name))
              : param === 'with_filetree'
                ? await this.folder(place)
                : await this.beside(place);
        if (there && !this.opts.pasted) out.push(place);
      }
      return out;
    };
    const own = (path: string) => path.startsWith('/') || FROM_FOLDER.test(path);

    const one = async (value: unknown): Promise<unknown> => {
      if (Array.isArray(value)) return Promise.all(value.map(one));
      if (typeof value !== 'string' || !value || own(value)) return value;
      const at = templateAt(value);
      const found = at === 0 ? [] : await places(value);
      if (found[0] && (at < 0 || found.length === 1)) return fromRoot(found[0]);
      missing.push({ param, written: value, ...(at < 0 ? {} : { templated: true }) });
      return value;
    };

    // Every file in every folder it may be in, in Ansible's order; one that is not there is normal.
    const term = async (value: unknown): Promise<unknown> => {
      if (Array.isArray(value)) return Promise.all(value.map(term));
      const map = isMapping(value) ? value : undefined;
      if (!map && typeof value !== 'string') return value;
      const split = (v: unknown, by: RegExp) =>
        [v ?? []]
          .flat()
          .map(String)
          .flatMap((x) => (templateAt(x) < 0 ? x.split(by) : [x]))
          .filter(Boolean);
      const files = split(map ? map.files : value, /[,;]/);
      const paths = map ? split(map.paths, /[,:;]/) : [];
      const search = paths.length
        ? paths.flatMap((p) => files.map((f) => (f.startsWith('/') ? f : join(p, f))))
        : files;
      if (!search.some((path) => !own(path))) return value;
      const out: string[] = [];
      let any = false;
      for (const path of search) {
        const found = own(path) || /^\{\{[^}]*\}\}$/.test(path) ? [] : await places(path);
        any ||= found.length > 0;
        out.push(...found.map(fromRoot));
        // A value that turns out to be a whole path is used as it is.
        if (!found.length || path.startsWith('{')) out.push(path);
      }
      if (any) return map ? { ...map, paths: undefined, files: out } : out;
      const written = search.find((path) => !own(path)) as string;
      missing.push({ param, written, ...(templateAt(written) < 0 ? {} : { templated: true }) });
      return value;
    };
    keywords[param] = JSON.parse(JSON.stringify(await (first ? term : one)(keywords[param])));
    return missing;
  }

  private async varsFiles(value: Plain | undefined, dir: string): Promise<VarsFile[]> {
    const out: VarsFile[] = [];
    for (const entry of Array.isArray(value) ? value : []) {
      // A list in the list: the first of its files that is there.
      const names = (Array.isArray(entry) ? entry : [entry]).filter((f) => typeof f === 'string');
      if (!names.length) continue;
      let file = names.join(' or ');
      let path: string | undefined;
      for (const name of names) {
        if (isTemplated(name) || name.startsWith('/')) break;
        if (!(await this.beside(join(dir, name)))) continue;
        file = name;
        path = join(dir, name);
        break;
      }
      if (!path && names.some((f) => isTemplated(f) || f.startsWith('/'))) {
        this.unread.push(`vars file ${file}`);
        out.push({ file, keys: [], ...(names.length > 1 ? { several: true } : {}) });
        continue;
      }
      const data = path ? await this.readYaml(path) : undefined;
      if (isMapping(data))
        for (const name of Object.keys(data))
          this.sets.push({ name, kind: 'host', by: `vars file ${path}` });
      else this.unread.push(`vars file ${file}`);
      out.push({
        file,
        ...(data !== undefined ? { path } : {}),
        ...(!path && names.length > 1 ? { several: true } : {}),
        keys: isMapping(data) ? Object.keys(data) : [],
      });
    }
    return out;
  }

  private async include(
    raw: PlainMap,
    value: unknown,
    name: string,
    keywords: Record<string, unknown>,
    tags: string[],
    dir: string,
    playDir: string,
    origin: Origin,
    scope: Scope,
    depth: number,
    /** import_tasks: static; include_tasks (and the old include): dynamic (AFD-149). */
    isStatic = false,
    files: LocalFile[] = [],
  ): Promise<IncludeForm> {
    const args = moduleArgs('include_tasks', value, raw.args);
    const target = String(args.file ?? args._raw_params ?? '').trim();
    // AFD-527: what the play, the blocks and `apply` hand to the tasks of a file not read in.
    const apply = !isStatic && isMapping(args.apply) ? (args.apply as PlainMap) : undefined;
    const { when: _w, tags: _t, vars: _v, ...own } = raw;
    const handed = narrow(
      { ...scope, keywords: {}, when: [], tags: [] },
      isStatic ? own : (apply ?? {}),
      'block',
    );
    const left = [
      ...(handed.when.length ? ["apply's when"] : []),
      ...(handed.notify?.length ? ['notify'] : []),
      ...(handed.ignoreUnreachable ? ['ignore_unreachable'] : []),
      ...handed.dropped,
    ];
    const { become } = handed;
    const form: IncludeForm = {
      kind: 'include',
      name,
      file: target,
      keywords: overKeywords(keywords, handed.keywords),
      tags,
      ...(become !== undefined ? { become } : {}),
      ...(handed.timeout ? { timeout: handed.timeout } : {}),
      ...(left.length ? { dropped: left } : {}),
      ...(scope.strange ? { strange: true } : {}),
      ...(files.length ? { files } : {}),
      origin,
    };
    if (isMapping(raw.vars)) form.vars = toValue(raw.vars) as Record<string, unknown>;
    if (!target || isTemplated(target)) {
      form.dynamic = 'its file name is templated';
      this.unread.push(`${target || 'an include'} in ${place(origin)}`);
      return form;
    }
    // AFD-179: the file is found first, so an include that cannot be read in can still run it.
    const candidates = [...new Set([join(dir, target), join(playDir, target)])];
    let path: string | undefined;
    for (const c of candidates)
      if (await this.beside(c)) {
        path = c;
        break;
      }
    const runAsIs = async (why: string) => {
      form.dynamic = why;
      this.unread.push(`${target} in ${place(origin)}`);
      if (path) {
        form.path = path;
        form.portability = await this.portability(path, playDir);
      }
      return form;
    };
    if (keywords.loop !== undefined || Object.keys(keywords).some((k) => k.startsWith('with_')))
      return runAsIs('it runs in a loop');
    if (depth >= 8) return runAsIs('includes nest deeper than 8');
    if (path && this.including.includes(path)) {
      this.cyclic.add(path);
      return runAsIs(`${path} includes itself`);
    }
    for (const p of path ? [path] : []) {
      const data = await this.readYaml(p, true);
      if (data === undefined) break;
      form.path = p;
      // import_tasks: its keywords reach every task in the file. include_tasks (AFD-149): its own
      // `when` is checked once and its tags select the include itself; only its vars and `apply`
      // (keywords for the tasks inside) reach them.
      let inner: Scope;
      if (isStatic) inner = narrow(scope, raw, 'block');
      else {
        const base = narrow(
          scope,
          (raw.vars !== undefined ? { vars: raw.vars } : {}) as PlainMap,
          'block',
        );
        inner = isMapping(args.apply) ? narrow(base, args.apply as PlainMap, 'block') : base;
        // One host runs the include, so only that one runs the file.
        if (keywords.run_once !== undefined)
          inner.keywords = { ...inner.keywords, run_once: keywords.run_once };
        // AFD-494: an include Ansible skips never runs its file, so its steps are skipped too.
        if (asList(raw.tags).includes('never')) inner = narrow(inner, { tags: ['never'] }, 'block');
        if (raw.when !== undefined)
          form.when = (Array.isArray(raw.when) ? raw.when : [raw.when]).map((w) =>
            toValue(w as Plain),
          );
      }
      this.including.push(p);
      const items = await this.items(
        Array.isArray(data) ? data : [],
        inner,
        dirname(p),
        playDir,
        p,
        depth + 1,
      );
      this.including.pop();
      // A file that includes itself, here or deeper, runs as include_tasks: a copy read in one
      // level deep would not run as the source does.
      if (this.cyclic.has(p)) return runAsIs(`${p} includes itself`);
      form.items = items;
      form.keywords = {};
      return form;
    }
    form.dynamic = `${candidates[0]} was not found`;
    this.unread.push(`${target} in ${place(origin)}`);
    return form;
  }

  /**
   * AFD-177: why a task file would not work from generated/: it reads playbook_dir, or includes a
   * file Ansible finds only next to the playbook (not next to the file itself), or gives a network
   * module one, which is looked for only there.
   */
  private async portability(path: string, playDir: string): Promise<string[]> {
    const text = (await this.io.read(path)) ?? '';
    const found: string[] = [];
    if (/\bplaybook_dir\b/.test(text)) found.push('reads playbook_dir');
    const data = await this.readYaml(path);
    const nested = new Set<string>();
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (isMapping(v))
        for (const [k, x] of Object.entries(v)) {
          if (INCLUDES.has(shortName(k))) {
            const f = typeof x === 'string' ? x : isMapping(x) ? (x.file ?? x._raw_params) : '';
            if (typeof f === 'string' && f && !isTemplated(f) && !f.startsWith('/'))
              nested.add(f.trim());
          } else {
            const src = LOCAL_FILES[shortName(k)] === NETWORK_FILE && localFileOf(k, x)?.path;
            if (src) found.push(`names ${src} relative to the playbook`);
            walk(x);
          }
        }
    };
    walk(data);
    for (const f of nested)
      if (
        !(await exists(this.io, join(dirname(path), f))) &&
        (await exists(this.io, join(playDir, f)))
      )
        found.push(`includes ${f} relative to the playbook`);
    return found;
  }

  private async role(
    name: string,
    params: Record<string, unknown>,
    raw: PlainMap,
    scope: Scope,
    file: string,
    origin: Origin,
    /** Under `roles:` or import_role: the play's other tasks see the role's vars. */
    exported = true,
  ): Promise<RoleForm> {
    // Role variables are params; every other keyword applies to the role's tasks.
    const { keywords, dropped } = taskKeywords(scope, raw);
    delete keywords.vars;
    const info = await this.roleInfo(name, dirname(file));
    // AFD-490: the role's vars, what it was passed and what its tasks set, against the play's vars.
    const from = { by: `role ${name}`, kind: 'role' } as const;
    for (const k of Object.keys({ ...info.vars, ...params })) this.sets.push({ name: k, ...from });
    this.sets.push(...info.sets);
    this.unread.push(...info.unread);
    if (exported) Object.assign(this.roleVars, info.vars);
    const tags = [...scope.tags, ...asList(raw.tags)];
    const become = asBool(raw.become) ?? scope.become;
    const timeout = asIntOrTemplate(raw.timeout) ?? scope.timeout;
    const left = [
      ...dropped,
      ...((raw.notify === undefined ? scope.notify : names(raw.notify))?.length ? ['notify'] : []),
      ...((asBool(raw.ignore_unreachable) ?? scope.ignoreUnreachable)
        ? ['ignore_unreachable']
        : []),
    ];
    return {
      kind: 'role',
      name: name.includes('/') ? basename(name) : name,
      ref: name.includes('/') && info.dir ? basename(info.dir) : name,
      ...(info.dir ? { dir: info.dir } : {}),
      onRolesPath: info.onRolesPath,
      params,
      keywords,
      tags,
      ...(become !== undefined ? { become } : {}),
      ...(timeout ? { timeout } : {}),
      ...(info.split && !params.tasks_from ? { split: info.split } : {}),
      outputs: info.outputs,
      ...(info.handlers ? { handlers: true } : {}),
      dropped: left,
      ...(scope.strange ? { strange: true } : {}),
      origin,
    };
  }

  /** Where a role lives, whether runs find it, its split and what it registers. */
  roleInfo(name: string, fromDir: string): Promise<RoleInfo> {
    const key = `${fromDir}|${name}`;
    let found = this.roles.get(key);
    if (!found) {
      found = this.findRole(name, fromDir);
      this.roles.set(key, found);
    }
    return found;
  }

  private async findRole(name: string, fromDir: string): Promise<RoleInfo> {
    const parts = name.split('.');
    const cfgRoles = this.config?.rolesPath ?? [];
    let candidates: { dir: string; onRolesPath: boolean }[];
    if (!name.includes('/') && parts.length === 3) {
      const [ns, coll, role] = parts;
      const bases = [
        'collections',
        ...(this.config?.collectionsPath ?? []).map((p) => normalize(p)),
      ];
      candidates = [...new Set([...bases, join(fromDir, 'collections')])].map((b) => ({
        dir: join(b, 'ansible_collections', ns ?? '', coll ?? '', 'roles', role ?? ''),
        onRolesPath: true,
      }));
    } else {
      // Ansible's order: roles/ next to the playbook, then roles_path, then the playbook's folder.
      // AFS-210: runs add the repository's top roles/ to roles_path, so a role there is found.
      candidates = [
        { dir: join(fromDir, 'roles', name), onRolesPath: !fromDir || fromDir === '.' },
        ...cfgRoles.map((p) => ({ dir: join(p, name), onRolesPath: true })),
        { dir: join('roles', name), onRolesPath: true },
        { dir: join(fromDir, name), onRolesPath: false },
      ];
    }
    for (const c of candidates) {
      for (const main of ['tasks/main.yml', 'tasks/main.yaml', 'meta/main.yml'])
        if (await exists(this.io, join(c.dir, main))) {
          const onRolesPath = c.onRolesPath || cfgRoles.includes(dirname(c.dir));
          const own = join(c.dir, 'handlers', 'main');
          const handlers =
            (await exists(this.io, `${own}.yml`)) || (await exists(this.io, `${own}.yaml`));
          return {
            dir: c.dir,
            onRolesPath,
            ...(await this.roleTasks(c.dir, name)),
            ...(handlers ? { handlers } : {}),
          };
        }
    }
    // A collection role not in the repository is still bound by name: the EE may have it.
    return {
      onRolesPath: parts.length === 3,
      outputs: [],
      vars: {},
      sets: [],
      unread: [`role ${name}`],
    };
  }

  /** AFD-490: vars/main of a role (a file or a folder); undefined when a part cannot be read. */
  private async roleMainVars(dir: string): Promise<Record<string, unknown> | undefined> {
    const base = join(dir, 'vars', 'main');
    const files = [`${base}.yml`, `${base}.yaml`];
    const found: string[] = [];
    for (const f of files) if (!found.length && (await exists(this.io, f))) found.push(f);
    if (!found.length)
      for (const e of await this.io.list(base))
        if (e.dir) return undefined;
        else if (/\.ya?ml$/.test(e.name)) found.push(join(base, e.name));
    const out: Record<string, unknown> = {};
    for (const f of found.sort()) {
      const text = await this.io.read(f);
      if (text === undefined || isVaultFile(text)) return undefined;
      const { value } = parseAnsible(text);
      if (isMapping(value)) Object.assign(out, toValue(value));
      else if (value !== null) return undefined;
    }
    return out;
  }

  /**
   * A split role (main only includes literal files), the variables its tasks set, and (AFD-490)
   * the variables of its own and what could not be read.
   */
  private async roleTasks(
    dir: string,
    role: string,
  ): Promise<Omit<RoleInfo, 'dir' | 'onRolesPath'>> {
    const tasksDir = join(dir, 'tasks');
    const vars = await this.roleMainVars(dir);
    const sets: SetVar[] = [];
    const unread: string[] = vars ? [] : [`the vars of role ${role}`];
    let needs: RoleInfo['needs'];
    let often = false;
    let depends = false;
    for (const meta of ['meta/main.yml', 'meta/main.yaml']) {
      const text = await this.io.read(join(dir, meta));
      const value = text === undefined ? undefined : parseAnsible(text).value;
      if (isMapping(value) && asBool(value.allow_duplicates)) often = true;
      if (isMapping(value) && Array.isArray(value.dependencies) && value.dependencies.length) {
        depends = true;
        unread.push(`the roles ${role} depends on`);
        needs = value.dependencies.map(roleEntry).filter((d) => d.name);
      }
    }
    const outputs = new Set<string>();
    const seen = new Set<string>();
    const walk = async (path: string, depth: number): Promise<Plain[] | undefined> => {
      if (seen.has(path) || depth > 4) return undefined;
      seen.add(path);
      const text = await this.io.read(path);
      const { value } =
        text === undefined || isVaultFile(text) ? { value: undefined } : parseAnsible(text);
      if (!Array.isArray(value)) {
        if (value !== null) unread.push(`${path}`);
        return undefined;
      }
      const visit = async (list: Plain[]) => {
        for (const t of list) {
          if (!isMapping(t)) continue;
          if (typeof t.register === 'string') outputs.add(t.register);
          if (isMapping(t.vars))
            for (const name of Object.keys(t.vars))
              sets.push({ name, kind: 'vars', by: `role ${role}` });
          for (const b of ['block', 'rescue', 'always'])
            if (Array.isArray(t[b])) await visit(t[b] as Plain[]);
          const m = moduleOf(t);
          const short = m ? shortName(m.module) : '';
          if (m) {
            const own = await this.setsOf(t, m.module, m.value, dirname(path), { path });
            sets.push(...own.sets);
            unread.push(...own.unread);
          }
          if (ROLE_INCLUDES.has(short)) unread.push(`the roles ${role} runs`);
          if (m && short === 'set_fact')
            for (const k of Object.keys(moduleArgs(m.module, m.value, t.args)))
              if (k !== 'cacheable') outputs.add(k);
          const target = INCLUDES.has(short)
            ? typeof m?.value === 'string'
              ? m.value
              : (m?.value as PlainMap)?.file
            : undefined;
          if (typeof target === 'string' && !isTemplated(target))
            await walk(join(dirname(path), target), depth + 1);
          else if (INCLUDES.has(short)) unread.push(`task files role ${role} includes`);
        }
      };
      await visit(value);
      return value;
    };
    let mainPath = join(tasksDir, 'main.yml');
    if (!(await exists(this.io, mainPath))) mainPath = join(tasksDir, 'main.yaml');
    const main = await walk(mainPath, 0);
    // What the handlers set stays inside the role's step: not an output of it.
    const given = [...outputs].sort();
    for (const h of ['handlers/main.yml', 'handlers/main.yaml'])
      if (await exists(this.io, join(dir, h))) await walk(join(dir, h), 0);
    let split: RoleStep[] | undefined;
    // AFD-562: a role runs its dependencies each time it is run, so in one step per file they would
    // run again before every file.
    if (main && main.length >= 2 && !depends) {
      split = [];
      for (const t of main) {
        const m = isMapping(t) ? moduleOf(t) : undefined;
        const short = m ? shortName(m.module) : '';
        const target =
          typeof m?.value === 'string' ? m.value.trim() : (m?.value as PlainMap | undefined)?.file;
        const extra = isMapping(t)
          ? Object.keys(t).filter((k) => isTaskKey(k) && !['name', 'tags', 'when'].includes(k))
          : ['?'];
        if (
          !m ||
          !INCLUDES.has(short) ||
          typeof target !== 'string' ||
          isTemplated(target) ||
          extra.length
        ) {
          split = undefined;
          break;
        }
        const rel = normalize(join(dirname(mainPath.slice(tasksDir.length + 1)), target));
        split.push({
          tasksFrom: rel.replace(/\.ya?ml$/, ''),
          name:
            typeof (t as PlainMap).name === 'string'
              ? ((t as PlainMap).name as string)
              : basename(rel).replace(/\.ya?ml$/, ''),
          keywords:
            (t as PlainMap).when !== undefined
              ? { when: toValue((t as PlainMap).when as Plain) }
              : {},
          tags: asList((t as PlainMap).tags),
        });
      }
    }
    return {
      ...(split ? { split } : {}),
      ...(needs ? { needs } : {}),
      ...(often ? { often } : {}),
      outputs: given,
      vars: vars ?? {},
      sets,
      unread,
    };
  }
}

/** Reads a playbook with everything it imports and includes. */
export async function readPlaybook(
  io: SourceIO,
  path: string,
  opts: ReadOptions = {},
): Promise<ReadResult> {
  const reader = new Reader(io, opts);
  const config = await reader.loadConfig();
  const playbook = await reader.playbook(normalize(path));
  return { playbook, notes: reader.notes, files: [...reader.files], ...(config ? { config } : {}) };
}

// ---- folders -------------------------------------------------------------------------------------

/** Folders a scan never enters: tooling, generated code, and Ansible content that is not a playbook. */
const SKIP_DIRS = new Set([
  'node_modules',
  'generated',
  'out',
  'dist',
  'venv',
  'roles',
  'group_vars',
  'host_vars',
  'collections',
  'flows',
  'molecule',
  '__pycache__',
]);

const PLAY_HINT = /^[ \t]*-?[ \t]*(hosts|(ansible\.builtin\.)?import_playbook)[ \t]*:/m;

export interface FolderPlaybook {
  path: string;
  /** The first play's name, else the file name. */
  title: string;
  /** Not imported by another playbook in the folder: offered first. */
  entry: boolean;
  /** Who imports it, when not an entry. */
  importedBy?: string;
}

export interface FolderScan {
  playbooks: FolderPlaybook[];
  /** Roles under roles/ (and roles_path) with whether each is split. */
  roles: { name: string; dir: string; split: boolean }[];
  truncated: boolean;
}

/** The playbooks of a folder (and below), which ones are entries, and its roles. */
export async function scanFolder(io: SourceIO, dir: string, maxFiles = 2000): Promise<FolderScan> {
  const files: string[] = [];
  let truncated = false;
  const walk = async (d: string, depth: number) => {
    if (depth > 6) return;
    for (const e of await io.list(d)) {
      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }
      if (e.name.startsWith('.')) continue;
      const path = join(d, e.name);
      if (e.dir) {
        if (!SKIP_DIRS.has(e.name)) await walk(path, depth + 1);
      } else if (/\.ya?ml$/.test(e.name) && !e.name.endsWith('.flow.yaml')) files.push(path);
    }
  };
  await walk(normalize(dir), 0);
  const playbooks: FolderPlaybook[] = [];
  const imports = new Map<string, string>();
  for (const path of files) {
    const text = await io.read(path);
    if (text === undefined || !PLAY_HINT.test(text) || isVaultFile(text)) continue;
    const { value } = parseAnsible(text);
    if (!Array.isArray(value)) continue;
    const items = value.filter(isMapping);
    const plays = items.filter((p) => p.hosts !== undefined);
    const imported = items
      .map((p) => p.import_playbook ?? p['ansible.builtin.import_playbook'])
      .filter((f): f is string => typeof f === 'string' && !isTemplated(f));
    if (!plays.length && !imported.length) continue;
    for (const f of imported) imports.set(join(dirname(path), f), path);
    const first = plays.find((p) => typeof p.name === 'string');
    playbooks.push({
      path,
      title: typeof first?.name === 'string' ? first.name : basename(path),
      entry: true,
    });
  }
  for (const p of playbooks) {
    const by = imports.get(p.path);
    if (by) {
      p.entry = false;
      p.importedBy = by;
    }
  }
  const roles: FolderScan['roles'] = [];
  const reader = new Reader(io, {});
  const config = await reader.loadConfig();
  const roleDirs = [...new Set([join(dir, 'roles'), 'roles', ...(config?.rolesPath ?? [])])];
  for (const base of roleDirs)
    for (const e of await io.list(base))
      if (e.dir && !e.name.startsWith('.') && !roles.some((r) => r.dir === join(base, e.name))) {
        const r = await reader.roleInfo(e.name, dirname(base));
        if (r.dir) roles.push({ name: e.name, dir: r.dir, split: !!r.split });
      }
  playbooks.sort((a, b) => Number(b.entry) - Number(a.entry) || a.path.localeCompare(b.path));
  return { playbooks, roles, truncated };
}
