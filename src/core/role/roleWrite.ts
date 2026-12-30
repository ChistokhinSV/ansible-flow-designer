// Writes an edited role flow into the text of the role's files (AFD-495). Nothing is written again
// that did not change: a changed value is replaced where it stands, and a list whose steps were
// added, moved or deleted is put together from the original lines of its tasks. A task nobody
// touched keeps every byte: its quotes, its comments and values such as `mode: 0644`.
import { isMap, isScalar, isSeq, type Node, type Pair, type YAMLMap, type YAMLSeq } from 'yaml';
import { durationSeconds } from '../flow/duration';
import { canonical } from '../flow/semantic';
import type { FlowNode } from '../flow/types';
import { moduleArgs, splitArgs } from '../import/source';
import {
  applyEdits,
  column,
  deleteKey,
  insertItem,
  lineStart,
  locate,
  type Path,
  removeItem,
  renameKey,
  setIn,
  type TextEdit,
  type YamlFile,
  YamlTransaction,
  type YamlValue,
} from '../yaml';
import { nodeOf, pairsOf } from '../yaml/ansible';
import { isMergedIn } from '../yaml/parse';
import { FlowList, Literal, renderBlock } from '../yaml/render';
import type { ListSpot } from './roleFlow';

/** Task keys the flow keeps in a step's settings. */
export const SETTING_KEYS = [
  'tags',
  'become',
  'become_user',
  'timeout',
  'retries',
  'delay',
  'until',
] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];
/**
 * The ones written on a block, for all its tasks. An include gets none: Ansible holds its tags for
 * the include alone, and takes no become there.
 */
export const BLOCK_SETTINGS: readonly SettingKey[] = ['tags', 'become', 'become_user'];

/** A task key's value as the step's setting (Ansible's whole seconds as a duration). */
export function toSetting(key: SettingKey, value: unknown): unknown {
  if (key === 'tags') return Array.isArray(value) ? value.map(String) : [String(value)];
  if (key === 'timeout' && typeof value === 'number') return `${value}s`;
  return value;
}

/** A setting as the task key is written. */
export function fromSetting(key: SettingKey, value: unknown): unknown {
  if (key === 'timeout' && typeof value === 'string') return durationSeconds(value) ?? value;
  return value;
}

type Json = Record<string, unknown>;

const isPlain = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
export const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
const shortModule = (m: string) => m.replace(/^ansible\.(builtin|legacy)\./, '');

/** Why a step cannot be written, in the words the user sees. */
export class RoleWriteError extends Error {}

/** A flow value as it is written: text of several lines as a literal block. */
function written(v: unknown): YamlValue {
  if (typeof v === 'string') return v.includes('\n') ? new Literal(v) : v;
  if (Array.isArray(v)) return v.map(written);
  if (isPlain(v))
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => [k, written(x)]),
    );
  return (v ?? null) as YamlValue;
}

/** A tag of its own (`!vault`, `!unsafe`) anywhere in a value: written again, it would be lost. */
function tagged(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  if (isMap(node)) return node.items.some((p) => tagged(p.key) || tagged(p.value));
  if (isSeq(node)) return node.items.some(tagged);
  return isScalar(node) && !!node.tag?.startsWith('!');
}

/** Values changed in place, one small edit after another. */
export class Patch {
  private readonly tx: YamlTransaction;

  constructor(readonly original: string) {
    this.tx = new YamlTransaction(original, undefined, 'tasks');
  }

  get file(): YamlFile {
    return this.tx.current;
  }

  node(path: Path): unknown {
    return locate(this.file, path)?.node;
  }

  has(path: Path): boolean {
    return !!locate(this.file, path);
  }

  guard(path: Path): void {
    if (tagged(this.node(path)))
      throw new RoleWriteError(
        `${path.at(-1)} holds a value marked !vault or !unsafe, which would be lost`,
      );
    this.once(path);
  }

