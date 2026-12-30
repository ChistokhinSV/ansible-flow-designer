// AFD-561: the comments and formatting of both sides of a flow merge. The merged flow is written over
// each of the three texts (mergeText.ts): the three then say the same flow and differ only in how
// it is written, so a merge of their lines merges comments, blank lines, quoting and order. Where
// both sides wrote on the same lines, ours's lines stay and theirs's comments are put with them.
// What still finds no place (its step is gone) is listed by `lostComments`, never dropped silently.
import { isMap, isSeq, type Node, Parser } from 'yaml';
import { myers, splitLines } from '../yaml/edits';
import { parseYaml } from '../yaml/parse';
import { saysSame, writeMergedFlow } from './mergeText';
import type { FlowDocument } from './types';

interface Comment {
  text: string;
  offset: number;
  line: number;
  /** On a line of its own, not behind a value. */
  own: boolean;
}

/** The comments of a YAML text, in order; a `#` inside a string or a script is none. */
function commentsOf(text: string): Comment[] {
  if (!text.includes('#')) return [];
  const out: Comment[] = [];
  const visit = (token: unknown): void => {
    if (Array.isArray(token)) for (const t of token) visit(t);
    else if (token && typeof token === 'object') {
      const t = token as { type?: string; offset?: number; source?: string };
      if (t.type === 'comment') {
        const offset = t.offset ?? 0;
        out.push({ text: (t.source ?? '').trim(), offset, line: 0, own: false });
      } else for (const v of Object.values(token)) if (v && typeof v === 'object') visit(v);
    }
  };
  for (const token of new Parser().parse(text)) visit(token);
  out.sort((a, b) => a.offset - b.offset);
  let [line, at] = [0, 0];
  for (const c of out) {
    for (let next = text.indexOf('\n', at); next >= 0 && next < c.offset; ) {
      line++;
      at = next + 1;
      next = text.indexOf('\n', at);
    }
    c.line = line;
    c.own = !text.slice(at, c.offset).replace('\ufeff', '').trim();
  }
  return out;
}

/** A line: as written, without its line end, and split into what it says and its comment. */
interface Line {
  raw: string;
  key: string;
  code: string;
  comment?: string;
}

function linesOf(text: string): Line[] {
  const comments = new Map(commentsOf(text).map((c) => [c.line, c]));
  return splitLines(text).map((raw, i) => {
    const key = raw.replace(/\r?\n$/, '');
    const c = comments.get(i);
    if (!c) return { raw, key, code: key.trim() };
    return { raw, key, code: key.slice(0, key.lastIndexOf(c.text)).trim(), comment: c.text };
  });
}

const sameLines = (a: Line[], b: Line[]) =>
  a.length === b.length && a.every((l, i) => l.key === b[i]?.key);

/** Ours's lines with the comments theirs added put in, and those theirs took out taken out. */
function withComments(base: Line[], ours: Line[], theirs: Line[]): Line[] {
  const texts = (lines: Line[]) => new Set(lines.flatMap((l) => l.comment ?? []));
  const [was, here, there] = [texts(base), texts(ours), texts(theirs)];
  const out = ours.flatMap((l): Line[] => {
    if (l.comment === undefined || !was.has(l.comment) || there.has(l.comment)) return [l];
    if (!l.code) return [];
    const key = l.key.slice(0, l.key.lastIndexOf(l.comment)).trimEnd();
    return [{ raw: key, key, code: l.code }];
  });
  let from = 0;
  theirs.forEach((l, i) => {
    if (l.comment === undefined || was.has(l.comment) || here.has(l.comment)) return;
    const anchor = l.code || theirs.slice(i + 1).find((x) => x.code)?.code;
    const at = anchor ? out.findIndex((x, n) => n >= from && x.code === anchor) : -1;
    const beside = out[at];
    if (beside && l.code && beside.comment === undefined) {
      out[at] = l;
      from = at;
      return;
    }
    const indent = /^\s*/.exec((beside ?? l).key)?.[0] ?? '';
    const key = `${indent}${l.comment}`;
    out.splice(at < 0 ? out.length : at, 0, { raw: key, key, code: '', comment: l.comment });
    from = (at < 0 ? out.length - 1 : at) + 1;
  });
  return out;
}

/** For each line of `a`, the line of `b` it is, or -1. */
function matches(a: Line[], b: Line[]): number[] {
  const out: number[] = [];
  let j = 0;
  for (const op of myers(
    a.map((l) => l.key),
    b.map((l) => l.key),
  )) {
    if (op === '+') j++;
    else out.push(op === '=' ? j++ : -1);
  }
  return out;
}

/**
 * Three texts line by line. Where both sides wrote on the same lines, `clash` says what stands
 * there; `careful` asks it wherever theirs wrote. Undefined as soon as it has no answer.
 */
