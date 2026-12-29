// Values as Ansible reads them (AFD-495, AFD-496). Ansible loads YAML with PyYAML, which follows
// YAML 1.1: `0600` is the number 384, `no` is false, `12:30:00` is 45000. The YAML library here
// follows YAML 1.2, where they are 600 and two texts. Every value that ends up in Ansible is read
// with these rules, so the flow holds what Ansible would hold; what is written back is quoted
// wherever the two readings differ (render.ts, engine/yamlWriter.ts), so it reads the same in both.
import {
  type Document,
  type DocumentOptions,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  type ParseOptions,
  parseDocument,
  type Scalar,
  type ScalarTag,
  type SchemaOptions,
  stringify,
  visit,
  type YAMLMap,
  YAMLParseError,
} from 'yaml';

/**
 * AFD-499: a byte order mark, as some Windows editors write one, stands before the text. The YAML
 * library takes it for a column of the first line, and a list there no longer reads. A line break
 * in its place keeps every offset.
 */
export const afterMark = (text: string): string =>
  text.startsWith('\ufeff') ? `\n${text.slice(1)}` : text;

/** PyYAML's own patterns (resolver.py). The `yaml` package's 1.1 schema differs: `y`, `1e3`. */
const TRUE = /^(?:yes|Yes|YES|true|True|TRUE|on|On|ON)$/;
const FALSE = /^(?:no|No|NO|false|False|FALSE|off|Off|OFF)$/;
const NULL = /^(?:~|null|Null|NULL|)$/;
export const INT =
  /^[-+]?(?:0b[01_]+|0[0-7_]+|0|[1-9][0-9_]*|0x[0-9a-fA-F_]+|[1-9][0-9_]*(?::[0-5]?[0-9])+)$/;
const FLOAT =
  /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*)$/;
const INF = /^([-+]?)\.(?:inf|Inf|INF)$/;
const NAN = /^\.(?:nan|NaN|NAN)$/;

function integer(text: string): number | string {
  const digits = text.replaceAll('_', '').replace(/^[-+]/, '');
  let n: bigint;
  try {
    if (digits.includes(':'))
      n = digits.split(':').reduce((sum, part) => sum * 60n + BigInt(part), 0n);
    else if (/^0[0-7]+$/.test(digits)) n = BigInt(`0o${digits.slice(1)}`);
    else n = BigInt(digits);
  } catch {
    // `0b_`: PyYAML refuses the file.
    return text;
  }
  if (text.startsWith('-')) n = -n;
  // A number JavaScript cannot hold exactly keeps its digits as text: rounded, it was another one.
  const exact = n >= Number.MIN_SAFE_INTEGER && n <= Number.MAX_SAFE_INTEGER;
  return exact ? Number(n) : n.toString();
}

function float(text: string): number {
  const digits = text.replaceAll('_', '').replace(/^[-+]/, '');
  const n = digits.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  return text.startsWith('-') ? -n : n;
}

/** The value of an unquoted scalar. A date stays its text: Ansible prints a date the same way. */
export function ansibleScalar(source: string): string | number | boolean | null {
  if (NULL.test(source)) return null;
  if (TRUE.test(source)) return true;
  if (FALSE.test(source)) return false;
  if (INT.test(source)) return integer(source);
  if (FLOAT.test(source)) return float(source);
  if (NAN.test(source)) return Number.NaN;
  const inf = INF.exec(source);
  if (inf) return inf[1] === '-' ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  return source;
}

/** Unquoted, with no tag: the only scalars whose meaning depends on the YAML version. */
export const isPlainScalar = (node: unknown): node is Scalar & { source: string } =>
  isScalar(node) && node.type === 'PLAIN' && !node.tag && typeof node.source === 'string';

// AFD-510: merge keys. PyYAML applies `<<: *anchor` to every mapping it reads, and a flow is written
// by people who know it from their playbooks. The tree keeps the key as it is written (an edit
// touches no other byte); the plain data holds what the mapping comes to. A quoted "<<" is text.

