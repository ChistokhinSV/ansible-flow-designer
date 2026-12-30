// AFD-560: how a decision reads the backslashes in its texts. Up to 1.3 the generated code kept every
// one (`'\b'` was a backslash and a b, so a regex worked as typed); since 2.0 a decision reads as a
// `when:` does, where `'\n'` is a line break. A decision whose answer that would turn round, by an
// escape nobody means, keeps the earlier reading, and Problems says what to write. The debugger
// reads the same way: probe/afd_lib/render.py has these rules too, and the tests share their cases.
import { stringLiterals, unwrapped } from './jinja';

export interface Backslash {
  /** The text as it is written, with its quotes. */
  written: string;
  /** What says the same to a decision and to a `when:`; undefined when only a person can tell. */
  write?: string;
}

interface Read {
  /** The text for `{% if %}`, where Ansible reads escapes. */
  text: string;
  /** Texts read as up to 1.3, and not as a `when:` reads them. */
  kept: Backslash[];
  /** Texts read as a `when:` does, that look as if a plain backslash is meant. */
  unsure: Backslash[];
  /** Regexes that Ansible refuses as they are read here, whatever the host has. */
  broken: Backslash[];
}

/**
 * What stands before the text of a regex: a test, a filter, or the name of either for `select` and
 * `map` (AFD-560).
 */