  private once(path: Path): void {
    const parent = this.node(path.slice(0, -1));
    const key = path.at(-1);
    if (isMap(parent) && parent.items.filter((p) => String(p.key) === key).length > 1)
      throw new RoleWriteError(`${key} is written twice in the task`);
  }

  set(path: Path, value: unknown, before?: readonly string[]): void {
    this.guard(path);
    const v = value instanceof FlowList ? value : written(value);
    this.tx.apply((f) => setIn(f, path, v, before ? { before } : {}));
  }

  drop(path: Path): void {
    if (!this.has(path)) {
      const map = this.node(path.slice(0, -1));
      if (isMap(map) && isMergedIn(map, String(path.at(-1))))
        throw new RoleWriteError(
          `${path.at(-1)} comes from a YAML anchor (<<) and cannot be taken away here`,
        );
      return;
    }
    this.once(path);
    this.tx.apply((f) => deleteKey(f, path.slice(0, -1), String(path.at(-1))));
  }

  rename(map: Path, key: string, next: string): void {
    this.tx.apply((f) => renameKey(f, map, key, next));
  }

  /** Writes what differs between two values of one place, as deep down as it differs. */
  value(path: Path, was: unknown, now: unknown): void {
    if (same(was, now)) return;
    const node = this.node(path);
    if (isPlain(was) && isPlain(now) && isMap(node) && Object.keys(now).length) {
      for (const [k, v] of Object.entries(now)) {
        if (v === undefined) continue;
        if (k in was) this.value([...path, k], was[k], v);
        else this.set([...path, k], v);
      }
      // A key the flow shows without a value (a vaulted one) was not deleted there.
      for (const k of Object.keys(was))
        if (was[k] !== undefined && now[k] === undefined) this.drop([...path, k]);
      return;
    }
    if (Array.isArray(was) && Array.isArray(now) && isSeq(node) && now.length && was.length) {
      if (node.items.length === was.length) {
        this.list(path, was, now);
        return;
      }
    }
    this.set(path, now);
  }

  private list(path: Path, was: unknown[], now: unknown[]): void {
    let head = 0;
    while (head < was.length && head < now.length && same(was[head], now[head])) head++;
    let tail = 0;
    while (
      tail < was.length - head &&
      tail < now.length - head &&
      same(was[was.length - 1 - tail], now[now.length - 1 - tail])
    )
      tail++;
    const old = was.length - head - tail;
    const next = now.length - head - tail;
    for (let i = 0; i < Math.min(old, next); i++)
      this.value([...path, head + i], was[head + i], now[head + i]);
    for (let i = next; i < old; i++) this.tx.apply((f) => removeItem(f, path, head + next));
    for (let i = old; i < next; i++)
      this.tx.apply((f) => insertItem(f, path, head + i, written(now[head + i])));
  }
}

/** The names a step notifies: a handler's key is written as the handler's name. */
const notified = (node: FlowNode | undefined, names: ReadonlyMap<string, string>) =>
  (node?.notify ?? []).map((n) => names.get(n) ?? n);

/** One name alone, several as a list. */
const oneOrMore = (list: readonly string[]) => (list.length === 1 ? list[0] : [...list]);

