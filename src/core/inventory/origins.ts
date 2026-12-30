// AFD-258: where the hosts and groups of an inventory are written. Ansible reads an inventory into
// one merged result and does not say which file and line a host came from, so the static files
// (YAML and INI) are read here as text to find them: the Inventory view opens a host or a group at
// its line. Pure: text in, entries out. What a file means is still Ansible's to say; this only
// finds names.
import { isMap, isScalar, LineCounter, parseDocument, type YAMLMap } from 'yaml';
import {
  nodeOf,
  pairsOf,
  type RepeatedKey,
  readMergeKeys,
  readRepeatedKeys,
} from '../yaml/ansible';
import { hostWord, iniHost, nameProblem, shellWords } from './hostName';

/** What an inventory source is, by how Ansible's inventory plugins take it. */
export type SourceKind =
  /** A static YAML inventory (`.yml`, `.yaml`, `.json`). */
  | 'yaml'
  /** A static INI inventory (any other text file). */
  | 'ini'
  /** A YAML file that configures an inventory plugin (`plugin:`): the hosts come from elsewhere. */
  | 'plugin'
  /** A program that prints the inventory. */
  | 'script'
  | 'toml';

/** Sources whose hosts are written in the file, so they can be found (and later edited). */
export const isStatic = (kind: SourceKind): boolean => kind === 'yaml' || kind === 'ini';

export const SOURCE_LABEL: Record<SourceKind, string> = {
  yaml: 'YAML',
  ini: 'INI',
  plugin: 'dynamic: an inventory plugin (read-only)',
  script: 'dynamic: a script (read-only)',
  toml: 'TOML (read-only)',
};

export function sourceKind(path: string, text: string): SourceKind {
  const name = path.toLowerCase();
  if (/\.(py|sh|rb|pl|ps1)$/.test(name) || text.startsWith('#!')) return 'script';
  if (name.endsWith('.toml')) return 'toml';
  if (/\.(ya?ml|json)$/.test(name)) return /^plugin\s*:/m.test(text) ? 'plugin' : 'yaml';
  return 'ini';
}

/** What a directory inventory skips when ansible.cfg does not say: the same in 2.19 to 2.21. */
const IGNORED_ENDINGS = [
  ...['.pyc', '.pyo', '.swp', '.bak', '~', '.rpm', '.md', '.txt', '.rst', '.orig', '.cfg'],
  '.retry',
];

/** Files and folders a directory inventory skips by name. */
export interface FolderIgnores {
  /** `inventory_ignore_extensions` of ansible.cfg, in place of Ansible's own list. */
  endings?: readonly string[];
  /** `inventory_ignore_patterns`: regular expressions, found anywhere in the name. */
  patterns?: readonly RegExp[];
}

/**
 * Whether a directory inventory skips a file or a folder, by its name as Ansible does, and the
 * variables beside it. `.ini` files are read.
 */
export function ignoredInFolder(path: string, ignores: FolderIgnores = {}): boolean {
  const parts = path.split('/');
  const name = parts.at(-1) as string;
  if (parts.some((p) => p === 'group_vars' || p === 'host_vars')) return true;
  if (name.startsWith('.') || name === 'vars_plugins') return true;
  if ((ignores.endings ?? IGNORED_ENDINGS).some((e) => name.endsWith(e))) return true;
  return !!ignores.patterns?.some((p) => p.test(name));
}

/** What ansible.cfg has a directory inventory skip. */
export function folderIgnores(cfg: string): FolderIgnores {
  const list = (key: string) => {
    const said = cfgValue(cfg, 'inventory', key) ?? cfgValue(cfg, 'defaults', `inventory_${key}`);
    return said
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  };
  const endings = list('ignore_extensions');
  const patterns = (list('ignore_patterns') ?? []).flatMap((p) => {
    try {
      return [new RegExp(p)];
    } catch {
      return [];
    }
  });
  return { ...(endings ? { endings } : {}), ...(patterns.length ? { patterns } : {}) };
}

/** A value of ansible.cfg ends at a blank with `;` behind it: what follows is a comment (`#` is not). */
const withoutComment = (value: string) => value.replace(/(^|\s);.*$/, '').trim();

/** A key of a section of ansible.cfg. */
export function cfgValue(cfg: string, section: string, key: string): string | undefined {
  let on = false;
  for (const raw of cfg.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      on = header[1] === section;
      continue;
    }
    const m = on ? /^([\w]+)\s*[=:]\s*(.*)$/.exec(line) : null;
    if (m && m[1] === key) return withoutComment(m[2] as string);
  }
  return undefined;
}

