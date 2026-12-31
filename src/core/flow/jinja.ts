// Jinja references in binding parameters (M5, D-26): input chips are `{{ name }}` in the stored
// text, and renaming an input rewrites every expression that reads it. A scanner, not a parser:
// enough for variable references, filters, attribute access and string literals.

export type Segment = { text: string } | { ref: string; raw: string };

/**
 * `{{ name }}` or `{{ name.field }}`: an expression that is only a variable reference (a chip).
 * A dotted path reads a field of a step's result (AFD-108, wave 10: Z1); before, only the bare
 * name was a chip, so `.stdout` typed after one stayed text outside the braces.
 */
const SIMPLE = /^\{\{-?\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*-?\}\}$/;
const EXPRESSION = /\{\{[\s\S]*?\}\}/g;

/** A string literal, with what its backslashes escape. */
const STRING = /'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*"/sy;

/** Where the string literal at `at` ends; `at` when none starts there or it is never closed. */
function stringEnd(text: string, at: number): number {
  STRING.lastIndex = at;
  return at + (STRING.exec(text)?.[0].length ?? 0);
}

/**
 * Where the expression from `at` on is closed by `close`, as Jinja reads it (AFD-560): not inside a
 * string or a bracket. A text Jinja would refuse ends at the first `close`; -1 when there is none.
 */
function closing(text: string, at: number, close: string): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const end = stringEnd(text, i);
    const ch = text[i] as string;
    if (end > i) i = end - 1;
    else if (!depth && text.startsWith(close, i)) return i;
    else if ('([{'.includes(ch)) depth++;
    else if (depth && ')]}'.includes(ch)) depth--;
  }
  return text.indexOf(close, at);
}

/** One `{{ … }}` or `{% … %}` of a text: its place, and what it holds between the marks. */
export interface Tag {
  start: number;
  end: number;
  statement: boolean;
  body: string;
}

export function tags(text: string): Tag[] {
  const out: Tag[] = [];
  const open = /\{[{%]/g;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const statement = m[0] === '{%';
    const start = m.index;
    const at = closing(text, start + 2, statement ? '%}' : '}}');
    if (at < 0) continue;
    out.push({ start, end: at + 2, statement, body: text.slice(start + 2, at) });
    open.lastIndex = at + 2;
  }
  return out;
}

/** Every name between the braces of a text, also the fields and keys (`has.x`, `has['x']`). */
export const namesIn = (text: string): Set<string> =>
  new Set(tags(text).flatMap((t) => t.body.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []));

/**
 * The fields a template reads of each host through `afd_each`: `has.x` where `has` is what a loop
 * over it gives, `afd_each[h].x`, and both with `['x']`.
 */
export function eachHostReads(text: string): string[] {
  const bodies = tags(text).map((t) => t.body);
  const loops = bodies.flatMap((b) => [
    ...(/\bfor\s+\w+\s*,\s*(\w+)\s+in\s+afd_each\b/.exec(b)?.slice(1) ?? []),
    ...(/\bfor\s+(\w+)\s+in\s+afd_each\.values\b/.exec(b)?.slice(1) ?? []),
  ]);
  const host = ['afd_each\\[(?:[^[\\]]|\\[[^[\\]]*\\])+\\]', ...loops].join('|');
  const read = new RegExp(
    `(?<![\\w.'"])(?:${host})(?:\\.(\\w+)(?!\\w*\\()|\\[(['"])(\\w+)\\2\\])`,
    'g',
  );
  return [
    ...new Set(bodies.flatMap((b) => [...b.matchAll(read)].map((m) => m[1] ?? m[3] ?? ''))),
  ].filter(Boolean);
}

/** Text and chip segments of a parameter value; complex expressions stay text. */
export function segments(value: string): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  for (const m of value.matchAll(EXPRESSION)) {
    const start = m.index ?? 0;
    const name = SIMPLE.exec(m[0])?.[1];
    if (!name) continue;
    if (start > at) out.push({ text: value.slice(at, start) });
    out.push({ ref: name, raw: m[0] });
    at = start + m[0].length;
  }
  if (at < value.length || out.length === 0) out.push({ text: value.slice(at) });
  return out;
}

