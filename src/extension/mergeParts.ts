// The merging itself, for a merge that waits in an open flow and for a re-import. Bundled apart (dist/flow-merge.js) and
// loaded only then: few flows have either, and extension.js loads in every window.
import { parseFlow } from '../core/flow/document';
import type { MergeSide } from '../core/flow/merge';
import { lostComments, lostWords } from '../core/flow/mergeComments';
import { sideName, sideWords, withSideWords } from '../core/flow/mergeWords';
import { validateFlow } from '../core/flow/validate';
import type { MergeView } from '../core/protocol';
import { mergeFlowTexts, otherSides } from '../node/flowMerge';
import { missingChanges } from '../node/mergeMissing';
import { mergeSides, type RunGit, type Sides } from '../node/mergeSides';
import type { WaitingMerge } from './flowMerge';

export { planReimport } from '../core/import/reimport';
export { withChoice } from '../node/mergeChoice';
export { missingChanges, withMissing } from '../node/mergeMissing';

const sides = new Map<string, Sides>();

/** Whose the sides are; asked again while git still writes down what it is doing. */
async function sidesOf(w: WaitingMerge, git: RunGit): Promise<Sides> {
  const key = `${w.gitDir}\n${w.file}\n${w.state.at}`;
  for (let i = 0; ; i++) {
    const found = sides.get(key) ?? (await mergeSides(git, w.gitDir, w.file));
    if (found.known || i === 3) {
      sides.set(key, found);
      return found;
    }
    await new Promise((done) => setTimeout(done, 300));
  }
}

/** The merge as the designer shows it, for the flow as it is now. */
export async function mergeView(
  w: WaitingMerge,
  current: string,
  git: RunGit,
): Promise<MergeView & { next: string }> {
  const { base, ours, theirs, choices } = w.state;
  const { mine, names, next } = await sidesOf(w, git);
  const words: Record<MergeSide, string> =
    mine === 'ours'
      ? sideWords
      : mine
        ? { ours: 'in theirs', theirs: 'in yours' }
        : { ours: `in ${names.ours.id}`, theirs: `in ${names.theirs.id}` };
  const about = { file: w.file, ...(mine ? { mine } : {}), names, next };
  const merged = withSideWords(words, () => mergeFlowTexts(base, ours, theirs, choices));
  if (merged.kind !== 'merged') return { ...about, conflicts: [], broken: [merged.why] };
  let { broken } = merged;
  const now = broken.length ? parseFlow(current).doc : undefined;
  if (now) {
    // A broken rule put right by hand since is no more; nothing tells that of a wire without a place.
    const left = new Set(validateFlow(now).findings.map((f) => f.message));
    broken = broken.filter((b) => merged.merge.unplaced.includes(b) || left.has(b));
  }
  const missing = missingChanges(w.state, current);
  return {
    ...about,
    ...(missing.length ? { missing } : {}),
    conflicts: merged.merge.conflicts.map((c) => {
      // The driver left git's "ours" in the file: chosen by itself only where that is one's own.
      const chosen = choices[c.id] ?? (mine === 'ours' ? 'ours' : undefined);
      return { ...c, ...(chosen ? { chosen } : {}) };
    }),
    broken,
  };
}

/** Why the flow as it is cannot be taken as merged yet, if so. */
export function notReady(w: WaitingMerge, view: MergeView, text: string): string | undefined {
  const { state } = w;
  // Still with the value the merge put there. One written by hand is an answer.
  const open = view.conflicts.filter(
    ({ id, chosen }) =>
      !chosen &&
      otherSides({ ...state, choices: { ...state.choices, [id]: 'theirs' } }, text).some(
        (c) => c.id === id,
      ),
  );
  const first = view.mine ?? 'ours';
  const pick = `${sideName(view, first)} or ${sideName(view, first === 'ours' ? 'theirs' : 'ours')}`;
  if (open.length)
    return `nothing is chosen yet for ${open.map((c) => c.label).join(', ')}. Choose ${pick}, then Finish merge`;
  const turned = new Set(otherSides(state, text).map((c) => c.id));
  const other = view.conflicts.filter((c) => c.chosen && turned.has(c.id));
  return other.length
    ? `the flow does not have the side you chose for ${other.map((c) => c.label).join(', ')} (an undo, or an edit). Choose ${pick} again, then Finish merge`
    : undefined;
}

/** Comments of either side that `text`, the merge as it is finished, does not have. */
export const missingComments = (w: WaitingMerge, text: string): string[] =>
  lostComments(w.state.base, w.state.ours, w.state.theirs, text).map(lostWords);