/** `<<` as written without quotes. */
export const isMergeKey = (key: unknown): boolean => isPlainScalar(key) && key.source === '<<';

/** What a mapping with merge keys comes to, and what an alias names, as the file was read. */
const merged = new WeakMap<object, readonly Pair[]>();
const named = new WeakMap<object, Node>();

/** The pairs of a mapping as Ansible reads them: those merged into it first, its own over them. */
export const pairsOf = (map: YAMLMap): readonly Pair[] => merged.get(map) ?? map.items;

/** The node itself, or the one an alias names. */
export const nodeOf = (node: unknown): unknown =>
  isAlias(node) ? (named.get(node) ?? node) : node;

const keyText = (key: unknown): string =>
  isScalar(key) ? (key.value === null ? '' : String(key.value)) : String(key);

/** Values that merge keys may bring into one mapping: far above real files, far below a YAML bomb. */
const MERGE_BUDGET = 100_000;
let spent = 0;

/** Plain data of a node read with these rules, also of one alone: aliases and merges resolved. */
export function plainOf(node: unknown): unknown {
  const outer = spent;
  try {
    return plain(node, new Set());
  } finally {
    spent = outer;
  }
}

function plain(given: unknown, open: Set<unknown>): unknown {
  const node = nodeOf(given);
  if (++spent > MERGE_BUDGET)
    throw new Error('The YAML aliases here expand to more than 100,000 values');
  if (isScalar(node)) return node.value;
  if (!isMap(node) && !isSeq(node)) return node ?? null;
  if (open.has(node)) throw new Error('A YAML alias here names something that contains it');
  open.add(node);
  const out = isSeq(node) ? node.items.map((i) => plain(i, open)) : {};
  if (isMap(node)) for (const p of pairsOf(node)) put(out, keyText(p.key), plain(p.value, open));
  open.delete(node);
  return out;
}

/** A key called `__proto__` is data here, not the object's prototype. */
const put = (out: object, key: string, value: unknown) =>
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });

/** Works out the merge keys of one mapping; what they cannot merge is an error, as in Ansible. */
function readMerges(map: YAMLMap, doc: Document, open: readonly unknown[] = []): readonly Pair[] {
  const known = merged.get(map);
  if (known || !map.items.some((p) => isMergeKey(p.key))) return known ?? map.items;
  const all = new Map<string, Pair>();
  const bad = (key: unknown, message: string) => {
    const [from, , to] = (key as Node).range ?? [0, 0, 0];
    doc.errors.push(new YAMLParseError([from, to], 'BAD_ALIAS', message));
  };
  // Pairs of one mapping: a later one replaces the value, as a Python dict does.
  const add = (pairs: readonly Pair[]) => {
    for (const p of pairs) all.set(keyText(p.key), p);
  };
  for (const pair of map.items) {
    if (!isMergeKey(pair.key)) continue;
    const value = targetOf(pair.value, doc);
    const sources = isSeq(value) ? value.items.map((i) => targetOf(i, doc)) : [value];
    if (!sources.every((s) => isMap(s)))
      bad(pair.key, 'The merge key << takes a mapping or a list of mappings');
    else if (sources.some((s) => s === map || open.includes(s)))
      bad(pair.key, 'The merge key << names a mapping that contains it');
    // The first of a list wins, so it is laid over the others.
    else for (const s of [...sources].reverse()) add(readMerges(s as YAMLMap, doc, [...open, map]));
  }
  add(map.items.filter((p) => !isMergeKey(p.key)));
  const pairs = [...all.values()];
  merged.set(map, pairs);
  // The library's own conversion to plain data asks each key how it goes into the object: the
  // first merge key brings the merged pairs, and the mapping's own keys then go over them.
  for (const p of map.items)
    if (isMergeKey(p.key)) (p.key as unknown as Merging).addToJSMap = bring(map);
  return pairs;
}

interface Merging {
  addToJSMap(ctx: unknown, into: Record<string, unknown> | Map<unknown, unknown>): void;
}

