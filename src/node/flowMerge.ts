// AFD-283: merging a flow file the way git asks a merge driver to, and the merge left for a person
// to finish. The driver writes the merged flow over "ours"; when the two sides changed the same
// place, it writes the flow with "ours" for each such place, keeps the three versions beside the
// repository's git folder (never in the work tree), and tells git the file is not merged. The
// designer reads that state, lets the person choose, and writes the file again.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseFlow } from '../core/flow/document';
import { type FlowMerge, type MergeSide, mergeFlows } from '../core/flow/merge';
import { type LostComment, lostComments, writeMerge } from '../core/flow/mergeComments';
import type { FlowDocument } from '../core/flow/types';
import { validateFlow } from '../core/flow/validate';

/** A merge waiting for choices: the three versions, the file, and what was chosen so far. */
export interface MergeState {
  /** The file's path in the repository, as git names it. */
  file: string;
  base: string;
  ours: string;
  theirs: string;
  choices: Record<string, MergeSide>;
  at: string;
}

export const MERGE_FOLDER = 'afd-merge';

/** Where the merge of `file` waits, in the repository's git folder. */
export function mergeStatePath(gitDir: string, file: string): string {
  return join(gitDir, MERGE_FOLDER, `${encodeURIComponent(file.replaceAll('\\', '/'))}.json`);
}

export function readMergeState(gitDir: string, file: string): MergeState | undefined {
  const path = mergeStatePath(gitDir, file);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as MergeState;
  } catch {
    return undefined;
  }
}

