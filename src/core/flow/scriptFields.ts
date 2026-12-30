// What a script takes, read from its text without running it (AFD-458): the arguments a Python
// script declares with argparse, and the keys it reads from the step's inputs (AFD_INPUT). The
// binding tab offers them as inputs; Ansible Flow Server offers them when it makes an operation
// from a script. A Python function's signature is not read: it does not say how the script is
// called. Pure: text in, fields out.
import { enclosing } from './dataRefs';
import { type FlowModel, ROOT } from './model';
import { scriptParams } from './script';
import type { ContractField, ContractType, FlowNode, ImplBinding } from './types';

export interface ScriptField {
  /** The input's name (a Jinja variable name). */
  name: string;
  type: ContractType;
  /**
   * `argument`: declared with argparse, so it reaches the script on its command line (`flag`, or
   * by position). `input`: a key the script reads from the inputs' JSON.
   */
  from: 'argument' | 'input';
  /** The option as written on a command line (`--site`); absent for a positional argument. */
  flag?: string;
  /** A switch (store_true, store_false): present or absent, it takes no value. */
  switch?: boolean;
  /** For a switch: the flag is passed when the input is false (store_false). */
  whenFalse?: boolean;
  /**
   * AFD-503: the option that says no (`--no-color`, argparse's BooleanOptionalAction): the script
   * gets this one or `flag`, and neither when the input has no value.
   */
  noFlag?: string;
  /** It takes several values (nargs + or *, action append). */
  many?: boolean;
  /** The flag is written again for each value (action append), not once before them all. */
  repeat?: boolean;
  required?: boolean;
  default?: unknown;
  description?: string;
  choices?: unknown[];
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Larger scripts are not read: what is offered is a help, not a check. */
export const SCRIPT_READ_LIMIT = 256 * 1024;

/** The text of a call's parentheses starting at `open` (the index of its `(`), or undefined. */
function callBody(text: string, open: number): string | undefined {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"' || c === "'") {
      const end = stringEnd(text, i);
      if (end < 0) return undefined;
      i = end;
    } else if (c === '#') {
      const nl = text.indexOf('\n', i);
      if (nl < 0) return undefined;
      i = nl;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return undefined;
}

/** The index of the quote that ends the Python string starting at `at`, or -1. */
function stringEnd(text: string, at: number): number {
  const q = text[at] as string;
  const triple = text.startsWith(q.repeat(3), at);
  const close = triple ? q.repeat(3) : q;
  for (let i = at + close.length; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text.startsWith(close, i)) return i + close.length - 1;
    else if (!triple && text[i] === '\n') return -1;
  }
  return -1;
}

/** The arguments of a call, split at its top-level commas. */
function splitArgs(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c === '"' || c === "'") {
      const end = stringEnd(body, i);
      if (end < 0) break;
      i = end;
    } else if (c === '#') {
      const nl = body.indexOf('\n', i);
      if (nl < 0) break;
      // A comment is not part of an argument.
      body = `${body.slice(0, i)}${' '.repeat(nl - i)}${body.slice(nl)}`;
    } else if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) {
      out.push(body.slice(from, i));
      from = i + 1;
    }
  }
  out.push(body.slice(from));
  return out.map((a) => a.trim()).filter(Boolean);
}

