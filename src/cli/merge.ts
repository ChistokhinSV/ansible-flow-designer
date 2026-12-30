// The git merge driver for flow files (AFD-283), shipped as dist/afd-merge.js. Ansible Flow: Set
// Up Flow Merging puts it into the repository (.afd/afd-merge.js) with, in .gitattributes,
//   *.flow.yaml merge=ansible-flow
// and in the clone's git settings
//   git config merge.ansible-flow.name "Ansible Flow Designer flow merge"
//   git config merge.ansible-flow.driver '...node .afd/afd-merge.js %O %A %B %P...'
// (MERGE_DRIVER: it merges as text where this script cannot run, and calls it without arguments to
// know: exit 2, so keep that code for this alone).
// git calls it with the common version, ours (where the result goes), theirs and the file's path.
// Exit 0: merged. Exit 1: the file is left for a person, with no text markers: a flow the
// designer opens, saying what to choose. A file that is not a flow is merged as text by git.
// `--ancestor` before them: git merges two common versions with each other (mergeBases.ts). Exit 0:
// the result is there. Anything else: it is not, and the line merges the text.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { lostWords } from '../core/flow/mergeComments';
import { withSideWords } from '../core/flow/mergeWords';
import {
  MERGE_DRIVER_MARK,
  MERGE_RECURSIVE_KEY,
  removeMergeState,
  writeMergeState,
} from '../node/flowMerge';
import { ancestorOf, type DriverMerge, mergeForGit, readAncestors } from '../node/mergeBases';

const args = process.argv.slice(2);
const ancestor = args[0] === '--ancestor';
if (ancestor) args.shift();
const [basePath, oursPath, theirsPath, named] = args;
if (!basePath || !oursPath || !theirsPath) {
  console.error('Usage: afd-merge.js <base> <ours> <theirs> [<path in the repository>]');
  console.error(
    'A git merge driver: set it up with Ansible Flow: Set Up Flow Merging in Repository',
  );
  console.error(MERGE_DRIVER_MARK);
  process.exit(2);
}

const file = named ?? oursPath;
const read = (p: string) => readFileSync(p, 'utf8');
const [base, ours, theirs] = [read(basePath), read(oursPath), read(theirsPath)];
if (ancestor) {
  const text = ancestorOf(base, ours, theirs);
  if (text !== undefined) writeFileSync(oursPath, text);
  process.exit(text === undefined ? 1 : 0);
}

/**
 * Whether git can be merging two common versions here without saying so: a clone set up before
 * AFD-561, in a merge of branches with more than one. What is written then is no flow.
 */
const canBeAncestor = (): boolean => {
  const git = (...a: string[]) => {
    const { status, stdout } = spawnSync('git', a, { encoding: 'utf8' });
    return status === 0 ? stdout.trim() : '';
  };
  if (readAncestors(base) || git('config', '--get', MERGE_RECURSIVE_KEY)) return false;
  // `git merge` names what it merges in the environment.
  return Object.keys(process.env).some((name) => {
    const head = /^GITHEAD_([0-9a-f]{40,})$/i.exec(name)?.[1]?.toLowerCase();
    return !!head && git('merge-base', '--all', 'HEAD', head).includes('\n');
  });
};

const merged = ((): DriverMerge => {
  try {
    // Whose the sides are git does not say yet: the same words fit a merge, a rebase and a stash.
    const out = withSideWords({ ours: 'in HEAD', theirs: 'in the incoming version' }, () =>
      mergeForGit(base, ours, theirs),
    );
    if (
      out.kind === 'merged' &&
      (out.merge.conflicts.length || out.merge.unplaced.length) &&
      canBeAncestor()
    )
      return {
        kind: 'not-flows',
        why: 'the branches were merged both ways before, and this clone is set up for an earlier version (run Ansible Flow: Set Up Flow Merging in Repository again)',
        doubt: true,
      };
    return out;
  } catch (e) {
    // AFD-561: a fault here must not leave our version alone, as if there were nothing to merge.
    return { kind: 'not-flows', why: (e as Error).message };
  }
})();

if (merged.kind === 'not-flows') {
  // What git would have done: the text, with markers where both sides changed a line.
  console.error(`${file}: ${merged.why}; merged as text`);
  const text = spawnSync(
    'git',
    ['merge-file', '-L', 'HEAD', '-L', 'base', '-L', 'incoming', oursPath, basePath, theirsPath],
    { stdio: 'inherit' },
  );
  if (text.status === 0 && merged.doubt) {
    // Its lines fit together, its steps do not: a person looks at both.
    const whole = (t: string) => (t.endsWith('\n') ? t : `${t}\n`);
    writeFileSync(
      oursPath,
      `<<<<<<< HEAD\n${whole(ours)}=======\n${whole(theirs)}>>>>>>> incoming\n`,
    );
  } else if (text.status === 0) process.exit(0);
  process.exit(1);
}

writeFileSync(oursPath, merged.text);
const gitDir = (() => {
  try {
    return resolve(execFileSync('git', ['rev-parse', '--git-dir'], { encoding: 'utf8' }).trim());
  } catch {
    return undefined;
  }
})();
const { conflicts } = merged.merge;
for (const l of merged.lost)
  console.error(
    `${file}: a comment is not in the merged flow, what it stood at is gone or was replaced: ${lostWords(l)}`,
  );
for (const title of merged.merge.retest ?? [])
  console.error(
    `${file}: "${title}" was tested on one side and changed on the other: implemented again`,
  );
if (!conflicts.length && !merged.broken.length) {
  if (gitDir) removeMergeState(gitDir, file);
  process.exit(0);
}
if (gitDir)
  writeMergeState(gitDir, {
    file,
    base: merged.base,
    ours,
    theirs,
    choices: {},
    at: new Date().toISOString(),
  });
for (const c of conflicts) console.error(`${file}: ${c.label}`);
for (const b of merged.broken) console.error(`${file}: the merged flow breaks a rule: ${b}`);
console.error(
  `${file}: ${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'}; open it in the designer to choose, then Finish merge (the file has the version of HEAD there for now: in a rebase, or for changes put back from a stash, that is not yours)`,
);
process.exit(1);
