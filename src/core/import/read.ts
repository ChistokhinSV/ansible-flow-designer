// Reading Ansible files for an import (AFD-26): YAML with Ansible's tags, the line of every mapping,
// repository paths and ansible.cfg. Pure: files come through a SourceIO, so the same reader runs in
// the extension (workspace.fs), the MCP server (files inside its roots) and tests (memory).
import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  type Node,
  parseDocument,
  type ScalarTag,
  visit,
} from 'yaml';
import { jinjaLiteral } from '../engine/util';
import {
  ansibleScalar,
  INT,
  isMergeKey,
  isPlainScalar,
  readAsAnsible,
  readMergeKeys,
  readRepeatedKeys,
} from '../yaml/ansible';
import { VAULT } from './secrets';

/** Files by repository path (forward slashes, no leading slash). */
export interface SourceIO {
  /** The text of a file, or undefined when it is missing or not allowed. */
  read(path: string): Promise<string | undefined>;
  /** Entries of a folder ('' is the root); empty when it is missing. */
  list(dir: string): Promise<{ name: string; dir: boolean }[]>;
  /** Cheaper than read when the host can tell. */
  exists?(path: string): Promise<boolean>;
}

export async function exists(io: SourceIO, path: string): Promise<boolean> {
  return io.exists ? io.exists(path) : (await io.read(path)) !== undefined;
}

// ---- paths ---------------------------------------------------------------------------------------

