// AFD-283: the merge git left for an open flow. The merge driver (dist/afd-merge.js) keeps the
// three versions in the repository's git folder; here they are found for a file, a choice is
// applied to the file, and Finish takes it as merged (git add).
import { execFile } from 'node:child_process';
import { dirname, relative, resolve } from 'node:path';
import { parseFlow } from '../core/flow/document';
import type { MergeSide } from '../core/flow/merge';
import { lostComments, lostWords } from '../core/flow/mergeComments';
import { validateFlow } from '../core/flow/validate';
import type { MergeView } from '../core/protocol';
import {
  type MergeState,
  mergeFlowTexts,
  readMergeState,
  removeMergeState,
  writeMergeState,
} from '../node/flowMerge';

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((done, fail) =>
    execFile('git', args, { cwd, timeout: 15_000, windowsHide: true }, (error, stdout) =>
      error ? fail(error) : done(stdout.trim()),
    ),
  );
}

export interface WaitingMerge {
  root: string;
  gitDir: string;
  file: string;
  state: MergeState;
}

/** The merge waiting for the flow at `fsPath`, if git left one. */
export async function waitingMerge(fsPath: string): Promise<WaitingMerge | undefined> {
  const cwd = dirname(fsPath);
  let lines: string[];
  try {
    lines = (await git(cwd, ['rev-parse', '--show-toplevel', '--git-dir'])).split(/\r?\n/);
  } catch {
    return undefined;
  }
  const [root, gitDir] = lines;
  if (!root || !gitDir) return undefined;
  const file = relative(root, fsPath).replaceAll('\\', '/');
  const absGitDir = resolve(cwd, gitDir);
  const state = readMergeState(absGitDir, file);
  return state ? { root, gitDir: absGitDir, file, state } : undefined;
}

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

/** Keeps a choice the flow now has. */
export function keepChoice(w: WaitingMerge, id: string, side: MergeSide): void {
  w.state = { ...w.state, choices: { ...w.state.choices, [id]: side } };
  writeMergeState(w.gitDir, w.state);
}

/** Comments of either side that `text`, the merge as it is finished, does not have. */
export const missingComments = (w: WaitingMerge, text: string): string[] =>
  lostComments(w.state.base, w.state.ours, w.state.theirs, text).map(lostWords);

/** The merge is done: its state goes, and git takes the file as merged. */
export async function finish(w: WaitingMerge): Promise<void> {
  // The choices stay until git has the file: a failed `git add` can be tried again.
  await git(w.root, ['add', '--', w.file]);
  removeMergeState(w.gitDir, w.file);
}
