// AFD-283: a merged flow written over "ours" text with the fewest edits, so its comments, quoting
// and order stay where they were and the file's diff shows only what the merge brought in. Lists
// of things with IDs (steps, wires, notes) are matched by ID; anything else changed is replaced.

import { deleteKey, insertItem, removeItem, setIn } from '../yaml/ops';
import { type Path, parseYaml } from '../yaml/parse';
import type { YamlValue } from '../yaml/render';
import { YamlTransaction } from '../yaml/transaction';
import { canonical } from './semantic';
import type { FlowDocument } from './types';

const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const idOf = (v: unknown) => (isRecord(v) && typeof v.id === 'string' ? v.id : undefined);
const byId = (list: unknown[]) => list.length > 0 && list.every((v) => idOf(v) !== undefined);

/** Lists of things with IDs in one order: a merge puts back a removed step at the list's end. */
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) {
    const list = v.map(sorted);
    return byId(v) ? list.sort((a, b) => String(idOf(a)).localeCompare(String(idOf(b)))) : list;
  }
  return isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, sorted(x)])) : v;
}

/** Whether a flow's text says exactly `doc`, whatever the order of its lists of steps and wires. */
export function saysSame(text: string, doc: FlowDocument): boolean {
  const { doc: read, errors } = parseYaml(text);
  return !errors.length && same(sorted(read.toJS()), sorted(doc));
}

/**
 * `text` (ours) rewritten to say `doc`. `known`: earlier texts of the flow; one that says exactly
 * `doc` is the answer as it was written. Undo takes back the edit then, and not only what it said
 * (AFD-508: a flow kept as JSON lost its line breaks, a step put back its comments).
 */
export function writeMergedFlow(
  text: string,
  doc: FlowDocument,
  known: readonly string[] = [],
): string {
  const read = (t: string) => parseYaml(t).doc.toJS() as unknown;
  const current = read(text);
  if (same(current, doc)) return text;
  for (const earlier of known) if (same(sorted(read(earlier)), sorted(doc))) return earlier;
  const tx = new YamlTransaction(text);
  sync(tx, [], current, doc);
  return tx.text;
}

/** The value at `path`, now `was`, changed to `now` with an edit only where the two differ. */
export function sync(tx: YamlTransaction, path: Path, was: unknown, now: unknown): void {
  if (same(was, now)) return;
  if (isRecord(was) && isRecord(now)) {
    for (const key of Object.keys(was))
      if (!(key in now) || now[key] === undefined) tx.apply((f) => deleteKey(f, path, key));
    for (const [key, value] of Object.entries(now)) {
      if (value === undefined) continue;
      if (key in was) sync(tx, [...path, key], was[key], value);
      else tx.apply((f) => setIn(f, [...path, key], value as YamlValue));
    }
    return;
  }
  if (Array.isArray(was) && Array.isArray(now) && byId(was) && byId(now)) {
    const wanted = new Set(now.map(idOf));
    // Removals first, from the end, so the earlier indexes hold.
    const list = [...was];
    for (let i = list.length - 1; i >= 0; i--)
      if (!wanted.has(idOf(list[i]))) {
        tx.apply((f) => removeItem(f, path, i));
        list.splice(i, 1);
      }
    now.forEach((item, i) => {
      const at = list.findIndex((x) => idOf(x) === idOf(item));
      if (at >= 0) {
        sync(tx, [...path, at], list[at], item);
        return;
      }
      const index = Math.min(i, list.length);
      tx.apply((f) =>
        insertItem(f, path, index === list.length ? 'end' : index, item as YamlValue),
      );
      list.splice(index, 0, item);
    });
    return;
  }
  tx.apply((f) => setIn(f, path, now as YamlValue));
}