export function joinSegments(parts: Segment[]): string {
  return parts.map((p) => ('ref' in p ? `{{ ${p.ref} }}` : p.text)).join('');
}

/**
 * Variables an expression body reads: identifiers outside string literals that are not attribute
 * names (`x.name`), keyword arguments (`default(x=1)`), filter or test names, or Jinja keywords.
 */
const KEYWORDS = new Set([
  'and',
  'or',
  'not',
  'in',
  'is',
  'if',
  'else',
  'true',
  'false',
  'none',
  'True',
  'False',
  'None',
]);

interface Token {
  name: string;
  start: number;
}

function identifiers(body: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let prev = '';
  while (i < body.length) {
    const ch = body[i] ?? '';
    if (ch === "'" || ch === '"') {
      const end = stringEnd(body, i);
      i = end > i ? end : body.length;
      prev = 'str';
      continue;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(body.slice(i));
    if (m) {
      const name = m[0];
      const after = body.slice(i + name.length).trimStart();
      const kwarg = after.startsWith('=') && !after.startsWith('==');
      // lookup('…'), range(3): functions, not variables.
      const call = after.startsWith('(');
      if (prev !== '.' && prev !== '|' && prev !== 'is' && !kwarg && !call && !KEYWORDS.has(name))
        out.push({ name, start: i });
      // AFD-182: `x is not defined`: the test name follows `not` too.
      prev = name === 'is' || (name === 'not' && prev === 'is') ? 'is' : 'id';
      i += name.length;
      continue;
    }
    if (!/\s/.test(ch)) prev = ch;
    i++;
  }
  return out;
}

const COMMENT = /\{#[\s\S]*?#\}/g;
const NAME = /[A-Za-z_][A-Za-z0-9_]*/g;

/**
 * What a statement body reads and binds (AFD-183): `set x = …`, `for a, b in … if …`, `with a = …`
 * and `macro m(args)` bind names the template then reads as its own; `if`, `elif`, loop sources and
 * set values are reads. Other statements (endfor, else, filter, raw) read nothing.
 */
function statement(body: string): { reads: Token[]; binds: string[] } {
  const head = /^[-+]?\s*([a-z_]+)\b/.exec(body);
  if (!head) return { reads: [], binds: [] };
  const word = head[1] as string;
  const restAt = head[0].length;
  const rest = body.slice(restAt);
  const shifted = (text: string, at: number) =>
    identifiers(text).map((t) => ({ name: t.name, start: t.start + at }));
  switch (word) {
    case 'if':
    case 'elif':
    case 'do':
      return { reads: shifted(rest, restAt), binds: [] };
    case 'set': {
      // `set ns.x = …` assigns into a namespace: ns is read, not bound.
      const target = /^\s*([A-Za-z_][\w]*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?=[=]|$)/.exec(rest);
      const eq = rest.indexOf('=');
      const reads = eq < 0 ? [] : shifted(rest.slice(eq + 1), restAt + eq + 1);
      if (!target)
        return {
          reads: [...shifted(rest.slice(0, eq < 0 ? undefined : eq), restAt), ...reads],
          binds: [],
        };
      return { reads, binds: target[1]?.match(NAME) ?? [] };
    }
    case 'for': {
      const m = /^\s*\(?\s*([\w\s,]+?)\s*\)?\s+in\s/.exec(rest);
      if (!m) return { reads: shifted(rest, restAt), binds: [] };
      const at = restAt + m[0].length;
      const reads = shifted(body.slice(at), at).filter((t) => t.name !== 'recursive');
      return { reads, binds: m[1]?.match(NAME) ?? [] };
    }
    case 'with': {
      const binds = [...rest.matchAll(/([A-Za-z_]\w*)\s*=(?!=)/g)].map((m) => m[1] as string);
      return { reads: shifted(rest, restAt), binds };
    }
    case 'macro': {
      const m = /^\s*([A-Za-z_]\w*)\s*\(([^)]*)\)/.exec(rest);
      const args = (m?.[2] ?? '').split(',').map((a) => a.split('=')[0]?.trim() ?? '');
      return { reads: [], binds: [m?.[1] ?? '', ...args].filter(Boolean) };
    }
    default:
      return { reads: [], binds: [] };
  }
}

/** Every variable the value's Jinja reads, in order of appearance, without names it binds itself. */
export function parseRefs(value: string): string[] {
  const names: string[] = [];
  const bound = new Set<string>();
  for (const tag of tags(value.replaceAll(COMMENT, ''))) {
    if (!tag.statement) {
      for (const t of identifiers(tag.body)) if (!names.includes(t.name)) names.push(t.name);
      continue;
    }
    // AFD-183: statements read and bind names too.
    const s = statement(tag.body);
    for (const b of s.binds) bound.add(b);
    for (const t of s.reads) if (!names.includes(t.name)) names.push(t.name);
  }
  return bound.size ? names.filter((n) => !bound.has(n)) : names;
}

/**
 * The value with reads of `from` renamed to `to` (attribute names and literals untouched), in
 * expressions and statements alike; a name a statement binds is never renamed.
 */
export function renameRef(value: string, from: string, to: string): string {
  const rename = (body: string, tokens: Token[]) => {
    let out = '';
    let at = 0;
    for (const t of tokens) {
      if (t.name !== from) continue;
      out += body.slice(at, t.start) + to;
      at = t.start + from.length;
    }
    return out + body.slice(at);
  };
  const found = tags(value);
  // A name the template binds itself (a loop variable, a set) is its own: nothing to rename.
  if (found.some((t) => t.statement && statement(t.body).binds.includes(from))) return value;
  let out = '';
  let at = 0;
  for (const t of found) {
    const reads = t.statement ? statement(t.body).reads : identifiers(t.body);
    out += value.slice(at, t.start + 2) + rename(t.body, reads);
    at = t.end - 2;
  }
  return out + value.slice(at);
}

/**
 * A value that is one whole template, `{{ … }}` (AFD-112): a Timing setting given at run time,
 * which Ansible renders before the task runs, as against a number or a duration.
 */
export function templated(value: unknown): value is string {
  return typeof value === 'string' && /^\s*\{\{[\s\S]*\}\}\s*$/.test(value);
}

/** The one variable a template is, `{{ drain_tries }}` → drain_tries; not a field or expression. */
export function singleRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = SIMPLE.exec(value.trim())?.[1];
  return name && !name.includes('.') ? name : undefined;
}

