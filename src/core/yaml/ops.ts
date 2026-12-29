// Byte-preserving YAML edit operations. Each op returns minimal TextEdits against `file.text`;
// text outside the edited lines (comments, quoting, blank lines) is never rewritten.
import {
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  type Node,
  type Pair,
  type Scalar,
  visit,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';
import type { TextEdit } from './edits';
import {
  column,
  findPair,
  hasAnchor,
  hasMerge,
  hasRefs,
  isMergedIn,
  type Located,
  lineStart,
  locate,
  type Path,
  type YamlFile,
} from './parse';
import {
  Literal,
  literalLines,
  type QuoteHint,
  renderBlock,
  renderInline,
  renderNested,
  renderNestedKey,
  Source,
  type YamlValue,
} from './render';

export type OpResult =
  | { ok: true; edits: TextEdit[] }
  | { ok: false; code: 'not-found' | 'unsupported' | 'invalid'; reason: string };

const ok = (edits: TextEdit[]): OpResult => ({ ok: true, edits });
const fail = (code: 'not-found' | 'unsupported' | 'invalid', reason: string): OpResult => ({
  ok: false,
  code,
  reason,
});

function lineEnd(text: string, offset: number): number {
  if (offset === 0 || text[offset - 1] === '\n') return offset;
  const i = text.indexOf('\n', offset);
  return i === -1 ? text.length : i + 1;
}

function trimNewlines(text: string, start: number, end: number): number {
  let e = end;
  while (e > start && (text[e - 1] === '\n' || text[e - 1] === '\r')) e--;
  return e;
}

function afterColon(text: string, key: Node): number {
  const end = key.range?.[1] ?? 0;
  const i = text.indexOf(':', end);
  return i === -1 ? end : i + 1;
}

function isBlockCollection(node: Node | null): node is YAMLMap | YAMLSeq {
  return (isMap(node) || isSeq(node)) && !node.flow;
}

function quoteHint(node: Node | null): QuoteHint {
  return isScalar(node) ? (node.type as QuoteHint) : undefined;
}

function guardRefs(file: YamlFile, loc: Located, target: Node | null): OpResult | undefined {
  if (loc.alias || loc.ancestors.some(hasAnchor) || hasRefs(target)) {
    return refusal(file, [...loc.ancestors, target]);
  }
  return undefined;
}

/** R2T5-14: names the step and the line, for the person who has to change it in the text. */
function refusal(file: YamlFile, on: readonly (Node | null | undefined)[]): OpResult {
  let at: Node | undefined;
  let step = '';
  for (const node of on) {
    const title = isMap(node) && node.has('id') ? (node.get('title') ?? node.get('key')) : '';
    if (title) step = ` of "${title}"`;
    if (at || !node) continue;
    // An anchor on the way holds all that is under it; the target may hold one anywhere.
    if (hasAnchor(node)) at = node;
    else if (node === on.at(-1) || isAlias(node))
      visit(node, {
        Node(_, n) {
          if (!isAlias(n) && !hasAnchor(n)) return;
          at = n;
          return visit.BREAK;
        },
      });
  }
  const name = isAlias(at) ? `*${at.source}` : `&${(at as Scalar | undefined)?.anchor}`;
  const from = at?.range?.[0] ?? 0;
  // The range of a value starts after its anchor.
  const offset = isAlias(at) ? from : Math.max(0, file.text.lastIndexOf(name, from));
  const line = file.text.slice(0, offset).split('\n').length;
  return fail(
    'unsupported',
    `This part${step} shares its text with another place of the file through a YAML anchor (${name}, line ${line}). Change it in the text, or write the values out there instead of the anchor`,
  );
}

/**
 * R2T5-7: where the lines of a node end. YAML gives a comment after it to the node, with all lines
 * up to the next one and that one's indentation. The comments in line with it, from column `col`
 * on, are its own; one further left belongs to what comes next.
 */
function linesEnd(text: string, end: number, col: number): number {
  const comment = (from: number, to: number) => /^([ \t]*)(#?)/.exec(text.slice(from, to));
  let at = lineStart(text, end);
  if (text.slice(at, end).trim()) at = lineEnd(text, end);
  let own = at;
  for (let to = at; to > 0; ) {
    const from = lineStart(text, to - 1);
    const m = comment(from, to);
    if (m?.[2]) {
      if ((m[1] ?? '').length < col) own = from;
    } else if (text.slice(from, to).trim()) break;
    to = from;
  }
  if (own < at) return own;
  while (at < text.length) {
    const next = text.indexOf('\n', at);
    const to = next === -1 ? text.length : next + 1;
    const m = comment(at, to);
    if (m?.[2] && (m[1] ?? '').length >= col) own = to;
    else if (text.slice(at, to).trim()) break;
    at = to;
  }
  return own;
}

/** The end of a node's range, without the indentation of the next line that YAML may count in. */
function rangeEnd(text: string, end: number): number {
  const start = lineStart(text, end);
  return end < text.length && !text.slice(start, end).trim() ? start : end;
}

/** Where the comments directly above the item at `dash` start; the item before owns deeper ones. */
function leadStart(text: string, dash: number, first: boolean): number {
  let at = lineStart(text, dash);
  const col = dash - at;
  while (at > 0) {
    const from = lineStart(text, at - 1);
    const m = /^([ \t]*)#/.exec(text.slice(from, at));
    if (!m || (!first && (m[1] ?? '').length > col)) break;
    at = from;
  }
  return at;
}

/** Text to insert at `pos` so that `lines` become whole lines there. */
function linesAt(file: YamlFile, pos: number, lines: string[]): TextEdit {
  const { eol } = file.style;
  const body = lines.join(eol);
  const atLineStart = pos === 0 || file.text[pos - 1] === '\n';
  return { start: pos, end: pos, newText: atLineStart ? body + eol : eol + body };
}

function rerenderFlow(file: YamlFile, node: Node, value: YamlValue): OpResult {
  const range = node.range;
  if (!range) return fail('invalid', 'node has no source range');
  // Written anew as plain data, the aliases and merge keys beside the changed value would be lost.
  if (hasRefs(node) || hasMerge(node)) return refusal(file, [node]);
  return ok([{ start: range[0], end: range[1], newText: nested(file, range[0], value) }]);
}

/** A value for inside a flow collection, to stand at `at`: a JSON one spreads if its line is its own. */
function nested(file: YamlFile, at: number, value: YamlValue, hint?: QuoteHint): string {
  const line = file.text.slice(lineStart(file.text, at), at);
  const own = /^([ \t]*)(?:"(?:[^"\\]|\\.)*"\s*:\s*)?$/.exec(line);
  const pad = own && file.text.includes('\n', at) ? own[1] : undefined;
  return renderNested(value, file.style, pad, hint);
}

/** Where the items of a flow collection stand; undefined where only rendering it anew is safe. */
interface FlowItems {
  spans: [number, number][];
  /** The comma and the space or line break between two of its items. */
  sep: string;
  /** The indentation of an item's own line, when each stands on one. */
  pad?: string;
}

function flowItems(file: YamlFile, node: YAMLMap | YAMLSeq): FlowItems | undefined {
  const { text, style } = file;
  if (!node.range || !/^[[{]$/.test(text[node.range[0]] ?? '') || !node.items.length)
    return undefined;
  const spans: [number, number][] = [];
  for (const item of node.items as unknown[]) {
    const ends = (isPair(item) ? [item.key, item.value] : [item]) as (Node | null)[];
    const from = ends[0]?.range?.[0];
    if (from === undefined) return undefined;
    spans.push([from, Math.max(...ends.map((n) => n?.range?.[1] ?? 0))]);
  }
  const first = spans[0] as [number, number];
  const open = text.slice(node.range[0] + 1, first[0]);
  // A tag, a `? key` or a comment stands between items: what belongs to which is not certain.
  if (open.trim()) return undefined;
  const gaps = spans.slice(1).map(([from], i) => text.slice(spans[i]?.[1], from));
  if (gaps.some((g) => !/^\s*,\s*$/.test(g))) return undefined;
  if (!/^\s*[,}\]]/.test(text.slice(spans.at(-1)?.[1], node.range[1]))) return undefined;
  const sep =
    gaps[0]?.trimStart() ?? (open.includes('\n') || style.json?.colon === ':' ? `,${open}` : ', ');
  return { spans, sep, ...(sep.includes('\n') ? { pad: /[^\n]*$/.exec(sep)?.[0] ?? '' } : {}) };
}

/** Items taken out of a flow collection: the others keep every character (AFD-514). */
function removeFlowItems(
  file: YamlFile,
  node: YAMLMap | YAMLSeq,
  indexes: ReadonlySet<number>,
): TextEdit[] | undefined {
  const at = flowItems(file, node);
  if (!at) return undefined;
  const { spans } = at;
  const kept = spans.flatMap((_, i) => (indexes.has(i) ? [] : [i]));
  if (!kept.length) {
    const [start, end] = node.range as [number, number, number];
    return [{ start, end, newText: isSeq(node) ? '[]' : '{}' }];
  }
  const edits: TextEdit[] = [];
  for (let i = 0; i < spans.length; i++) {
    if (!indexes.has(i)) continue;
    let last = i;
    while (indexes.has(last + 1)) last++;
    const next = spans[last + 1];
    const start = next ? spans[i]?.[0] : spans[i - 1]?.[1];
    const end = next ? next[0] : spans[last]?.[1];
    edits.push({ start: start ?? 0, end: end ?? 0, newText: '' });
    i = last;
  }
  return edits;
}

/** An item put into a flow collection that has some, before the one at `index`, else last. */
function addFlowItem(
  file: YamlFile,
  node: YAMLMap | YAMLSeq,
  index: number,
  value: YamlValue,
  key = '',
): TextEdit | undefined {
  const at = flowItems(file, node);
  if (!at) return undefined;
  const item = key + renderNested(value, file.style, at.pad);
  const next = at.spans[index];
  if (next) return { start: next[0], end: next[0], newText: item + at.sep };
  const end = at.spans.at(-1)?.[1] ?? 0;
  return { start: end, end, newText: at.sep + item };
}

/**
 * CR-D19: where the empty value of a key ends. The library counts the spaces before a comment to
 * it: over them, the new value took the `#` in.
 */
function emptyEnd(text: string, at: number): number {
  const [, value = '', blanks = '', next = ''] =
    /^((?:[ \t]*[^\s#][^\s]*)*)([ \t]*)(#?)/.exec(text.slice(at, lineEnd(text, at + 1))) ?? [];
  return at + value.length + (next ? 0 : blanks.length);
}

/**
 * The edit for a value that goes on in lines of its own under `head` (`|`, `-`'s text or nothing):
 * the comment after the old value stays on the first line, else the last line would take it in.
 */
function under(
  file: YamlFile,
  start: number,
  end: number,
  head: string,
  lines: readonly string[],
): OpResult {
  const { eol } = file.style;
  const [rest = '', comment = ''] = /^[ \t]*(#[^\r\n]*)?/.exec(file.text.slice(end)) ?? [];
  const first = `${head}${comment ? ` ${comment}` : ''}`;
  return ok([{ start, end: end + rest.length, newText: [first, ...lines].join(eol) }]);
}

/** Whether a comment in the lines below `end` stands as deep as `col`: a literal would take it in. */
const commentBelow = (text: string, end: number, col: number): boolean =>
  (/^[^\n]*\n(?:[ \t]*\r?\n)*( *)#/.exec(text.slice(end))?.[1]?.length ?? -1) >= col;

/** Replaces the value at an existing location (map value or sequence item). */
function replaceAt(file: YamlFile, loc: Located, given: YamlValue): OpResult {
  const guard = guardRefs(file, loc, loc.node);
  if (guard) return guard;
  const { text, style } = file;
  const old = loc.node;
  const parent = loc.parent;
  const literalKey = !parent?.flow ? (loc.pair?.key as Node | undefined) : undefined;
  // A literal block needs a key line to hang from; elsewhere it is an ordinary string.
  const value = given instanceof Literal && !literalKey ? given.text : given;
  const literal =
    value instanceof Literal && literalKey
      ? literalLines(value.text, childColumn(file, literalKey, value))
      : undefined;
  if (literal && literalKey) {
    const at = afterColon(text, literalKey);
    const range = old?.range;
    const end =
      !range || range[0] === range[1]
        ? emptyEnd(text, at)
        : trimNewlines(
            text,
            range[0],
            isBlockCollection(old) ? rangeEnd(text, range[2]) : range[1],
          );
    if (!commentBelow(text, end, childColumn(file, literalKey, value as Literal)))
      return under(file, at, end, ` ${literal.indicator}`, literal.lines);
    return replaceAt(file, loc, (value as Literal).text);
  }

  if (parent?.flow) {
    // Only the value's own text changes: the collection keeps its spacing, and edits of other
    // values in it (Complete IDs makes several in one batch) stay disjoint.
    if (old?.range && old.range[0] < old.range[1]) {
      const newText = nested(file, old.range[0], value, quoteHint(old));
      return ok([{ start: old.range[0], end: old.range[1], newText }]);
    }
    const js = parent.toJSON() as YamlValue;
    if (Array.isArray(js)) js[parent.items.indexOf(old as never)] = value;
    else if (loc.pair)
      (js as Record<string, YamlValue>)[String((loc.pair.key as Scalar).value)] = value;
    return rerenderFlow(file, parent, js);
  }

  const inline = renderInline(value, quoteHint(old));
  const keyNode = loc.pair?.key as Node | undefined;

  if (!old?.range || old.range[0] === old.range[1]) {
    // Missing or empty value (`key:`): write after the colon.
    if (!keyNode) return fail('invalid', 'empty value without a key');
    const at = afterColon(text, keyNode);
    const end = emptyEnd(text, at);
    if (inline !== undefined) return ok([{ start: at, end, newText: ` ${inline}` }]);
    const col = childColumn(file, keyNode, value);
    return under(file, at, end, '', renderBlock(value, col, style));
  }

  if (!isBlockCollection(old)) {
    const end = trimNewlines(text, old.range[0], old.range[1]);
    if (inline !== undefined) return ok([{ start: old.range[0], end, newText: inline }]);
    if (keyNode) {
      const col = childColumn(file, keyNode, value);
      return under(file, afterColon(text, keyNode), end, '', renderBlock(value, col, style));
    }
    const lines = renderBlock(value, column(text, old.range[0]), style, true);
    return ok([{ start: old.range[0], end, newText: lines.join(style.eol) }]);
  }

  // Old value is a block collection.
  const contentEnd = trimNewlines(
    text,
    old.range[0],
    keyNode
      ? linesEnd(text, old.range[2], column(text, keyNode.range?.[0] ?? 0) + 1)
      : rangeEnd(text, old.range[2]),
  );
  if (inline !== undefined) {
    const start = keyNode ? afterColon(text, keyNode) : old.range[0];
    return ok([{ start, end: contentEnd, newText: keyNode ? ` ${inline}` : inline }]);
  }
  // Same kind of collection: keep its indentation. Otherwise derive it from the key, since an
  // indentless sequence sits at the key's own column, where a map would not parse.
  const sameKind = isSeq(old) === Array.isArray(value);
  const col = sameKind || !keyNode ? column(text, old.range[0]) : childColumn(file, keyNode, value);
  if (keyNode) {
    const start = lineStart(text, old.range[0]);
    const lines = renderBlock(value, col, style);
    return ok([{ start, end: contentEnd, newText: lines.join(style.eol) }]);
  }
  const lines = renderBlock(value, col, style, true);
  return ok([{ start: old.range[0], end: contentEnd, newText: lines.join(style.eol) }]);
}

function childColumn(file: YamlFile, keyNode: Node, value: YamlValue): number {
  const keyCol = column(file.text, keyNode.range?.[0] ?? 0);
  return Array.isArray(value) && file.style.seqIndentless ? keyCol : keyCol + file.style.indentUnit;
}

/**
 * Sets the value at `path`. An existing value is replaced; a missing key is added to its map,
 * creating missing parent maps on the way (e.g. a first `layout:` block).
 */
export function setIn(
  file: YamlFile,
  path: Path,
  value: YamlValue,
  opts: { before?: readonly string[] } = {},
): OpResult {
  if (path.length === 0) return fail('invalid', 'empty path');
  const loc = locate(file, path);
  if (loc) return replaceAt(file, loc, value);
  const parentPath = path.slice(0, -1);
  const last = path.at(-1) as string | number;
  const parent = locate(file, parentPath);
  if (parent?.alias) return refusal(file, [...parent.ancestors, parent.node]);
  if (!parent) {
    // Written here, the map would take the place of the one an anchor brings, with all it holds.
    const merged = parentPath.findIndex((key, i) => {
      const map = locate(file, parentPath.slice(0, i))?.node;
      return typeof key === 'string' && isMap(map) && isMergedIn(map, key);
    });
    if (merged >= 0)
      return fail(
        'unsupported',
        `${parentPath[merged]} comes from a YAML anchor (<<): change it in the text`,
      );
    if (typeof last !== 'string')
      return fail('not-found', `no sequence at ${parentPath.join('.')}`);
    return setIn(file, parentPath, { [last]: value });
  }
  if (typeof last === 'number') return insertItem(file, parentPath, last, value);
  return insertPair(file, parent, last, value, opts.before ?? []);
}

function insertPair(
  file: YamlFile,
  loc: Located,
  key: string,
  value: YamlValue,
  before: readonly string[],
): OpResult {
  const map = loc.node;
  if (map === null || (isScalar(map) && map.value === null))
    return replaceAt(file, loc, { [key]: value });
  if (!isMap(map)) return fail('invalid', 'parent is not a map');
  if (loc.ancestors.some(hasAnchor) || hasAnchor(map)) {
    return refusal(file, [...loc.ancestors, map]);
  }
  const anchor = before.map((k) => findPair(map, k)).find((p) => p !== undefined);
  const anchorKey = anchor?.key as Node | undefined;
  if (map.flow) {
    if (map.items.length === 0) return replaceAt(file, loc, { [key]: value });
    const index = anchor ? map.items.indexOf(anchor) : map.items.length;
    const edit = addFlowItem(file, map, index, value, renderNestedKey(key, file.style));
    if (edit) return ok([edit]);
    return rerenderFlow(file, map, {
      ...(map.toJSON() as Record<string, YamlValue>),
      [key]: value,
    });
  }
  const { text, style } = file;
  const first = map.items[0]?.key as Node | undefined;
  if (!first?.range || !map.range) return fail('invalid', 'map has no source range');
  const col = column(text, first.range[0]);
  const lines = renderBlock({ [key]: value }, col, style);

  if (anchorKey?.range) {
    const ls = lineStart(text, anchorKey.range[0]);
    if (text.slice(ls, anchorKey.range[0]).trim() === '') {
      return ok([{ start: ls, end: ls, newText: lines.join(style.eol) + style.eol }]);
    }
    // The anchor key shares its line with a `- ` item marker: insert after the marker.
    const pad = ' '.repeat(col);
    const body = [lines[0]?.slice(col) ?? '', ...lines.slice(1)].join(style.eol);
    return ok([
      { start: anchorKey.range[0], end: anchorKey.range[0], newText: body + style.eol + pad },
    ]);
  }
  return ok([linesAt(file, rangeEnd(text, map.range[2]), lines)]);
}

/**
 * Span of whole lines from `start` to `end`. At EOF without a final newline the line break before
 * the span goes with it, so that removing what `linesAt` inserted restores the bytes exactly.
 */
function wholeLines(text: string, start: number, end: number): [number, number] {
  const s = lineStart(text, start);
  const e = lineEnd(text, end);
  if (e === text.length && !text.endsWith('\n') && text[s - 1] === '\n') {
    return [s - (text[s - 2] === '\r' ? 2 : 1), e];
  }
  return [s, e];
}

/** Span of whole lines holding a map pair. */
function pairSpan(text: string, pair: Pair<Node, Node | null>): [number, number] {
  const key = pair.key;
  const startKey = key.range?.[0] ?? 0;
  const end = pair.value?.range?.[2] ?? key.range?.[2] ?? startKey;
  return wholeLines(text, startKey, linesEnd(text, end, column(text, startKey) + 1));
}

/** Renames a map key in place: only the key's text changes; its value and comments stay. */
export function renameKey(file: YamlFile, mapPath: Path, key: string, next: string): OpResult {
  const loc = locate(file, mapPath);
  const map = loc?.node;
  if (loc?.alias) return refusal(file, [...loc.ancestors, loc.node]);
  if (!loc || !isMap(map)) return fail('not-found', `no map at ${mapPath.join('.')}`);
  const pair = findPair(map, key);
  const range = (pair?.key as Node | undefined)?.range;
  if (!pair || !range) return fail('not-found', `no key ${key}`);
  if (findPair(map, next)) return fail('invalid', `key ${next} already exists`);
  if (loc.ancestors.some(hasAnchor) || hasAnchor(map) || hasRefs(pair.key)) {
    return refusal(file, [...loc.ancestors, map, pair.key]);
  }
  const quoted = !!file.style.json;
  // A slash is plain in YAML: scenario files name steps inside subflows `sub/step` (AFD-115).
  const plain = !quoted && /^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(next);
  return ok([{ start: range[0], end: range[1], newText: plain ? next : JSON.stringify(next) }]);
}

export function deleteKey(file: YamlFile, mapPath: Path, key: string): OpResult {
  const loc = locate(file, mapPath);
  const map = loc?.node;
  if (loc?.alias) return refusal(file, [...loc.ancestors, loc.node]);
  if (!loc || !isMap(map)) return fail('not-found', `no map at ${mapPath.join('.')}`);
  const pair = findPair(map, key);
  if (!pair && isMergedIn(map, key))
    return fail('unsupported', `${key} comes from a YAML anchor (<<): change it in the text`);
  if (!pair) return fail('not-found', `no key ${key}`);
  if (loc.ancestors.some(hasAnchor) || hasAnchor(map) || hasRefs(pair.value) || hasRefs(pair.key)) {
    return refusal(file, [...loc.ancestors, map, pair.value, pair.key]);
  }
  if (map.flow) {
    // Without its own key, the map could show the value a merge brings: refused below.
    const edits = !hasMerge(map)
      ? removeFlowItems(file, map, new Set([map.items.indexOf(pair)]))
      : undefined;
    if (edits) return ok(edits);
    const js = map.toJSON() as Record<string, YamlValue>;
    delete js[key];
    return rerenderFlow(file, map, js);
  }
  const { text } = file;
  if (map.items.length === 1) {
    if (mapPath.length > 0) return replaceAt(file, loc, {});
    // Last key of the document: keep an empty map rather than an empty (null) document.
    const start = lineStart(text, map.range?.[0] ?? 0);
    const end = trimNewlines(text, start, rangeEnd(text, map.range?.[2] ?? text.length));
    return ok([{ start, end, newText: '{}' }]);
  }
  const keyStart = pair.key.range?.[0] ?? 0;
  const ls = lineStart(text, keyStart);
  if (text.slice(ls, keyStart).trim() !== '') {
    // First key of a sequence item (`- key: v`): keep the marker, pull the next key up.
    const next = map.items[map.items.indexOf(pair) + 1]?.key as Node | undefined;
    if (!next?.range) return fail('invalid', 'cannot remove the only key of an item');
    return ok([{ start: keyStart, end: next.range[0], newText: '' }]);
  }
  const [start, end] = pairSpan(text, pair);
  return ok([{ start, end, newText: '' }]);
}

/** Several keys of one map, as one op: in a flow map the removals of neighbours touch each other. */
export function deleteKeys(file: YamlFile, mapPath: Path, keys: readonly string[]): OpResult {
  const map = locate(file, mapPath)?.node;
  const edits: TextEdit[] = [];
  const indexes = new Set<number>();
  for (const key of keys) {
    const one = deleteKey(file, mapPath, key);
    if (!one.ok) return one;
    edits.push(...one.edits);
    if (isMap(map)) indexes.add(map.items.indexOf(findPair(map, key) as Pair));
  }
  if (keys.length < 2 || !isMap(map) || !map.flow) return ok(edits);
  return ok(removeFlowItems(file, map, indexes) ?? edits);
}

export function insertItem(
  file: YamlFile,
  seqPath: Path,
  index: number | 'end',
  value: YamlValue,
): OpResult {
  const loc = locate(file, seqPath);
  if (!loc) return setIn(file, seqPath, [value]);
  if (loc.alias) return refusal(file, [...loc.ancestors, loc.node]);
  const seq = loc.node;
  if (seq === null || (isScalar(seq) && seq.value === null)) return replaceAt(file, loc, [value]);
  if (!isSeq(seq)) return fail('invalid', 'not a sequence');
  if (loc.ancestors.some(hasAnchor) || hasAnchor(seq)) {
    return refusal(file, [...loc.ancestors, seq]);
  }
  const at = index === 'end' ? seq.items.length : Math.min(index, seq.items.length);
  if (seq.flow) {
    if (seq.items.length === 0) return replaceAt(file, loc, [value]);
    const edit = addFlowItem(file, seq, at, value);
    if (edit) return ok([edit]);
    const js = seq.toJSON() as YamlValue[];
    js.splice(at, 0, value);
    return rerenderFlow(file, seq, js);
  }
  const { text, style } = file;
  if (!seq.range) return fail('invalid', 'sequence has no source range');
  const col = column(text, seq.range[0]);
  const lines = renderBlock([value], col, style);
  const next = seq.items[at] as Node | undefined;
  if (!next?.range) return ok([linesAt(file, rangeEnd(text, seq.range[2]), lines)]);
  const ls = lineStart(text, next.range[0]);
  const dash = ls + col;
  if (text.slice(ls, dash).trim() === '')
    return ok([linesAt(file, leadStart(text, dash, at === 0), lines)]);
  // The item shares its line with an outer `- ` marker (`- - a`): insert after that marker.
  const body = [lines[0]?.slice(col) ?? '', ...lines.slice(1)].join(style.eol);
  return ok([{ start: dash, end: dash, newText: body + style.eol + ' '.repeat(col) }]);
}

/**
 * Appends several items to a list as one op. One `insertItem` per item in a batch does not do for a
 * list that is absent or empty (AFD-526): each writes the list itself, so they take the same place.
 */
export function appendItems(file: YamlFile, seqPath: Path, values: readonly YamlValue[]): OpResult {
  if (values.length === 0) return ok([]);
  const loc = locate(file, seqPath);
  if (loc?.alias) return refusal(file, [...loc.ancestors, loc.node]);
  const seq = loc?.node;
  if (!loc || seq == null || (isScalar(seq) && seq.value === null))
    return setIn(file, seqPath, [...values]);
  if (isSeq(seq) && seq.flow && !flowItems(file, seq)) {
    if (loc.ancestors.some(hasAnchor) || hasAnchor(seq))
      return refusal(file, [...loc.ancestors, seq]);
    return seq.items.length === 0
      ? replaceAt(file, loc, [...values])
      : rerenderFlow(file, seq, [...(seq.toJSON() as YamlValue[]), ...values]);
  }
  const edits: TextEdit[] = [];
  for (const value of values) {
    const result = insertItem(file, seqPath, 'end', value);
    if (!result.ok) return result;
    edits.push(...result.edits);
  }
  return ok(edits);
}

/** R2T5-8: an item with the lines it is written in, for another list; its value where there are none. */
export function itemSource(
  file: YamlFile,
  seqPath: Path,
  index: number,
  value: YamlValue,
): YamlValue {
  const { text, style } = file;
  const seq = locate(file, seqPath)?.node;
  const item = isSeq(seq) ? (seq.items[index] as Node | undefined) : undefined;
  if (!isSeq(seq) || seq.flow || style.json || !item?.range || !seq.range) return value;
  const ls = lineStart(text, item.range[0]);
  const col = column(text, seq.range[0]);
  const dash = ls + col;
  if (text[dash] !== '-' || text.slice(ls, dash).trim()) return value;
  const lines = (from: number, to: number) =>
    text.slice(from, trimNewlines(text, from, to)).split(/\r?\n/);
  const rows = lines(dash + 1, linesEnd(text, item.range[1], col + 1));
  const depth = column(text, item.range[0]);
  const lead = leadStart(text, dash, index === 0);
  return new Source(
    lead < ls ? lines(lead, ls).map((l) => l.trim()) : [],
    [
      (rows[0] ?? '').trimStart(),
      ...rows.slice(1).map((l) => (l.slice(0, depth).trim() ? l.trimStart() : l.slice(depth))),
    ],
    value,
  );
}

/** `moved`: the comments directly above go too, with the item (`itemSource`). */
export function removeItem(file: YamlFile, seqPath: Path, index: number, moved = false): OpResult {
  const loc = locate(file, seqPath);
  const seq = loc?.node;
  if (loc?.alias) return refusal(file, [...loc.ancestors, loc.node]);
  if (!loc || !isSeq(seq)) return fail('not-found', `no sequence at ${seqPath.join('.')}`);
  const item = seq.items[index] as Node | undefined;
  if (!item?.range) return fail('not-found', `no item ${index}`);
  if (loc.ancestors.some(hasAnchor) || hasAnchor(seq) || hasRefs(item)) {
    return refusal(file, [...loc.ancestors, seq, item]);
  }
  if (seq.flow) {
    const edits = removeFlowItems(file, seq, new Set([index]));
    if (edits) return ok(edits);
    const js = seq.toJSON() as YamlValue[];
    js.splice(index, 1);
    return rerenderFlow(file, seq, js);
  }
  if (seq.items.length === 1) return replaceAt(file, loc, []);
  const { text } = file;
  const ls = lineStart(text, item.range[0]);
  const dash = ls + column(text, seq.range?.[0] ?? ls);
  if (text.slice(ls, dash).trim() !== '') {
    // First item on an outer marker's line (`- - a`): pull the next item up to the marker.
    const next = seq.items[index + 1] as Node | undefined;
    if (!next?.range) return fail('invalid', 'cannot remove the item');
    const nextDash = lineStart(text, next.range[0]) + (dash - ls);
    return ok([{ start: dash, end: nextDash, newText: '' }]);
  }
  const col = column(text, dash);
  const from = moved ? leadStart(text, dash, index === 0) : item.range[0];
  const [start, end] = wholeLines(text, from, linesEnd(text, item.range[1], col + 1));
  return ok([{ start, end, newText: '' }]);
}

/**
 * Several items of one sequence, as one op (AFD-160): a flow sequence (`[a, b, c]`) is rendered
 * again for each removal, so two removeItem ops in one applyAll overlapped and failed. Those in
 * `moved` go to another list, with the comments above them.
 */
export function removeItems(
  file: YamlFile,
  seqPath: Path,
  indexes: readonly number[],
  moved: readonly number[] = [],
): OpResult {
  const wanted = [...new Set(indexes)].sort((a, b) => b - a);
  if (wanted.length <= 1)
    return wanted.length
      ? removeItem(file, seqPath, wanted[0] as number, moved.includes(wanted[0] as number))
      : ok([]);
  const loc = locate(file, seqPath);
  const seq = loc?.node;
  if (loc && isSeq(seq) && seq.flow) {
    if (loc.alias || loc.ancestors.some(hasAnchor) || hasAnchor(seq))
      return refusal(file, [...loc.ancestors, seq]);
    for (const i of wanted) {
      const item = seq.items[i] as Node | undefined;
      if (!item?.range) return fail('not-found', `no item ${i}`);
      if (hasRefs(item)) return refusal(file, [...loc.ancestors, seq, item]);
    }
    const edits = removeFlowItems(file, seq, new Set(wanted));
    if (edits) return ok(edits);
    const js = seq.toJSON() as YamlValue[];
    for (const i of wanted) js.splice(i, 1);
    return rerenderFlow(file, seq, js);
  }
  if (loc && isSeq(seq) && wanted.length === seq.items.length) return replaceAt(file, loc, []);
  // Block items are whole lines of their own: the removals do not touch each other.
  const edits: TextEdit[] = [];
  for (const i of wanted) {
    const one = removeItem(file, seqPath, i, moved.includes(i));
    if (!one.ok) return one;
    edits.push(...one.edits);
  }
  return ok(edits);
}