export interface OriginEntry {
  type: 'host' | 'group';
  /** A host name as Ansible has it (no port, no quotes), a host range (`sw[01:10]`), or a group name. */
  name: string;
  /** For a host: the group it is written under (`ungrouped` before the first section). */
  group?: string;
  file: string;
  /** Zero-based line. */
  line: number;
}

export interface Origin {
  file: string;
  line: number;
  /** The host is one of a range written on this line: it has no line of its own. */
  range?: string;
}

/** The entries of a static INI inventory. */
export function iniEntries(file: string, text: string): OriginEntry[] {
  const out: OriginEntry[] = [];
  let group = 'ungrouped';
  let section: 'hosts' | 'children' | 'vars' = 'hosts';
  text.split(/\r?\n/).forEach((raw, line) => {
    const text = raw.trim();
    if (!text || text.startsWith('#') || text.startsWith(';')) return;
    // `[192.0.2.7]:22` is a host with a port.
    const header = /^\[([^\]:]+)(?::(vars|children|hosts))?\](?!:\d)/.exec(text);
    if (header) {
      group = (header[1] as string).trim();
      section = (header[2] as typeof section | undefined) ?? 'hosts';
      out.push({ type: 'group', name: group, file, line });
      return;
    }
    if (section === 'vars') return;
    if (section === 'children')
      out.push({ type: 'group', name: text.split(/\s+/)[0] as string, file, line });
    else out.push({ type: 'host', name: iniHost(text).name, group, file, line });
  });
  return out;
}

interface YamlSource {
  lines: LineCounter;
  doc: ReturnType<typeof parseDocument>;
  repeated: RepeatedKey[];
}

/** A file as Ansible reads it: a key written twice is no error (`repeatedKeys` names it). */
function yamlSource(text: string): YamlSource {
  const lines = new LineCounter();
  const doc = parseDocument(text.replace(/^\ufeff/, ''), {
    lineCounter: lines,
    uniqueKeys: false,
  });
  const repeated = doc.errors.length ? [] : readRepeatedKeys(doc);
  if (!doc.errors.length) readMergeKeys(doc, text);
  return { lines, doc, repeated };
}

/** The keys a YAML file writes more than once in one place, with their lines (zero-based). */
export function repeatedKeys(text: string): { name: string; lines: number[] }[] {
  try {
    const { lines, repeated } = yamlSource(text);
    return repeated.map((r) => ({
      name: r.name,
      lines: [...r.before, r.last].map((n) => lines.linePos(n.range?.[0] ?? 0).line - 1),
    }));
  } catch {
    return [];
  }
}

/** AFS-569: what the inventory says of them: Ansible goes on, with the last. */
export function repeatedProblems(file: string, text: string): InventoryProblem[] {
  return repeatedKeys(text).map(({ name, lines }) => {
    const before = lines.slice(0, -1).map((l) => l + 1);
    return {
      file,
      line: lines.at(-1) as number,
      message: `${name} is written more than once here (also on line ${before.join(', ')}): Ansible uses only this last one`,
      goesOn: true,
      repeated: name,
    };
  });
}

/** The entries of a static YAML inventory: groups with `hosts`, `children` and `vars`. */
export function yamlEntries(
  file: string,
  text: string,
  { lines, doc }: YamlSource = yamlSource(text),
): OriginEntry[] {
  const out: OriginEntry[] = [];
  const lineOf = (node: unknown): number => {
    const at = (node as { range?: [number, number, number] } | null)?.range?.[0];
    return at === undefined ? 0 : lines.linePos(at).line - 1;
  };
  const keyName = (key: unknown): string | undefined =>
    isScalar(key) && key.value !== null ? String(key.value) : undefined;
  const walk = (groups: YAMLMap, depth: number) => {
    // A group inside itself, however it is written, is not followed forever.
    if (depth > 32) return;
    for (const pair of pairsOf(groups)) {
      const group = keyName(pair.key);
      const held = nodeOf(pair.value);
      if (!group) continue;
      out.push({ type: 'group', name: group, file, line: lineOf(pair.key) });
      if (!isMap(held)) continue;
      for (const part of pairsOf(held)) {
        const what = keyName(part.key);
        const names = nodeOf(part.value);
        if (what === 'hosts' && isMap(names))
          for (const host of pairsOf(names)) {
            const name = keyName(host.key);
            if (name)
              out.push({
                type: 'host',
                name: hostWord(name).name,
                group,
                file,
                line: lineOf(host.key),
              });
          }
        else if (what === 'children' && isMap(names)) walk(names, depth + 1);
      }
    }
  };
  if (isMap(doc.contents)) walk(doc.contents, 0);
  return out;
}

