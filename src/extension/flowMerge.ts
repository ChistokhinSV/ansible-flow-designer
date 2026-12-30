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
import { stillWaits } from '../node/runner/unfinished';

export async function git(cwd: string, args: string[]): Promise<string> {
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
  if (state && !(await stillWaits(root, file, state))) return undefined;
  return state ? { root, gitDir: absGitDir, file, state } : undefined;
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