/** Writes what changed in a step into its task map. */
export function patchTask(
  p: Patch,
  at: Path,
  was: FlowNode,
  now: FlowNode,
  handlers: { was: ReadonlyMap<string, string>; now: ReadonlyMap<string, string> },
): void {
  const task = p.node(at);
  if (!isMap(task)) return;
  const key = (k: string) => [...at, k];
  if (was.title !== now.title) {
    if (p.has(key('name'))) p.set(key('name'), now.title);
    else if (now.title !== shortModule(now.impl?.ref ?? '')) {
      const first = task.items[0]?.key;
      p.set(key('name'), now.title, first ? [String(first)] : []);
    }
  }
  const impl = now.impl;
  const old = was.impl;
  if (impl?.kind === 'module') {
    // A task written with `action:` keeps its module and parameters (a change there is refused).
    const action = p.has(key('action')) || p.has(key('local_action'));
    if (!action && old?.ref && old.ref !== impl.ref) {
      if (p.has(key(old.ref))) p.rename(at, old.ref, impl.ref);
      else p.set(key(impl.ref), {});
    }
    if (!action && !same(old?.params, impl.params))
      patchParams(p, at, impl.ref, old?.params ?? {}, impl.params ?? {}, old?.ref ?? impl.ref);
    if (old?.register !== impl.register) {
      if (impl.register) p.set(key('register'), impl.register);
      else p.drop(key('register'));
    }
    const before = old?.keywords ?? {};
    const after = impl.keywords ?? {};
    for (const [k, v] of Object.entries(after))
      if (k in before && p.has(key(k))) p.value(key(k), before[k], v);
      else if (!same(before[k], v)) p.set(key(k), v);
    for (const k of Object.keys(before))
      if (before[k] !== undefined && !(k in after)) p.drop(key(k));
  }
  const was0 = (was.settings ?? {}) as Json;
  const now0 = (now.settings ?? {}) as Json;
  for (const k of SETTING_KEYS) {
    if (same(was0[k], now0[k])) continue;
    const v = now0[k];
    // Nothing the flow does not show is written over (AFD-544).
    if (!(k in was0) && pairsOf(task).some((x) => String(nodeOf(x.key)) === k))
      throw new RoleWriteError(`it has ${k} in the YAML, which the flow does not show`);
    if (v === undefined || (Array.isArray(v) && !v.length)) {
      // Moved to the keywords of the binding, it was written above.
      if (!(k in (impl?.keywords ?? {}))) p.drop(key(k));
    } else if (isSeq(p.node(key(k)))) p.value(key(k), was0[k], v);
    else p.set(key(k), Array.isArray(v) ? new FlowList(v) : fromSetting(k, v));
  }
  const names = (path: Path, a: string[], b: string[]) => {
    if (same(a, b)) return;
    if (!b.length) p.drop(path);
    else if (isSeq(p.node(path))) p.value(path, a, b);
    else p.set(path, oneOrMore(b));
  };
  names(key('notify'), notified(was, handlers.was), notified(now, handlers.now));
  names(key('listen'), was.notified?.listen ?? [], now.notified?.listen ?? []);
}

/** The parameters where they are written: under the module, in `args:`, or as its command line. */
function patchParams(p: Patch, at: Path, ref: string, was: Json, now: Json, oldRef: string): void {
  const module = [...at, ref];
  const args = [...at, 'args'];
  const node = p.node(module);
  const text = isScalar(node) && typeof node.value === 'string' ? node.value : undefined;
  const inArgs = p.node(args);
  if (text !== undefined) {
    // `command: uptime`: one parameter as text, the others in args.
    const [line, ...more] = Object.keys(moduleArgs(oldRef, text, undefined));
    const next = line === undefined ? undefined : now[line];
    const reads =
      line !== undefined &&
      !more.length &&
      typeof next === 'string' &&
      !!splitArgs(next) &&
      same(moduleArgs(ref, next, undefined), { [line]: next });
    if (line !== undefined && reads) {
      if (!same(was[line], next)) p.set(module, next);
      const { [line]: _w, ...wasRest } = was;
      const { [line]: _n, ...nowRest } = now;
      if (!Object.keys(nowRest).length) p.drop(args);
      else if (isMap(inArgs)) p.value(args, wasRest, nowRest);
      else if (!same(wasRest, nowRest)) p.set(args, nowRest);
      return;
    }
  }
  if (!isMap(node)) {
    p.guard(args);
    p.set(module, now);
    p.drop(args);
    return;
  }
  if (!isMap(inArgs)) {
    p.value(module, was, now);
    return;
  }
  for (const [k, v] of Object.entries(now)) {
    const place = p.has([...args, k]) ? args : module;
    if (k in was) p.value([...place, k], was[k], v);
    else p.set([...place, k], v);
  }
  for (const k of Object.keys(was))
    if (was[k] !== undefined && !(k in now)) for (const m of [args, module]) p.drop([...m, k]);
}