/**
 * `renameRef` for a value Ansible reads as a bare expression (`until`): with braces it is a
 * template; without, every read of `from` in the whole text is renamed.
 */
export function renameExprRef(value: string, from: string, to: string): string {
  if (stringless(value).includes('{{')) return renameRef(value, from, to);
  let out = '';
  let at = 0;
  for (const t of identifiers(value)) {
    if (t.name !== from) continue;
    out += value.slice(at, t.start) + to;
    at = t.start + from.length;
  }
  return out + value.slice(at);
}

/** Applies `fn` to every string inside a parameter tree (lists and maps of any depth). */
export function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  return value;
}

/** Every variable read anywhere in a parameter tree. */
export function refsIn(value: unknown): string[] {
  const names = new Set<string>();
  mapStrings(value, (s) => {
    for (const n of parseRefs(s)) names.add(n);
    return s;
  });
  return [...names];
}

/**
 * Variables read by values Ansible evaluates as bare expressions (assert `that`, decision
 * conditions, `until`): no braces needed, though a value with braces is read as a template.
 */
export function exprRefs(value: unknown): string[] {
  const names = new Set<string>();
  mapStrings(value, (s) => {
    const found = stringless(s).includes('{{') ? parseRefs(s) : identifiers(s).map((t) => t.name);
    for (const n of found) names.add(n);
    return s;
  });
  return [...names];
}

