// AFD-561: Mine or Theirs for one conflict of a waiting merge, put into the flow as it is now. The
// choice is itself a three-way merge: from the merge with the other side there, to the merge with
// this side there, onto the present text. So it changes only what belongs to that conflict, and
// whatever a person wrote since (steps, wires, values, comments) stays, saved or not. Where the
// choice and something written by hand meet, `edits` names what the choice would take away: the
// caller asks before it writes.
import { withIds } from '../core/flow/completeIds';
import { parseFlow } from '../core/flow/document';
import { fieldWords, type MergeSide } from '../core/flow/merge';
import { lostWords } from '../core/flow/mergeComments';
import { ROOT } from '../core/flow/model';
import { canonical } from '../core/flow/semantic';
import type { FlowDocument, SubflowBody } from '../core/flow/types';
import { type Merged, type MergeState, mergeFlowTexts, otherSides } from './flowMerge';

export type Choice =
  | {
      text: string;
      /** What a person wrote since the merge that this text no longer has, in words. */
      edits: string[];
    }
  /** The choice cannot be written into the flow as it is now: nothing changes. */
  | { refused: string };

/** The flow's `text` with `side` at the conflict `id`, everything else in it kept. */
export function withChoice(state: MergeState, id: string, side: MergeSide, text: string): Choice {
  const now = parseFlow(text).doc;
  if (!now)
    return {
      refused:
        'the flow does not read as it is now. Correct its YAML, or undo to where it was right',
    };
  // Elsewhere the sides the text has, which an undo may have turned round since they were chosen.
  const others = { ...state.choices };
  for (const c of otherSides(state, text)) others[c.id] = c.side;
  const { base, ours, theirs } = state;
  const make = (s: MergeSide) => mergeFlowTexts(base, ours, theirs, { ...others, [id]: s });
  const [from, to] = [make(side === 'ours' ? 'theirs' : 'ours'), make(side)];
  if (from.kind !== 'merged') return { refused: from.why };
  if (to.kind !== 'merged') return { refused: to.why };
  // The choice wins where it meets a hand edit; a settled place can bring up another.
  const wins: Record<string, MergeSide> = {};
  let out: Merged;
  let open: string[];
  do {
    out = mergeFlowTexts(from.text, text, to.text, wins);
    if (out.kind !== 'merged') return { refused: out.why };
    open = out.merge.conflicts.map((c) => c.id).filter((c) => !wins[c]);
    for (const c of open) wins[c] = 'theirs';
  } while (open.length);
  if (out.text === text) return { text, edits: [] };
  const result = parseFlow(out.text).doc;
  if (!result) return { refused: 'the flow with that choice would not read' };
  return {
    text: out.text,
    edits: [
      ...out.merge.unplaced,
      ...lostEdits(from.merge.doc, now, result),
      ...out.lost.filter((l) => l.side === 'ours').map((l) => `Comment: ${lostWords(l)}`),
    ],
  };
}

/** Everything a flow says, one entry per value; steps, wires and notes by ID on whatever level. */
export function said(doc: FlowDocument): Map<string, { value: string; words: string }> {
  const out = new Map<string, { value: string; words: string }>();
  const titles = new Map<string, string>();
  const put = (at: string, value: unknown, words: string) =>
    out.set(at, { value: JSON.stringify(canonical(value)), words });
  const fields = (at: string, name: string, v: unknown, path = '') => {
    if (v === undefined) return;
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length)
      for (const [k, x] of Object.entries(v)) fields(at, name, x, path ? `${path}.${k}` : k);
    else put(`${at}/${path}`, v, `${name}: ${fieldWords(path)}`);
  };
  const steps = (nodes: FlowDocument['nodes'] | undefined) => {
    for (const n of nodes ?? []) {
      titles.set(n.id, n.title ?? n.key ?? n.id);
      steps(n.subflow?.nodes);
    }
  };
  steps(doc.nodes);
  const title = (id: string) => titles.get(id) ?? id;
  // Places on the canvas are left out: a merge keeps the present ones.
  const level = (id: string, body: Partial<SubflowBody>) => {
    for (const n of body.nodes ?? []) {
      const { subflow, ...own } = n;
      const at = `step ${n.id}`;
      put(`${at}/`, id, `${title(n.id)}: the step`);
      fields(at, title(n.id), own);
      if (!subflow) continue;
      const { nodes, edges, annotations, layout, boundary, ...rest } = subflow;
      fields(at, title(n.id), { boundary, ...rest }, 'subflow');
      level(n.id, subflow);
    }
    for (const e of body.edges ?? [])
      put(
        `wire ${e.id}`,
        [id, e],
        `Wire: ${title(e.from.node)} (${e.from.port}) to ${title(e.to.node)}`,
      );
    for (const a of body.annotations ?? []) {
      const { x, y, width, height, ...rest } = a as unknown as Record<string, unknown>;
      const text = String(a.text ?? a.key ?? '').split('\n')[0] ?? '';
      put(`note ${a.id}`, [id, rest], `Note: ${text.slice(0, 60)}`);
    }
  };
  level(ROOT, doc);
  const { nodes, edges, annotations, layout, flow, ...rest } = doc;
  // Its version moves on by itself, past both.
  const { version, ...header } = flow;
  fields('flow', 'The flow', header);
  fields('rest', 'The flow', rest);
  return out;
}

/** What `now` has otherwise than `from` (the merge nobody edited) and `result` no longer has. */
function lostEdits(from: FlowDocument, now: FlowDocument, result: FlowDocument): string[] {
  const [was, here, after] = [from, now, result].map((d) => said(withIds(d))) as [
    ReturnType<typeof said>,
    ReturnType<typeof said>,
    ReturnType<typeof said>,
  ];
  const lost = [...new Set([...was.keys(), ...here.keys()])].filter((k) => {
    const mine = here.get(k)?.value;
    return mine !== was.get(k)?.value && mine !== after.get(k)?.value;
  });
  // A step that goes whole, or comes back, is one line.
  const whole = new Set(lost.filter((k) => k.endsWith('/')));
  return [
    ...new Set(
      lost
        .filter((k) => whole.has(k) || !whole.has(k.replace(/\/.*$/s, '/')))
        .map((k) => {
          const mine = here.get(k);
          return mine ? mine.words : `${was.get(k)?.words} (removed)`;
        }),
    ),
  ];
}