/** A step that is new in the role, as a task. */
export function newTask(node: FlowNode, handlers: ReadonlyMap<string, string>): YamlValue {
  const impl = node.impl;
  const settings = (node.settings ?? {}) as Json;
  const params = impl?.params ?? {};
  const notify = notified(node, handlers);
  const listen = node.notified?.listen ?? [];
  const out: Json = {
    name: node.title,
    ...(impl?.ref ? { [impl.ref]: Object.keys(params).length ? params : null } : {}),
    ...(impl?.register ? { register: impl.register } : {}),
    ...impl?.keywords,
    ...Object.fromEntries(
      SETTING_KEYS.filter((k) => {
        const v = settings[k];
        return v !== undefined && !(Array.isArray(v) && !v.length);
      }).map((k) => [k, fromSetting(k, settings[k])]),
    ),
    ...(notify.length ? { notify: oneOrMore(notify) } : {}),
    ...(listen.length ? { listen: oneOrMore(listen) } : {}),
  };
  return written(out);
}

/** The inputs of the edited flow as the role's defaults. */
export function patchDefaults(
  text: string | undefined,
  before: Record<string, { default?: unknown } | undefined>,
  after: Record<string, { default?: unknown } | undefined>,
): string {
  const p = new Patch(text ?? '');
  const added: Json = {};
  for (const [name, field] of Object.entries(after)) {
    const was = before[name];
    if (was && (field?.default === undefined || same(was.default, field.default))) continue;
    if (!isMap(p.file.doc.contents)) added[name] = field?.default ?? null;
    else if (was) p.value([name], was.default, field?.default);
    else p.set([name], field?.default ?? null);
  }
  for (const name of Object.keys(before)) if (!(name in after)) p.drop([name]);
  if (!Object.keys(added).length) return p.file.text;
  return appended(p.file, renderBlock(written(added), 0, p.file.style));
}

/** Lines added to a file that holds no list or map yet (empty, or comments only). */
function appended(file: YamlFile, lines: string[]): string {
  const { eol } = file.style;
  const at = (file.doc.contents as Node | null)?.range;
  const block = lines.join(eol);
  // `[]` or `{}`: the lines take its place.
  if (at && at[0] < at[1])
    return `${file.text.slice(0, at[0])}${block}${file.text.slice(at[1]) || eol}`;
  const gap = file.text && !file.text.endsWith('\n') ? eol : '';
  return `${file.text}${gap}${block}${eol}`;
}

// ---- lists of tasks ------------------------------------------------------------------------------

/** What the lists hold after the save, and where the tasks of now are. */
export interface Lists {
  /** The file as patched, by path. */
  files: ReadonlyMap<string, YamlFile>;
  spotOf(step: string): ListSpot | undefined;
  /**
   * The steps of a list before (undefined for an item that is not a task) and after; undefined
   * where the list is not in the flow.
   */
  before(list: string): readonly (string | undefined)[];
  after(list: string): readonly string[] | undefined;
  /** The lists written inside a step's task: its block, rescue and always. */
  inside(step: string): readonly { list: string; key: string }[];
  fresh(step: string): YamlValue;
}

interface Item {
  /** From the comment above the task to the end of its last line, line break left out. */
  start: number;
  end: number;
}