const PATTERN =
  /(?:\bis\s+(?:not\s+)?(?:ansible\.builtin\.)?(?:search|match|regex)|\bregex_(?:search|findall|replace))\s*\(?\s*(?:pattern\s*=\s*)?$|['"](?:ansible\.builtin\.)?(?:search|match|regex(?:_(?:search|findall|replace))?)['"]\s*,\s*$/;

/** One escape: `\x41`, `\101`, `\N{DASH}`, or a backslash and a character. */
const ESCAPE =
  /\\(?:x[\da-fA-F]{2}|u[\da-fA-F]{4}|U(?:000[\da-fA-F]|0010)[\da-fA-F]{4}|N\{[\w -]+\}|[0-7]{1,3}|[\s\S])/g;

/** `C:\temp`, `\\srv01\share`: the text is a path as it stands. */
const PATH = /^[a-z]:\\(?!x[\da-f]{2})\w{2}|^\\\\[\w.$-]+\\(?!\\)/i;
/** In a regex a path has two for each: `^C:\\temp`. */
const PATH_REGEX = /^\^?[a-z]:\\\\?(?!\\)(?!x[\da-f]{2})\w{2}/i;

const CONTROL: Record<string, string> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
};

/** What a `when:` makes of an escape; undefined for one that stays as it is written, or a mistake. */
function meant(written: string): string | undefined {
  const rest = written.slice(1);
  if (/^[0-7]/.test(rest)) return String.fromCodePoint(Number.parseInt(rest, 8));
  if (/^[xu]./i.test(rest)) return String.fromCodePoint(Number.parseInt(rest.slice(1), 16));
  return rest === '\n' ? '' : (CONTROL[rest] ?? (/^[\\'"]$/.test(rest) ? rest : undefined));
}

/** Whether nobody means the escape: the backslash is part of a regex, or of a name. */
function regexOnly(written: string, after: string, regex: boolean): boolean {
  const rest = written.slice(1);
  if (/^(?:b|\n|[1-7][0-7]?)$/.test(rest)) return true;
  if (/^[afv]$/.test(rest)) return /^[a-z]/.test(after);
  // Not a whole one: Ansible refuses it.
  if (/^[xuUN]$/.test(rest)) return true;
  // A regex takes `\x2e` for a dot; read before the regex is, it is any character.
  return regex && rest.length > 1 && /^[.^$*+?()[\]{}|]$/.test(meant(written) ?? '');
}

/**
 * AFD-560: regexes with `\\` that say something nobody means, where up to 1.3 it was a backslash:
 * `LAB\\nadia`; `CORP\\backup` and `CORP\\.*` (an edge of a word inside a word, and any number of
 * dots); `[A-Z]:\\t`; `\\\\srv01`. A `\\s`, `\\d` or `\\w` there may well be meant.
 */
const REGEX_UNSURE =
  /[\w-]{2}\\\\[afnrtv][a-z]{2}|[A-Za-z_-]{2}\\\\\.\*|(?<!\\)\w\\\\b\w|\[[A-Za-z-]+\]:\\\\[abfnrtv]|^\^?\\{4}\w/;

/** What a `when:` makes of a text between its quotes. */
const asRead = (inner: string) => inner.replaceAll(ESCAPE, (e) => meant(e) ?? e);

/**
 * Whether Python refuses a regex for certain: it ends in a backslash, takes the bracket behind one
 * for a plain character, or has an escape Python does not know (`\g`).
 */
function refused(regex: string): boolean {
  // Comments and the verbose form have rules of their own.
  if (/\(\?(?:#|[a-zA-Z]*x)/.test(regex)) return false;
  let depth = 0;
  let list = false;
  for (let i = 0; i < regex.length; i++) {
    const c = regex.charAt(i);
    if (c === '\\') {
      i++;
      if (i >= regex.length || /[ceg-mo-qyCE-MO-RTVXY]/.test(regex.charAt(i))) return true;
    } else if (list) list = c !== ']';
    else if (c === '[') {
      list = true;
      if (regex.charAt(i + 1) === '^') i++;
      // The first one in a list is a character of it.
      if (regex.charAt(i + 1) === ']') i++;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth < 0) return true;
  }
  return list || depth !== 0;
}

/** A text between its quotes, read; `asWhen` writes it so that a decision reads what a `when:` does. */
function readText(inner: string, regex: boolean, asWhen: boolean) {
  const path = (regex ? PATH_REGEX : PATH).test(inner);
  let kept = false;
  const said = inner.replaceAll(ESCAPE, (e, at: number) => {
    const quote = /^\\['"]$/.test(e);
    if (quote || !(path || regexOnly(e, inner.slice(at + e.length), regex))) return e;
    const char = meant(e);
    // Another letter: both readings leave it, and in a path it is written like the rest.
    if (char !== undefined || /^\\[xuUN]/.test(e)) kept = true;
    if (!asWhen || char === undefined) return e.replaceAll('\\', '\\\\');
    return char < ' ' || char === '\\'
      ? `\\x${(char.codePointAt(0) ?? 92).toString(16).padStart(2, '0')}`
      : char;
  });
  const unsure =
    !kept && (regex ? REGEX_UNSURE.test(inner) : /^[\w.-]{2,}\\[nrt0][\w.$-]{2,}$/.test(inner));
  const text = kept ? said : inner;
  return { said: text, kept, unsure, broken: regex && refused(asRead(text)) };
}

/** A bare expression (a decision's condition, a `when:`) with its texts read as a decision reads them. */
export function readBackslashes(expr: string, asWhen = false): Read {
  const kept: Backslash[] = [];
  const unsure: Backslash[] = [];
  const broken: Backslash[] = [];
  let text = '';
  let at = 0;
  if (expr.includes('\\') && unwrapped(expr.trim()) === undefined)
    for (const { start, end } of stringLiterals(expr)) {
      const written = expr.slice(start, end);
      if (!written.includes('\\')) continue;
      const read = readText(written.slice(1, -1), PATTERN.test(expr.slice(0, start)), asWhen);
      const quote = written.charAt(0);
      const write = quote + read.said + quote;
      if (read.kept) kept.push({ written, write });
      // A part of a longer text (`'CORP\\' ~ name`) is not the whole regex.
      if (read.broken && !/^\s*[~+%|.[*]/.test(expr.slice(end))) broken.push({ written });
      else if (read.unsure) unsure.push({ written });
      text += expr.slice(at, start) + write;
      at = end;
    }
  return { text: text + expr.slice(at), kept, unsure, broken };
}

/** A `when:` as the condition of a decision that gives the same answer. */
export const whenAsCondition = (when: string): string => readBackslashes(when, true).text;
