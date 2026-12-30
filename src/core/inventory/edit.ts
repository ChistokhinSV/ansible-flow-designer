// AFD-259, AFD-260: changes to an inventory's static files (YAML and INI): hosts, groups and the
// variables written in them. Each change is the smallest edit of the text that says it: comments,
// order and layout stay. Pure: the files' text in, the changed files out; the Inventory view and
// the agents' tool (AFD-261) both write through here.
//
// What is not written as plain names is not edited: a host that is one of a range (`sw[01:10]`),
// a dynamic source, an anchor or alias. The error says so, and the file opens as text instead.
import { type Document, isMap } from 'yaml';
import {
  nodeOf,
  pairsOf,
  parseAnsible,
  parseAnsibleValue,
  plainOf,
  stringifyAnsible,
} from '../yaml/ansible';
import { deleteKey, type OpResult, renameKey, setIn } from '../yaml/ops';
import type { Path, YamlFile } from '../yaml/parse';
import type { YamlValue } from '../yaml/render';
import { YamlEditError, YamlTransaction } from '../yaml/transaction';
import { typedValue } from '../yaml/typed';
import { type Comment, lineKey, yamlComments } from './comments';
import { hostWord, iniHost, renamedWord } from './hostName';
import { expandRange, isStatic, repeatedKeys, type SourceKind } from './origins';
import { secretInLiteral, secretWord } from './secretWords';

export interface InventoryFile {
  path: string;
  kind: SourceKind;
  text: string;
}

export type InventoryOp =
  | { op: 'add_host'; host: string; group: string }
  /** Without `group`: from every group it is written in. */
  | { op: 'remove_host'; host: string; group?: string }
  | { op: 'rename_host'; host: string; to: string }
  | { op: 'move_host'; host: string; from: string; to: string }
  /** `parent`: as a child of that group. `file`: where, when several files could hold it. */
  | { op: 'add_group'; group: string; parent?: string; file?: string }
  | { op: 'remove_group'; group: string }
  | { op: 'rename_group'; group: string; to: string }
  /**
   * AFD-262: a group, with everything in it, under another parent. `from`: the parent it leaves
   * (absent: the top level); `to`: the parent it goes under (absent: the top level).
   */
  | { op: 'move_group'; group: string; from?: string; to?: string }
  /**
   * A variable written in the inventory file itself, on a host or in a group's variables. `file`:
   * in that inventory file; without it, where the value Ansible uses is written.
   */
  | {
      op: 'set_var';
      host?: string;
      group?: string;
      key: string;
      value: unknown;
      file?: string;
      /** For a host: on its line in this group and no other. */
      under?: string;
    }
  | { op: 'remove_var'; host?: string; group?: string; key: string; file?: string };

export type InventoryEdit =
  /** `note`: a sentence on the comments of a moved host that did not go with it. */
  | { ok: true; files: InventoryFile[]; note?: string }
  /** `choose`: files a new group could go to; ask, and pass one as `file`. */
  | { ok: false; error: string; choose?: string[] };

const fail = (error: string): InventoryEdit => ({ ok: false, error });

export function hostNameProblem(name: string): string | undefined {
  if (!name) return 'Enter a host name';
  if (!/^[A-Za-z0-9_.:-]+$/.test(name))
    return 'A host name has letters, digits, dots, dashes and underscores (a range is written in the file)';
  return undefined;
}

/** Ansible's rule for group names (it warns on others, and they do not work as variables). */
export function groupNameProblem(name: string): string | undefined {
  if (!name) return 'Enter a group name';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    return 'A group name has letters, digits and underscores, and does not start with a digit';
  return undefined;
}

export function varNameProblem(name: string): string | undefined {
  if (!name) return 'Enter a variable name';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    return 'A variable name has letters, digits and underscores, and does not start with a digit';
  return undefined;
}

// ---------------------------------------------------------------- INI

interface IniLine {
  raw: string;
  /** The section the line is in: its group and what it lists. */
  group: string;
  section: 'hosts' | 'children' | 'vars';
  header?: true;
  /** The host as Ansible names it, a child's name, the key of a variable line. */
  name?: string;
  /** A host's word, with its port, and that word as it is written: in quotes, perhaps. */
  word?: string;
  written?: string;
}

function iniLines(text: string): IniLine[] {
  let group = 'ungrouped';
  let section: IniLine['section'] = 'hosts';
  return text.split(/\r?\n/).map((raw): IniLine => {
    const t = raw.trim();
    const header = /^\[([^\]:]+)(?::(vars|children|hosts))?\](?!:\d)/.exec(t);
    if (header) {
      group = (header[1] as string).trim();
      section = (header[2] as IniLine['section'] | undefined) ?? 'hosts';
      return { raw, group, section, header: true };
    }
    if (!t || t.startsWith('#') || t.startsWith(';')) return { raw, group, section };
    if (section === 'hosts') return { raw, group, section, ...iniHost(t) };
    const name = section === 'vars' ? t.split('=')[0]?.trim() : t.split(/\s+/)[0];
    return { raw, group, section, name };
  });
}

/**
 * A comment after a host and its variables. Only `#` starts one there: `;` is a comment at the
 * start of a line, and after a host Ansible reads it as a (broken) variable. With the space before
 * it, if any; a `#` inside quotes or after a backslash is part of the value.
 */
function hostComment(raw: string): string {
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i] as string;
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
    } else if (c === '\\') i++;
    else if (c === '"' || c === "'") quote = c;
    else if (c === '#') return raw.slice(raw.slice(0, i).trimEnd().length);
  }
  return '';
}

const eolOf = (text: string) => (text.includes('\r\n') ? '\r\n' : '\n');

function iniJoin(lines: IniLine[], text: string): string {
  return lines.map((l) => l.raw).join(eolOf(text));
}

/** The index after the last line with content of a section; -1 when the section is not there. */
function sectionEnd(lines: IniLine[], group: string, section: IniLine['section']): number {
  let end = -1;
  lines.forEach((l, i) => {
    if (l.group === group && l.section === section && (l.header || l.name)) end = i + 1;
  });
  // Hosts before the first section have no header: the top of the file is theirs.
  if (end === -1 && group === 'ungrouped' && section === 'hosts') {
    const first = lines.findIndex((l) => l.header);
    return first === -1 ? lines.length : first;
  }
  return end;
}

/** The start of a host's line: its word as written. */
const hostPart = (l: IniLine) => l.written ?? l.name ?? '';

const line = (raw: string, like: IniLine): IniLine => ({ ...like, raw, header: undefined });

/** Adds a line to a section, making the section at the end of the file when it is not there. */
function iniAdd(
  lines: IniLine[],
  group: string,
  section: IniLine['section'],
  raw: string,
  name: string,
): IniLine[] {
  const out = [...lines];
  const end = sectionEnd(out, group, section);
  if (end >= 0) {
    out.splice(end, 0, { raw, group, section, name });
    return out;
  }
  // A file ends with one empty entry when its last line has a newline.
  while (out.length && out.at(-1)?.raw.trim() === '') out.pop();
  const title = section === 'hosts' ? `[${group}]` : `[${group}:${section}]`;
  if (out.length) out.push({ raw: '', group, section });
  out.push({ raw: title, group, section, header: true }, { raw, group, section, name });
  out.push({ raw: '', group, section });
  return out;
}