/** Where the tasks of a block list are, line by line. */
function itemsOf(file: YamlFile, seq: YAMLSeq): { col: number; items: Item[] } {
  const { text } = file;
  const col = column(text, seq.range?.[0] ?? 0);
  const dash = seq.items.map((item) => lineStart(text, (item as Node).range?.[0] ?? 0));
  const outside = (line: string) => {
    const lead = /^[ \t]*/.exec(line)?.[0].length ?? 0;
    return line.trim() === '' || (line.trimStart().startsWith('#') && lead <= col);
  };
  const above = (offset: number) => {
    const start = lineStart(text, offset - 1);
    return { start, line: text.slice(start, offset) };
  };
  const items = dash.map((at, i): Item => {
    if (!/^[ \t]*-(\s|$)/.test(text.slice(at, text.indexOf('\n', at) + 1 || undefined)))
      throw new RoleWriteError('its tasks are not one per line');
    let start = at;
    // A comment right above a task is the task's; the one above the first is the file's.
    while (i > 0 && start > 0) {
      const up = above(start);
      if (!up.line.trim() || !outside(up.line)) break;
      if ((/^[ \t]*/.exec(up.line)?.[0].length ?? 0) !== col) break;
      start = up.start;
    }
    return { start, end: 0 };
  });
  items.forEach((item, i) => {
    let end = items[i + 1]?.start ?? seq.range?.[2] ?? text.length;
    const first = dash[i] ?? 0;
    while (end > first) {
      const up = above(end);
      if (up.start <= first || !outside(up.line)) break;
      end = up.start;
    }
    item.end = text[end - 1] === '\n' ? end - (text[end - 2] === '\r' ? 2 : 1) : end;
  });
  return { col, items };
}

/** The same lines, moved to another column. */
function shifted(text: string, by: number): string {
  if (!by) return text;
  return text
    .split('\n')
    .map((line) => {
      if (!line.trim()) return line;
      if (by > 0) return ' '.repeat(by) + line;
      const lead = /^ */.exec(line)?.[0].length ?? 0;
      return line.slice(Math.min(lead, -by));
    })
    .join('\n');
}

const seqAt = (file: YamlFile | undefined, spot: ListSpot): unknown =>
  spot.at.length
    ? file && locate(file, spot.at)?.node
    : (file?.doc.contents as Node | null | undefined);

export class Composer {
  constructor(private readonly lists: Lists) {}

  private changed(list: string): boolean {
    const after = this.lists.after(list);
    const before = this.lists.before(list).filter((s) => s !== undefined);
    return !!after && !same(before, after);
  }

  /** The edits a list needs, its own or those of the lists inside its tasks. */
  edits(list: string, spot: ListSpot): TextEdit[] {
    const file = this.lists.files.get(spot.file);
    if (!file) return [];
    if (!this.changed(list))
      return this.lists
        .before(list)
        .flatMap((step) => (step ? this.insideOf(step, this.lists.spotOf(step)) : []));
    return this.rewrite(file, list, spot);
  }

  private insideOf(step: string, spot: ListSpot | undefined): TextEdit[] {
    if (!spot) return [];
    return this.lists
      .inside(step)
      .flatMap((x) => this.edits(x.list, { file: spot.file, at: [...spot.at, x.key] }));
  }

  /** A new file, or one that held no tasks. */
  whole(file: YamlFile, list: string): string {
    const after = this.lists.after(list) ?? [];
    if (!after.length) return file.text;
    const text = after.map((s) => this.task(s, 0, file)).join(file.style.eol);
    return appended(file, text.split(file.style.eol));
  }