export function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.replaceAll('\\', '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && out.length && out[out.length - 1] !== '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function join(...parts: string[]): string {
  return normalize(parts.filter(Boolean).join('/'));
}

/** `to` relative to the folder `from`, both repository paths. */
export function relative(from: string, to: string): string {
  const a = normalize(from).split('/').filter(Boolean);
  const b = normalize(to).split('/').filter(Boolean);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/') || '.';
}

export const isTemplated = (s: string) => /{{|{%/.test(s);

// ---- YAML ----------------------------------------------------------------------------------------

/** PyYAML's pattern of a date with a time. */
const DATE_TIME =
  /^\d{4}-\d\d?-\d\d?(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d\d?(?::\d\d)?))?$/;

/** The line (1-based) where a mapping started, for notes and the outline. */
export const LINE = Symbol('line');

export type Plain = string | number | boolean | null | typeof VAULT | Plain[] | PlainMap;
export interface PlainMap {
  [key: string]: Plain;
  [LINE]?: number;
}

const vault: ScalarTag = { tag: '!vault', resolve: () => VAULT as unknown as string };
// A flow has no such tag: the text is written so that a template gives it back as it is.
const unsafe: ScalarTag = { tag: '!unsafe', resolve: jinjaLiteral };

/** A file that is encrypted as a whole (ansible-vault encrypt): nothing in it can be read. */
export const isVaultFile = (text: string) => text.trimStart().startsWith('$ANSIBLE_VAULT;');

/**
 * Parses one YAML document the way Ansible reads it: `!vault` values become VAULT (the ciphertext is
 * dropped), `!unsafe` is a text whose braces are written as text, merge keys apply, every mapping remembers its line, and
 * unquoted values are what YAML 1.1 makes of them (AFD-496: `0600` is 384, `no` is false).
 * `inexact`: what plain data cannot hold as Ansible does, in words with its line. `repeated`: keys
 * written more than once in one mapping, with the line of the last: that one counts (AFD-562).
 */
export function parseAnsible(text: string): {
  value: Plain;
  error?: string;
  inexact?: string[];
  repeated?: { key: string; line: number }[];
} {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text.replace(/^\ufeff/, ''), {
    lineCounter,
    customTags: [vault, unsafe],
    uniqueKeys: false,
  });
  const repeated = (doc.errors.length ? [] : readRepeatedKeys(doc)).map((k) => ({
    key: k.name,
    line: lineCounter.linePos(k.last.range?.[0] ?? 0).line,
  }));
  if (!doc.errors.length) readMergeKeys(doc, text);
  if (doc.errors.length) return { value: null, error: doc.errors[0]?.message.split('\n')[0] };
  readAsAnsible(doc.contents, doc);
  const inexact: string[] = [];
  const at = (node: Node) => `line ${lineCounter.linePos(node.range?.[0] ?? 0).line}`;
  const saw = (node: Node, what: string) => inexact.push(`${at(node)}: ${what}`);
  visit(doc, {
    Collection: (_key, node) => {
      if (node.tag !== unsafe.tag) return;
      visit(node, {
        Scalar: (key, inner) => {
          if (key !== 'key' && inner.tag !== unsafe.tag && typeof inner.value === 'string')
            inner.value = jinjaLiteral(inner.value);
        },
      });
    },
    Scalar: (key, node) => {
      if (!isPlainScalar(node)) return;
      const value = ansibleScalar(node.source);
      if (key === 'key') {
        if (value !== null && typeof value !== 'string')
          saw(node, `the key ${node.source} is text in the flow (${value} in Ansible)`);
      } else if (typeof value === 'number' && Number.isInteger(value) && node.source.includes('.'))
        saw(node, `${node.source} is kept as ${value}`);
      else if (typeof value === 'string' && INT.test(node.source))
        saw(node, `${node.source} is kept as text (a number in Ansible)`);
      else if (typeof value === 'string' && DATE_TIME.test(node.source))
        saw(
          node,
          `${node.source} is kept as text (a date with a time in Ansible, written its own way)`,
        );
    },
  });
  // AFD-129: each alias's anchor, found in one pass (Alias.resolve walks the whole document per
  // call), and a budget for what aliases expand to: a billion-laughs file of under 1 KB would
  // otherwise expand to 10^9 nodes and take the extension host or the MCP server down.
  const anchorOf = new Map<unknown, unknown>();
  const seen = new Map<string, unknown>();
  visit(doc, {
    Node: (_key, node) => {
      if (isAlias(node)) anchorOf.set(node, seen.get(node.source));
      else if (node.anchor) seen.set(node.anchor, node);
    },
  });
  let budget = ALIAS_BUDGET;
  const plain = (node: unknown, depth: number, aliased: boolean): Plain => {
    if (depth > 64) return null;
    if (aliased && --budget < 0) throw new AliasBudget();
    if (isAlias(node)) return plain(anchorOf.get(node), depth + 1, true);
    if (isMap(node)) {
      const out: PlainMap = {};
      const range = (node as Node).range;
      if (range) out[LINE] = lineCounter.linePos(range[0]).line;
      const merged: PlainMap[] = [];
      const own: [string, Plain][] = [];
      for (const pair of node.items) {
        // A key as written: `0600:` is not the key "600".
        const key = isPlainScalar(pair.key)
          ? pair.key.source
          : isScalar(pair.key)
            ? String(pair.key.value)
            : String(pair.key);
        const value = plain(pair.value, depth + 1, aliased);
        if (isMergeKey(pair.key)) {
          // The first of a list wins, and a later `<<` over an earlier one.
          merged.unshift(...((Array.isArray(value) ? value : [value]) as PlainMap[]));
        } else own.push([key, value]);
      }
      // Merged keys come first, as in Python (AFD-514): dict2items and to_json show the order.
      for (const m of merged.reverse()) for (const [k, v] of Object.entries(m)) set(out, k, v);
      for (const [k, v] of own) set(out, k, v);
      return out;
    }
    if (isSeq(node)) return node.items.map((i) => plain(i, depth + 1, aliased));
    if (isScalar(node)) return node.value as Plain;
    return null;
  };
  try {
    return {
      value: plain(doc.contents, 0, false),
      ...(inexact.length ? { inexact } : {}),
      ...(repeated.length ? { repeated } : {}),
    };
  } catch (e) {
    if (!(e instanceof AliasBudget)) throw e;
    return {
      value: null,
      error: `its aliases expand to more than ${ALIAS_BUDGET.toLocaleString('en')} values`,
    };
  }
}

/** What an import says of keys written twice: Ansible warns of them, and takes the last. */
export function repeatedNotes(path: string, { repeated = [] }: ReturnType<typeof parseAnsible>) {
  const said = repeated
    .slice(0, 5)
    .map(
      ({ key, line }) =>
        `${path}:${line}: ${key} is written more than once in the same place. Only the last one counts, as in Ansible; what the others say is left out.`,
    );
  const more = repeated.length - said.length;
  return more ? [...said, `${path}: ${more} more keys are written more than once.`] : said;
}

/** Values aliases may expand to in one file: far above real playbooks, far below a YAML bomb. */
const ALIAS_BUDGET = 100_000;

class AliasBudget extends Error {}

/** A key called `__proto__` is data here, not the object's prototype. */
function set(out: PlainMap, key: string, value: Plain): void {
  if (key === '__proto__')
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  else out[key] = value;
}

export const isMapping = (v: unknown): v is PlainMap =>
  !!v && typeof v === 'object' && !Array.isArray(v);

export const lineOf = (v: unknown): number | undefined =>
  isMapping(v) ? (v as PlainMap)[LINE] : undefined;

/** A copy without the line markers and with VAULT kept (secrets are handled by the mapper). */
export function toValue(v: Plain): unknown {
  if (Array.isArray(v)) return v.map(toValue);
  if (isMapping(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toValue(x)]));
  return v;
}

// ---- ansible.cfg ---------------------------------------------------------------------------------

export interface AnsibleConfig {
  /** Folder of the ansible.cfg file. */
  dir: string;
  rolesPath: string[];
  collectionsPath: string[];
  /** The folders of the repository's own modules and action plugins (`library`, `action_plugins`). */
  libraryPath?: string[];
  actionPluginsPath?: string[];
  /** `explicit`: plays gather facts only when they ask. */
  gathering?: string;
}

/** The [defaults] section of an ansible.cfg (paths relative to its folder, `~` left out). */
export function parseConfig(text: string, dir: string): AnsibleConfig {
  let section = '';
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[#;].*$/, '').trim();
    const head = /^\[(.+)\]$/.exec(line);
    if (head) section = head[1]?.trim().toLowerCase() ?? '';
    else if (section === 'defaults') {
      const kv = /^([A-Za-z_]+)\s*[=:]\s*(.*)$/.exec(line);
      if (kv?.[1]) values[kv[1].toLowerCase()] = kv[2]?.trim() ?? '';
    }
  }
  const paths = (v?: string) =>
    (v ?? '')
      .split(/[:,]/)
      .map((p) => p.trim())
      .filter((p) => p && !p.startsWith('~') && !p.startsWith('/') && !/^[A-Za-z]:/.test(p))
      .map((p) => join(dir, p));
  return {
    dir,
    rolesPath: paths(values.roles_path),
    collectionsPath: paths(values.collections_path ?? values.collections_paths),
    libraryPath: paths(values.library),
    actionPluginsPath: paths(values.action_plugins),
    gathering: values.gathering?.toLowerCase(),
  };
}