export function writeMergeState(gitDir: string, state: MergeState): void {
  const path = mergeStatePath(gitDir, state.file);
  mkdirSync(join(gitDir, MERGE_FOLDER), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 1)}\n`);
}

export function removeMergeState(gitDir: string, file: string): void {
  rmSync(mergeStatePath(gitDir, file), { force: true });
}

export type Merged =
  /** Not three flows this can read: the caller merges the text instead. */
  | { kind: 'not-flows'; why: string }
  | {
      kind: 'merged';
      text: string;
      merge: FlowMerge;
      /**
       * Errors in the merged flow that neither side had, and wires of a side that found no place in
       * it: a person looks before it is taken.
       */
      broken: string[];
      /** Comments of either side that found no place in it (what they stood at is gone). */
      lost: LostComment[];
    };

const errorsOf = (doc: FlowDocument) =>
  validateFlow(doc).findings.filter((f) => f.severity === 'error');

/**
 * Merges three versions of a flow file's text, with `choices` made so far. Comments and formatting
 * of both sides stay. A text only one side touched is taken as it is, byte for byte.
 */
export function mergeFlowTexts(
  base: string,
  ours: string,
  theirs: string,
  choices: Record<string, MergeSide> = {},
): Merged {
  const docs = [base, ours, theirs].map((t) => parseFlow(t));
  const names = ['the common version', 'ours', 'theirs'];
  for (const [i, d] of docs.entries())
    if (!d.doc) return { kind: 'not-flows', why: `${names[i]} is not a flow this can read` };
  const [b, o, t] = docs.map((d) => d.doc as FlowDocument) as [
    FlowDocument,
    FlowDocument,
    FlowDocument,
  ];
  if (ours === theirs || theirs === base || ours === base) {
    const [text, doc] = theirs === base ? [ours, o] : [theirs, t];
    return {
      kind: 'merged',
      text,
      merge: { doc, conflicts: [], unplaced: [] },
      broken: [],
      lost: [],
    };
  }
  const merge = mergeFlows(b, o, t, choices);
  let text: string;
  try {
    text = writeMerge(base, ours, theirs, merge.doc);
  } catch (e) {
    return {
      kind: 'not-flows',
      why: `the merged flow could not be written: ${(e as Error).message}`,
    };
  }
  // An error is the same one when a title in its words was changed by the other side.
  const had = [...errorsOf(o), ...errorsOf(t)];
  const known = new Set(had.map((f) => f.message));
  const places = new Set(had.flatMap((f) => (f.node ? [`${f.code}|${f.node}`] : [])));
  const broken = errorsOf(merge.doc)
    .filter((f) => !known.has(f.message) && !places.has(`${f.code}|${f.node}`))
    .map((f) => f.message);
  return {
    kind: 'merged',
    text,
    merge,
    broken: [...new Set([...merge.unplaced, ...broken])],
    lost: lostComments(base, ours, theirs, text),
  };
}

/** A flow as its values by place, steps and wires by their IDs. */
function places(v: unknown, at = '', out = new Map<string, string>()): Map<string, string> {
  if (v === undefined) return out;
  const entries: [string, unknown][] | undefined = Array.isArray(v)
    ? v.length > 0 && v.every((x) => typeof (x as { id?: unknown } | null)?.id === 'string')
      ? v.map((x) => [(x as { id: string }).id, x])
      : undefined
    : v && typeof v === 'object'
      ? Object.entries(v)
      : undefined;
  if (!entries?.length) return out.set(at, JSON.stringify(v));
  for (const [k, x] of entries) places(x, `${at}/${k}`, out);
  return out;
}

/**
 * The conflicts whose place in `text` holds the side that was not chosen (`side`: the one it has):
 * an undone choice, or one that never reached the file. A place written by hand since is the
 * person's, and is none of them.
 */
export function otherSides(
  state: MergeState,
  text: string,
): { id: string; label: string; side: MergeSide }[] {
  const now = parseFlow(text).doc;
  const [b, o, t] = [state.base, state.ours, state.theirs].map((x) => parseFlow(x).doc);
  if (!now || !b || !o || !t) return [];
  const here = places(now);
  const merge = (choices: MergeState['choices']) => mergeFlows(b, o, t, choices);
  const wanted = merge(state.choices);
  const chosen = places(wanted.doc);
  return wanted.conflicts.flatMap((c) => {
    const side = state.choices[c.id] === 'theirs' ? 'ours' : 'theirs';
    const other = places(merge({ ...state.choices, [c.id]: side }).doc);
    const apart = [...new Set([...chosen.keys(), ...other.keys()])].filter(
      (k) => chosen.get(k) !== other.get(k),
    );
    return apart.length > 0 && apart.every((k) => here.get(k) === other.get(k))
      ? [{ id: c.id, label: c.label, side }]
      : [];
  });
}

/** R2T7-5: the same, by their names: Finish merge does not take such a flow. */
export const notAsChosen = (state: MergeState, text: string): string[] =>
  otherSides(state, text).map((c) => c.label);

// --- setting a repository up (Set Up Flow Merging in Repository)

export const MERGE_ATTRIBUTES = ['*.flow.yaml merge=ansible-flow', '*.flow.yml merge=ansible-flow'];
/** The driver line up to 2.0.0-rc.10; clones that have it get MERGE_DRIVER (renewMergeDriver). */
export const OLD_MERGE_DRIVER = 'node .afd/afd-merge.js %O %A %B %P';
/**
 * R2T7-4: git takes any failure of a driver as "not merged" and keeps our file, without the other
 * side's changes and without markers. So the line itself (sh, on Windows too) merges the text as
 * git would where Node.js cannot run the script. Without arguments the script only says how to call
 * it and exits with 2: nothing else does (no Node.js, no script in this branch, too old a Node.js).
 */
export const MERGE_DRIVER = [
  'node .afd/afd-merge.js 2>/dev/null;',
  `if test $? = 2; then ${OLD_MERGE_DRIVER};`,
  'else echo Ansible Flow: merging %P as text, node or .afd/afd-merge.js does not run here >&2;',
  'git merge-file -L ours -L base -L theirs %A %O %B; fi',
].join(' ');
export const MERGE_NODE = 22;

const execute = (file: string, args: string[], cwd?: string) =>
  new Promise<{ code: number | string; out: string }>((done) =>
    execFile(file, args, { cwd, timeout: 15_000, windowsHide: true }, (e, stdout) =>
      done({ code: e ? (e.code ?? 'killed') : 0, out: stdout.trim() }),
    ),
  );

/** Why git could not run the merge driver on this machine, or undefined when it can. */
export async function mergeDriverProblem(script: string): Promise<string | undefined> {
  const { code } = await execute('node', [script]);
  if (code === 2) return undefined;
  if (code === 'ENOENT') return 'Node.js is not on the path';
  const { out } = await execute('node', ['--version']);
  return `Node.js ${out ? `${out} ` : ''}on the path cannot run it`;
}

/** A clone set up before R2T7-4 gets the line that falls back to a text merge. */
export async function renewMergeDriver(cwd: string): Promise<boolean> {
  const key = 'merge.ansible-flow.driver';
  const { out } = await execute('git', ['config', '--local', '--get', key], cwd);
  if (out !== OLD_MERGE_DRIVER) return false;
  return (await execute('git', ['config', '--local', key, MERGE_DRIVER], cwd)).code === 0;
}

/** Where the driver is, from the top of the repository: git starts it there. */
export const DRIVER_FILE = '.afd/afd-merge.js';
/**
 * R4T7-3: which driver a file is, printed by it and read from its text. Raise the number when the
 * same three versions of a flow can merge otherwise than before: repositories with an earlier
 * driver are then told. One literal, so that it is in the built file as it stands here.
 */
export const MERGE_DRIVER_MARK = 'ansible-flow merge driver r2';

/** The number of the driver that `text` is; 1: before they had one; undefined: another script. */
export function driverRevision(text: string): number | undefined {
  const mark = /ansible-flow merge driver r(\d+)/.exec(text);
  if (mark) return Number(mark[1]);
  return text.includes('afd-merge.js <base> <ours> <theirs>') ? 1 : undefined;
}
export const OWN_REVISION = driverRevision(MERGE_DRIVER_MARK) as number;

export type DriverRenewal =
  /** Nothing to do: no driver there, this one or a later one, or a script of somebody else's. */
  | 'current'
  /** `ask` said no. */
  | 'left'
  | { renewed: string }
  /** It stays the earlier one. */
  | { failed: string; why: string };

/**
 * The driver file of the repository around `cwd`, brought to `script` if it is an earlier one. A
 * file git tracks is somebody's to commit, so `ask` is asked first; one git does not track is
 * written over.
 */
export async function renewDriverFile(
  cwd: string,
  script: string,
  ask: (root: string) => Promise<boolean>,
): Promise<DriverRenewal> {
  const top = await execute('git', ['rev-parse', '--show-toplevel'], cwd);
  if (top.code !== 0 || !top.out) return 'current';
  const path = join(top.out, DRIVER_FILE);
  const revision = async () =>
    driverRevision(await readFile(path, 'utf8').catch(() => '')) ?? OWN_REVISION;
  if ((await revision()) >= OWN_REVISION) return 'current';
  const listed = await execute('git', ['ls-files', '--error-unmatch', '--', DRIVER_FILE], top.out);
  // 1: not tracked. Any other failure tells nothing, so it is asked about too.
  if (listed.code !== 1) {
    if (!(await ask(top.out))) return 'left';
    // A pull or another branch can have brought a later one while the question stood.
    if ((await revision()) >= OWN_REVISION) return 'current';
  }
  const problem = await mergeDriverProblem(script);
  if (problem)
    return { failed: path, why: `${problem}. The new one needs Node.js ${MERGE_NODE} or later` };
  try {
    await writeFile(path, await readFile(script));
  } catch (e) {
    return { failed: path, why: `it cannot be written (${(e as Error).message})` };
  }
  return { renewed: path };
}

/** `.gitattributes` with the flow lines it lacks, or undefined when it has them all. */
export function withMergeAttributes(text: string): string | undefined {
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, ' ')));
  const missing = MERGE_ATTRIBUTES.filter((l) => !have.has(l));
  if (!missing.length) return undefined;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const head = text === '' || text.endsWith('\n') ? text : `${text}${eol}`;
  return `${head}# Flows merge by their steps, not their lines (Ansible Flow Designer)${eol}${missing.join(eol)}${eol}`;
}
