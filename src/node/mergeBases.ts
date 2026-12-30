// AFD-561: two branches that were merged both ways have more than one common version. Git merges
// those with each other first and gives the result to the driver as the common version. Where they
// differ, no value is the common one: with ours there, the real merge saw a change of one side
// only and dropped the other's without a word. So the driver writes both versions with git's
// markers around what differs (which any text merge takes as a conflict), and the version before
// them; reading that again, a merge is by steps only where every one of them says the same.
import { withIds } from '../core/flow/completeIds';
import { parseFlow } from '../core/flow/document';
import type { MergeSide } from '../core/flow/merge';
import type { FlowDocument } from '../core/flow/types';
import { myers, splitLines } from '../core/yaml/edits';
import { type Merged, mergeFlowTexts, places } from './flowMerge';

const [OURS, MIDDLE, THEIRS, BEFORE] = [
  '<<<<<<<<<<< ansible-flow',
  '=========== ansible-flow',
  '>>>>>>>>>>> ansible-flow',
  '||||||||||| ansible-flow ',
];

/** Two common versions, and the one before them both. */
export interface Ancestors {
  before: string;
  ours: string;
  theirs: string;
}

/** Runs of lines both have, and what each has between them. */
function hunks(from: string, to: string): { same: string[]; a: string[]; b: string[] }[] {
  const [a, b] = [splitLines(from), splitLines(to)];
  const out = [{ same: [] as string[], a: [] as string[], b: [] as string[] }];
  let [i, j] = [0, 0];
  for (const op of myers(a, b)) {
    let last = out.at(-1) as (typeof out)[number];
    if (op === '=' && (last.a.length || last.b.length)) {
      last = { same: [], a: [], b: [] };
      out.push(last);
    }
    if (op === '=') last.same.push(a[i] as string);
    if (op === '-') last.a.push(a[i] as string);
    if (op === '+') last.b.push(b[j] as string);
    if (op !== '+') i++;
    if (op !== '-') j++;
  }
  return out;
}

/** The two as one text, near enough to a flow's that git still finds a renamed file. */
export function writeAncestors({ before, ours, theirs }: Ancestors): string {
  const whole = (t: string) => (t.endsWith('\n') ? t : `${t}\n`);
  const [o, t] = [whole(ours), whole(theirs)];
  const body = hunks(o, t).map(({ same, a, b }) =>
    a.length || b.length
      ? `${same.join('')}${OURS}\n${a.join('')}${MIDDLE}\n${b.join('')}${THEIRS}\n`
      : same.join(''),
  );
  // The one before, as what it has otherwise than ours: [lines kept, lines left out, lines put in].
  const past = hunks(o, whole(before)).map((h) => [h.same.length, h.a.length, h.b.join('')]);
  return `${body.join('')}${BEFORE}${JSON.stringify(past)}\n`;
}

/** The two again, or undefined for a text that is none of writeAncestors's. */
export function readAncestors(text: string): Ancestors | undefined {
  const lines = splitLines(text);
  const last = lines.pop();
  if (!last?.startsWith(BEFORE)) return undefined;
  const [ours, theirs]: [string[], string[]] = [[], []];
  let at = '';
  for (const line of lines) {
    const mark = line.trimEnd();
    if (mark === OURS || mark === MIDDLE || mark === THEIRS) {
      at = mark === THEIRS ? '' : mark;
      continue;
    }
    if (at !== MIDDLE) ours.push(line);
    if (at !== OURS) theirs.push(line);
  }
  try {
    const before: string[] = [];
    let i = 0;
    for (const [kept, out, put] of JSON.parse(last.slice(BEFORE.length)) as [
      number,
      number,
      string,
    ][]) {
      before.push(...ours.slice(i, i + kept), put);
      i += kept + out;
    }
    const all = { before: before.join(''), ours: ours.join(''), theirs: theirs.join('') };
    return Object.values(all).every((t) => parseFlow(t).doc) ? all : undefined;
  } catch {
    return undefined;
  }
}