const bring =
  (map: YAMLMap): Merging['addToJSMap'] =>
  (_, into) => {
    const own = new Set(map.items.filter((p) => !isMergeKey(p.key)).map((p) => keyText(p.key)));
    const has = into instanceof Map ? new Map(into) : { ...into };
    const get = (key: string) => (has instanceof Map ? has.get(key) : has[key]);
    const holds = (key: string) => (has instanceof Map ? has.has(key) : Object.hasOwn(has, key));
    const set = (key: string, value: unknown) =>
      into instanceof Map ? into.set(key, value) : put(into, key, value);
    // Merged keys come first, as in Python; one the mapping writes itself keeps its own value.
    if (into instanceof Map) into.clear();
    else for (const key of Object.keys(into)) delete into[key];
    for (const p of pairsOf(map)) {
      const key = keyText(p.key);
      if (holds(key)) set(key, get(key));
      // Its own key, read after this one, keeps the place it has here.
      else set(key, own.has(key) ? undefined : plainOf(p.value));
    }
  };

const targetOf = (node: unknown, doc: Document): unknown => {
  if (!isAlias(node)) return node;
  const target = named.get(node) ?? node.resolve(doc);
  if (target) named.set(node, target);
  return target;
};

/** Reads the merge keys of a whole file that Ansible reads, and leaves its values as they are. */
export function readMergeKeys(doc: Document, text: string): void {
  // Most files have no alias and no merge key: they are not walked for them.
  if (!/<<|\*/.test(text)) return;
  visit(doc, {
    Alias: (_, a) => void targetOf(a, doc),
    Map: (_, map) => void readMerges(map, doc),
  });
}

/** The values of a flow file that Ansible reads as 17.0 and JavaScript as 17 (R3T1-2). */
const changed = new WeakMap<Document, Set<unknown>>();

/**
 * Where those stand in the file, and how they are written there. `key`: a key that Ansible reads as
 * no text (`443:`, `yes:`) and that is one here (R4T1-1).
 */
