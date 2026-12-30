// Numbers as Ansible has them (AFD-560). Python tells 17.0 from 17 and has whole numbers of any
// length; JavaScript has neither, so a value read here and handed back to Ansible was another one.
// A number JavaScript would change is kept as its own text behind a mark: a plain text, which goes
// through JSON, a database and a copy like any other, and is written as the number again at the end.
// No use of JSON.rawJSON or of the reviver's source: VS Code's remote host may be an older Node.

const MARK = '\u0000';
const NUMBER = '-?(?:\\d+(?:\\.\\d+)?(?:[eE][-+]?\\d+)?|Infinity)|NaN';
const KEPT = new RegExp(`^${MARK}(?:${NUMBER})$`);
const TOKENS = new RegExp(`"[^"\\\\]*(?:\\\\.[^"\\\\]*)*"|${NUMBER}`, 'g');
const WRITTEN = new RegExp(`"\\\\u0000(${NUMBER})"`, 'g');
const WHOLE = /^-?\d+$/;

/** A number JavaScript would change, kept as its text. */
export const isKept = (value: unknown): boolean => typeof value === 'string' && KEPT.test(value);

/** The number a text writes: a JavaScript number where that is the same one, else its kept text. */
export function exactNumber(text: string): number | string {
  const n = Number(text);
  const js = String(n);
  if (WHOLE.test(text)) {
    const whole = BigInt(text).toString();
    return whole === js ? n : MARK + whole;
  }
  return Number.isFinite(n) && !WHOLE.test(js) ? n : MARK + text;
}

/** JSON, as Python writes it too (NaN, Infinity), with every number kept as it is. */
export const parseExact = (json: string): unknown =>
  JSON.parse(
    json.replace(TOKENS, (token) => {
      if (token[0] === '"') return token;
      const n = exactNumber(token);
      return typeof n === 'number' ? token : JSON.stringify(n);
    }),
  );

/** JSON of a value, its kept numbers as numbers; `.inf` and `.nan` in Python's words. */
export const exactJson = (value: unknown, indent?: number): string =>
  (
    JSON.stringify(
      value,
      (_, v) => (typeof v === 'number' && !Number.isFinite(v) ? MARK + v : v),
      indent,
    ) ?? ''
  ).replace(WRITTEN, '$1');

/** A value to show: its kept numbers as the digits they are. */
export function shownNumbers(value: unknown): unknown {
  if (typeof value === 'string') return isKept(value) ? value.slice(1) : value;
  if (Array.isArray(value)) return value.map(shownNumbers);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shownNumbers(v)]));
  return value;
}
