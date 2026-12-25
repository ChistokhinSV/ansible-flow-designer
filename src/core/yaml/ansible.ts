// Values as Ansible reads them (AFD-495, AFD-496). Ansible loads YAML with PyYAML, which follows
// YAML 1.1: `0600` is the number 384, `no` is false, `12:30:00` is 45000. The YAML library here
// follows YAML 1.2, where they are 600 and two texts. Every value that ends up in Ansible is read
// with these rules, so the flow holds what Ansible would hold; what is written back is quoted
// wherever the two readings differ (render.ts, engine/yamlWriter.ts), so it reads the same in both.
import {
  type Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  type Node,
  parseDocument,
  type Scalar,
  type ScalarTag,
  stringify,
} from 'yaml';

/** PyYAML's own patterns (resolver.py). The `yaml` package's 1.1 schema differs: `y`, `1e3`. */
const TRUE = /^(?:yes|Yes|YES|true|True|TRUE|on|On|ON)$/;
const FALSE = /^(?:no|No|NO|false|False|FALSE|off|Off|OFF)$/;
const NULL = /^(?:~|null|Null|NULL|)$/;
const INT =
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

/** Gives every unquoted value under `node` the value Ansible reads. Keys stay as they are. */
export function readAsAnsible(node: unknown, doc: Document, seen = new Set<unknown>()): void {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (isPlainScalar(node)) node.value = ansibleScalar(node.source);
  else if (isMap(node)) for (const p of node.items) readAsAnsible(p.value, doc, seen);
  else if (isSeq(node)) for (const item of node.items) readAsAnsible(item, doc, seen);
  else if (isAlias(node)) readAsAnsible(node.resolve(doc), doc, seen);
}

/** Input and output types whose default is text or names, whatever it looks like. */
const TEXT_TYPES = new Set(['string', 'host_list']);

/**
 * A flow file's values for Ansible: a binding's params and keywords, and the defaults of inputs and
 * outputs. The rest (titles, keys, conditions, settings) is the designer's own and keeps YAML 1.2:
 * a title `On` is a title. So does the default of a `string` input: its author said it is text.
 */
export function readFlowValues(doc: Document): void {
  const seen = new Set<unknown>();
  const walk = (node: unknown, up: string, upper: string) => {
    if (isSeq(node)) for (const item of node.items) walk(item, '', up);
    if (!isMap(node)) return;
    for (const p of node.items) {
      const key = isScalar(p.key) ? String(p.key.value) : '';
      const binding = (key === 'params' || key === 'keywords') && (up === 'impl' || up === 'undo');
      const contract = key === 'default' && (upper === 'inputs' || upper === 'outputs');
      if (binding || (contract && !TEXT_TYPES.has(String(node.get('type')))))
        readAsAnsible(p.value, doc, seen);
      else walk(p.value as Node | null, key, up);
    }
  };
  walk(doc.contents, '', '');
}

/** `parse` of the YAML library with Ansible's reading of values; throws on bad YAML as it does. */
export const parseAnsibleValue = (text: string): unknown => parseAnsible(text).toJS();

/** The same as a document, for readers that also need the places in the text. */
export function parseAnsible(text: string): Document {
  const doc = parseDocument(text, { logLevel: 'error' });
  if (doc.errors[0]) throw doc.errors[0];
  readAsAnsible(doc.contents, doc);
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

/** `stringify` of the YAML library, quoting what Ansible would not read as the same text. */
export function stringifyAnsible(
  value: unknown,
  options: { lineWidth?: number; flow?: boolean } = {},
): string {
  return stringify(value, {
    compat: 'yaml-1.1',
    customTags: (tags) => [EXPONENT, ...tags],
    lineWidth: options.lineWidth ?? 0,
    ...(options.flow ? { collectionStyle: 'flow', flowCollectionPadding: false } : {}),
  });
}
