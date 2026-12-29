// The merging itself, for a merge that waits in an open flow and for a re-import. Bundled apart (dist/flow-merge.js) and
// loaded only then: few flows have either, and extension.js loads in every window.
import { parseFlow } from '../core/flow/document';
import { lostComments, lostWords } from '../core/flow/mergeComments';
import { validateFlow } from '../core/flow/validate';
import type { MergeView } from '../core/protocol';
import { mergeFlowTexts } from '../node/flowMerge';
import type { WaitingMerge } from './flowMerge';

export { planReimport } from '../core/import/reimport';
export { notAsChosen } from '../node/flowMerge';
export { withChoice } from '../node/mergeChoice';

/** The merge as the designer shows it, for the flow as it is now. */
export function mergeView(w: WaitingMerge, current: string): MergeView {
  const { base, ours, theirs, choices } = w.state;
  const merged = mergeFlowTexts(base, ours, theirs, choices);
  if (merged.kind !== 'merged') return { file: w.file, conflicts: [], broken: [merged.why] };
  let { broken } = merged;
  const now = broken.length ? parseFlow(current).doc : undefined;
  if (now) {
    // A broken rule put right by hand since is no more; nothing tells that of a wire without a place.
    const left = new Set(validateFlow(now).findings.map((f) => f.message));
    broken = broken.filter((b) => merged.merge.unplaced.includes(b) || left.has(b));
  }
  return {
    file: w.file,
    conflicts: merged.merge.conflicts.map((c) => ({ ...c, chosen: choices[c.id] ?? 'ours' })),
    broken,
  };
}

/** Comments of either side that `text`, the merge as it is finished, does not have. */
export const missingComments = (w: WaitingMerge, text: string): string[] =>
  lostComments(w.state.base, w.state.ours, w.state.theirs, text).map(lostWords);
