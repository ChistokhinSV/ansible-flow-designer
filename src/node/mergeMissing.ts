// AFD-582: a merge driver of 1.3 or an early 2.0 stopped at a flow one side had upgraded to the next
// format, and left the file as one side had it. Merged by today's rules there is nothing to choose
// then, and yet the file has nothing of the other side: Finish merge would lose it without a word.
import { withIds } from '../core/flow/completeIds';
import { parseFlow } from '../core/flow/document';
import type { MergeSide } from '../core/flow/merge';
import { inOneFormat } from '../core/flow/mergeFormat';
import { formatOf } from '../core/flow/migrate';
import type { FlowDocument } from '../core/flow/types';
import { type MergeState, mergeFlowTexts } from './flowMerge';
import { said } from './mergeChoice';

/** The merge as it should be in the file; undefined where no driver can have left a side out. */
function wanted(state: MergeState) {
  const [ours, theirs] = [state.ours, state.theirs].map((t) => parseFlow(t).doc);
  if (!ours || !theirs || formatOf(ours) === formatOf(theirs)) return undefined;
  const merged = mergeFlowTexts(state.base, state.ours, state.theirs, state.choices);
  return merged.kind === 'merged' ? merged : undefined;
}

/** What a side changed and the merge has, but `text` still has as it was before both, in words. */
export function missingChanges(state: MergeState, text: string): string[] {
  const merged = wanted(state);
  const [was, now] = [state.base, text].map((t) => parseFlow(t).doc);
  if (!merged || !was || !now) return [];
  const goal = merged.merge.doc;
  const docs = inOneFormat([was, now, goal])?.docs ?? [was, now, goal];
  const [b, n, g] = docs.map((d: FlowDocument) => said(withIds(d))) as [
    ReturnType<typeof said>,
    ReturnType<typeof said>,
    ReturnType<typeof said>,
  ];
  const missing = [...new Set([...b.keys(), ...g.keys()])].filter((k) => {
    const before = b.get(k)?.value;
    return g.get(k)?.value !== before && n.get(k)?.value === before;
  });
  // A step that comes or goes whole is one line.
  const whole = new Set(missing.filter((k) => k.endsWith('/')));
  const words = missing
    .filter((k) => whole.has(k) || !whole.has(k.replace(/\/.*$/s, '/')))
    .map((k) => g.get(k)?.words ?? `${b.get(k)?.words} (removed)`);
  if (formatOf(now) < formatOf(goal)) words.unshift(`The flow's format: ${formatOf(goal)}`);
  return [...new Set(words)];
}

/** `text` with them in it. What was written by hand since stays where the two meet. */
export function withMissing(
  state: MergeState,
  text: string,
): { text: string } | { refused: string } {
  const merged = wanted(state);
  if (!merged) return { refused: 'the two sides cannot be merged' };
  const mine: Record<string, MergeSide> = {};
  for (;;) {
    const out = mergeFlowTexts(state.base, text, merged.text, mine);
    if (out.kind !== 'merged') return { refused: out.why };
    const open = out.merge.conflicts.filter((c) => !mine[c.id]);
    if (!open.length) return { text: out.text };
    for (const c of open) mine[c.id] = 'ours';
  }
}