export interface InventoryProblem {
  file: string;
  /** Zero-based line. */
  line: number;
  /** What is wrong, and how it is written instead. */
  message: string;
  /** Ansible reads the file all the same: it leaves that line out, or takes it another way. */
  goesOn?: true;
  /** The key written more than once, of which only the last counts. */
  repeated?: string;
}

const scalarText = (node: unknown): string => {
  const v = (node as { value?: unknown; source?: string } | null) ?? {};
  return typeof v.source === 'string' ? v.source : String(v.value);
};

/**
 * What Ansible refuses in a static YAML inventory: it then reads nothing of the file, and says so
 * only in a warning of its own. The usual one is a value where a mapping belongs (a host given
 * its address directly). Found here so the view can point at the line.
 */
export function yamlProblems(
  file: string,
  text: string,
  { lines, doc }: YamlSource = yamlSource(text),
): InventoryProblem[] {
  const at = (node: unknown): number => {
    const start = (node as { range?: [number, number, number] } | null)?.range?.[0];
    return start === undefined ? 0 : lines.linePos(start).line - 1;
  };
  const out: InventoryProblem[] = doc.errors.map((e) => ({
    file,
    line: lines.linePos(e.pos[0]).line - 1,
    message: `The YAML does not read: ${e.message.split('\n')[0]}`,
  }));
  if (out.length) return out;
  const name = (key: unknown) => (isScalar(key) ? String(key.value) : '?');
  const empty = (v: unknown) => v === null || v === undefined || (isScalar(v) && v.value === null);
  const named = (key: unknown, of: 'host' | 'group') => {
    const message = nameProblem(key, of);
    if (message) out.push({ file, line: at(key), message });
  };
  const group = (key: unknown, given: unknown, depth: number) => {
    named(key, 'group');
    const value = nodeOf(given);
    if (empty(value) || depth > 32) return;
    if (!isMap(value)) {
      out.push({
        file,
        line: at(key),
        message: `The group ${name(key)} has a value where its hosts, vars and children belong: write them under it, or leave it empty`,
        goesOn: true,
      });
      return;
    }
    for (const part of pairsOf(value)) {
      const what = name(part.key);
      const under = nodeOf(part.value);
      if (!['hosts', 'vars', 'children'].includes(what)) {
        out.push({
          file,
          line: at(part.key),
          message: `${what} under the group ${name(key)}: a group holds hosts, vars and children only (a host goes under hosts:)`,
          goesOn: true,
        });
        continue;
      }
      if (empty(under)) continue;
      if (!isMap(under)) {
        out.push({
          file,
          line: at(part.key),
          message: `${what} of ${name(key)} is a ${isScalar(under) ? 'value' : 'list'}: write ${what === 'vars' ? 'name: value' : 'each name as a key'} under it`,
          ...(isScalar(under) ? { goesOn: true as const } : {}),
        });
        continue;
      }
      if (what === 'hosts')
        for (const host of pairsOf(under)) {
          named(host.key, 'host');
          const vars = nodeOf(host.value);
          const range = rangeProblem(name(host.key));
          if (range) out.push({ file, line: at(host.key), message: range });
          // Ansible takes an empty text for no variables.
          if (!empty(vars) && !isMap(vars) && !(isScalar(vars) && vars.value === ''))
            out.push({
              file,
              line: at(host.key),
              message: isScalar(vars)
                ? `${name(host.key)} has the value ${scalarText(vars)}: a host's variables go under it, so its address is written as ansible_host: ${scalarText(vars)} on the next line, indented`
                : `${name(host.key)} has a list: a host's variables go under it as name: value`,
            });
        }
      if (what === 'children')
        for (const child of pairsOf(under)) group(child.key, child.value, depth + 1);
    }
  };
  if (doc.contents && !isMap(doc.contents))
    out.push({ file, line: 0, message: 'The inventory is not a mapping of groups (all: …)' });
  else if (isMap(doc.contents))
    for (const top of pairsOf(doc.contents)) group(top.key, top.value, 0);
  return out;
}

