// AFD-283: merging a flow file the way git asks a merge driver to, and the merge left for a person
// to finish. The driver writes the merged flow over "ours"; when the two sides changed the same
// place, it writes the flow with "ours" for each such place, keeps the three versions beside the
// repository's git folder (never in the work tree), and tells git the file is not merged. The
// designer reads that state, lets the person choose, and writes the file again.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseFlow } from '../core/flow/document';
import { type FlowMerge, type MergeSide, mergeFlows } from '../core/flow/merge';
import { type LostComment, lostComments, writeMerge } from '../core/flow/mergeComments';
import { inOneFormat, mergeFormatOf, type Three } from '../core/flow/mergeFormat';
import type { FlowDocument } from '../core/flow/types';
import { type Finding, validateFlow } from '../core/flow/validate';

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

/**
 * AFD-561: a name read that is gone is a warning while a flow is drawn. New in a merge, it is a
 * rename on one side and a reader on the other: hosts would fail there.
 */
const LOST_NAMES = new Set(['from-unresolved', 'binding-unknown-var']);
const errorsOf = (doc: FlowDocument) =>
  validateFlow(doc).findings.filter(
    (f) => f.severity === 'error' || (f.severity === 'warning' && LOST_NAMES.has(f.code)),
  );
const placeOf = (f: Finding) =>
  `${f.code}|${f.node}${LOST_NAMES.has(f.code) ? `|${f.subject}` : ''}`;

/**
 * Merges three versions of a flow file's text, with `choices` made so far. Comments and formatting
 * of both sides stay. A text only one side touched is taken as it is, byte for byte.
 */
export function mergeFlowTexts(
  base: string,
  ours: string,
  theirs: string,
  choices: Record<string, MergeSide> = {},
  /** The common version whose comments and lines count, where it is not `base` (mergeBases.ts). */
  written = base,
): Merged {
  const docs = [base, ours, theirs].map((t) => parseFlow(t));
  const names = ['the common version', 'the version here', 'the version coming in'];
  for (const [i, d] of docs.entries())
    if (!d.doc) return { kind: 'not-flows', why: `${names[i]} is not a flow this can read` };
  const [b, o, t] = docs.map((d) => d.doc as FlowDocument) as [
    FlowDocument,
    FlowDocument,
    FlowDocument,
  ];
  if (written === base && (ours === theirs || theirs === base || ours === base)) {
    const [text, doc] = theirs === base ? [ours, o] : [theirs, t];
    return {
      kind: 'merged',
      text,
      merge: { doc, conflicts: [], unplaced: [] },
      broken: [],
      lost: [],
    };
  }
  const { format, newer } = mergeFormatOf([b, o, t]);
  if (newer)
    return {
      kind: 'not-flows',
      why: `one side uses flow format ${format}, newer than this Ansible Flow Designer reads`,
    };
  // In one format, the texts too: the lines then differ by what people wrote, not by the upgrade.
  const one = inOneFormat([b, o, t], [base, ours, theirs]);
  const was = written === base ? b : parseFlow(written).doc;
  const merge = mergeFlows(...(one?.docs ?? [b, o, t]), choices);
  let text: string;
  try {
    text = writeMerge(
      (one && was && inOneFormat([was, o, t], [written, ours, theirs])?.texts[0]) ?? written,
      one?.texts[1] ?? ours,
      one?.texts[2] ?? theirs,
      merge.doc,
    );
  } catch (e) {
    return {
      kind: 'not-flows',
      why: `the merged flow could not be written: ${(e as Error).message}`,
    };
  }
  // An error is the same one when a title in its words was changed by the other side.
  const had = (one?.docs.slice(1) ?? [o, t]).flatMap(errorsOf);
  const known = new Set(had.map((f) => f.message));
  const places = new Set(had.flatMap((f) => (f.node ? [placeOf(f)] : [])));
  const broken = errorsOf(merge.doc)
    .filter((f) => !known.has(f.message) && !places.has(placeOf(f)))
    .map((f) => f.message);
  return {
    kind: 'merged',
    text,
    merge,
    broken: [...new Set([...merge.unplaced, ...broken])],
    lost: lostComments(written, ours, theirs, text),
  };
}

