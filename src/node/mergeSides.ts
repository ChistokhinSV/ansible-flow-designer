// AFD-561: whose the two sides of a waiting merge are. Git's "ours" is what it merges into: in a
// rebase, and when changes come back from a stash, that is the other person's work and "theirs" is
// one's own. So the commits that changed the file on each side are asked for their authors. "Mine"
// is said only where one side is this person's alone and the other has nothing of theirs; else
// both sides go by their commit, author and subject.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MergeSide } from '../core/flow/merge';
import type { MergeView } from '../core/protocol';
import { type Operation, operation, stashOf } from './runner/unfinished';

/** Git in the repository's root; throws when git fails. */
export type RunGit = (args: string[]) => Promise<string>;

export interface Sides extends Required<Pick<MergeView, 'names'>> {
  mine?: MergeSide;
  /** What is left to do in git once every file is settled. */
  next: string;
  /** Git said where the other version comes from. */
  known: boolean;
}

type Name = Sides['names']['ours'];

export async function mergeSides(git: RunGit, gitDir: string, file: string): Promise<Sides> {
  const run: RunGit = (args) => git(args).catch(() => '');
  const oid = (rev: string) => run(['rev-parse', '-q', '--verify', rev]);
  const kept = (name: string) => {
    try {
      return readFileSync(join(gitDir, name), 'utf8').trim();
    } catch {
      return '';
    }
  };
  const named = async (commit: string): Promise<Name> => {
    const [id = '', who = '', ...what] = (
      await run(['log', '-1', '--format=%h%n%an%n%s', commit, '--'])
    ).split('\n');
    return { id: id || 'HEAD', says: id ? `${who}: ${what.join(' ')}` : 'the version here' };
  };
  const authors = async (...range: string[]) =>
    (await run(['log', '--format=%ae', ...range, '--', file])).split('\n').filter(Boolean);
  const last = (...range: string[]) => run(['log', '-1', '--format=%H', ...range, '--', file]);

  const op = operation(gitDir);
  const [base, blob] = [await oid(`:1:${file}`), await oid(`:3:${file}`)];
  // A name git left from before, or an operation somebody stashed in the middle of, is no answer:
  // the commit has to hold the other version. (Under another name too, where the file was renamed.)
  const holds = async (commit: string) =>
    !!commit &&
    ((await oid(`${commit}:${file}`)) === blob ||
      (await run(['ls-tree', '-r', commit])).includes(blob));
  const find = async (): Promise<[Operation | 'stash', string] | undefined> => {
    if (!blob) return undefined;
    for (const [ref, from] of [
      ['MERGE_HEAD', 'merge'],
      ['REBASE_HEAD', 'rebase'],
      ['CHERRY_PICK_HEAD', 'cherry-pick'],
      ['REVERT_HEAD', 'revert'],
    ] as const) {
      const commit = await oid(ref);
      if (commit && (await holds(from === 'revert' ? await oid(`${commit}^`) : commit)))
        return [from, commit];
    }
    if (op === 'am') return ['am', ''];
    const stash = await stashOf(run, file);
    return stash ? ['stash', stash.commit] : undefined;
  };
  const [from, commit] = (await find()) ?? [undefined, ''];

  /** Who changed the file here since the common version; nobody where git cannot say. */
  const sinceBase = async () => {
    const out: string[] = [];
    const log = await run(['log', '--format=%x01%ae', '--raw', '--no-abbrev', 'HEAD', '--', file]);
    for (const entry of base ? log.split('\x01').slice(1) : []) {
      const [who = '', ...raw] = entry.split('\n');
      if (raw.some((l) => l.startsWith(':') && l.split(' ')[3] === base)) return out;
      out.push(who);
    }
    return [];
  };

  let here: string[] = [];
  let there: string[] = [];
  let theirs: Name = { id: 'incoming', says: 'the version coming in' };
  let tip = await last('HEAD');
  if (from === 'merge') {
    here = await authors('HEAD', '--not', commit);
    there = await authors(commit, '--not', 'HEAD');
    theirs = await named((await last(commit, '--not', 'HEAD')) || commit);
    tip = (await last('HEAD', '--not', commit)) || tip;
  } else if (from === 'rebase') {
    const dir = kept('rebase-merge/onto') ? 'rebase-merge' : 'rebase-apply';
    // Not the commits already put on top: a place they settled is no conflict with a later one.
    const range = [kept(`${dir}/onto`), '--not', kept(`${dir}/orig-head`)];
    if (range[0] && range[2]) {
      here = await authors(...range);
      tip = (await last(...range)) || tip;
    }
    there = (await run(['log', '-1', '--format=%ae', commit])).split('\n');
    theirs = await named(commit);
  } else if (from === 'cherry-pick') {
    here = await sinceBase();
    there = (await run(['log', '-1', '--format=%ae', commit])).split('\n');
    theirs = await named(commit);
  } else if (from === 'revert') {
    const undone = await named(commit);
    theirs = { id: `before ${undone.id}`, says: `the flow before ${undone.says}` };
  } else if (from === 'am') {
    here = await sinceBase();
    const [, who = '', mail = ''] =
      /^GIT_AUTHOR_NAME='(.*)'\nGIT_AUTHOR_EMAIL='(.*)'$/m.exec(
        kept('rebase-apply/author-script'),
      ) ?? [];
    there = mail ? [mail] : [];
    const subject = kept('rebase-apply/final-commit').split('\n')[0];
    theirs = { id: 'the patch', says: `${who.replaceAll("'\\''", "'")}: ${subject}` };
  }
  const me = /<([^<>]*)>/.exec(await run(['var', 'GIT_AUTHOR_IDENT']))?.[1] ?? '';
  if (from === 'stash') {
    here = await sinceBase();
    there = [me];
    const stash = await stashOf(run, file);
    theirs = { id: stash?.name ?? 'stash', says: `changes not committed (${stash?.says})` };
  } else if (!from && blob) {
    // Nothing kept by git: a merge --squash, a cherry-pick -n. Who wrote that version first?
    const all = await run(['log', '--all', '--format=%H', `--find-object=${blob}`]);
    const first = all.split('\n').at(-1);
    if (first) theirs = await named(first);
  }

  const isMe = (mail: string) => !!me && mail.toLowerCase() === me.toLowerCase();
  const only = (who: string[]) => who.length > 0 && who.every(isMe);
  const none = (who: string[]) => !!me && who.length > 0 && !who.some(isMe);
  const mine: MergeSide | undefined =
    only(here) && none(there) ? 'ours' : only(there) && none(here) ? 'theirs' : undefined;
  const ours = await named(tip || 'HEAD');
  if (ours.id === theirs.id) theirs = { ...theirs, id: 'incoming' };
  return {
    ...(mine ? { mine } : {}),
    names: { ours, theirs },
    known: !!from,
    next:
      from === 'stash'
        ? `commit it when you are ready. ${theirs.id} still has your changes as they were`
        : op && op !== 'merge'
          ? `git ${op} --continue goes on`
          : 'commit to finish the merge',
  };
}