/**
 * The words of a host's line as Ansible splits it (Python's shlex, AFD-514): quotes join and go, a
 * backslash keeps the next character, and `#` outside quotes starts a comment, also inside a word.
 * Undefined when a quote does not close or a backslash ends the line: Ansible refuses the file.
 */
export function iniHostWords(line: string): string[] | undefined {
  const { words, open } = shellWords(line);
  return open ? undefined : words.map((w) => w.text);
}

/** A host whose name starts with a bracket: a range (`[01:10]-sw`), an address, or either with a port. */
const BRACKET_HOST =
  /^\[(?:[^\]\s]+\]:\d+(?:\s|$)|[^\]:]+:[^\]:]+(?::\d+)?\]|[0-9a-f:.]*:[0-9a-f:.]*\](?::\d+)?(?:\s|$))/i;

/** How the line was likely meant (AFS-569). */
function wordHint(words: readonly string[], at: number): string {
  const word = words[at] as string;
  if (word.startsWith(';')) return 'after a host only # starts a comment';
  const before = at > 1 ? (words[at - 1] as string) : '';
  const eq = before.indexOf('=');
  // The value is not repeated: it may be a password.
  if (eq > 0) return `a value with a blank stands in quotes: ${before.slice(0, eq)}="..."`;
  if (/^(\d+(\.\d+){3}|[0-9a-f]*:[0-9a-f:]+|[\w-]+(\.[\w-]+)+)$/i.test(word))
    return `a host's address is written ansible_host=${word}`;
  return 'a variable is written name=value, each host stands on a line of its own';
}

/** What Ansible refuses in a static INI inventory: a word after a host that is not name=value. */
export function iniProblems(file: string, text: string): InventoryProblem[] {
  const out: InventoryProblem[] = [];
  let section: 'hosts' | 'children' | 'vars' = 'hosts';
  if (text.startsWith('\ufeff['))
    out.push({
      file,
      line: 0,
      message:
        'The file starts with a byte order mark, which Ansible does not read: save it as UTF-8 without it',
    });
  text.split(/\r?\n/).forEach((raw, line) => {
    const t = raw.trim();
    const problem = (message: string) => void out.push({ file, line, message });
    if (!t || t.startsWith('#') || t.startsWith(';')) return;
    const header = /^\[([^:\]\s]+)(?::(\w+))?\]\s*(?:#.*)?$/.exec(t);
    if (header) {
      if (header[2] && !['vars', 'children', 'hosts'].includes(header[2]))
        problem(
          `[${header[1]}:${header[2]}]: a section is a group, [group:vars] or [group:children]`,
        );
      section = header[2] === 'vars' || header[2] === 'children' ? header[2] : 'hosts';
      return;
    }
    if (t.startsWith('[') && (t.endsWith(']') || !BRACKET_HOST.test(t))) {
      const rest = /^\[[^\]\s]+\]\s*(\S.*)$/.exec(t)?.[1];
      problem(
        !t.includes(']')
          ? 'A section header that does not close: [group]'
          : rest
            ? `${t}: only a comment that starts with # may follow a section header`
            : `${t}: a section is a group without spaces, [group:vars] or [group:children]`,
      );
      return;
    }
    if (section === 'vars' && !t.includes('=')) problem(`${t}: a variable is written name=value`);
    if (section !== 'hosts') return;
    const words = iniHostWords(t);
    if (!words) {
      problem(`${t.split(/\s/)[0]}: a quote on this line does not close, or it ends with a \\`);
      return;
    }
    const range = rangeProblem(words[0] ?? '');
    if (range) problem(range);
    const at = words.findIndex((w, i) => i > 0 && !w.includes('='));
    if (at > 0) problem(`${words[0]}: "${words[at]}" is not name=value (${wordHint(words, at)})`);
  });
  return out;
}

/**
 * AFS-569: groups an INI file only names, in `[group:vars]` or under `:children`: Ansible refuses the
 * file at its end when no section and no source read before it (`known`) has them.
 */