/** A Python literal as a value: a string, a number, True, False, None, a list of those. */
function literal(src: string): { value: unknown } | undefined {
  const s = src.trim();
  const str = /^[rRbBuU]{0,2}(['"])/.exec(s);
  if (str) {
    const at = s.indexOf(str[1] as string);
    const end = stringEnd(s, at);
    if (end !== s.length - 1) return joined(s);
    const triple = s.startsWith((str[1] as string).repeat(3), at);
    const inner = s.slice(at + (triple ? 3 : 1), end - (triple ? 2 : 0));
    return { value: inner.replace(/\\(['"\\])/g, '$1').replace(/\\n/g, '\n') };
  }
  if (/^-?\d+$/.test(s)) return { value: Number(s) };
  if (/^-?\d*\.\d+$/.test(s) || /^-?\d+\.\d*$/.test(s)) return { value: Number(s) };
  if (s === 'True') return { value: true };
  if (s === 'False') return { value: false };
  if (s === 'None') return { value: null };
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('(') && s.endsWith(')'))) {
    const items = splitArgs(s.slice(1, -1)).map(literal);
    if (items.every((i) => i)) return { value: items.map((i) => i?.value) };
  }
  return undefined;
}

/** Adjacent string literals, which Python joins ("a" "b"). */
function joined(s: string): { value: unknown } | undefined {
  const parts: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (/\s/.test(s[i] ?? '')) i++;
    if (i >= s.length) break;
    if (s[i] !== '"' && s[i] !== "'") return undefined;
    const end = stringEnd(s, i);
    if (end < 0) return undefined;
    const one = literal(s.slice(i, end + 1));
    if (!one || typeof one.value !== 'string') return undefined;
    parts.push(one.value);
    i = end + 1;
  }
  return parts.length > 1 ? { value: parts.join('') } : undefined;
}

const TYPES: Record<string, ContractType> = {
  int: 'integer',
  float: 'any',
  str: 'string',
  bool: 'boolean',
};

/** One `add_argument(...)` call as a field, or undefined when it cannot be an input. */
function argumentField(body: string): ScriptField | undefined {
  const flags: string[] = [];
  const kw: Record<string, string> = {};
  for (const arg of splitArgs(body)) {
    const named = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*([\s\S]*)$/.exec(arg);
    if (named) kw[named[1] as string] = (named[2] as string).trim();
    else {
      const v = literal(arg);
      if (v && typeof v.value === 'string') flags.push(v.value);
    }
  }
  if (!flags.length) return undefined;
  const action = (literal(kw.action ?? '')?.value as string | undefined) ?? 'store';
  // What prints and exits is not an input, nor is the rest of a command line.
  if (['help', 'version', 'count'].includes(action)) return undefined;
  if (/\b(REMAINDER|PARSER)$/.test(kw.nargs ?? '')) return undefined;
  const long = flags.find((f) => f.startsWith('--'));
  const option = long ?? flags.find((f) => f.startsWith('-'));
  const dest = literal(kw.dest ?? '')?.value;
  const name = (
    typeof dest === 'string' ? dest : (option ?? (flags[0] as string)).replace(/^-+/, '')
  ).replace(/-/g, '_');
  if (!NAME.test(name)) return undefined;
  const isSwitch = action === 'store_true' || action === 'store_false';
  const yesNo = /\bBooleanOptionalAction$/.test(kw.action ?? '') && !!long;
  const nargs = literal(kw.nargs ?? '')?.value;
  const many = action === 'append' || nargs === '+' || nargs === '*' || typeof nargs === 'number';
  const choices = literal(kw.choices ?? '')?.value;
  const fallback = literal(kw.default ?? '');
  const help = literal(kw.help ?? '')?.value;
  const required = option ? literal(kw.required ?? '')?.value === true : nargs !== '?' && !many;
  return {
    name,
    type: isSwitch || yesNo ? 'boolean' : many ? 'list' : (TYPES[kw.type ?? 'str'] ?? 'string'),
    from: 'argument',
    ...(option ? { flag: option } : {}),
    ...(isSwitch ? { switch: true } : {}),
    ...(action === 'store_false' ? { whenFalse: true } : {}),
    ...(yesNo ? { noFlag: long.replace(/^--/, '--no-') } : {}),
    ...(many ? { many: true } : {}),
    ...(action === 'append' && option ? { repeat: true } : {}),
    ...(required && !isSwitch ? { required: true } : {}),
    ...(fallback && fallback.value !== null && !isSwitch ? { default: fallback.value } : {}),
    ...(typeof help === 'string' && help.trim()
      ? { description: help.replace(/%\((default|prog)\)s/g, '').trim() }
      : {}),
    ...(Array.isArray(choices) && choices.length ? { choices } : {}),
  };
}

function argparseFields(text: string): ScriptField[] {
  const out: ScriptField[] = [];
  const call = /\.add_argument\s*\(/g;
  for (let m = call.exec(text); m; m = call.exec(text)) {
    const body = callBody(text, m.index + m[0].length - 1);
    const field = body === undefined ? undefined : argumentField(body);
    if (field) out.push(field);
  }
  return out;
}

/** The variables a Python script holds the inputs in: read from AFD_INPUT, or parsed from that. */
function inputNames(text: string): string[] {
  const names = new Set<string>();
  const raw = new Set<string>();
  const assign = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]+)?=\s*(.+)$/gm;
  for (let m = assign.exec(text); m; m = assign.exec(text)) {
    const [, name, value] = m as unknown as [string, string, string];
    if (!value.includes('AFD_INPUT')) continue;
    if (/json\.loads?\s*\(/.test(value)) names.add(name);
    else raw.add(name);
  }
  // On the controller the inputs come on standard input too.
  const stdin = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*json\.load\s*\(\s*sys\.stdin\s*\)/gm;
  for (let m = stdin.exec(text); m; m = stdin.exec(text)) names.add(m[1] as string);
  for (const r of raw) {
    const parsed = new RegExp(
      `^[ \\t]*([A-Za-z_][A-Za-z0-9_]*)\\s*(?::[^=\\n]+)?=\\s*json\\.loads\\s*\\(\\s*${r}\\b`,
      'gm',
    );
    for (let m = parsed.exec(text); m; m = parsed.exec(text)) names.add(m[1] as string);
  }
  return [...names];
}

function pythonInputFields(text: string): ScriptField[] {
  const keys = new Map<string, ScriptField>();
  for (const v of inputNames(text)) {
    const read = new RegExp(
      `\\b${v}\\s*(?:\\[\\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\\1\\s*\\]|\\.get\\(\\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\\3\\s*([,)]))`,
      'g',
    );
    for (let m = read.exec(text); m; m = read.exec(text)) {
      const name = (m[2] ?? m[4]) as string;
      // `data["site"]` fails without the key: the input is needed. `.get` gets by without.
      const needed = m[2] !== undefined;
      const had = keys.get(name);
      if (!had)
        keys.set(name, { name, type: 'any', from: 'input', ...(needed && { required: true }) });
      else if (needed) had.required = true;
    }
  }
  return [...keys.values()];
}

/** Keys a shell script reads from AFD_INPUT with jq (`jq -r .site`). */
function shellInputFields(text: string): ScriptField[] {
  const keys = new Map<string, ScriptField>();
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('#') || !line.includes('AFD_INPUT') || !/\bjq\b/.test(line))
      continue;
    for (const m of line.matchAll(/(?:^|[\s'"(|])\.([A-Za-z_][A-Za-z0-9_]*)/g))
      keys.set(m[1] as string, { name: m[1] as string, type: 'any', from: 'input' });
  }
  return [...keys.values()];
}

const isPython = (path: string, text: string) =>
  /\.py$/i.test(path) || /^#!.*\bpython/.test(text.split('\n', 1)[0] ?? '');

/**
 * The fields a script takes, as far as its text says: argparse arguments first (in the order they
 * are declared), then the input keys that are not among them. Empty when nothing is found, which
 * says nothing about the script: fields are then added by hand.
 */
export function scriptFields(text: string, path: string): ScriptField[] {
  if (text.length > SCRIPT_READ_LIMIT) return [];
  const python = isPython(path, text);
  const args = python ? argparseFields(text) : [];
  const inputs = python ? pythonInputFields(text) : shellInputFields(text);
  const seen = new Set(args.map((a) => a.name));
  return [...args, ...inputs.filter((i) => !seen.has(i.name))];
}

/** The step input a field becomes. */
export function fieldInput(field: ScriptField): ContractField {
  return {
    type: field.type,
    ...(field.required ? { required: true } : {}),
    ...(field.default !== undefined ? { default: field.default } : {}),
    ...(field.description ? { description: field.description } : {}),
    // An input the script gets by without may be undefined when the step runs.
    ...(!field.required && field.default === undefined && !field.switch ? { optional: true } : {}),
  };
}

/**
 * How an argument is written on the script's command line, reading the input of its name.
 * AFD-503: one value is joined to its flag with `=`, since argparse takes a word of its own that
 * begins with a dash (`--text --dry-run`) for another option. Several values after one flag
 * cannot be joined: argparse itself takes none that begins with a dash there.
 */
export function fieldArgument(field: ScriptField): string | undefined {
  if (field.from !== 'argument') return undefined;
  const { name, flag, noFlag } = field;
  if (field.switch)
    return `{{ '${flag}' if ${field.whenFalse ? `not (${name} | default(true) | bool)` : `${name} | default(false) | bool`} else '' }}`;
  // argparse's append takes one value for each time the flag is written.
  if (field.repeat)
    return `{% for one in ${name} | default([], true) %}${flag}={{ one | string | quote }} {% endfor %}`;
  const value = noFlag
    ? `{{ '${flag}' if ${name} | bool else '${noFlag}' }}`
    : field.many
      ? `{{ ${name} | map('string') | map('quote') | join(' ') }}`
      : // `type=bool` is true for every text but the empty one, "False" included.
        field.type === 'boolean'
        ? `{{ 'true' if ${name} | bool else '' }}`
        : `{{ ${name} | string | quote }}`;
  const written = !flag || noFlag ? value : field.many ? `${flag} ${value}` : `${flag}=${value}`;
  // An optional argument with no value is left off the command line, flag and all.
  return field.required || field.default !== undefined
    ? written
    : `{% if ${name} is defined and ${name} is not none %}${written}{% endif %}`;
}

/** The word after which argparse takes everything as a positional argument, dash or not. */
const POSITIONALS = /(^|\s)--(?=\s|$)/;

/**
 * `args` with the field's argument added, unless the line already reads that input. AFD-503:
 * positional arguments go last, after a `--`, and options before it.
 */
export function withFieldArgument(
  args: string | undefined,
  field: ScriptField,
): string | undefined {
  const add = fieldArgument(field);
  const had = args?.trim() ?? '';
  if (!add) return had || undefined;
  if (field.flag && had.split(/[\s'=]+|%\}/).includes(field.flag)) return had;
  if (new RegExp(`{{\\s*${field.name}\\b`).test(had)) return had;
  const at = POSITIONALS.exec(had);
  if (!field.flag) return [had, ...(at ? [] : ['--']), add].filter(Boolean).join(' ');
  if (!at) return [had, add].filter(Boolean).join(' ');
  return [had.slice(0, at.index), add, had.slice(at.index).trim()].filter(Boolean).join(' ');
}

export type ScriptRuns = 'targets' | 'first' | 'controller' | 'once';

/** Where a script step runs and how often, from its binding (run_on and the Run once keyword). */
export function scriptRuns(impl: Pick<ImplBinding, 'params' | 'keywords'>): ScriptRuns {
  const once = (impl.keywords as Record<string, unknown> | undefined)?.run_once;
  const isOnce = once === true || (typeof once === 'string' && /^(true|yes)$/i.test(once.trim()));
  if (scriptParams(impl).run_on !== 'controller') return isOnce ? 'first' : 'targets';
  return isOnce ? 'once' : 'controller';
}

/** The same, in words. */
export const SCRIPT_RUNS_TEXT: Record<ScriptRuns, string> = {
  targets: 'It runs on each device that arrives here: the script is copied there.',
  first:
    'It runs once, on the first device that arrives here: Run once is set. The other devices go on with its result.',
  controller: 'It runs on the Ansible controller, once for each device that arrives here.',
  once: "It runs on the Ansible controller once, for all the devices that arrive here together. Its result is every device's.",
};

/** The step's hosts come in batches: its own `serial`, or a subflow around it run in batches. */
export const worksInBatches = (model: FlowModel, node: FlowNode): boolean =>
  !!node.settings?.serial ||
  enclosing(model, model.nodes.get(node.id)?.level ?? ROOT).some((s) => !!s.settings?.rolling);

/** AFD-471: the same where the hosts come in batches: Ansible's run_once is once for each batch. */
export function scriptRunsText(
  impl: Pick<ImplBinding, 'params' | 'keywords'>,
  batches: boolean,
): string {
  const runs = scriptRuns(impl);
  if (batches && runs === 'first')
    return 'It runs once per batch, on the first device of the batch: Run once is set and the devices go in batches. The other devices of the batch go on with its result.';
  if (batches && runs === 'once')
    return "It runs on the Ansible controller once per batch, for all the devices of the batch. Its result is every device's of that batch.";
  return SCRIPT_RUNS_TEXT[runs];
}

/**
 * The input that hands a run-once script the devices it runs for. Not `devices`: a flow input of
 * that name, common in flows, would be read in its place.
 */
export const DEVICES_INPUT = {
  name: 'run_hosts',
  field: {
    type: 'list',
    default: '{{ ansible_play_hosts_all }}',
    description: 'The devices this step runs for',
  } satisfies ContractField,
};