type Done = Extract<Merged, { kind: 'merged' }>;

/** What a merged flow says, without what never is a question: places on the canvas, the version. */
function saidIn(doc: FlowDocument): Map<string, string> {
  const { version: _version, ...flow } = doc.flow;
  const all = places({ ...withIds(doc), flow });
  for (const at of all.keys())
    if (/^\/layout\b|\/subflow\/layout\b|\/annotations\/[^/]+\/(x|y|width|height)$/.test(at))
      all.delete(at);
  return all;
}

/** The merge with one side at every conflict, also those an answer brings up. */
function allOf(base: string, ours: string, theirs: string, side: MergeSide, written?: string) {
  const choices: Record<string, MergeSide> = {};
  for (;;) {
    const out = mergeFlowTexts(base, ours, theirs, choices, written);
    if (out.kind !== 'merged') return undefined;
    const open = out.merge.conflicts.filter((c) => !choices[c.id]);
    if (!open.length) return out;
    for (const c of open) choices[c.id] = side;
  }
}

export type DriverMerge =
  | (Done & {
      /** The common version the merge is made with: what a merge left for a person starts from. */
      base: string;
    })
  /** Merged as text; `doubt`: a clean text merge is no answer either. */
  | { kind: 'not-flows'; why: string; doubt?: boolean };

/** A merge as git asks for it: `base` can be what `ancestorOf` wrote. */
export function mergeForGit(base: string, ours: string, theirs: string): DriverMerge {
  const two = readAncestors(base);
  if (!two) {
    const out = mergeFlowTexts(base, ours, theirs);
    return out.kind === 'merged' ? { ...out, base } : out;
  }
  // With one of them as the common version. A comment is taken out only if it was before both.
  const tried = [two.ours, two.theirs, two.before].flatMap((b) => {
    const [out, o, t] = [
      mergeFlowTexts(b, ours, theirs, {}, two.before),
      allOf(b, ours, theirs, 'ours', two.before),
      allOf(b, ours, theirs, 'theirs', two.before),
    ];
    if (out.kind !== 'merged' || !o || !t) return [];
    const sides = [saidIn(o.merge.doc), saidIn(t.merge.doc)] as const;
    return [{ base: b, out, sides, unplaced: [...o.merge.unplaced, ...t.merge.unplaced] }];
  });
  if (tried.length === 3) {
    const real = tried.slice(0, 2);
    // Right with either of the two: all that depends on which one it is, is asked about.
    const right = tried.find(({ sides: [o, t], unplaced }) => {
      const asked = (at: string) => o.get(at) !== t.get(at);
      return real.every(
        (r) =>
          r.unplaced.every((u) => unplaced.includes(u)) &&
          r.sides.every((said) =>
            [...new Set([...said.keys(), ...o.keys()])].every(
              (at) => said.get(at) === o.get(at) || asked(at),
            ),
          ),
      );
    });
    if (right) return { ...right.out, base: right.base };
  }
  return {
    kind: 'not-flows',
    why: 'the branches were merged both ways before, and settled a place differently',
    doubt: true,
  };
}

/** Two common versions merged into the text git gives on as one; undefined: only as text. */
export function ancestorOf(base: string, ours: string, theirs: string): string | undefined {
  const out = mergeForGit(base, ours, theirs);
  const all = [readAncestors(base)?.before ?? base, ours, theirs];
  if (!all.every((t) => parseFlow(t).doc)) return undefined;
  const [before, o, t] = all as [string, string, string];
  // No merge by steps, or one that lost something: both as they are.
  if (out.kind !== 'merged' || out.merge.unplaced.length)
    return writeAncestors({ before, ours: o, theirs: t });
  if (!out.merge.conflicts.length) return out.text;
  const [mine, other] = (['ours', 'theirs'] as const).map((s) => allOf(out.base, o, t, s));
  return writeAncestors({
    before: out.base,
    ours: mine?.merge.unplaced.length === 0 ? mine.text : o,
    theirs: other?.merge.unplaced.length === 0 ? other.text : t,
  });
}