/** What is inside a text that is one whole `{{ }}`, without its whitespace marks; else undefined. */
export function unwrapped(text: string): string | undefined {
  const [tag, more] = tags(text);
  return tag && !more && !tag.statement && tag.start === 0 && tag.end === text.length
    ? tag.body.replace(/^[-+]|-$/g, '').trim()
    : undefined;
}

/**
 * An expression as the debugger takes it, bare, from one typed with or without braces. Inside
 * `{{ }}` Ansible keeps the backslashes of a string as they are written; in a bare expression, as
 * in a `when:`, they escape (AFD-560).
 */
export const bareExpr = (text: string): string =>
  unwrapped(text.trim())?.replaceAll('\\', '\\\\') ?? text.trim();

/**
 * A decision condition as the generator writes it into an `if` (AFD-146): a condition written whole
 * as `{{ x == 1 }}` loses the braces, which would otherwise nest and fail to parse, and line breaks
 * become spaces, but not those in a string. Runs of spaces stay.
 */
export function conditionExpr(condition: string): string {
  const text = unwrapped(condition.trim()) ?? condition.trim();
  return outsideStrings(text, (s) => s.replaceAll(/\r\n|[\r\n]/g, ' ')).trim();
}

/** The text with `fn` applied to what is not in a string literal, and `inside` to each literal. */
function outsideStrings(
  text: string,
  fn: (s: string) => string,
  inside = (s: string): string => s,
): string {
  let out = '';
  let at = 0;
  for (let i = 0; i < text.length; i++) {
    const end = stringEnd(text, i);
    if (end === i) continue;
    out += fn(text.slice(at, i)) + inside(text.slice(i, end));
    at = end;
    i = end - 1;
  }
  return out + fn(text.slice(at));
}

/** Where the string literals of an expression are, with their quotes. */
export function stringLiterals(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (let i = 0; i < text.length; i++) {
    const end = stringEnd(text, i);
    if (end === i) continue;
    out.push({ start: i, end });
    i = end - 1;
  }
  return out;
}

/** An expression with its string literals emptied: what is left is its own syntax. */
const stringless = (text: string): string => outsideStrings(text, String, () => "''");

/**
 * Whether a condition can give a text: a bare value (`maintenance`, `x | default('no')`), not a
 * comparison or a test. Each side of `and`, `or` can be the result, and either way of an `if`.
 */
export function conditionMayBeText(condition: string): boolean {
  const text = stringless(conditionExpr(condition));
  return (
    /\sif\s/.test(text) ||
    text
      .split(/\s(?:and|or)\s/)
      .some(
        (part) =>
          !/^[\s(]*(?:not\b|true\b|false\b)|[=!<>]=|[<>]|\s(?:is|in)\s|\|\s*(?:ansible\.builtin\.)?bool[\s)]*$/i.test(
            part,
          ),
      ) ||
    endsAsText(text)
  );
}

/**
 * AFD-560: the same of the expression as a whole: a comparison or a test inside brackets, or before
 * a filter (`(n == 'h3') | ternary('no', 'yes')`), says nothing of what comes out at the end.
 */
function endsAsText(text: string): boolean {
  let flat = text;
  for (let was = ''; was !== flat; ) {
    was = flat;
    flat = flat.replace(/[([{][^()[\]{}]*[)\]}]/g, (m) => '_'.repeat(m.length));
  }
  let at = 0;
  return flat.split(/(?<=\s)(?:and|or)(?=\s)/).some((part) => {
    const start = flat.indexOf(part, at);
    at = start + part.length;
    const own = part.trim();
    const whole = text.slice(start, at).trim();
    if (whole[0] === '(' && /^_+$/.test(own)) return endsAsText(whole.slice(1, -1));
    return !/^(?:not|true|false)\b|[=!<>]=|[<>]|\sin\s|\sis\s[^|]*$|\|\s*(?:ansible\.builtin\.)?bool\s*_*$/i.test(
      own,
    );
  });
}

/** Whether a condition still holds Jinja delimiters once a whole `{{ }}` wrapper is taken off. */
export const conditionHasBraces = (condition: string): boolean =>
  /\{\{|\}\}|\{%|%\}/.test(stringless(conditionExpr(condition)));
