// What the two sides of a merge are called. Git's "ours" is the side merged into, which in a rebase
// and for changes put back from a stash is the other person's: only a host that asked git knows
// whose is whose (node/mergeSides.ts).
import type { MergeView } from '../protocol';
import type { MergeSide } from './merge';

/** How a merge's labels name a side ("removed here, changed in theirs"). */
export const sideWords: Record<MergeSide, string> = { ours: 'here', theirs: 'in theirs' };

/** `work` (a merge, not a promise of one) with other words for the sides. */
export function withSideWords<T>(words: Record<MergeSide, string>, work: () => T): T {
  const was = { ...sideWords };
  Object.assign(sideWords, words);
  try {
    return work();
  } finally {
    Object.assign(sideWords, was);
  }
}

/** What a side is called where one is picked: Mine and Theirs only where that is known. */
export function sideName(merge: Pick<MergeView, 'mine' | 'names'>, side: MergeSide): string {
  const { mine = merge.names ? undefined : 'ours', names } = merge;
  return mine ? (side === mine ? 'Mine' : 'Theirs') : (names?.[side].id ?? side);
}
