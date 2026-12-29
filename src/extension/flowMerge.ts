// AFD-283: the merge git left for an open flow. The merge driver (dist/afd-merge.js) keeps the
// three versions in the repository's git folder; here they are found for a file, a choice is
// applied to the file, and Finish takes it as merged (git add).
import { execFile } from 'node:child_process';
import { dirname, relative, resolve } from 'node:path';
import type { MergeSide } from '../core/flow/merge';
import {
  type MergeState,
  readMergeState,
  removeMergeState,
  writeMergeState,
} from '../node/flowMerge';
import { needGitTrust } from '../node/gitTrusted';

async function git(cwd: string, args: string[]): Promise<string> {
  needGitTrust();
  return new Promise((done, fail) =>
    execFile(
      'git',
      args,
      { cwd, timeout: 15_000, windowsHide: true, maxBuffer: 64 << 20 },
      (error, stdout) => (error ? fail(error) : done(stdout.trim())),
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
  if (state && !(await isUnmerged(root, file, state))) return undefined;
  return state ? { root, gitDir: absGitDir, file, state } : undefined;
}

/**
 * Whether git still has the file as unmerged between the two versions of `state`. What waits is
 * written by the driver, and nothing tells it of `git merge --abort`, or of a merge made with
 * `git add`; a later merge can be of other versions, made as text. Left there: git has the file
 * unmerged only when it is done with all of them, so "no" can be too early.
 */
async function isUnmerged(root: string, file: string, state: MergeState): Promise<boolean> {
  const text = (stage: 2 | 3) =>
    git(root, ['cat-file', 'blob', `:${stage}:${file}`]).catch(() => undefined);
  const plain = (t: string) => t.replace(/\r\n/g, '\n').trim();
  const [ours, theirs] = await Promise.all([text(2), text(3)]);
  if (ours === undefined && theirs === undefined) return false;
  return (
    (ours === undefined || plain(ours) === plain(state.ours)) &&
    (theirs === undefined || plain(theirs) === plain(state.theirs))
  );
}

/** Keeps a choice the flow now has. */
export function keepChoice(w: WaitingMerge, id: string, side: MergeSide): void {
  w.state = { ...w.state, choices: { ...w.state.choices, [id]: side } };
  writeMergeState(w.gitDir, w.state);
}

/** The merge is done: its state goes, and git takes the file as merged. */
export async function finish(w: WaitingMerge): Promise<void> {
  // The choices stay until git has the file: a failed `git add` can be tried again.
  await git(w.root, ['add', '--', w.file]);
  removeMergeState(w.gitDir, w.file);
}