export function iniUndefinedGroups(
  file: string,
  text: string,
  known: ReadonlySet<string>,
): InventoryProblem[] {
  const groups = new Set(['all', 'ungrouped', ...known]);
  const waiting = new Map<string, InventoryProblem>();
  let parent = '';
  text.split(/\r?\n/).forEach((raw, line) => {
    const t = raw.trim();
    if (!t || /^[#;]/.test(t)) return;
    const header = /^\[([^:\]\s]+)(?::(\w+))?\]\s*(?:#.*)?$/.exec(t);
    if (header) {
      const [, name = '', what] = header;
      parent = what === 'children' ? name : '';
      if (what !== 'vars') waiting.delete(name);
      else if (!groups.has(name))
        waiting.set(name, {
          file,
          line,
          message: `[${name}:vars]: no group ${name} is written, so Ansible refuses the file. Write [${name}] too`,
        });
      groups.add(name);
      return;
    }
    const child = parent && t.split(/[\s#]/)[0];
    if (child && !groups.has(child) && !waiting.has(child))
      waiting.set(child, {
        file,
        line,
        message: `${child} under [${parent}:children]: no group ${child} is written, so Ansible refuses the file. Write [${child}] too`,
      });
  });
  return [...waiting.values()];
}

/** The entries of a source and what Ansible refuses in it, from one parse (AFD-485). */
export function readSource(
  file: string,
  text: string,
  kind: SourceKind,
): { entries: OriginEntry[]; problems: InventoryProblem[] } {
  const orNone = <T>(read: () => T[]): T[] => {
    try {
      return read();
    } catch {
      return [];
    }
  };
  if (kind === 'ini')
    return {
      entries: orNone(() => iniEntries(file, text)),
      problems: orNone(() => iniProblems(file, text)),
    };
  if (kind !== 'yaml') return { entries: [], problems: [] };
  let source: YamlSource;
  try {
    source = yamlSource(text);
  } catch {
    return { entries: [], problems: [] };
  }
  return {
    entries: orNone(() => yamlEntries(file, text, source)),
    problems: orNone(() => [
      ...yamlProblems(file, text, source),
      ...(source.repeated.length ? repeatedProblems(file, text) : []),
    ]),
  };
}

export function sourceEntries(file: string, text: string, kind: SourceKind): OriginEntry[] {
  try {
    return kind === 'yaml' ? yamlEntries(file, text) : kind === 'ini' ? iniEntries(file, text) : [];
  } catch {
    // A file that does not read has no entries; Ansible says what is wrong with it.
    return [];
  }
}

const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** An IPv6 address with a port: its brackets are no range. */
const ADDRESS_PORT = /^\[[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*\]:\d+$/i;
const WHOLE = /^\s*[+-]?\d+\s*$/;

/**
 * The first range of a host name as Ansible takes it (its `expand_hostname_range`): what stands
 * for it, or why Ansible refuses it. Undefined: the name has none.
 */
function firstRange(
  pattern: string,
): { head: string; tail: string; count: number; at: (n: number) => string } | string | undefined {
  const open = pattern.indexOf('[');
  if (open < 0 || ADDRESS_PORT.test(pattern)) return undefined;
  const close = pattern.indexOf(']');
  if (close < open || pattern.includes('|')) return 'its brackets do not close';
  const bounds = pattern.slice(open + 1, close).split(':');
  if (bounds.length !== 2 && bounds.length !== 3)
    return 'a range is [first:last] or [first:last:step]';
  const from = bounds[0] || '0';
  const [, to = '', by = '1'] = bounds;
  if (!to) return 'it has no last value';
  const width = from.length > 1 && from.startsWith('0') ? from.length : 0;
  if (width && width !== to.length) return `${from} and ${to} have different lengths`;
  const parts = { head: pattern.slice(0, open), tail: pattern.slice(close + 1) };
  if (!WHOLE.test(by) || Number(by) === 0) return `its step ${by} is not a number above 0`;
  const step = Number(by);
  const [a, z] = [LETTERS.indexOf(from), LETTERS.indexOf(to)];
  if (a >= 0 && z >= 0) {
    if (a > z) return `${from} comes after ${to}`;
    const count = step < 0 ? 0 : Math.floor((z - a) / step) + 1;
    return { ...parts, count, at: (n) => LETTERS[a + n * step] as string };
  }
  if (!WHOLE.test(from) || !WHOLE.test(to))
    return `${from} and ${to} are not two numbers or letters`;
  const [first, last] = [Number(from), Number(to)];
  const count = Math.max(0, Math.floor((last - first) / step) + 1);
  return { ...parts, count, at: (n) => String(first + n * step).padStart(width, '0') };
}

/**
 * Why Ansible does not take a host's name for its range; undefined when it does. Ansible stops reading the file there: the hosts written after it are left out.
 */
export function rangeProblem(pattern: string): string | undefined {
  // The brackets of `[192.0.2.7]:22` are no range.
  const range = firstRange(hostWord(pattern).name);
  if (range === undefined) return undefined;
  if (typeof range === 'string')
    return `${pattern}: Ansible does not read this range (${range}) and stops there, without the hosts after it. Write it like sw[01:04]`;
  if (!range.count) return undefined;
  const next = rangeProblem(`${range.head}${range.at(0)}${range.tail}`);
  return next && `${pattern}${next.slice(next.indexOf(': '))}`;
}

/**
 * The names a host range stands for (`sw[01:10]`, `db-[a:c]`, with a step), 2000 at most; a plain
 * name is itself. Undefined when the range does not read.
 */
export function expandRange(pattern: string): string[] | undefined {
  const range = firstRange(pattern);
  if (range === undefined) return [pattern];
  if (typeof range === 'string' || range.count > 2000) return undefined;
  const out: string[] = [];
  for (let n = 0; n < range.count; n++) {
    const rest = expandRange(`${range.head}${range.at(n)}${range.tail}`);
    if (!rest) return undefined;
    out.push(...rest);
    if (out.length > 2000) return undefined;
  }
  return out;
}

/** Where each host and group is written, across the files of an inventory. */
export class OriginIndex {
  private readonly groups = new Map<string, Origin>();
  /** Host name → its places, each with the group it is written under. */
  private readonly hosts = new Map<string, (Origin & { group?: string })[]>();

  constructor(entries: readonly OriginEntry[]) {
    for (const e of entries) {
      if (e.type === 'group') {
        // The first place a group is written is where it opens.
        if (!this.groups.has(e.name)) this.groups.set(e.name, { file: e.file, line: e.line });
        continue;
      }
      const names = expandRange(e.name) ?? [e.name];
      const range = names.length > 1 || names[0] !== e.name ? e.name : undefined;
      for (const name of names) {
        const list = this.hosts.get(name) ?? [];
        list.push({ file: e.file, line: e.line, group: e.group, ...(range ? { range } : {}) });
        this.hosts.set(name, list);
      }
    }
  }

  group(name: string): Origin | undefined {
    return this.groups.get(name);
  }

  /** A host's place under this group when it is written there, else its first place. */
  host(name: string, group?: string): Origin | undefined {
    const list = this.hosts.get(name);
    const found = list?.find((o) => o.group === group) ?? list?.[0];
    if (!found) return undefined;
    const { group: _group, ...origin } = found;
    return origin;
  }
}

/** The `inventory` of an ansible.cfg's `[defaults]`: its sources as written, in order. */
export function defaultInventory(cfg: string): string[] {
  let inDefaults = false;
  for (const raw of cfg.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      inDefaults = header[1] === 'defaults';
      continue;
    }
    const m = inDefaults ? /^(inventory|hostfile)\s*[=:]\s*(.*)$/.exec(line) : null;
    if (m)
      return withoutComment(m[2] as string)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  }
  return [];
}

/**
 * A file saved, created or deleted in the repository (its path from the root) that the inventory
 * view has to read again for: a source of the inventory, variables beside one, or ansible.cfg.
 * `sources`: the files in use, when they are known.
 */
export function touchesInventory(rel: string, sources: readonly string[] | undefined): boolean {
  const path = rel.split('\\').join('/');
  const parts = path.split('/');
  if (parts.at(-1) === 'ansible.cfg') return true;
  if (parts.some((p) => p === 'group_vars' || p === 'host_vars')) return true;
  if (sources) return sources.some((s) => s === path || path.startsWith(`${s}/`));
  return /(^|\/)(hosts|inventor(y|ies))(\/|[._-]|$)/i.test(path);
}

/** A new, empty YAML inventory, with the shape shown in comments. */
export function newInventoryText(): string {
  return [
    '# An Ansible inventory: groups hold hosts, and a host can be in several groups.',
    '# Variables go under a host or under `vars:` of a group, or into host_vars/ and group_vars/.',
    '#',
    '# all:',
    '#   children:',
    '#     lab:',
    '#       hosts:',
    '#         sw-lab-01:',
    '#           ansible_host: 192.0.2.11',
    '#       vars:',
    '#         ansible_network_os: cisco.ios.ios',
    'all:',
    '  children: {}',
    '',
  ].join('\n');
}
