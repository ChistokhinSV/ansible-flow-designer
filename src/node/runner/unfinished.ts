// AFD-561: what git still waits for in a repository. A flow merged by its steps has no conflict
// marks, so `git add` would take it as settled with a value nobody chose, and the other one can be
// in a stash alone. Commands that stage, commit, push or pull ask here first.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type MergeState, readMergeState } from '../flowMerge';
import { git, PullConflict } from './projectGit';

export type Operation = 'am' | 'rebase' | 'merge' | 'cherry-pick' | 'revert';

/** What git is in the middle of, by what it keeps in its folder. */
export const operation = (gitDir: string): Operation | undefined =>
  (
    [
      ['rebase-apply/applying', 'am'],
      ['rebase-merge', 'rebase'],
      ['rebase-apply', 'rebase'],
      ['MERGE_HEAD', 'merge'],
      ['CHERRY_PICK_HEAD', 'cherry-pick'],
      ['REVERT_HEAD', 'revert'],
    ] as const
  ).find(([at]) => existsSync(join(gitDir, at)))?.[1];

/** The files with a conflict git still waits for, from the top of the repository. */
export const unmerged = async (folder: string): Promise<string[]> =>
  (await git(folder, ['diff', '--name-only', '--diff-filter=U', '-z'])).split('\0').filter(Boolean);

type Run = (args: string[]) => Promise<string>;

/** The stash entry `file` comes from in a conflict: git keeps it, and names it nowhere. */
export async function stashOf(
  run: Run,
  file: string,
): Promise<{ name: string; commit: string; says: string } | undefined> {
  const blob = await run(['rev-parse', '-q', '--verify', `:3:${file}`]);
  const all = blob && (await run(['stash', 'list', '--format=%H %gs']));
  for (const [i, line] of (all ? all.split('\n') : []).slice(0, 20).entries()) {
    const commit = line.split(' ')[0] as string;
    if ((await run(['rev-parse', '-q', '--verify', `${commit}:${file}`])) === blob)
      return { name: `stash@{${i}}`, commit, says: line.slice(commit.length + 1) };
  }
  return undefined;
}

/**
 * Whether git still has the file as unmerged between the two versions of `state`. What waits is
 * written by the driver, and nothing tells it of `git merge --abort`, or of a merge made with
 * `git add`; a later merge can be of other versions, made as text. Left there: git has the file
 * unmerged only when it is done with all of them, so "no" can be too early.
 */
export async function stillWaits(root: string, file: string, state: MergeState): Promise<boolean> {
  const text = (stage: 2 | 3) =>
    git(root, ['cat-file', 'blob', `:${stage}:${file}`], undefined, 15_000).catch(() => undefined);
  const plain = (t: string) => t.replace(/\r\n/g, '\n').trim();
  const [ours, theirs] = await Promise.all([text(2), text(3)]);
  if (ours === undefined && theirs === undefined) return false;
  return (
    (ours === undefined || plain(ours) === plain(state.ours)) &&
    (theirs === undefined || plain(theirs) === plain(state.theirs))
  );
}

const some = (files: string[]) =>
  `${files.slice(0, 4).join(', ')}${files.length > 4 ? ` and ${files.length - 4} more` : ''}`;

/**
 * Throws while git waits for a person in the repository of `folder`: a flow with a choice to make,
 * a file with conflict marks, one side that removed the file, or an operation that is not finished
 * (`conflictsOnly`: that alone does not count). A text file without marks was settled by hand.
 */
export async function needFinished(folder: string, conflictsOnly = false): Promise<void> {
  const [root = '', gitDir = ''] = (
    await git(folder, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])
  ).split(/\r?\n/);
  const op = operation(gitDir);
  const flows: string[] = [];
  const texts: string[] = [];
  const run: Run = (args) => git(root, args).catch(() => '');
  for (const file of await unmerged(root)) {
    const state = readMergeState(gitDir, file);
    if (state && (await stillWaits(root, file, state))) flows.push(file);
    else {
      let text = '\0';
      try {
        text = readFileSync(join(root, file), 'utf8');
      } catch {
        // Removed on one side: which one is right is for the person to say.
      }
      const sides = await run(['ls-files', '-u', '--', file]);
      if (/^<{7} |\0/m.test(text) || !(/ 2\t/.test(sides) && / 3\t/.test(sides))) texts.push(file);
    }
  }
  const open = [...flows, ...texts];
  if (!open.length && (conflictsOnly || !op || op === 'revert')) return;
  const said: string[] = [];
  if (flows.length)
    said.push(
      `${some(flows)}: both sides changed the same place and nobody has chosen yet. Open the flow, choose in its Merge note, then Finish merge`,
    );
  if (texts.length)
    said.push(
      `Conflicts are not resolved in ${some(texts)}: resolve them in Source Control first and stage the file`,
    );
  if (!op) {
    const stash = await stashOf(run, open[0] as string);
    if (stash)
      said.push(
        `Until then your own changes are only in ${stash.name} ("${stash.says}"): do not drop it`,
      );
  } else {
    said.push(
      `git is in the middle of a ${op === 'am' ? 'git am' : op}. ${op === 'merge' ? 'Commit in Source Control finishes it' : `git ${op} --continue in a terminal goes on with it`}, git ${op} --abort goes back to before it`,
    );
  }
  throw new PullConflict(`${said.join('. ')}.`);
}