// AFD-507: Ansible reads an INI value as a Python literal when it is one: 0x1F is 31, `1,2` a list
// and True a yes, while true, no, 0644 and 23:00 are text. On a host's line it takes the quotes off
// first, so text that looks like a literal needs quotes inside the quotes there.
const PY_ATOM = String.raw`(?:[-+]*(?:0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][-+]?\d+)?[jJ]?)|None|True|False|[bBrRuU]{0,2}(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"))`;
const PY_WORD = new RegExp(`^${PY_ATOM}(?:\\s*,\\s*${PY_ATOM})*\\s*,?$`);
const PY_COLLECTION = new RegExp(`^[[{(](?:${PY_ATOM}|[\\s,:[\\]{}()])*[\\]})]$`);
const PY_COMPLEX = /^[-+.\d_eE\s]+[jJ]$/;
const pyLiteral = (text: string): boolean => {
  // Python's own comment too: `5 # five` is 5.
  const s = text.replace(/\s*#.*$/, '').trim();
  return (
    (PY_WORD.test(s) || PY_COLLECTION.test(s) || PY_COMPLEX.test(s)) && !/^0\d*[1-9]\d*$/.test(s)
  );
};

/**
 * A value on an INI line, for a host's line or a `:vars` section: plain when it can be, quoted when
 * it has spaces or a comment sign, or would be read as something else than the text it is.
 */
function iniValue(value: unknown, onHost: boolean): string | undefined {
  if (value instanceof IniWord) return value.word;
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string') return undefined;
  if (/[\r\n]/.test(value)) return undefined;
  const literal = pyLiteral(value);
  if (onHost && literal) {
    const python = `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
    return `"${python.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  }
  // Unquoted on a host's line, a backslash is dropped.
  const quote = literal || value === '' || /[\s#;"'=]/.test(value);
  return quote || (onHost && value.includes('\\')) ? JSON.stringify(value) : value;
}

/** The text inside the quotes, or undefined when `s` is not one quoted text. */
function unquoted(s: string): string | undefined {
  if (/^"(?:\\.|[^"\\])*"$/.test(s)) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return /^'(?:\\.|[^'\\])*'$/.test(s) ? s.slice(1, -1).replace(/\\(['\\])/g, '$1') : undefined;
}

/** An INI word carried as it is written, for a value this file does not read as Ansible does. */
class IniWord {
  constructor(readonly word: string) {}
}

/** `key=value` words of a host line, quotes kept together. */
function iniWords(rest: string): string[] {
  return rest.match(/(?:\\.|[^\s"'\\]+|"(?:\\.|[^"\\])*"|'[^']*')+/g) ?? [];
}

function iniHostsWritten(lines: IniLine[], host: string, group?: string): number[] {
  const out: number[] = [];
  lines.forEach((l, i) => {
    if (l.section === 'hosts' && !l.header && l.name === host && (!group || l.group === group))
      out.push(i);
  });
  return out;
}

/** The host is there only as one of a range: it has no line of its own to change. */
function inRange(names: readonly string[], host: string): string | undefined {
  return names
    .map((n) => hostWord(n).name)
    .find((n) => n !== host && (expandRange(n) ?? []).includes(host));
}

/** A port that is part of the host's name in the file is no variable to take out. */
function inName(key: string, host: string, words: readonly string[], file: string) {
  const word = key === 'ansible_port' ? words.find((w) => /:\d+["']?$/.test(w)) : undefined;
  return word
    ? { error: `The port of ${host} is written in its name (${word}) in ${file}: change it there` }
    : undefined;
}

/**
 * AFD-558: the comments after a group's last line that are the next group's (or the file's): those
 * after a blank line, and with none those right above the next title. By line.
 */
function nextComments(lines: IniLine[], group: string): Set<number> {
  const out = new Set<number>();
  for (let end = lines.length; end > 0; end--) {
    if (lines[end - 1]?.group !== group || lines[end]?.group === group) continue;
    let from = end;
    while (from > 0 && !lines[from - 1]?.name && !lines[from - 1]?.header) from--;
    const tail = lines.slice(from, end);
    const blank = tail.findIndex((l) => !l.raw.trim());
    const first = blank >= 0 ? blank + 1 : lines[end] ? 0 : tail.length;
    if (tail.slice(first).some((l) => l.raw.trim()))
      for (let i = from + first; i < end; i++) out.add(i);
  }
  return out;
}

/** Whether a file names a group: in a section of its own, or as a child of another (AFD-563). */
const iniNames = (lines: IniLine[], group: string): boolean =>
  lines.some(
    (l) => (l.header && l.group === group) || (l.section === 'children' && l.name === group),
  );

/**
 * The comment lines right above a host. Under a section's header, or at the top of the file, they
 * may be about all of it as well as its first host: `under` says so, and they stay.
 */
function above(lines: readonly IniLine[], at: number): { lines: number[]; under?: string } {
  const out: number[] = [];
  let i = at - 1;
  while (/^\s*[#;]/.test(lines[i]?.raw ?? '')) out.push(i--);
  if (!out.length || (lines[i] && !lines[i]?.header)) return { lines: out };
  return { lines: [], under: i < 0 ? 'at the top of the file' : `under [${lines[i]?.group}]` };
}

/** `comments`: a host taken out goes with the comment lines right above it. */
function iniEdit(
  file: InventoryFile,
  op: InventoryOp,
  comments = false,
): string | { error: string } {
  let lines = iniLines(file.text);
  const hostNames = (group?: string) =>
    lines
      .filter((l) => l.section === 'hosts' && l.name && (!group || l.group === group))
      .map((l) => l.name as string);
  const rangeError = (host: string, group?: string) => {
    const range = inRange(hostNames(group), host);
    return range
      ? {
          error: `${host} is written as one of the range ${range} in ${file.path}: change it in the file`,
        }
      : undefined;
  };
  switch (op.op) {
    case 'add_host': {
      const { name } = hostWord(op.host);
      if (iniHostsWritten(lines, name, op.group).length)
        return { error: `${name} is in ${op.group} already` };
      lines = iniAdd(lines, op.group, 'hosts', op.host, op.host);
      break;
    }
    case 'remove_host': {
      const at = iniHostsWritten(lines, op.host, op.group);
      if (!at.length)
        return (
          rangeError(op.host, op.group) ?? {
            error: `${op.host} is not written in ${op.group ?? file.path}`,
          }
        );
      if (comments) for (const i of [...at]) at.push(...above(lines, i).lines);
      lines = lines.filter((_, i) => !at.includes(i));
      break;
    }
    case 'rename_host': {
      const at = iniHostsWritten(lines, op.host);
      if (!at.length)
        return rangeError(op.host) ?? { error: `${op.host} is not written in ${file.path}` };
      for (const i of at) {
        const l = lines[i] as IniLine;
        const from = l.raw.length - l.raw.trimStart().length;
        const to = renamedWord(l.word ?? op.host, op.to);
        lines[i] = {
          ...l,
          name: hostWord(to).name,
          word: to,
          written: to,
          raw: `${l.raw.slice(0, from)}${to}${l.raw.slice(from + hostPart(l).length)}`,
        };
      }
      break;
    }
    case 'add_group': {
      const known = lines.some((l) => l.header && l.group === op.group);
      if (known && !op.parent) return { error: `The group ${op.group} is there already` };
      if (!known) {
        while (lines.length && lines.at(-1)?.raw.trim() === '') lines.pop();
        if (lines.length) lines.push({ raw: '', group: op.group, section: 'hosts' });
        lines.push({ raw: `[${op.group}]`, group: op.group, section: 'hosts', header: true });
        lines.push({ raw: '', group: op.group, section: 'hosts' });
      }
      if (op.parent) {
        const child = lines.some(
          (l) => l.group === op.parent && l.section === 'children' && l.name === op.group,
        );
        if (child) return { error: `${op.group} is a child of ${op.parent} already` };
        lines = iniAdd(lines, op.parent, 'children', op.group, op.group);
      }
      break;
    }
    case 'remove_group': {
      if (!iniNames(lines, op.group))
        return { error: `The group ${op.group} is not written in ${file.path}` };
      const next = nextComments(lines, op.group);
      lines = lines.filter(
        (l, i) =>
          next.has(i) ||
          (l.group !== op.group && !(l.section === 'children' && l.name === op.group)),
      );
      break;
    }
    case 'rename_group': {
      if (!iniNames(lines, op.group))
        return { error: `The group ${op.group} is not written in ${file.path}` };
      if (iniNames(lines, op.to)) return { error: `The group ${op.to} is there already` };
      lines = lines.map((l) => {
        if (l.header && l.group === op.group)
          return { ...l, group: op.to, raw: l.raw.replace(`[${op.group}`, `[${op.to}`) };
        if (l.section === 'children' && l.name === op.group)
          return { ...l, name: op.to, raw: l.raw.replace(op.group, op.to) };
        return l.group === op.group ? { ...l, group: op.to } : l;
      });
      break;
    }
    case 'move_group': {
      if (!iniNames(lines, op.group))
        return { error: `The group ${op.group} is not written in ${file.path}` };
      const childOf = (parent: string) =>
        lines.findIndex(
          (l) => l.group === parent && l.section === 'children' && l.name === op.group,
        );
      if (op.from) {
        const at = childOf(op.from);
        if (at < 0) return { error: `${op.group} is not a child of ${op.from} in ${file.path}` };
        lines = lines.filter((_, i) => i !== at);
      }
      if (op.to) {
        if (childOf(op.to) >= 0) return { error: `${op.group} is a child of ${op.to} already` };
        if (!iniNames(lines, op.to))
          return { error: `The group ${op.to} is not written in ${file.path}` };
        lines = iniAdd(lines, op.to, 'children', op.group, op.group);
      }
      break;
    }
    case 'set_var':
    case 'remove_var': {
      const value = op.op === 'set_var' ? iniValue(op.value, !op.group) : '';
      if (value === undefined)
        return {
          error: `An INI inventory holds simple values on a line: put ${op.key} in host_vars/ or group_vars/, or use a YAML inventory`,
        };
      /** The text of a list typed over the list: written, it would be a text and not the list. */
      const overList = (old: string) =>
        op.op === 'set_var' &&
        typeof op.value === 'string' &&
        pyLiteral(op.value) &&
        iniRead(old, !op.group).raw !== undefined
          ? {
              error: `${op.key} is a list or a map written on an INI line: change it in the file, or put it in host_vars/ or group_vars/`,
            }
          : undefined;
      if (op.group) {
        const at = lines.findLastIndex(
          (l) => l.group === op.group && l.section === 'vars' && l.name === op.key,
        );
        const old = lines[at]?.raw;
        const refused = old && overList(old.slice(old.indexOf('=') + 1).trim());
        if (refused) return refused;
        if (op.op === 'remove_var') {
          if (at < 0) return { error: `${op.key} is not written for ${op.group} in ${file.path}` };
          lines = lines.filter((_, i) => i !== at);
        } else if (at >= 0) lines[at] = line(`${op.key}=${value}`, lines[at] as IniLine);
        else {
          if (!lines.some((l) => l.header && l.group === op.group) && op.group !== 'all')
            return { error: `The group ${op.group} is not written in ${file.path}` };
          lines = iniAdd(lines, op.group, 'vars', `${op.key}=${value}`, op.key);
        }
        break;
      }
      const host = op.host as string;
      const at = iniHostsWritten(lines, host, op.op === 'set_var' ? op.under : undefined);
      if (!at.length)
        return rangeError(host) ?? { error: `${host} is not written in ${file.path}` };
      // A host's variables are the same on each of its lines, and the last one that writes it
      // counts: changed there, else added on its first line.
      let done = false;
      for (const i of [...at].reverse()) {
        const l = lines[i] as IniLine;
        const comment = hostComment(l.raw);
        const body = comment ? l.raw.slice(0, -comment.length) : l.raw;
        const indent = /^\s*/.exec(body)?.[0] ?? '';
        const words = iniWords(body.trim().slice(hostPart(l).length));
        const found = words.findLastIndex((w) => w.startsWith(`${op.key}=`));
        if (found < 0) continue;
        const refused = overList((words[found] as string).slice(op.key.length + 1));
        if (refused) return refused;
        if (op.op === 'remove_var') words.splice(found, 1);
        else words[found] = `${op.key}=${value}`;
        lines[i] = { ...l, raw: `${indent}${[hostPart(l), ...words].join(' ')}${comment}` };
        done = true;
        break;
      }
      if (!done) {
        if (op.op === 'remove_var')
          return (
            inName(
              op.key,
              host,
              at.map((i) => hostPart(lines[i] as IniLine)),
              file.path,
            ) ?? {
              error: `${op.key} is not written for ${host} in ${file.path}`,
            }
          );
        const i = at[0] as number;
        const l = lines[i] as IniLine;
        const comment = hostComment(l.raw);
        const body = comment ? l.raw.slice(0, -comment.length) : l.raw;
        lines[i] = { ...l, raw: `${body.trimEnd()} ${op.key}=${value}${comment}` };
      }
      break;
    }
    default:
      return { error: 'Not a change of one file' };
  }
  return iniJoin(lines, file.text);
}

// ---------------------------------------------------------------- YAML

interface YamlGroup {
  name: string;
  path: Path;
  /** The group as data: its `hosts`, `children`, `vars`. */
  value: Record<string, unknown> | null;
  /** When Ansible reads its `vars` and its `hosts`, among all the groups': a later one wins. */
  varsTurn: number;
  hostsTurn: number;
}

/** The place read last: its value of a variable is the one Ansible uses. */
const lastBy = (groups: YamlGroup[], turn: 'varsTurn' | 'hostsTurn'): YamlGroup | undefined =>
  groups.reduce<YamlGroup | undefined>((a, b) => (a && a[turn] > b[turn] ? a : b), undefined);

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** Every place a group is written, top level first, then children in order. */
const yamlGroups = (text: string): YamlGroup[] => groupsOf(parseAnsibleValue(text));

function groupsOf(data: unknown): YamlGroup[] {
  const out: YamlGroup[] = [];
  let turn = 0;
  const walk = (groups: unknown, at: Path, depth: number) => {
    if (!isObject(groups) || depth > 32) return;
    for (const [name, value] of Object.entries(groups)) {
      const path = [...at, name];
      const group = {
        name,
        path,
        value: isObject(value) ? value : null,
        varsTurn: 0,
        hostsTurn: 0,
      };
      out.push(group);
      // Ansible reads a group's parts in the order they are written.
      for (const part of Object.keys(group.value ?? {}))
        if (part === 'vars') group.varsTurn = ++turn;
        else if (part === 'hosts') group.hostsTurn = ++turn;
        else if (part === 'children') walk(group.value?.children, [...path, 'children'], depth + 1);
    }
  };
  walk(data, [], 0);
  return out;
}

const hostsOf = (g: YamlGroup): Record<string, unknown> | undefined =>
  isObject(g.value?.hosts) ? g.value.hosts : undefined;

/** The keys that write this host in a group's `hosts`: `bare` and `bare:2222` are one host. */
const keysOf = (g: YamlGroup, host: string): string[] =>
  Object.keys(hostsOf(g) ?? {}).filter((key) => hostWord(key).name === host);

/** Where a host's variable is written already, else the host's first place in these groups. */
function hostVarPlace(
  at: YamlGroup[],
  host: string,
  name: string,
): { mapPath: Path; now: unknown } {
  const keyWith = (x: YamlGroup) =>
    keysOf(x, host).findLast((key) => {
      const vars = hostsOf(x)?.[key];
      return isObject(vars) && Object.hasOwn(vars, name);
    });
  const g = lastBy(at.filter(keyWith), 'hostsTurn') ?? (at[0] as YamlGroup);
  const key = keyWith(g) ?? (keysOf(g, host)[0] as string);
  return { mapPath: [...g.path, 'hosts', key], now: hostsOf(g)?.[key] };
}

/**
 * Variables of many hosts set at once, each where `set_var` would: the file is read once and not
 * for each of them, which took a minute for 300 hosts.
 */
function yamlSetVars(text: string, sets: readonly [host: string, vars: VarEntry[]][]): string {
  const groups = yamlGroups(text);
  const ops: ((f: YamlFile) => OpResult)[] = [];
  for (const [host, vars] of sets) {
    const at = groups.filter((g) => keysOf(g, host).length > 0);
    const anew = new Map<string, { mapPath: Path; vars: Record<string, YamlValue> }>();
    for (const v of vars) {
      const { mapPath, now } = hostVarPlace(at, host, v.key);
      const value = v.value as YamlValue;
      if (isObject(now) && Object.keys(now).length > 0)
        ops.push((f) => setIn(f, [...mapPath, v.key], value));
      else {
        const id = JSON.stringify(mapPath);
        const one = anew.get(id) ?? { mapPath, vars: {} };
        one.vars[v.key] = value;
        anew.set(id, one);
      }
    }
    for (const { mapPath, vars: all } of anew.values()) ops.push((f) => setIn(f, mapPath, all));
  }
  try {
    return new YamlTransaction(text, undefined, 'ansible').applyAll(ops).text;
  } catch (e) {
    // Hosts written in one line, `{a: , b: }`: each change writes the line anew.
    if (!(e instanceof YamlEditError && e.code === 'overlap')) throw e;
    const tx = new YamlTransaction(text, undefined, 'ansible');
    for (const op of ops) tx.apply(op);
    return tx.text;
  }
}

/**
 * The groups written inside `group` (YAML nests them) moved up to where it stands, so that
 * deleting it does not delete them. One that is only named there is left: it is written elsewhere.
 */
function childrenUp(file: InventoryFile, group: string): string | { error: string } {
  let text = file.text;
  for (;;) {
    const groups = yamlGroups(text);
    const childOf = (g: YamlGroup) =>
      g.path.length >= 3 && g.path.at(-2) === 'children' && g.path.at(-3) === group;
    const child = groups.find(
      (g) =>
        childOf(g) &&
        (Object.keys(g.value ?? {}).length > 0 ||
          !groups.some((x) => x.name === g.name && !x.path.includes(group))),
    );
    if (!child) return text;
    const above = child.path.length >= 5 ? String(child.path.at(-5)) : 'all';
    const moved = yamlEdit(
      { ...file, text },
      {
        op: 'move_group',
        group: child.name,
        from: group,
        ...(above === 'all' ? {} : { to: above }),
      },
    );
    if (typeof moved !== 'string')
      return {
        error: `${child.name} is inside ${group} and would go with it: move it in the file first (${moved.error})`,
      };
    text = moved;
  }
}

/** The first of the comment lines right above a key's line, as deep as the key; else that line. */
function commentsAbove(lines: readonly string[], at: number): number {
  const pad = /^\s*/.exec(lines[at] ?? '')?.[0] ?? '';
  let from = at;
  while (lines[from - 1]?.startsWith(`${pad}#`)) from--;
  return from;
}

/** `comments`: a host taken out goes with the comment lines right above it. */
function yamlEdit(
  file: InventoryFile,
  op: InventoryOp,
  comments = false,
): string | { error: string } {
  if (comments && op.op === 'remove_host' && op.group) {
    const at = inlineLine(file, op.host, op.group);
    const lines = file.text.split('\n');
    // A host inside a {…} mapping does not start its line: what is above is about more than it.
    if (hostWord(lineKey(lines[at]) ?? '').name === op.host) {
      const from = commentsAbove(lines, at);
      lines.splice(from, at - from);
      file = { ...file, text: lines.join('\n') };
    }
  }
  if (op.op === 'remove_group') {
    const text = childrenUp(file, op.group);
    if (typeof text !== 'string') return text;
    file = { ...file, text };
  }
  const groups = yamlGroups(file.text);
  let tx = new YamlTransaction(file.text, undefined, 'ansible');
  const named = (name: string) => groups.filter((g) => g.name === name);
  /**
   * Sets `key` in the map at `mapPath`, whose current value is `now`. An empty or missing map is
   * written anew as a block, so `{}` and `key:` do not grow into one long line.
   */
  const put = (mapPath: Path, now: unknown, key: string, value: YamlValue) =>
    isObject(now) && Object.keys(now).length > 0
      ? tx.apply((f) => setIn(f, [...mapPath, key], value))
      : tx.apply((f) => setIn(f, mapPath, { [key]: value }));
  const withHost = (host: string, group?: string) =>
    groups.filter((g) => (!group || g.name === group) && keysOf(g, host).length > 0);
  const rangeError = (host: string, group?: string) => {
    const names = groups
      .filter((g) => !group || g.name === group)
      .flatMap((g) => Object.keys(hostsOf(g) ?? {}));
    const range = inRange(names, host);
    return range
      ? {
          error: `${host} is written as one of the range ${range} in ${file.path}: change it in the file`,
        }
      : undefined;
  };
  switch (op.op) {
    case 'add_host': {
      const g = named(op.group)[0];
      if (!g) return { error: `The group ${op.group} is not written in ${file.path}` };
      const { name } = hostWord(op.host);
      if (withHost(name, op.group).length) return { error: `${name} is in ${op.group} already` };
      if (g.value === null || Object.keys(g.value).length === 0)
        tx.apply((f) => setIn(f, g.path, { hosts: { [op.host]: {} } }));
      else put([...g.path, 'hosts'], g.value.hosts, op.host, {});
      break;
    }
    case 'remove_host': {
      const at = withHost(op.host, op.group);
      if (!at.length)
        return (
          rangeError(op.host, op.group) ?? {
            error: `${op.host} is not written in ${op.group ?? file.path}`,
          }
        );
      for (const g of at)
        for (const key of keysOf(g, op.host))
          tx.apply((f) => deleteKey(f, [...g.path, 'hosts'], key));
      break;
    }
    case 'rename_host': {
      const at = withHost(op.host);
      if (!at.length)
        return rangeError(op.host) ?? { error: `${op.host} is not written in ${file.path}` };
      for (const g of at)
        for (const key of keysOf(g, op.host))
          tx.apply((f) => renameKey(f, [...g.path, 'hosts'], key, renamedWord(key, op.to)));
      break;
    }
    case 'add_group': {
      const known = named(op.group).length > 0;
      if (op.parent) {
        const parent = named(op.parent)[0];
        if (!parent) return { error: `The group ${op.parent} is not written in ${file.path}` };
        if (isObject(parent.value?.children) && op.group in parent.value.children)
          return { error: `${op.group} is a child of ${op.parent} already` };
        if (parent.value === null || Object.keys(parent.value).length === 0)
          tx.apply((f) => setIn(f, parent.path, { children: { [op.group]: {} } }));
        else put([...parent.path, 'children'], parent.value.children, op.group, {});
        break;
      }
      if (known) return { error: `The group ${op.group} is there already` };
      // Under `all` when the file is written that way, else a group of its own at the top.
      const all = groups.find((g) => g.name === 'all' && g.path.length === 1);
      if (!all) tx.apply((f) => setIn(f, [op.group], {}));
      else if (all.value === null || Object.keys(all.value).length === 0)
        tx.apply((f) => setIn(f, all.path, { children: { [op.group]: {} } }));
      else put([...all.path, 'children'], all.value.children, op.group, {});
      break;
    }
    case 'remove_group': {
      const at = named(op.group);
      if (!at.length) return { error: `The group ${op.group} is not written in ${file.path}` };
      for (const g of at) tx.apply((f) => deleteKey(f, g.path.slice(0, -1), op.group));
      break;
    }
    case 'rename_group': {
      const at = named(op.group);
      if (!at.length) return { error: `The group ${op.group} is not written in ${file.path}` };
      if (named(op.to).length) return { error: `The group ${op.to} is there already` };
      for (const g of at) tx.apply((f) => renameKey(f, g.path.slice(0, -1), op.group, op.to));
      break;
    }
    case 'move_group': {
      const top = groups.find((g) => g.name === 'all' && g.path.length === 1);
      // Where it is now: under `from`, else at the top (a key of its own, or a child of `all`).
      const isUnder = (g: YamlGroup, parent: string) =>
        g.path.length >= 3 && g.path.at(-2) === 'children' && g.path.at(-3) === parent;
      const source = named(op.group).find((g) =>
        op.from ? isUnder(g, op.from) : g.path.length === 1 || isUnder(g, 'all'),
      );
      if (!source)
        return {
          error: op.from
            ? `${op.group} is not a child of ${op.from} in ${file.path}`
            : `${op.group} is not at the top level in ${file.path}`,
        };
      const target = op.to ? named(op.to)[0] : top;
      if (op.to && !target) return { error: `The group ${op.to} is not written in ${file.path}` };
      const inSource = (path: Path) => source.path.every((part, i) => path[i] === part);
      if (target && inSource(target.path))
        return { error: `${op.to} is ${op.group} or inside it: a group cannot hold itself` };
      if (target && isObject(target.value?.children) && op.group in target.value.children)
        return {
          error: op.to
            ? `${op.group} is a child of ${op.to} already`
            : `${op.group} is at the top level already`,
        };
      if (!target && named(op.group).some((g) => g.path.length === 1))
        return { error: `${op.group} is at the top level already` };
      // The group's lines as they are written, comments and all: its key line and every line
      // after it that is indented deeper.
      const lineOf = (text: string, name: string, parentPath: Path) => {
        const doc = new YamlTransaction(text, undefined, 'ansible').current.doc;
        const map = (parentPath.length ? doc.getIn(parentPath, true) : doc.contents) as
          | { flow?: boolean; items?: { key: { value?: unknown; range?: number[] } | null }[] }
          | undefined;
        const pair = map?.items?.find((p) => p.key?.value === name);
        const at = pair?.key?.range?.[0];
        if (map?.flow || at === undefined) return undefined;
        const before = text.slice(0, at);
        const start = before.lastIndexOf('\n') + 1;
        // A key that does not start its line is written inline: not moved as lines.
        if (before.slice(start).trim() !== '') return undefined;
        return { line: before.split('\n').length - 1, column: at - start };
      };
      const inline = {
        error: `${op.group} is written inline in ${file.path} (a {…} mapping): move it in the file`,
      };
      const from = lineOf(file.text, op.group, source.path.slice(0, -1));
      if (!from) return inline;
      const eol = eolOf(file.text);
      const all = file.text.split(/\r?\n/);
      let end = from.line + 1;
      while (end < all.length) {
        const l = all[end] as string;
        if (l.trim() !== '' && l.length - l.trimStart().length <= from.column) break;
        end++;
      }
      while (end > from.line + 1 && (all[end - 1] as string).trim() === '') end--;
      const start = commentsAbove(all, from.line);
      const block = all.slice(start, end);
      if (start < from.line)
        tx = new YamlTransaction(
          all.toSpliced(start, from.line - start).join(eol),
          undefined,
          'ansible',
        );
      // Out of the old place and a stand-in at the new one, by the minimal-edit machinery; then
      // the stand-in's line is replaced with the group's own lines, indented for the new place.
      tx.apply((f) => deleteKey(f, source.path.slice(0, -1), op.group));
      const after = yamlGroups(tx.text);
      const parent = op.to
        ? after.find((g) => g.name === op.to)
        : after.find((g) => g.name === 'all' && g.path.length === 1);
      let parentPath: Path;
      if (!parent) {
        tx.apply((f) => setIn(f, [op.group], {}));
        parentPath = [];
      } else {
        parentPath = [...parent.path, 'children'];
        if (parent.value === null || Object.keys(parent.value).length === 0)
          tx.apply((f) => setIn(f, parent.path, { children: { [op.group]: {} } }));
        else put(parentPath, parent.value.children, op.group, {});
      }
      const to = lineOf(tx.text, op.group, parentPath);
      if (!to) return inline;
      const out = tx.text.split(/\r?\n/);
      const moved = block.map((l) =>
        l.trim() === '' ? '' : `${' '.repeat(to.column)}${l.slice(from.column)}`,
      );
      out.splice(to.line, 1, ...moved);
      const text = out.join(eol);
      // The same data in the new place, or nothing is changed.
      const path = [...parentPath, op.group].map(String);
      const dig = (data: unknown, keys: string[]) =>
        keys.reduce<unknown>((v, k) => (isObject(v) ? v[k] : undefined), data);
      if (
        new YamlTransaction(text, undefined, 'ansible').text !== text ||
        JSON.stringify(dig(parseAnsibleValue(text), path)) !== JSON.stringify(source.value)
      )
        return {
          error: `${op.group} could not be moved safely in ${file.path}: move it in the file`,
        };
      return text;
    }
    case 'set_var':
    case 'remove_var': {
      if (op.op === 'set_var' && op.value instanceof IniWord)
        return {
          error: `${op.key} is written the INI way (${op.value.word}): move it to ${file.path} in the files`,
        };
      let mapPath: Path;
      let now: unknown;
      let who: string;
      if (op.group) {
        const at = named(op.group);
        // Where the variable is written already, else the group's first place.
        const g =
          lastBy(
            at.filter((x) => isObject(x.value?.vars) && Object.hasOwn(x.value.vars, op.key)),
            'varsTurn',
          ) ?? at[0];
        if (!g) return { error: `The group ${op.group} is not written in ${file.path}` };
        mapPath = [...g.path, 'vars'];
        now = g.value?.vars;
        who = op.group;
        if (op.op === 'set_var' && (g.value === null || Object.keys(g.value).length === 0)) {
          tx.apply((f) => setIn(f, g.path, { vars: { [op.key]: op.value as YamlValue } }));
          break;
        }
      } else {
        const host = op.host as string;
        const at = withHost(host, op.op === 'set_var' ? op.under : undefined);
        if (!at.length)
          return rangeError(host) ?? { error: `${host} is not written in ${file.path}` };
        ({ mapPath, now } = hostVarPlace(at, host, op.key));
        if (op.op === 'remove_var' && !(isObject(now) && Object.hasOwn(now, op.key))) {
          const named = inName(
            op.key,
            host,
            at.flatMap((x) => keysOf(x, host)),
            file.path,
          );
          if (named) return named;
        }
        who = host;
      }
      if (op.op === 'remove_var') {
        if (!isObject(now) || !(op.key in now))
          return { error: `${op.key} is not written for ${who} in ${file.path}` };
        tx.apply((f) => deleteKey(f, mapPath, op.key));
      } else {
        // Its tag would stay on the new value, and Ansible could read none of the file.
        const was = tx.current.doc.getIn([...mapPath, op.key], true) as
          | { tag?: string }
          | undefined;
        if (was?.tag?.startsWith('!vault'))
          return { error: `${op.key} of ${who} is vault-encrypted: change it with ansible-vault` };
        put(mapPath, now, op.key, op.value as YamlValue);
      }
      break;
    }
    default:
      return { error: 'Not a change of one file' };
  }
  return tx.text;
}

// ---------------------------------------------------------------- both

/**
 * AFS-569: why a file that writes a key twice is not changed here. Ansible uses the last; taken out
 * or renamed, the one before it would come to life with its old values.
 */
function writtenTwice(path: string, text: string): string | undefined {
  const twice = repeatedKeys(text)[0];
  return (
    twice &&
    `${path} writes ${twice.name} more than once (lines ${twice.lines.map((l) => l + 1).join(', ')}), and Ansible uses only the last: take the others out of the file first`
  );
}

function editFile(
  file: InventoryFile,
  op: InventoryOp,
  edit = file.kind === 'yaml' ? yamlEdit : iniEdit,
): string | { error: string } {
  const twice = file.kind === 'yaml' ? writtenTwice(file.path, file.text) : undefined;
  if (twice) return { error: twice };
  try {
    return edit(file, op);
  } catch (e) {
    if (e instanceof YamlEditError)
      return {
        error:
          e.code === 'unsupported'
            ? `${file.path} uses YAML anchors or aliases there: change it in the file`
            : `${file.path}: ${e.message}`,
      };
    throw e;
  }
}

/** What each static file writes: its groups, and for each the hosts as written. */
export function written(file: InventoryFile): { groups: string[]; hosts: Map<string, string[]> } {
  const hosts = new Map<string, string[]>();
  const groups: string[] = [];
  const known = new Set<string>();
  const add = (group: string, host?: string) => {
    if (!known.has(group)) {
      known.add(group);
      groups.push(group);
    }
    if (!host) return;
    const list = hosts.get(group);
    if (list) list.push(host);
    else hosts.set(group, [host]);
  };
  try {
    if (file.kind === 'yaml')
      for (const g of parsedFile(file).groups) {
        add(g.name);
        for (const h of Object.keys(hostsOf(g) ?? {})) add(g.name, hostWord(h).name);
      }
    else if (file.kind === 'ini')
      for (const l of iniLines(file.text)) {
        if (l.header) add(l.group);
        else if (l.section === 'hosts' && l.name) add(l.group, l.name);
        else if (l.section === 'children' && l.name) add(l.name);
      }
  } catch {
    // A file that does not read holds nothing to change.
  }
  return { groups, hosts };
}

/**
 * AFD-340: the groups of the static files with their parents and the hosts written under them, as
 * Ansible links them: a top group is a child of `all`, a host under no group is `ungrouped`'s, and
 * a range stands for its hosts.
 */
export function groupTree(
  files: readonly InventoryFile[],
): Map<string, { parents: Set<string>; hosts: Set<string> }> {
  const out = new Map<string, { parents: Set<string>; hosts: Set<string> }>();
  const group = (name: string) => {
    let g = out.get(name);
    if (!g) {
      g = { parents: new Set(), hosts: new Set() };
      out.set(name, g);
    }
    return g;
  };
  const hosts = (name: string) => expandRange(name) ?? [name];
  group('all');
  for (const file of files)
    try {
      if (file.kind === 'yaml')
        for (const g of parsedFile(file).groups) {
          const entry = group(g.name);
          const parent = g.path.length >= 3 ? String(g.path[g.path.length - 3]) : undefined;
          if (parent && parent !== g.name) entry.parents.add(parent);
          for (const h of Object.keys(hostsOf(g) ?? {}))
            for (const n of hosts(hostWord(h).name)) entry.hosts.add(n);
        }
      else if (file.kind === 'ini')
        for (const l of iniLines(file.text)) {
          if (l.header) group(l.group);
          else if (l.section === 'children' && l.name) group(l.name).parents.add(l.group);
          else if (l.section === 'hosts' && l.name)
            for (const n of hosts(l.name)) group(l.group).hosts.add(n);
        }
    } catch {
      // A file that does not read adds no groups; Ansible says what is wrong with it.
    }
  for (const [name, g] of out) if (name !== 'all' && g.parents.size === 0) g.parents.add('all');
  // Written before the first section too, a host of another group is not one of `ungrouped`.
  const loose = out.get('ungrouped');
  if (loose)
    for (const [name, g] of out)
      if (name !== 'all' && name !== 'ungrouped') for (const h of g.hosts) loose.hosts.delete(h);
  return out;
}

type Edited = Extract<InventoryEdit, { ok: true }>;

/** All the files, with those an edit changed as it left them. */
const withFiles = (files: readonly InventoryFile[], r: Edited): InventoryFile[] =>
  files.map((f) => r.files.find((n) => n.path === f.path) ?? f);

/** Steps that each work on what the one before left; none of them, when one is refused. */
function steps(
  files: readonly InventoryFile[],
  list: ((now: InventoryFile[]) => InventoryEdit)[],
): InventoryEdit {
  let done: Edited = { ok: true, files: [] };
  for (const step of list) {
    const r = step(withFiles(files, done));
    if (!r.ok) return r;
    const old = done.files.filter((f) => !r.files.some((n) => n.path === f.path));
    done = { ok: true, files: [...old, ...r.files] };
  }
  return done;
}

/** The variables a host has from the inventory files themselves, as Ansible uses them. */
const usedVars = (files: readonly InventoryFile[], host: string): Map<string, VarEntry> =>
  new Map(
    inlineVars(
      files.filter((f) => isStatic(f.kind)),
      { host, ranges: true },
    ).map((v) => [v.key, v]),
  );

const sameVar = (a: VarEntry | undefined, b: VarEntry | undefined): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.vaulted === b.vaulted &&
    a.raw === b.raw &&
    JSON.stringify(a.value) === JSON.stringify(b.value));

const setBack = (host: string, v: VarEntry) => ({
  op: 'set_var' as const,
  host,
  key: v.key,
  value: v.raw === undefined ? v.value : new IniWord(v.raw),
});

/**
 * AFD-563: a host that leaves one group has the variables it had, its address among them. A value
 * that counted only on a line taken out is written on a line the host still has; one that cannot be
 * kept refuses the change.
 */
function keepVars(
  before: readonly InventoryFile[],
  done: InventoryEdit,
  hosts: Iterable<string>,
  when: string,
): InventoryEdit {
  if (!done.ok) return done;
  const now = withFiles(before, done);
  const there = new Set([...groupTree(now).values()].flatMap((g) => [...g.hosts]));
  const refuse = (host: string, key: string, why: string) =>
    fail(`${key} of ${host} would change when ${when}: ${why}. Change it in the file`);
  const lost: [host: string, vars: VarEntry[]][] = [];
  for (const host of hosts) {
    if (!there.has(host)) continue;
    const had = usedVars(before, host);
    const has = usedVars(now, host);
    const vars: VarEntry[] = [];
    for (const key of new Set([...had.keys(), ...has.keys()])) {
      const v = had.get(key);
      if (sameVar(v, has.get(key))) continue;
      if (!v) return refuse(host, key, `${has.get(key)?.inName ?? 'another line'} would set it`);
      if (v.vaulted) return refuse(host, key, 'its value is vault-encrypted');
      vars.push(v);
    }
    if (vars.length) lost.push([host, vars]);
  }
  if (!lost.length) return done;
  const result = steps(before, [() => done, (all) => setAll(all, lost)]);
  if (!result.ok) return result;
  const last = withFiles(before, result);
  for (const [host, vars] of lost) {
    const has = usedVars(last, host);
    const other = vars.find((v) => !sameVar(v, has.get(v.key)));
    if (other) return refuse(host, other.key, 'a host range sets it too');
  }
  return result;
}

/** `set_var` for many hosts' variables: those that go into one YAML file in one edit of it. */
function setAll(
  files: readonly InventoryFile[],
  sets: readonly [host: string, vars: VarEntry[]][],
): InventoryEdit {
  const yaml = new Map<InventoryFile, Map<string, VarEntry[]>>();
  const other: InventoryOp[] = [];
  const statics = files.filter((f) => isStatic(f.kind));
  const holds = new Map(
    statics.map((f) => [f, new Set([...written(f).hosts.values()].flat())] as const),
  );
  for (const [host, vars] of sets) {
    const holders = statics.filter((f) => holds.get(f)?.has(host));
    for (const v of vars) {
      const file =
        holders.findLast((f) => inlineVars([f], { host }).some((x) => x.key === v.key)) ??
        holders[0];
      if (file?.kind !== 'yaml' || v.raw !== undefined) {
        other.push(setBack(host, v));
        continue;
      }
      const mine = yaml.get(file) ?? new Map<string, VarEntry[]>();
      mine.set(host, [...(mine.get(host) ?? []), v]);
      yaml.set(file, mine);
    }
  }
  return steps(files, [
    () => {
      const out: InventoryFile[] = [];
      for (const [file, mine] of yaml) {
        const op = setBack('', [...mine.values()][0]?.[0] as VarEntry);
        const text = editFile(file, op, () => yamlSetVars(file.text, [...mine]));
        if (typeof text !== 'string') return fail(text.error);
        out.push({ ...file, text });
      }
      return { ok: true, files: out };
    },
    ...other.map((op) => (all: InventoryFile[]) => editInventory(all, op)),
  ]);
}

/** What goes and what stays when a group is deleted, or a host taken out of one: to be said. */
export function removalOf(
  files: readonly InventoryFile[],
  op: { group: string; host?: string },
): { children: string[]; parents: string[]; gone: string[] } {
  const tree = groupTree(files);
  const own = op.host ? [op.host] : [...(tree.get(op.group)?.hosts ?? [])];
  const elsewhere = new Set(
    [...tree].flatMap(([name, g]) => (name === op.group ? [] : [...g.hosts])),
  );
  return {
    children: op.host
      ? []
      : [...tree].filter(([, g]) => g.parents.has(op.group)).map(([name]) => name),
    parents: [...(tree.get(op.group)?.parents ?? [])].filter((p) => p !== 'all'),
    gone: own.filter((h) => !elsewhere.has(h)),
  };
}

/** `a, b, c and 4 more`. */
export const namesOf = (names: readonly string[], most = 8): string =>
  names.length <= most
    ? names.join(', ')
    : `${names.slice(0, most).join(', ')} and ${names.length - most} more`;

/** The groups with a group and all that is inside it. */
function groupsIn(files: readonly InventoryFile[], group: string) {
  const tree = groupTree(files);
  const inside = new Set<string>([group]);
  for (const name of inside) for (const [n, g] of tree) if (g.parents.has(name)) inside.add(n);
  return { tree, inside };
}

/** The refusal of a group put inside itself, by the links of all the files together (AFD-563). */
const loop = (files: readonly InventoryFile[], group: string, into: string) =>
  groupsIn(files, group).inside.has(into)
    ? fail(`${into} is ${group} or inside it: a group cannot hold itself`)
    : undefined;

/** The edit, or its refusal when it would change the variables of one of these groups. */
function sameGroupVars(
  before: readonly InventoryFile[],
  done: InventoryEdit,
  groups: Iterable<string>,
  by: string,
): InventoryEdit {
  if (!done.ok) return done;
  const now = withFiles(before, done);
  const vars = (files: readonly InventoryFile[], group: string) =>
    JSON.stringify(
      inlineVars(
        files.filter((f) => isStatic(f.kind)),
        { group },
      )
        .map(({ key, value, raw }) => [key, value, raw])
        .sort(),
    );
  for (const name of groups)
    if (vars(before, name) !== vars(now, name))
      return fail(
        `${name} is written in several places, and ${by} would change its variables: change it in the file`,
      );
  return done;
}

const commentsOf = (f: InventoryFile): Comment[] =>
  f.kind === 'yaml'
    ? yamlComments(f.text)
    : iniLines(f.text).flatMap((l, line) => {
        const own = /^\s*[#;]/.test(l.raw);
        const text = own ? l.raw.trim() : l.section === 'hosts' && l.name ? hostComment(l.raw) : '';
        return text ? [{ text: text.trim(), line, behind: !own }] : [];
      });

/** The text with one comment put on a host, by the key it is about, else above the host. */
function putComment(f: InventoryFile, c: Comment, host: string, group: string): string | undefined {
  const eol = eolOf(f.text);
  const lines = f.text.split(/\r?\n/);
  const taken = new Set(commentsOf(f).map((x) => x.line));
  if (f.kind === 'ini') {
    const at = iniHostsWritten(iniLines(f.text), host, group)[0];
    if (at === undefined) return undefined;
    if (c.behind && !taken.has(at)) lines[at] = `${lines[at]} ${c.text}`;
    else lines.splice(at, 0, c.text);
    return lines.join(eol);
  }
  const g = yamlGroups(f.text).find((x) => x.name === group && keysOf(x, host).length > 0);
  if (!g) return undefined;
  const word = keysOf(g, host)[0] as string;
  const { doc, lineOf } = varText(f.path, f.text);
  const hosts = nodeAt({ file: f.path, doc, lineOf }, [...g.path, 'hosts']);
  const pairs = (map: unknown) => (itemsOf(map) ?? []) as { key: KeyNode; value: unknown }[];
  const own = pairs(hosts).find((p) => p.key?.value === word);
  const about =
    c.key === undefined || hostWord(c.key).name === host
      ? own
      : pairs(own?.value).find((p) => p.key?.value === c.key);
  const text = c.text.replace(/^;/, '#');
  const data = JSON.stringify(parseAnsibleValue(f.text));
  for (const [pair, behind] of [
    [about, c.behind],
    [own, false],
  ] as const) {
    const start = pair?.key?.range?.[0];
    if (start === undefined) continue;
    const at = lineOf(start);
    const out = [...lines];
    if (!behind) out.splice(at, 0, `${/^\s*/.exec(lines[at] ?? '')?.[0] ?? ''}${text}`);
    else if (taken.has(at)) continue;
    else out[at] = `${lines[at]} ${text}`;
    const next = out.join(eol);
    // Behind an open quote or in a literal it would be part of the value.
    if (
      JSON.stringify(parseAnsibleValue(next)) === data &&
      yamlComments(next).length === taken.size + 1
    )
      return next;
  }
  return undefined;
}
type KeyNode = { value?: unknown; range?: [number, number, number] } | null;

/** AFD-563: the comments on a host that moved to another group, which went with its old lines. */
function moveComments(
  before: readonly InventoryFile[],
  done: InventoryEdit,
  { host, from, to }: { host: string; from: string; to: string },
): InventoryEdit {
  if (!done.ok) return done;
  const left = new Map<string, number>();
  for (const c of withFiles(before, done)
    .filter((f) => isStatic(f.kind))
    .flatMap(commentsOf))
    left.set(c.text, (left.get(c.text) ?? 0) + 1);
  const gone: Comment[] = [];
  for (const f of before.filter((x) => isStatic(x.kind))) {
    const at = inlineLine(f, host, from);
    // Nearest to the host first: the same text may stand elsewhere, and stays there.
    const all = commentsOf(f).sort((a, b) => Math.abs(b.line - at) - Math.abs(a.line - at));
    const mine: Comment[] = [];
    for (const c of all) {
      const n = left.get(c.text) ?? 0;
      if (n > 0) left.set(c.text, n - 1);
      else mine.push(c);
    }
    gone.push(...mine.sort((a, b) => a.line - b.line));
  }
  let now: Edited = done;
  let lost = 0;
  for (const c of gone) {
    const file = withFiles(before, now).find((f) => written(f).hosts.get(to)?.includes(host));
    const text = file && putComment(file, c, host, to);
    if (!text) lost++;
    else {
      const last = now;
      now = steps(before, [() => last, () => ({ ok: true, files: [{ ...file, text }] })]) as Edited;
    }
  }
  // Not taken along, and now above another host: said, as it could be about this one.
  const under = before
    .filter((f) => f.kind === 'ini')
    .flatMap((f) => {
      const lines = iniLines(f.text);
      return iniHostsWritten(lines, host, from).flatMap((i) => above(lines, i).under ?? []);
    });
  const note = [
    ...(under.length ? [`The comment ${under[0]} stayed there.`] : []),
    ...(lost
      ? [`${lost === 1 ? 'A comment' : `${lost} comments`} on ${host} could not be kept.`]
      : []),
  ].join(' ');
  return note ? { ...now, note } : now;
}

/** The line a host is written on in a group; the first line when it is not there. */
function inlineLine(f: InventoryFile, host: string, group: string): number {
  if (f.kind === 'ini') return iniHostsWritten(iniLines(f.text), host, group)[0] ?? 0;
  for (const g of parsedFile(f).groups)
    if (g.name === group && keysOf(g, host).length)
      return parsedFile(f).firstKey(g, host)?.line() ?? 0;
  return 0;
}

/**
 * AFD-563: the groups inside a deleted group go up to its parents, with their hosts, and the hosts
 * that stay in the inventory keep their variables.
 */
function removeGroup(
  before: readonly InventoryFile[],
  group: string,
  taken: InventoryEdit,
): InventoryEdit {
  const { children, parents } = removalOf(before, { group });
  const { tree, inside: under } = groupsIn(before, group);
  const done = steps(before, [
    () => taken,
    ...children.flatMap((child) =>
      parents.map((parent) => (all: InventoryFile[]): InventoryEdit => {
        const now = groupTree(all);
        // Already in it, straight or by a group between.
        const above = new Set<string>([child]);
        for (const name of above) for (const p of now.get(name)?.parents ?? []) above.add(p);
        return above.has(parent)
          ? { ok: true, files: [] }
          : editInventory(all, { op: 'add_group', group: child, parent });
      }),
    ),
  ]);
  under.delete(group);
  const hosts = new Set([group, ...under].flatMap((n) => [...(tree.get(n)?.hosts ?? [])]));
  return keepVars(
    before,
    sameGroupVars(before, done, under, `removing ${group}`),
    hosts,
    `it leaves ${group}`,
  );
}

/**
 * Applies one change to the inventory's files. A change goes to the file that writes what it
 * touches: a host's lines wherever they are, a group where it is first written.
 */
export function editInventory(files: readonly InventoryFile[], op: InventoryOp): InventoryEdit {
  const statics = files.filter((f) => isStatic(f.kind));
  if (!statics.length)
    return fail(
      'This inventory has no YAML or INI file to change (a dynamic source is read-only): create one with New Inventory…',
    );
  const info = new Map(statics.map((f) => [f.path, written(f)]));
  const withGroup = (group: string) =>
    statics.filter((f) => info.get(f.path)?.groups.includes(group));
  const withHost = (host: string, group?: string) =>
    statics.filter((f) =>
      [...(info.get(f.path)?.hosts ?? [])].some(
        ([g, names]) =>
          (!group || g === group) && names.some((n) => (expandRange(n) ?? [n]).includes(host)),
      ),
    );
  const apply = (targets: InventoryFile[], one: InventoryOp, comments = false): InventoryEdit => {
    const out: InventoryFile[] = [];
    for (const file of targets) {
      const text = editFile(file, one, (f, o) =>
        (f.kind === 'yaml' ? yamlEdit : iniEdit)(f, o, comments),
      );
      if (typeof text !== 'string') return fail(text.error);
      if (text !== file.text) out.push({ ...file, text });
    }
    return { ok: true, files: out };
  };
  const first = <T>(list: T[]): T[] => list.slice(0, 1);

  switch (op.op) {
    case 'add_host': {
      const bad = hostNameProblem(op.host) ?? groupNameProblem(op.group);
      if (bad) return fail(bad);
      let targets = first(withGroup(op.group));
      // `ungrouped` and `all` are Ansible's own: written in the first INI file, or under `all`.
      if (!targets.length && op.group === 'ungrouped')
        targets = first(statics.filter((f) => f.kind === 'ini'));
      if (!targets.length)
        return fail(
          `The group ${op.group} is not written in a file of this inventory: add the group first`,
        );
      return apply(targets, op);
    }
    case 'remove_host': {
      const targets = withHost(op.host, op.group);
      if (!targets.length) return fail(`${op.host} is not written in a file of this inventory`);
      const done = apply(targets, op);
      return op.group ? keepVars(files, done, [op.host], `it leaves ${op.group}`) : done;
    }
    case 'rename_host': {
      const bad = hostNameProblem(op.to);
      if (bad) return fail(bad);
      if (withHost(op.to).length) return fail(`${op.to} is in the inventory already`);
      const targets = withHost(op.host);
      if (!targets.length) return fail(`${op.host} is not written in a file of this inventory`);
      return apply(targets, op);
    }
    case 'move_host': {
      if (op.from === op.to) return fail(`${op.host} is in ${op.to} already`);
      // The variables written on the host where it leaves go with it.
      const carried = inlineVars(statics, { host: op.host, under: op.from });
      if (carried.some((v) => v.vaulted))
        return fail(
          `${op.host} has a vault-encrypted value written on it in ${op.from}: move it in the file`,
        );
      // Each step works on the texts the one before left, so a file that holds both groups is
      // written once, and nothing is written when a step is refused.
      let now = steps(files, [
        () =>
          apply(
            withHost(op.host, op.from),
            { op: 'remove_host', host: op.host, group: op.from },
            true,
          ),
        (all) => editInventory(all, { op: 'add_host', host: op.host, group: op.to }),
      ]);
      if (!now.ok) return now;
      const before = usedVars(files, op.host);
      for (const v of carried) {
        const last = now;
        const written = steps(files, [
          () => last,
          (all) => editInventory(all, { ...setBack(op.host, v), under: op.to }),
        ]);
        // A value another group's line overrode stays overridden, or is not written again.
        if (!written.ok) {
          if (sameVar(before.get(v.key), v)) return written;
        } else if (
          sameVar(before.get(v.key), usedVars(withFiles(files, written), op.host).get(v.key))
        )
          now = written;
      }
      return moveComments(files, keepVars(files, now, [op.host], `it leaves ${op.from}`), op);
    }
    case 'add_group': {
      const bad =
        groupNameProblem(op.group) ?? (op.parent ? groupNameProblem(op.parent) : undefined);
      if (bad) return fail(bad);
      if (op.parent) {
        const targets = first(withGroup(op.parent));
        if (!targets.length)
          return fail(`The group ${op.parent} is not written in a file of this inventory`);
        return loop(files, op.group, op.parent) ?? apply(targets, op);
      }
      if (withGroup(op.group).length) return fail(`The group ${op.group} is there already`);
      const target = op.file ? statics.filter((f) => f.path === op.file) : statics;
      if (target.length !== 1)
        return {
          ok: false,
          error: 'Which file should hold the new group?',
          choose: statics.map((f) => f.path),
        };
      return apply(target, op);
    }
    case 'remove_group': {
      const targets = withGroup(op.group);
      if (!targets.length)
        return fail(`The group ${op.group} is not written in a file of this inventory`);
      return removeGroup(files, op.group, apply(targets, op));
    }
    case 'rename_group': {
      const bad = groupNameProblem(op.to);
      if (bad) return fail(bad);
      if (withGroup(op.to).length) return fail(`The group ${op.to} is there already`);
      const targets = withGroup(op.group);
      if (!targets.length)
        return fail(`The group ${op.group} is not written in a file of this inventory`);
      return apply(targets, op);
    }
    case 'move_group': {
      if (op.from === op.to)
        return fail(`${op.group} is ${op.to ? `under ${op.to}` : 'at the top level'} already`);
      if (op.to === op.group) return fail('A group cannot hold itself');
      const targets = first(withGroup(op.group));
      if (!targets.length)
        return fail(`The group ${op.group} is not written in a file of this inventory`);
      if (op.to && !withGroup(op.to).length)
        return fail(`The group ${op.to} is not written in a file of this inventory`);
      const looped = op.to ? loop(files, op.group, op.to) : undefined;
      if (looped) return looped;
      if (op.to && !written(targets[0] as InventoryFile).groups.includes(op.to))
        return fail(`${op.to} is written in another file than ${op.group}: move it in the files`);
      const { tree, inside } = groupsIn(files, op.group);
      const done = sameGroupVars(files, apply(targets, op), inside, `moving ${op.group}`);
      // AFD-563: read in another order, another of a host's values could count.
      const hosts = new Set([...inside].flatMap((n) => [...(tree.get(n)?.hosts ?? [])]));
      return keepVars(files, done, hosts, `${op.group} moves`);
    }
    case 'set_var':
    case 'remove_var': {
      const bad = varNameProblem(op.key);
      if (bad) return fail(bad);
      if (!op.host === !op.group) return fail('A variable is a host’s or a group’s: name one');
      const under = op.op === 'set_var' ? op.under : undefined;
      const holders = (op.group ? withGroup(op.group) : withHost(op.host as string, under)).filter(
        (f) => op.file === undefined || f.path === op.file,
      );
      // Where it is written already (the last file counts, as Ansible reads them), else the first
      // file that writes the host or the group.
      const target = { host: op.host, group: op.group, under };
      const has = holders.filter((f) => inlineVars([f], target).some((v) => v.key === op.key));
      const targets = has.length ? has.slice(-1) : first(holders);
      if (!targets.length)
        return fail(
          `${op.group ?? op.host} is not written in ${op.file ?? 'a file of this inventory'}`,
        );
      return apply(targets, op);
    }
  }
}

// ---------------------------------------------------------------- variables

export interface VarEntry {
  key: string;
  /** As data; undefined when vaulted. */
  value?: unknown;
  /** The value is vault-encrypted: never shown, never edited here. */
  vaulted?: true;
  /** In an INI file: the word as written, when `value` is only its text (a list, a map). */
  raw?: string;
  file: string;
  /** Zero-based line. */
  line: number;
  /** Written on the line of a host range the host is one of. */
  range?: true;
  /** The port in the host's name (`sw-01:2222`): the name as written. */
  inName?: string;
}

/** Zero-based line of an offset. The line starts are found once: a large file has many keys. */
function lineFinder(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((starts[mid] as number) <= offset) low = mid;
      else high = mid - 1;
    }
    return low;
  };
}

/** A YAML text parsed for reading its variables, with the line of an offset. */
interface VarText {
  file: string;
  doc: Document;
  lineOf: (offset: number) => number;
}

/** Throws for a text that does not read. */
function varText(file: string, text: string): VarText {
  const doc = parseAnsible(text, true);
  return { file, doc, lineOf: lineFinder(text) };
}

const itemsOf = (given: unknown): readonly { key: unknown; value: unknown }[] | undefined => {
  const node = nodeOf(given);
  return isMap(node) ? pairsOf(node) : undefined;
};

const nodeAt = ({ doc }: VarText, path: Path): unknown =>
  path.reduce<unknown>(
    (node, name) =>
      itemsOf(node)?.find((p) => (p.key as { value?: unknown } | null)?.value === name)?.value,
    doc.contents,
  );

/** The keys of a YAML map with their lines; `!vault` values are not read. */
function mapVars({ file, lineOf }: VarText, node: unknown): VarEntry[] {
  const out: VarEntry[] = [];
  for (const pair of itemsOf(node) ?? []) {
    const key = (pair.key as { value?: unknown; range?: [number, number, number] } | null) ?? {};
    if (typeof key.value !== 'string') continue;
    const value = nodeOf(pair.value) as { tag?: string } | null;
    const entry: VarEntry = { key: key.value, file, line: lineOf(key.range?.[0] ?? 0) };
    if (value?.tag === '!vault') entry.vaulted = true;
    else entry.value = plainOf(value);
    out.push(entry);
  }
  return out;
}

/** The host names the keys stand for, each with the keys that name it, in order. */
function hostKeys(keys: Iterable<string>): Pick<GroupHosts, 'own' | 'members'> {
  const own = new Map<string, string[]>();
  const members = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, name: string, key: string) =>
    map.set(name, [...(map.get(name) ?? []), key]);
  for (const key of keys) {
    const { name } = hostWord(key);
    add(own, name, key);
    if (name.includes('['))
      for (const one of expandRange(name) ?? []) if (one !== name) add(members, one, key);
  }
  return { own, members };
}

/** A group's hosts in a file, ready to be asked for by name. */
interface GroupHosts {
  /** Host key as written, to its variables. */
  nodes: Map<string, unknown>;
  /** By host name: the keys that write it, and those of the ranges it is one of. */
  own: Map<string, string[]>;
  members: Map<string, string[]>;
  /** The keys, each with its place in the order written. */
  order: Map<string, number>;
}

/**
 * AFD-485: what was read of an inventory file, kept while the file's object lives. A reader asks
 * for one host after another, and parsing the file for each took minutes at 1,000 hosts. Only
 * readers use it: the edits parse the text they change.
 */
class ParsedFile {
  constructor(readonly file: InventoryFile) {
    this.text = file.text;
  }
  readonly text: string;
  private yaml?: { groups: YamlGroup[]; vars: VarText } | { error: unknown };
  private readonly hosts = new Map<YamlGroup, GroupHosts>();
  private ini?: IniIndex;

  /** Throws, each time, for a text that does not read. */
  private get read(): { groups: YamlGroup[]; vars: VarText } {
    if (!this.yaml)
      try {
        const vars = varText(this.file.path, this.text);
        this.yaml = { groups: groupsOf(vars.doc.toJS()), vars };
      } catch (error) {
        this.yaml = { error };
      }
    if ('error' in this.yaml) throw this.yaml.error;
    return this.yaml;
  }

  get groups(): YamlGroup[] {
    return this.read.groups;
  }

  private byHosts?: YamlGroup[];
  /** The groups that write hosts, as Ansible reads their hosts. */
  get hostGroups(): YamlGroup[] {
    this.byHosts ??= this.groups.filter(hostsOf).sort((a, b) => a.hostsTurn - b.hostsTurn);
    return this.byHosts;
  }

  groupVars(g: YamlGroup): VarEntry[] {
    const { vars } = this.read;
    return mapVars(vars, nodeAt(vars, [...g.path, 'vars']));
  }

  /** What the group's `hosts` writes on a host, or on the range it is one of. */
  hostVars(g: YamlGroup, host: string, ranges: boolean): VarEntry[] {
    const { vars } = this.read;
    const written = hostsOf(g);
    if (!written) return [];
    let hosts = this.hosts.get(g);
    if (!hosts) {
      const nodes = new Map<string, unknown>();
      for (const pair of itemsOf(nodeAt(vars, [...g.path, 'hosts'])) ?? []) {
        const key = (pair.key as { value?: unknown } | null)?.value;
        if (typeof key === 'string' && !nodes.has(key)) nodes.set(key, pair.value);
      }
      const names = Object.keys(written);
      hosts = {
        nodes,
        ...hostKeys(names),
        order: new Map(names.map((n, i) => [n, i])),
      };
      this.hosts.set(g, hosts);
    }
    const { nodes, own, members, order } = hosts;
    const mine = own.get(host) ?? [];
    const keys = [...mine, ...((ranges && members.get(host)) || [])].sort(
      (a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0),
    );
    return keys.flatMap((key) =>
      mapVars(vars, nodes.get(key)).map((v) =>
        mine.includes(key) ? v : { ...v, range: true as const },
      ),
    );
  }

  /** The first key that writes the host, a range's too, with its line. */
  firstKey(
    g: YamlGroup,
    host: string,
  ): { word: string; line: () => number; range: boolean } | undefined {
    this.hostVars(g, host, false);
    const hosts = this.hosts.get(g);
    if (!hosts) return undefined;
    const mine = hosts.own.get(host) ?? [];
    const word = [...mine, ...(hosts.members.get(host) ?? [])].sort(
      (a, b) => (hosts.order.get(a) ?? 0) - (hosts.order.get(b) ?? 0),
    )[0];
    if (word === undefined) return undefined;
    const { vars } = this.read;
    const line = () => {
      const key = itemsOf(nodeAt(vars, [...g.path, 'hosts']))?.find(
        (p) => (p.key as { value?: unknown } | null)?.value === word,
      )?.key as { range?: [number, number, number] } | undefined;
      return vars.lineOf(key?.range?.[0] ?? 0);
    };
    return { word, line, range: !mine.includes(word) };
  }

  get iniIndex(): IniIndex {
    this.ini ??= iniIndex(this.text);
    return this.ini;
  }
}

interface IniIndex {
  lines: IniLine[];
  /** Line numbers, in order. */
  groupVars: Map<string, number[]>;
  hosts: Map<string, number[]>;
  members: Map<string, number[]>;
}

function iniIndex(text: string): IniIndex {
  const lines = iniLines(text);
  const groupVars = new Map<string, number[]>();
  const hosts = new Map<string, number[]>();
  const members = new Map<string, number[]>();
  const add = (map: Map<string, number[]>, name: string, i: number) => {
    const list = map.get(name);
    if (!list) map.set(name, [i]);
    else if (list.at(-1) !== i) list.push(i);
  };
  lines.forEach((l, i) => {
    if (l.header || l.name === undefined) return;
    if (l.section === 'vars' && l.name) add(groupVars, l.group, i);
    if (l.section !== 'hosts') return;
    add(hosts, l.name, i);
    if (l.name.includes('[')) for (const one of expandRange(l.name) ?? []) add(members, one, i);
  });
  return { lines, groupVars, hosts, members };
}

const PARSED = new WeakMap<InventoryFile, ParsedFile>();

function parsedFile(file: InventoryFile): ParsedFile {
  let p = PARSED.get(file);
  if (!p || p.text !== file.text || p.file.path !== file.path) {
    p = new ParsedFile({ ...file });
    PARSED.set(file, p);
  }
  return p;
}

/**
 * A word of an INI line as data, the way the INI inventory plugin reads it. A list, a map or another
 * literal this does not read is its text, with `raw`: the word as written, to carry it unchanged.
 */
function iniRead(word: string, onHost: boolean): Pick<VarEntry, 'value' | 'raw'> {
  // Without quotes on a host's line, a backslash only keeps the next character (AFD-514).
  const bare = onHost && !/["']/.test(word) ? word.replace(/\\(.)/g, '$1') : word;
  const s = (onHost ? unquoted(word) : undefined) ?? bare;
  const text = unquoted(s);
  if (text !== undefined) return { value: text };
  if (s === 'True' || s === 'False') return { value: s === 'True' };
  if (s === 'None') return { value: null };
  if (!pyLiteral(s)) return { value: s };
  const digits = s.replaceAll('_', '').replace(/^[-+]/, '');
  const n = /^[-+]{2}/.test(s) ? Number.NaN : Number(digits) * (s.startsWith('-') ? -1 : 1);
  if (Number.isFinite(n) && (!Number.isInteger(n) || Number.isSafeInteger(n))) return { value: n };
  return { value: s, raw: word };
}

/**
 * The variables written in the inventory files themselves for a host or a group. Written twice, a
 * variable is the one Ansible uses: the last it reads (the files in order, a group's parts in order).
 */
export function inlineVars(
  files: readonly InventoryFile[],
  /**
   * `under`: only what is written on the host where it is listed in that group. `ranges`: also
   * what a host range line (`sw-[01:04] x=1`) gives the host, for readers (AFS-189); edits leave
   * it out, as they cannot change one host of a range on its own.
   */
  target: { host?: string; group?: string; under?: string; ranges?: boolean },
): VarEntry[] {
  const { host, group, under } = target;
  const ranges = !!target.ranges;
  const out: VarEntry[] = [];
  const seen = new Map<string, number>();
  const push = (v: VarEntry) => {
    const at = seen.get(v.key);
    if (at === undefined) seen.set(v.key, out.push(v) - 1);
    else out[at] = v;
  };
  /**
   * A port in the name counts where the host is first written, as Ansible makes the host there; a
   * variable of that name wins over it wherever it is.
   */
  let first = true;
  const port = (word: string, file: string, line: () => number, range: boolean, at: string) => {
    if (!first) return;
    first = false;
    const { port } = hostWord(word);
    if (port === undefined || (range && !ranges) || (under && at !== under)) return;
    const v: VarEntry = { key: 'ansible_port', value: port, file, line: line(), inName: word };
    if (!seen.has(v.key)) push(range ? { ...v, range: true } : v);
  };
  for (const file of files) {
    const parsed = parsedFile(file);
    if (file.kind === 'yaml') {
      let groups: YamlGroup[];
      try {
        groups = parsed.groups;
      } catch {
        continue;
      }
      if (group)
        for (const g of groups
          .filter((x) => x.name === group)
          .sort((a, b) => a.varsTurn - b.varsTurn))
          for (const v of parsed.groupVars(g)) push(v);
      if (host)
        for (const g of parsed.hostGroups) {
          const written = first ? parsed.firstKey(g, host) : undefined;
          if (written) port(written.word, file.path, written.line, written.range, g.name);
          if (!under || g.name === under) for (const v of parsed.hostVars(g, host, ranges)) push(v);
        }
    } else if (file.kind === 'ini') {
      const { lines, groupVars, hosts, members } = parsed.iniIndex;
      for (const i of (group && groupVars.get(group)) || []) {
        const { raw, name } = lines[i] as IniLine;
        const read = iniRead(raw.slice(raw.indexOf('=') + 1).trim(), false);
        push({ key: name as string, ...read, file: file.path, line: i });
      }
      if (!host) continue;
      const own = hosts.get(host) ?? [];
      const there = Math.min(...own, ...(members.get(host) ?? []));
      const top = lines[there];
      if (top) port(top.word ?? '', file.path, () => there, !own.includes(there), top.group);
      const at = ranges
        ? [...new Set([...own, ...(members.get(host) ?? [])])].sort((a, b) => a - b)
        : own;
      for (const i of at) {
        const l = lines[i] as IniLine;
        if (under && l.group !== under) continue;
        const body = l.raw
          .slice(0, l.raw.length - hostComment(l.raw).length)
          .trim()
          .slice(hostPart(l).length);
        for (const word of iniWords(body)) {
          const eq = word.indexOf('=');
          if (eq > 0)
            push({
              key: word.slice(0, eq),
              ...iniRead(word.slice(eq + 1), true),
              file: file.path,
              line: i,
              ...(l.name === host ? {} : { range: true as const }),
            });
        }
      }
    }
  }
  return out;
}

/** A whole file encrypted with ansible-vault: nothing in it is read or changed here. */
export const isVaultFile = (text: string): boolean =>
  text.trimStart().startsWith('$ANSIBLE_VAULT;');

/** The variables of a `host_vars/` or `group_vars/` file (a YAML mapping). */
export function fileVars(path: string, text: string): VarEntry[] {
  if (isVaultFile(text)) return [];
  let t: VarText;
  try {
    t = varText(path, text);
  } catch {
    return [];
  }
  return mapVars(t, t.doc.contents);
}

/** Sets a variable in a variables file; `text` undefined makes a new file. */
export function setVarInFile(
  text: string | undefined,
  key: string,
  value: unknown,
): string | { error: string } {
  const bad = varNameProblem(key);
  if (bad) return { error: bad };
  if (text !== undefined && isVaultFile(text))
    return { error: 'The file is encrypted with ansible-vault: change it with ansible-vault edit' };
  const base =
    text === undefined || text.trim() === '' || text.trim() === '---' ? '---\n{}\n' : text;
  const twice = writtenTwice('The file', base);
  if (twice) return { error: twice };
  try {
    const tx = new YamlTransaction(base, undefined, 'ansible');
    const now = parseAnsibleValue(base) as unknown;
    if (now !== null && !isObject(now)) return { error: 'The file is not a mapping of variables' };
    if (isObject(now) && Object.keys(now).length > 0)
      tx.apply((f) => setIn(f, [key], value as YamlValue));
    else {
      // The first variable of the file: written as a block, not into `{}`, under what the file
      // says in comments.
      const eol = base.includes('\r\n') ? '\r\n' : '\n';
      const kept = base
        .trimEnd()
        .split(/\r?\n/)
        .filter((l) => /^(\s*(#.*)?|---(\s.*)?|%.*)$/.test(l))
        .map((l) => l.replace(/^---\s+(?!#)[^#]*/, '--- ').trimEnd());
      return [...kept, stringifyAnsible({ [key]: value }).replaceAll('\n', eol)].join(eol);
    }
    return tx.text;
  } catch (e) {
    if (e instanceof YamlEditError) return { error: e.message };
    throw e;
  }
}

export function removeVarInFile(text: string, key: string): string | { error: string } {
  if (isVaultFile(text))
    return { error: 'The file is encrypted with ansible-vault: change it with ansible-vault edit' };
  const twice = writtenTwice('The file', text);
  if (twice) return { error: twice };
  try {
    return new YamlTransaction(text, undefined, 'ansible').apply((f) => deleteKey(f, [], key)).text;
  } catch (e) {
    if (e instanceof YamlEditError) return { error: e.message };
    throw e;
  }
}

/**
 * What the user typed for a value, as data: a number, true or false, a list `[a, b]` or a map
 * `{k: v}`, else the text itself (AFD-507). `was`: the value it replaces, so that text stays text.
 */
export function parseValue(text: string, was?: unknown): unknown {
  return typedValue(text, was);
}

/** A value on one line, for the view: strings as they are, the rest as compact YAML-like JSON. */
export function showValue(v: VarEntry): string {
  if (v.vaulted) return '(vaulted)';
  if (typeof v.value === 'string') return v.value;
  return JSON.stringify(v.value ?? null);
}

// ---------------------------------------------------------------- masking

/**
 * AFD-394: names whose values are never shown outside the files (the product owner's list), to a
 * model or to a page of a server. AFD-494: SNMP communities too, which are passwords by another
 * name.
 */
export const SECRET_NAME =
  /(password|passwd|secret|token|key|snmp\w*communit|communit(y|ies)_?string|(^|_)r[ow]_?communit)/i;

/** AFD-494: a URL with a password in it (`https://user:password@host`); a template is none. */
const URL_PASSWORD = /:\/\/[^\s/:@'"]*:(?![^\s/'"@]*\{\{)[^\s/'"]+@/;

/** Whether a variable's name looks like a secret, by the product owner's list. */
export const secretName = (name: string): boolean => SECRET_NAME.test(name) || secretWord(name);

/** AFD-400: what a value reads when a secret is somewhere inside it. */
export const NESTED_SECRET_MASK = '(hidden: a value in it looks like a secret)';

/**
 * AFD-400: a value with the secrets inside it masked, and whether there were any: a key whose
 * name looks like a secret at any depth of a mapping or list (whatever its value: a block scalar,
 * a mapping), a URL with a password in it, vault text (a nested `!vault` reads as its
 * `$ANSIBLE_VAULT` text), and a dict or list written as text with such a key (masked whole).
 */
export function deepMaskedValue(value: unknown): { value: unknown; changed: boolean } {
  let changed = false;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (v.includes('$ANSIBLE_VAULT')) {
        changed = true;
        return '(vaulted)';
      }
      // An INI value Ansible reads as a literal (`creds={'password': 'x'}`) is a string here.
      if (secretInLiteral(v, secretName) || URL_PASSWORD.test(v)) {
        changed = true;
        return NESTED_SECRET_MASK;
      }
      return v;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.entries(v).map(([k, inner]) => {
          if (!secretName(k)) return [k, walk(inner)];
          changed = true;
          return [k, '(hidden: the name looks like a secret)'];
        }),
      );
    return v;
  };
  const out = walk(value);
  return { value: out, changed };
}

/**
 * AFD-394: what is shown instead of a variable's value, or undefined when the value may be shown:
 * "(vaulted)" for a vault-encrypted value, "(hidden: the name looks like a secret)" for a name on
 * the secret list. AFD-400: given the `value`, also "(hidden: a value in it looks like a secret)"
 * when a secret is anywhere inside it (`deepMaskedValue`): masked whole, no part of it shown. The
 * inventory tool and Ansible Flow Server's Inventory tab mask by this one rule.
 */
export function maskedValue(
  v: Pick<VarEntry, 'key' | 'vaulted'> & { value?: unknown },
): string | undefined {
  if (v.vaulted) return '(vaulted)';
  if (secretName(v.key)) return '(hidden: the name looks like a secret)';
  if (v.value !== undefined && deepMaskedValue(v.value).changed) return NESTED_SECRET_MASK;
  return undefined;
}