  private rewrite(file: YamlFile, list: string, spot: ListSpot): TextEdit[] {
    const { text, style } = file;
    const before = this.lists.before(list);
    const after = this.lists.after(list) ?? [];
    const node = seqAt(file, spot);
    const key = locate(file, spot.at)?.pair?.key as Node | undefined;
    const colon = key?.range ? text.indexOf(':', key.range[1]) + 1 : 0;
    if (!isSeq(node) || !node.items.length) {
      // `block: []`, or no value: the lines go under the key.
      if (!key?.range) throw new RoleWriteError('its place in the file was not found');
      const range = (node as Node | null | undefined)?.range;
      const col = column(text, key.range[0]) + (style.seqIndentless ? 0 : style.indentUnit);
      const lines = after.map((s) => this.task(s, col, file)).join(style.eol);
      return [{ start: colon, end: Math.max(colon, range?.[1] ?? 0), newText: style.eol + lines }];
    }
    if (node.flow || node.items.length !== before.length || before.includes(undefined))
      throw new RoleWriteError(
        node.flow
          ? 'its tasks are written in one [ ] list'
          : 'the list holds something that is not a task',
      );
    const { col, items } = itemsOf(file, node);
    const first = items[0] as Item;
    const last = items.at(-1) as Item;
    if (!after.length) {
      if (!key?.range) return [{ start: first.start, end: last.end, newText: '[]' }];
      const from = lineStart(text, first.start);
      return [
        { start: colon, end: colon, newText: ' []' },
        { start: from - style.eol.length, end: last.end, newText: '' },
      ];
    }
    // Between two tasks: a comment over a group of tasks goes with the task below it, and blank
    // lines belong to the place, so the file keeps its rhythm when a task moves.
    const gaps = items.slice(1).map((item, i) => text.slice((items[i] as Item).end, item.start));
    const spacing = (gap: string | undefined) => /^(?:[ \t]*\r?\n)+/.exec(gap ?? '')?.[0];
    const lastGap = spacing(gaps.at(-1)) ?? style.eol;
    const stays = new Set(after);
    let out = '';
    after.forEach((step, i) => {
      const at = before.indexOf(step);
      const own = at > 0 ? (gaps[at - 1] as string) : '';
      let gap =
        own.trim() || (own && before[at - 1] === after[i - 1])
          ? own
          : (spacing(gaps[i - 1]) ?? lastGap);
      // A comment above a group stays when the group's first task is deleted.
      for (let j = at - 1; at > 0 && j > 0 && !stays.has(before[j] as string); j--) {
        const left = gaps[j - 1] as string;
        if (left.trim()) gap = left + (gap.trim() ? gap.replace(/^\r?\n/, '') : '');
      }
      if (i > 0) out += gap;
      else if (gap.trim()) out += gap.replace(/^(?:[ \t]*\r?\n)+/, '');
      out += this.task(step, col, file);
    });
    for (let j = before.length - 1; j > 0 && !stays.has(before[j] as string); j--)
      if ((gaps[j - 1] as string).trim()) out += (gaps[j - 1] as string).trimEnd();
    return [{ start: first.start, end: last.end, newText: out }];
  }

  /** A task's own lines at a column of a file: as they were, or rendered for a new step. */
  private task(step: string, col: number, into: YamlFile): string {
    const { eol } = into.style;
    const spot = this.lists.spotOf(step);
    const from = spot && this.lists.files.get(spot.file);
    if (!spot || !from) return renderBlock([this.lists.fresh(step)], col, into.style).join(eol);
    const list = seqAt(from, { file: spot.file, at: spot.at.slice(0, -1) });
    if (!isSeq(list) || list.flow)
      throw new RoleWriteError('its tasks are written in one [ ] list');
    const { col: was, items } = itemsOf(from, list);
    const item = items[Number(spot.at.at(-1))] as Item;
    const inner = this.insideOf(step, spot).map((e) => ({
      ...e,
      start: e.start - item.start,
      end: e.end - item.start,
    }));
    const text = shifted(applyEdits(from.text.slice(item.start, item.end), inner), col - was);
    return from.style.eol === eol ? text : text.replaceAll(/\r?\n/g, eol);
  }
}

/** A task as data without the lists inside it, to see that a save kept it. */
export function taskData(file: YamlFile | undefined, at: Path): string | undefined {
  const node = file && locate(file, at)?.node;
  if (!isMap(node)) return undefined;
  const pairs = (node as YAMLMap).items.filter(
    (p) => !['block', 'rescue', 'always'].includes(String(p.key)),
  ) as Pair<Node, Node | null>[];
  const doc = file?.doc;
  try {
    return JSON.stringify(
      pairs.map((p) => [
        String(p.key),
        doc && p.value && 'toJS' in p.value ? p.value.toJS(doc) : null,
        tagged(p.value),
      ]),
    );
  } catch {
    // An alias before its anchor.
    return undefined;
  }
}