/** A flow as its values by place, steps and wires by their IDs. */
export function places(v: unknown, at = '', out = new Map<string, string>()): Map<string, string> {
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
  const docs = inOneFormat([b, o, t], [state.base, state.ours, state.theirs])?.docs ?? [b, o, t];
  const merge = (choices: MergeState['choices']) =>
    mergeFlows(...(docs as Three<FlowDocument>), choices);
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

/** AFD-561: the same, by their names: Finish merge does not take such a flow. */
export const notAsChosen = (state: MergeState, text: string): string[] =>
  otherSides(state, text).map((c) => c.label);

// --- setting a repository up (Set Up Flow Merging in Repository)

export const MERGE_ATTRIBUTES = ['*.flow.yaml merge=ansible-flow', '*.flow.yml merge=ansible-flow'];
/** The driver line up to 2.0.0-rc.10; clones that have it get MERGE_DRIVER (renewMergeDriver). */
export const OLD_MERGE_DRIVER = 'node .afd/afd-merge.js %O %A %B %P';
/**
 * AFD-561: git takes any failure of a driver as "not merged" and keeps our file, without the other
 * side's changes and without markers. So the line itself (sh, on Windows too) merges the text as
 * git would where Node.js cannot run the script. Without arguments the script only says how to call
 * it and exits with 2: nothing else does (no Node.js, no script in this branch, too old a Node.js).
 * The marks say HEAD and incoming: git's "ours" is the other person's side in a rebase (AFD-561).
 */
export const MERGE_DRIVER = [
  'node .afd/afd-merge.js 2>/dev/null;',
  `if test $? = 2; then ${OLD_MERGE_DRIVER};`,
  'else echo Ansible Flow: merging %P as text, node or .afd/afd-merge.js does not run here >&2;',
  'git merge-file -L HEAD -L base -L incoming %A %O %B; fi',
].join(' ');
/**
 * AFD-561: how git merges the common versions of two branches that were merged both ways (it calls
 * the driver named here for them). A driver file of an earlier version does not know `--ancestor`,
 * writes nothing and fails: git's text merge, whose markers make the real merge a conflict.
 */
export const MERGE_RECURSIVE_KEY = 'merge.ansible-flow.recursive';
const ANCESTOR_KEY = 'merge.ansible-flow-ancestor.driver';
export const ANCESTOR_DRIVER =
  'node .afd/afd-merge.js --ancestor %O %A %B %P 2>/dev/null || git merge-file --marker-size=%L -L HEAD -L base -L incoming %A %O %B';
/** What the setup writes into a clone's git settings. */
export const MERGE_SETTINGS: readonly (readonly [key: string, value: string])[] = [
  ['merge.ansible-flow.name', 'Ansible Flow Designer flow merge'],
  ['merge.ansible-flow.driver', MERGE_DRIVER],
  // Before the key that names it: git would merge as text with one it does not find.
  [ANCESTOR_KEY, ANCESTOR_DRIVER],
  [MERGE_RECURSIVE_KEY, 'ansible-flow-ancestor'],
];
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

/**
 * A clone set up before gets the settings it lacks: the line that falls back to a text merge
 * (AFD-561), and how common versions are merged (AFD-561). Settings somebody wrote stay.
 */
export async function renewMergeDriver(cwd: string): Promise<boolean> {
  const get = async (key: string) =>
    (await execute('git', ['config', '--local', '--get', key], cwd)).out;
  const driver = await get('merge.ansible-flow.driver');
  if (driver !== OLD_MERGE_DRIVER && driver !== MERGE_DRIVER) return false;
  let renewed = false;
  for (const [key, value] of MERGE_SETTINGS.slice(1)) {
    const now = await get(key);
    if (now === value || (now && now !== OLD_MERGE_DRIVER)) continue;
    if ((await execute('git', ['config', '--local', key, value], cwd)).code !== 0) return renewed;
    renewed = true;
  }
  return renewed;
}

/** Where the driver is, from the top of the repository: git starts it there. */
export const DRIVER_FILE = '.afd/afd-merge.js';
/**
 * AFD-561: which driver a file is, printed by it and read from its text. Raise the number when the
 * same three versions of a flow can merge otherwise than before: repositories with an earlier
 * driver are then told. One literal, so that it is in the built file as it stands here.
 */
export const MERGE_DRIVER_MARK = 'ansible-flow merge driver r3';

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

/**
 * The repository around `cwd` set up: the driver and .gitattributes at its top, where git looks
 * for them whatever folder is open, and this clone's settings. `later`: the driver there is of a
 * later version and stays, as an earlier one would merge worse for everybody.
 */
export async function setUpRepository(
  cwd: string,
  script: string,
): Promise<{ root: string; later: boolean } | { failed: string }> {
  const { code, out: root } = await execute('git', ['rev-parse', '--show-toplevel'], cwd);
  if (code !== 0 || !root)
    return {
      failed:
        code === 'ENOENT' ? 'git is not on the path' : 'the folder is not in a git repository',
    };
  const path = join(root, DRIVER_FILE);
  const later = (driverRevision(await readFile(path, 'utf8').catch(() => '')) ?? 0) > OWN_REVISION;
  let at = DRIVER_FILE;
  try {
    if (!later) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, await readFile(script));
    }
    at = '.gitattributes';
    const attributes = join(root, at);
    const after = withMergeAttributes(
      existsSync(attributes) ? await readFile(attributes, 'utf8') : '',
    );
    if (after !== undefined) await writeFile(attributes, after);
  } catch (e) {
    return { failed: `${at} cannot be written (${(e as Error).message})` };
  }
  for (const [key, value] of MERGE_SETTINGS)
    if ((await execute('git', ['config', '--local', key, value], root)).code !== 0)
      return { failed: `${DRIVER_FILE} is there, but git does not take the setting ${key}` };
  return { root, later };
}
