// AFD-507: what a person types in a value's box, as data. A box shows no quotes, so nobody can see
// there that YAML would read `23:00` as 1380, `0644` as 420 and `no` as false: only what is plainly
// a number, true or false, a list `[a, b]` or a map `{k: v}` is one; the rest is the text typed.
// (Text typed as YAML, in a file or a YAML field, is read by `parseAnsibleValue`.)
import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { isPlainScalar } from './ansible';

const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const TEMPLATE = /^\{[{%]/;
const QUOTED = /^(?:".*"|'.*')$/s;
const YES = /^(?:true|yes|on)$/i;
const NO = /^(?:false|no|off)$/i;

function word(text: string, was?: unknown): string | number | boolean {
  if (/^true$/i.test(text)) return true;
  if (/^false$/i.test(text)) return false;
  // Over a yes or no, `no` can only mean false: as the text "no" it would count as set.
  if (typeof was === 'boolean' && (YES.test(text) || NO.test(text))) return YES.test(text);
  if (!DECIMAL.test(text)) return text;
  // A number that would not come back as typed stays text: the version 1.10 is not 1.1, and a long
  // id loses its last digits. Over a number, 2.0 is the number 2; 1.10 is a version there too.
  const n = Number(text);
  const plain = text.replace(/\.0+$/, '');
  // Up to 15 digits always come back; of more, only what reads back the same (AFD-514).
  const exact = String(n) === plain || plain.replace(/^[-0.]+|\./g, '').length <= 15;
  const same =
    String(n) === text || (typeof was === 'number' && exact && /\.(?:0+|\d*[1-9])$/.test(text));
  return same ? n : text;
}

/** The same inside a list or map, where quotes can be typed; there an empty value and null are none. */
function readTyped(node: unknown): boolean {
  if (isAlias(node)) return false;
  if (isPlainScalar(node)) {
    const { source } = node;
    // The box shows a number as JSON writes it: 1e+21 is that number still.
    const n = Number(source);
    if (/^(?:|~|null)$/.test(source)) node.value = null;
    else node.value = source === String(n) && Number.isFinite(n) ? n : word(source);
    return true;
  }
  if (isMap(node)) return node.items.every((p) => p.value === null || readTyped(p.value));
  if (isSeq(node)) return node.items.every(readTyped);
  return true;
}

/**
 * The value typed in a box. `was`: the value it replaces, when there is one: a value that was text
 * stays text (`"0600"` changed to 0644 is the text 0644), unless a list or a map is typed over it.
 */
export function typedValue(text: string, was?: unknown): unknown {
  const t = text.trim();
  if (t === '' || TEMPLATE.test(t)) return t;
  const wasText = typeof was === 'string' ? was.trim() : undefined;
  const brackets = /^[[{]/;
  if (brackets.test(t) && !(wasText !== undefined && brackets.test(wasText))) {
    const doc = parseDocument(t, { logLevel: 'error' });
    const collection = isMap(doc.contents) || isSeq(doc.contents);
    return !doc.errors.length && collection && readTyped(doc.contents) ? doc.toJS() : t;
  }
  // Quotes round the whole say it is text, and are not part of it, unless the old text had them.
  if (QUOTED.test(t) && !(wasText !== undefined && QUOTED.test(wasText))) {
    const doc = parseDocument(t, { logLevel: 'error' });
    const v = isScalar(doc.contents) && !doc.errors.length ? doc.contents.value : undefined;
    return typeof v === 'string' ? v : t;
  }
  return wasText !== undefined ? t : word(t, was);
}