function mergeLines(
  [base, ours, theirs]: Line[][],
  clash: (base: Line[], ours: Line[], theirs: Line[]) => Line[] | undefined,
  careful = false,
): Line[] | undefined {
  if (!base || !ours || !theirs) return undefined;
  const [inOurs, inTheirs] = [matches(base, ours), matches(base, theirs)];
  const out: Line[] = [];
  let [b, o, t] = [0, 0, 0];
  for (let i = 0; i <= base.length; i++) {
    const last = i === base.length;
    const [oi, ti] = last ? [ours.length, theirs.length] : [inOurs[i] ?? -1, inTheirs[i] ?? -1];
    if (oi < 0 || ti < 0) continue;
    const [bs, os, ts] = [base.slice(b, i), ours.slice(o, oi), theirs.slice(t, ti)];
    const lines =
      sameLines(bs, ts) || sameLines(os, ts)
        ? os
        : !careful && sameLines(bs, os)
          ? ts
          : clash(bs, os, ts);
    if (!lines) return undefined;
    out.push(...lines);
    if (!last) out.push(ours[oi] as Line);
    [b, o, t] = [i + 1, oi + 1, ti + 1];
  }
  return out;
}

/** The lines as a text: ours's as they are, others with ours's line ends. */
function joined(lines: Line[], ours: Line[], text: string): string {
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const own = new Set(ours);
  return lines
    .map((l, i) => {
      const last = i === lines.length - 1;
      if (own.has(l) && (l.raw !== l.key || last)) return l.raw;
      return last && !/\n$/.test(text) ? l.key : `${l.key}${eol}`;
    })
    .join('');
}

/** `doc`, merged of the three texts, written over ours with what both sides wrote around it. */
export function writeMerge(base: string, ours: string, theirs: string, doc: FlowDocument): string {
  // Written on different lines, as most merges are: the lines alone say it, without an edit.
  const plain = [base, ours, theirs].map(linesOf);
  const apart = mergeLines(plain, () => undefined);
  if (apart) {
    const merged = joined(apart, plain[1] ?? [], ours);
    if (saysSame(merged, doc)) return merged;
  }
  const text = writeMergedFlow(ours, doc);
  let sides: Line[][];
  try {
    sides = [writeMergedFlow(base, doc), text, writeMergedFlow(theirs, doc)].map(linesOf);
  } catch {
    // A text that takes no edit (an anchor in the way): ours as it is; the caller lists the rest.
    return text;
  }
  for (const careful of [false, true]) {
    const lines = mergeLines(sides, withComments, careful);
    const merged = lines && joined(lines, sides[1] ?? [], text);
    if (merged !== undefined && saysSame(merged, doc)) return merged;
  }
  return text;
}

export interface LostComment {
  /** Whose comment it is; `both`: it was there before and both kept it. */
  side: 'ours' | 'theirs' | 'both';
  comment: string;
  /** The step it stood at, by its title. */
  step?: string;
}

/** The title of the innermost step around an offset of a flow's text. */
function stepAt(text: string, comment: Comment): string | undefined {
  let title: string | undefined;
  // A comment on its own line is about what follows it.
  let at = comment.offset;
  while (comment.own && at < text.length && /[\s#]/.test(text[at] ?? '')) {
    const end = text.indexOf('\n', at);
    if (text[at] === '#') at = end < 0 ? text.length : end;
    else at++;
  }
  const visit = (node: Node | null | undefined): void => {
    if (!node?.range || at < node.range[0] || at >= node.range[2]) return;
    if (isMap(node)) {
      const name = node.get('title');
      if (typeof name === 'string' && (node.has('key') || node.has('id'))) title = name;
      for (const p of node.items) {
        const key = p.key as Node | null;
        const value = p.value as Node | null;
        if (key?.range && at >= key.range[0] && at < (value?.range?.[2] ?? key.range[2]))
          visit(value);
      }
    } else if (isSeq(node)) for (const item of node.items) visit(item as Node);
  };
  visit(parseYaml(text).doc.contents as Node | null);
  return title;
}

/** Comments either side has or added that the merged text has not: said, not dropped silently. */
export function lostComments(
  base: string,
  ours: string,
  theirs: string,
  merged: string,
): LostComment[] {
  const [b, o, t, r] = [base, ours, theirs, merged].map(commentsOf) as Comment[][] as [
    Comment[],
    Comment[],
    Comment[],
    Comment[],
  ];
  const count = (list: Comment[], text: string) => list.filter((c) => c.text === text).length;
  const out: LostComment[] = [];
  for (const text of new Set([...o, ...t].map((c) => c.text))) {
    if (!/[^#\s]/.test(text)) continue;
    const was = count(b, text);
    const [byOurs, byTheirs] = [count(o, text) - was, count(t, text) - was];
    const both = byOurs >= 0 && byTheirs >= 0;
    const change = both
      ? Math.max(byOurs, byTheirs)
      : byOurs < 0 && byTheirs < 0
        ? Math.min(byOurs, byTheirs)
        : byOurs + byTheirs;
    if (count(r, text) >= was + change) continue;
    const side = byTheirs > 0 ? 'theirs' : byOurs > 0 ? 'ours' : 'both';
    const from = side === 'theirs' ? ([theirs, t] as const) : ([ours, o] as const);
    const comment = from[1].find((c) => c.text === text);
    const step = comment && stepAt(from[0], comment);
    out.push({ side, comment: text, ...(step ? { step } : {}) });
  }
  return out;
}

/** A comment that found no place, in words. */
export const lostWords = (l: LostComment): string =>
  `${l.step ? `${l.step}: ` : ''}${l.comment.length > 200 ? `${l.comment.slice(0, 200)}...` : l.comment}`;