export function changedNumbers(
  doc: Document,
  text: string,
): { path: (string | number)[]; written: string; key?: true }[] {
  const nodes = changed.get(doc);
  const out: ReturnType<typeof changedNumbers> = [];
  if (!nodes && !/[\s{,](?:[-+.]?\d[\w.:+-]*|yes|no|on|off|true|false|null|~)\s*:/i.test(text))
    return out;
  visit(doc, {
    Scalar: (at, node, up) => {
      const key = at === 'key';
      if (
        key
          ? !isPlainScalar(node) || typeof ansibleScalar(node.source) === 'string'
          : !nodes?.has(node)
      )
        return;
      const path = up.flatMap((n, i): (string | number)[] =>
        isPair(n)
          ? [keyText(n.key)]
          : isSeq(n)
            ? [(n.items as unknown[]).indexOf(up[i + 1] ?? node)]
            : [],
      );
      out.push({ path, written: (node as { source: string }).source, ...(key ? { key } : {}) });
    },
  });
  return out;
}

/** Gives every unquoted value under `node` the value Ansible reads. Keys stay as they are: text. */
export function readAsAnsible(node: unknown, doc: Document, seen = new Set<unknown>()): void {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (isPlainScalar(node)) {
    node.value = ansibleScalar(node.source);
    if (Number.isInteger(node.value) && FLOAT.test(node.source))
      changed.set(doc, (changed.get(doc) ?? new Set()).add(node));
  } else if (isMap(node)) for (const p of node.items) readAsAnsible(p.value, doc, seen);
  else if (isSeq(node)) for (const item of node.items) readAsAnsible(item, doc, seen);
  else if (isAlias(node)) readAsAnsible(targetOf(node, doc), doc, seen);
}

/** Input and output types whose default is text or names, whatever it looks like. */
const TEXT_TYPES = new Set(['string', 'host_list']);

/**
 * A flow file's values for Ansible: a binding's params and keywords, and the defaults of inputs and
 * outputs. The rest (titles, keys, conditions, settings) is the designer's own and keeps YAML 1.2:
 * a title `On` is a title. So does the default of a `string` input: its author said it is text.
 */
export function readFlowValues(doc: Document, text: string): void {
  const seen = new Set<unknown>();
  const merging = new Set<unknown>();
  const walk = (node: unknown, up: string, upper: string) => {
    if (isSeq(node)) for (const item of node.items) walk(item, '', up);
    if (!isMap(node)) return;
    for (const p of node.items) {
      // What is merged in stands where the mapping stands, whatever holds the anchor.
      if (isMergeKey(p.key)) {
        const value = targetOf(p.value, doc);
        if (merging.has(p)) continue;
        merging.add(p);
        for (const s of isSeq(value) ? value.items : [value]) walk(targetOf(s, doc), up, upper);
        continue;
      }
      const key = isScalar(p.key) ? String(p.key.value) : '';
      const binding = (key === 'params' || key === 'keywords') && (up === 'impl' || up === 'undo');
      const contract = key === 'default' && (upper === 'inputs' || upper === 'outputs');
      if (binding || (contract && !TEXT_TYPES.has(String(node.get('type')))))
        readAsAnsible(p.value, doc, seen);
      // A text input's 17.0, 1.10 or 007 is that text, not the number YAML makes of it.
      else if (
        contract &&
        node.get('type') === 'string' &&
        isPlainScalar(p.value) &&
        typeof p.value.value === 'number' &&
        String(p.value.value) !== p.value.source
      )
        p.value.value = p.value.source;
      else walk(p.value as Node | null, key, up);
    }
  };
  readMergeKeys(doc, text);
  walk(doc.contents, '', '');
}

/** Reads a whole file of Ansible's own: its values and its merge keys. */
export function readFile(doc: Document, text: string): void {
  readMergeKeys(doc, text);
  readAsAnsible(doc.contents, doc);
}

/** The library's rule for keys written twice, but `<<` may stand twice, as in Ansible. */
const uniqueKeys = (a: unknown, b: unknown): boolean =>
  a === b ||
  (isScalar(a) && isScalar(b) && a.value === b.value && !isMergeKey(a) && !isMergeKey(b));

/** Whether a mapping writes a key twice by that rule, in one pass over its keys. */
function repeatsKeys(doc: Document): boolean {
  let found = false;
  visit(doc, {
    Map: (_, map) => {
      const seen = new Set<unknown>();
      for (const { key } of map.items) {
        // `.nan` is no key's equal, not even its own.
        if (!isScalar(key) || isMergeKey(key) || Number.isNaN(key.value)) continue;
        if (seen.has(key.value)) {
          found = true;
          return visit.BREAK;
        }
        seen.add(key.value);
      }
    },
  });
  return found;
}

/**
 * `parseDocument` that refuses a key written twice. CR-S10: the library compares each key with every
 * other (12 million times for 5,000 hosts), so it is asked only for its words, when there is one.
 */
export function parseUnique<
  O extends Omit<ParseOptions & DocumentOptions & SchemaOptions, 'uniqueKeys'>,
>(text: string, options: O) {
  const doc = parseDocument(text, { ...options, uniqueKeys: false });
  return repeatsKeys(doc) ? parseDocument(text, { ...options, uniqueKeys }) : doc;
}

/** A key written more than once in one mapping: Ansible warns, and takes the last. */
export interface RepeatedKey {
  name: string;
  /** The last of them, which counts, and those before it. */
  last: Node;
  before: Node[];
}

/**
 * R3T6-1: reads a mapping that writes a key twice as Ansible does: the last value counts, at the
 * place of the first. For a document parsed without `uniqueKeys`; called before the merge keys.
 */
export function readRepeatedKeys(doc: Document): RepeatedKey[] {
  const out: RepeatedKey[] = [];
  visit(doc, {
    Map: (_, map) => {
      const pairs = new Map<string, Pair>();
      const keys = new Map<string, Node[]>();
      for (const pair of map.items) {
        if (!isScalar(pair.key)) return;
        if (isMergeKey(pair.key)) continue;
        const id = `${typeof pair.key.value}:${pair.key.value}`;
        pairs.set(id, pair);
        const had = keys.get(id);
        if (had) had.push(pair.key);
        else keys.set(id, [pair.key]);
      }
      if (pairs.size === map.items.length) return;
      for (const [, nodes] of keys)
        if (nodes.length > 1)
          out.push({
            name: keyText(nodes[0]),
            last: nodes.at(-1) as Node,
            before: nodes.slice(0, -1),
          });
      // With merge keys, `readMerges` lays the pairs over each other in the same way.
      if (!map.items.some((p) => isMergeKey(p.key))) merged.set(map, [...pairs.values()]);
    },
  });
  return out;
}

/** `parse` of the YAML library with Ansible's reading of values; throws on bad YAML as it does. */
export const parseAnsibleValue = (text: string, repeated = false): unknown =>
  parseAnsible(text, repeated).toJS();

/**
 * The same for a value handed on to Ansible: `exact` gives a number by its text where JavaScript
 * has no such number (17.0, a whole number of 18 digits).
 */
export function parseAnsibleExact(text: string, exact: (text: string) => unknown): unknown {
  const doc = parseAnsible(text);
  visit(doc, {
    Scalar: (place, node) => {
      if (place === 'key' || !isPlainScalar(node)) return;
      const { source, value } = node;
      const whole = Number.isInteger(value);
      if (whole && !INT.test(source)) node.value = exact(`${BigInt(value as number)}.0`);
      else if (typeof value === 'string' && INT.test(source)) node.value = exact(value);
    },
  });
  return doc.toJS();
}

/**
 * The same as a document, for readers that also need the places in the text. `repeated`: a file
 * Ansible reads as it stands, where a key may be written twice (`readRepeatedKeys`).
 */
export function parseAnsible(text: string, repeated = false): Document {
  const doc: Document = repeated
    ? parseDocument(afterMark(text), { logLevel: 'error', uniqueKeys: false })
    : parseUnique(afterMark(text), { logLevel: 'error' });
  if (repeated && !doc.errors[0]) readRepeatedKeys(doc);
  if (!doc.errors[0]) readFile(doc, text);
  if (doc.errors[0]) throw doc.errors[0];
  return doc;
}

/**
 * A number as YAML 1.1 reads it back: PyYAML takes `1e-7` for text (it wants a dot and a signed
 * exponent), and writes infinity its own way.
 */
export function numberText(n: number): string {
  if (Number.isNaN(n)) return '.nan';
  if (!Number.isFinite(n)) return n < 0 ? '-.inf' : '.inf';
  const text = String(n);
  return text.includes('.') ? text : text.replace('e', '.0e');
}

const EXPONENT: ScalarTag = {
  identify: (v) => typeof v === 'number' && /[eIN]/.test(String(v)),
  default: true,
  tag: 'tag:yaml.org,2002:float',
  // Only for writing: no text resolves to it.
  test: /(?!)/,
  resolve: (s) => s,
  stringify: ({ value }) => numberText(value as number),
};

/** PyYAML gives a lone `=` or `<<` a type of its own and then refuses the file: they are quoted. */
const REFUSED: ScalarTag = {
  tag: 'tag:yaml.org,2002:str',
  identify: (v) => v === '=' || v === '<<',
  default: true,
  test: /(?!)/,
  resolve: (s) => s,
  stringify: ({ value }) => JSON.stringify(value),
};

/**
 * `stringify` of the YAML library, quoting what Ansible would not read as the same text.
 * `aliases: false` writes out what the value holds more than once, where the library would write
 * an anchor and aliases.
 */
export function stringifyAnsible(
  value: unknown,
  options: { lineWidth?: number; flow?: boolean; aliases?: boolean } = {},
): string {
  return stringify(value, {
    compat: 'yaml-1.1',
    customTags: (tags) => [EXPONENT, REFUSED, ...tags],
    lineWidth: options.lineWidth ?? 0,
    aliasDuplicateObjects: options.aliases ?? true,
    ...(options.flow ? { collectionStyle: 'flow', flowCollectionPadding: false } : {}),
  });
}
