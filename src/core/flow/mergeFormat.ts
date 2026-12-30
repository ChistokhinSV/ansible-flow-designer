// AFD-572: a merge where one side upgraded the flow's format and the other changed the flow as it
// was. The upgrade is a change of how a flow is written, not of what it does, so the versions still
// in the earlier format get it here, in memory, and the merge sees what people changed. The IDs a
// version written by key lacks are those the other versions gave the same steps: an upgrade
// completes them first, with new ones.
import { stringify } from 'yaml';
import { YamlTransaction } from '../yaml/transaction';
import { completeIds, idGaps, stableId, withIds } from './completeIds';
import { parseFlow } from './document';
import { sameParts } from './mergeCopies';
import { CURRENT_FORMAT, formatOf, migrate, TESTED_BEFORE } from './migrate';
import type { FlowDocument, Ulid } from './types';
import { walkNodes } from './walk';

/** Base, ours, theirs. */
export type Three<T> = [T, T, T];

export interface OneFormat {
  docs: Three<FlowDocument>;
  /** Their texts, upgraded too; one that takes no edit is as it was. */
  texts: Three<string>;
}

/** The format both sides are merged in, or the one this designer does not know. */
export function mergeFormatOf([, ours, theirs]: Three<FlowDocument>): {
  format: number;
  newer?: boolean;
} {
  const format = Math.max(formatOf(ours), formatOf(theirs));
  const apart = formatOf(ours) !== formatOf(theirs);
  return { format, ...(apart && format > CURRENT_FORMAT ? { newer: true } : {}) };
}

/** Every ID of a flow's steps, wires and notes. */
function idsOf(doc: FlowDocument): Set<Ulid> {
  const out = new Set<Ulid>();
  const add = (list: ({ id?: Ulid } | null)[] | undefined) => {
    for (const x of list ?? []) if (x?.id) out.add(x.id);
  };
  for (const body of [doc, ...[...walkNodes(doc.nodes)].map((n) => n.subflow)]) {
    add(body?.nodes);
    add(body?.edges);
    add(body?.annotations);
  }
  return out;
}

/** The IDs `doc` gets for what it has none for, renamed to those the same parts have in `others`. */
function idsFrom(doc: FlowDocument, others: FlowDocument[]): Map<Ulid, Ulid> {
  const had = idsOf(doc);
  const full = withIds(doc);
  const out = new Map<Ulid, Ulid>();
  for (const other of others) {
    const real = idsOf(other);
    for (const [derived, id] of sameParts(full, withIds(other)))
      if (!had.has(derived) && real.has(id) && !had.has(id) && !out.has(derived))
        out.set(derived, id);
  }
  return out;
}

function upgraded(text: string, ids: ReadonlyMap<Ulid, Ulid>): string {
  const doc = parseFlow(text).doc as FlowDocument;
  const mint = (seed: string) => ids.get(stableId(seed)) ?? stableId(seed);
  const tx = new YamlTransaction(idGaps(doc).length ? completeIds(text, mint).text : text);
  migrate(tx);
  return tx.text;
}

/**
 * A step tested in format 1 gets a record with the flow's version at its upgrade. Versions upgraded
 * at different times would differ in it and ask about every such step: they get one.
 */
function oneRecord(docs: FlowDocument[]): void {
  const first = new Map<Ulid, number | undefined>();
  for (const doc of docs)
    for (const n of walkNodes(doc.nodes)) {
      if (n.tested?.reason !== TESTED_BEFORE) continue;
      if (first.has(n.id)) n.tested = { ...n.tested, flow_version: first.get(n.id) };
      else first.set(n.id, n.tested.flow_version);
    }
}

/**
 * The three versions in the format of the newer side, or undefined where they are all in it. The
 * texts are written anew from the documents where a caller has none.
 */
export function inOneFormat(
  docs: Three<FlowDocument>,
  texts?: Three<string>,
): OneFormat | undefined {
  const { format } = mergeFormatOf(docs);
  const old = docs.map((d) => formatOf(d) < format);
  if (format > CURRENT_FORMAT || !old.includes(true)) return undefined;
  const written = (doc: FlowDocument) => stringify(doc, { aliasDuplicateObjects: false });
  const out: OneFormat = {
    docs: docs.map((d) => structuredClone(d)) as Three<FlowDocument>,
    texts: texts ? [...texts] : (docs.map(written) as Three<string>),
  };
  for (const [i, doc] of docs.entries()) {
    if (!old[i]) continue;
    // The sides that were upgraded have the IDs that stay.
    const ids = idsFrom(doc, [
      ...docs.filter((_, k) => k !== i && !old[k]),
      ...docs.filter((_, k) => k !== i && old[k]),
    ]);
    let text: string;
    try {
      text = upgraded(out.texts[i] as string, ids);
      out.texts[i] = text;
    } catch {
      // A text that takes no edit (an anchor in the way): what it says is upgraded all the same.
      text = upgraded(written(doc), ids);
    }
    out.docs[i] = parseFlow(text).doc as FlowDocument;
  }
  oneRecord([...out.docs.filter((_, i) => !old[i]), ...out.docs.filter((_, i) => old[i])]);
  return out;
}
