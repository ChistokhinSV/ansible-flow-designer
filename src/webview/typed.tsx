// AFD-505: text typed in a field that the flow does not hold yet. A field used to keep it to itself:
// a new stored value (another person's edit, an undo) replaced it, and a refused save lost it as soon
// as another step was shown. It is kept here instead, by panel and field, until it is saved, or the
// person drops it. Only in memory: it may hold anything a person types, and the host's kept state is
// shared by every tab.
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { modelOf } from '../core/flow/model';
import type { ContractField, FlowDocument } from '../core/flow/types';
import type { UnsavedText } from '../core/protocol';
import { acksOf, send } from './bus';
import { useUi } from './store';
import { inVsCode } from './transport';

type Ui = ReturnType<typeof useUi.getState>;
type Where = Pick<Ui, 'mode' | 'level' | 'selection' | 'detailsTab'>;

interface Entry {
  text: string;
  /** The stored value the text was typed over; another one stored since is someone else's. */
  was: string;
  /** `done`: saved, the next snapshot shows it. */
  phase: 'typed' | 'sending' | 'done';
  /** Why the last save was refused. */
  refused?: string;
  /** A text sent before this one: that value stored is this person's own. */
  sent?: string;
  /** The inputs picked with @ that the step does not have yet, saved with the text. */
  inputs?: Record<string, ContractField>;
  /** Named in the notes; none for a field that is not kept once it is gone from the screen. */
  field?: string;
  /** The step, note or wire; `flow` for the flow's own fields. */
  owner?: string;
  where?: Where;
}

type Same = (a: string, b: string) => boolean;
const equal: Same = (a, b) => a === b;

let entries: ReadonlyMap<string, Entry> = new Map();
/** Counts the changes of `entries` and `shown`. */
let version = 0;
/** Fields on the screen now, by key. */
const shown = new Map<string, number>();
const listeners = new Set<() => void>();

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

function told(): void {
  version++;
  for (const l of [...listeners]) l();
}

function put(key: string, entry: Entry | undefined): void {
  if (entries.get(key) === entry) return;
  const next = new Map(entries);
  if (entry) next.set(key, entry);
  else next.delete(key);
  entries = next;
  told();
}

/** Whether the stored value changed under the text, not by this person's own save. */
const overtaken = (e: Entry, value: string, same: Same) =>
  e.phase === 'typed' &&
  e.was !== value &&
  !same(e.text, value) &&
  !(e.sent !== undefined && (same(e.sent, value) || e.sent.trim() === value.trim()));

/** Saves `text`; a refusal puts it back as typed, with why, wherever the person is by then. */
function sendEntry(key: string, entry: Entry, work: () => void): void {
  const { refused: _, ...rest } = entry;
  const going: Entry = { ...rest, phase: 'sending' };
  put(key, going);
  const acks = acksOf(work);
  if (acks.length === 0) {
    put(key, { ...going, phase: 'done' });
    return;
  }
  void Promise.all(acks).then((all) => {
    const bad = all.find((a) => !a.ok);
    const now = entries.get(key);
    // Typed on since: that text is the one to keep.
    const newer = now && now.phase === 'typed' ? now : undefined;
    if (!bad) {
      if (now === going) put(key, shown.has(key) ? { ...going, phase: 'done' } : undefined);
      return;
    }
    const kept = newer ?? going;
    put(key, { ...kept, phase: 'typed', refused: bad.error ?? 'The change was refused' });
  });
}

/** What a panel's fields belong to. */
interface Scope {
  id: string;
  owner: string;
}
const TypedScope = createContext<Scope | null>(null);

/**
 * The panel (or a part of it with field names of its own) whose typed texts are kept. A part
 * without a name keeps none (a form that is saved or dropped as a whole).
 */
export function TypedPart({
  name,
  owner,
  children,
}: {
  name: string;
  owner?: string;
  children: ReactNode;
}) {
  const outer = useContext(TypedScope);
  const scope = useMemo(
    () =>
      owner
        ? { id: name, owner }
        : outer && name
          ? { id: `${outer.id}/${name}`, owner: outer.owner }
          : null,
    [name, owner, outer],
  );
  return <TypedScope.Provider value={scope}>{children}</TypedScope.Provider>;
}

const keyOf = (scope: string, field: string) => `${scope}|${field}`;
/** A label's name, without the help after it. */
const nameOf = (label: string) => label.split(' · ')[0] ?? label;
const whereNow = (): Where => {
  const { mode, level, selection, detailsTab } = useUi.getState();
  return { mode, level, selection, detailsTab };
};

/**
 * A text edited on the canvas itself (a step's title, a note), saved as `work` sends it. Refused, or
 * with the stored text changed since the edit began (`was`), it is kept as the typing of the panel's
 * field, and said there or in the note over the canvas.
 */
export function saveTyped(
  at: { panel: string; owner: string; field: string },
  text: { typed: string; was: string; now: string },
  work: () => void,
): void {
  if (text.typed === text.was || text.typed === text.now) return;
  const key = keyOf(at.panel, at.field);
  const entry: Entry = {
    text: text.typed,
    was: text.was,
    phase: 'typed',
    field: nameOf(at.field),
    owner: at.owner,
    where: whereNow(),
  };
  if (text.was === text.now) sendEntry(key, entry, work);
  else put(key, { ...entry, refused: 'it was changed elsewhere while you typed' });
}

/**
 * An editor on the canvas that goes from the screen without being left (another level or mode, the
 * canvas drawn again) saves as if it was; nothing is saved to a step or note that is gone itself.
 */
export function useSaveOnLeave(owner: string, save: () => void): void {
  const latest = useRef(save);
  latest.current = save;
  useEffect(
    () => () => {
      const doc = useUi.getState().snapshot?.doc;
      const model = doc ? modelOf(doc) : undefined;
      if (model?.nodes.has(owner) || model?.annotations.has(owner)) latest.current();
    },
    [owner],
  );
}

export interface Typed {
  /** What the field shows: the typing, else the stored value. */
  text: string;
  /** The person's text differs from what is stored. */
  dirty: boolean;
  /** The stored value changed while the person typed: neither is written over the other. */
  overtaken: boolean;
  refused?: string;
  /** The inputs picked for the text. */
  inputs: Record<string, ContractField>;
  value: string;
  /** The value the text was typed over; what a dialog opened on it starts from. */
  was: string;
  change(text: string, was?: string): void;
  addInput(name: string, field: ContractField): void;
  revert(): void;
  /** Puts back a text whose save was refused, unless something else is typed by now. */
  restore(text: string): void;
  /** The field was left with a text that cannot be saved: it stays, with why. */
  refuse(why: string): void;
  /**
   * Saves the typing with `work` (which sends the command). Not over a value stored meanwhile, and a
   * refused text only when asked again (`retry`: Enter, Try again).
   */
  save(work: (text: string) => void, opts?: { retry?: boolean; mine?: boolean }): void;
}

/** The typing of one field. `same`: two texts of one value (YAML written another way). */
export function useTyped(field: string | undefined, value: string, same: Same = equal): Typed {
  const scope = useContext(TypedScope);
  const own = useId();
  const kept = scope && field ? scope : null;
  const key = kept && field ? keyOf(kept.id, field) : own;
  const entry = useSyncExternalStore(subscribe, () => entries.get(key));

  useEffect(() => {
    shown.set(key, (shown.get(key) ?? 0) + 1);
    if (entries.has(key)) told();
    return () => {
      const left = (shown.get(key) ?? 1) - 1;
      if (left > 0) shown.set(key, left);
      else {
        shown.delete(key);
        if (key === own || entries.get(key)?.phase === 'done') put(key, undefined);
      }
      if (entries.has(key)) told();
    };
  }, [key, own]);

  const changed = entry && entry.was !== value;
  const theirs = !!entry && overtaken(entry, value, same);
  // The stored value moved on: a saved text gives way to it (kept as written when it is the same
  // value), a text typed on after a save now stands over that save.
  useEffect(() => {
    const e = entries.get(key);
    if (!e || e.was === value || overtaken(e, value, same)) return;
    if (e.phase === 'typed' && !same(e.text, value))
      put(key, { ...e, was: value, sent: undefined });
    else if (e.phase === 'done' && same(e.text, value)) put(key, { ...e, was: value });
    else put(key, undefined);
  });
  const follows = changed && !theirs && entry.phase !== 'typed' && !same(entry.text, value);
  const text = entry && !follows ? entry.text : value;
  // Where the field is, for a text put back when the person may be elsewhere.
  const here = whereNow();

  const about = kept
    ? { field: nameOf(field ?? ''), owner: kept.owner }
    : ({} as { field?: string; owner?: string });
  return {
    text,
    dirty: entry?.phase === 'typed',
    overtaken: theirs,
    ...(entry?.refused ? { refused: entry.refused } : {}),
    inputs: entry?.inputs ?? {},
    value,
    was: entry?.phase === 'typed' ? entry.was : text,
    change(next, was) {
      const e = entries.get(key);
      const live = e?.phase === 'typed' ? e : undefined;
      // Saved, and the snapshot that shows it is still to come.
      const sent = e && !live && e.was === value ? e.text : live?.sent;
      const over = was ?? live?.was ?? value;
      const picked = live?.inputs;
      if (next === value && !picked && sent === undefined) return put(key, undefined);
      put(key, {
        text: next,
        was: over,
        phase: 'typed',
        ...(sent !== undefined ? { sent } : {}),
        ...(picked ? { inputs: picked } : {}),
        ...about,
        ...(kept ? { where: whereNow() } : {}),
      });
    },
    addInput(name, f) {
      const e = entries.get(key);
      put(key, {
        ...(e ?? { text, was: value }),
        phase: 'typed',
        inputs: { ...e?.inputs, [name]: f },
        ...about,
        ...(kept ? { where: whereNow() } : {}),
      });
    },
    revert: () => put(key, undefined),
    restore(next) {
      if (next && !entries.has(key))
        put(key, {
          text: next,
          was: value,
          phase: 'typed',
          ...about,
          ...(kept ? { where: here } : {}),
        });
    },
    refuse(why) {
      const e = entries.get(key);
      if (e?.phase === 'typed' && e.refused !== why) put(key, { ...e, refused: why });
    },
    save(work, opts) {
      const e = entries.get(key);
      if (e?.phase !== 'typed') return;
      if (!opts?.mine && overtaken(e, value, same)) return;
      if (e.refused && !opts?.retry && !opts?.mine) return;
      if (e.text === value && !e.inputs && e.sent === undefined) return put(key, undefined);
      sendEntry(key, { ...e, was: value }, () => work(e.text));
    },
  };
}

/**
 * Saves a field that checks its text. One the check refuses stays as typed, with why: taken back, a
 * condition typed with braces was gone, and the step ran on every host. An emptied field that needs
 * a text shows the stored one again.
 */
export function saveChecked(
  typed: Typed,
  check: ((text: string) => string | undefined) | undefined,
  work: (text: string) => void,
  opts?: { retry?: boolean; mine?: boolean },
): void {
  const why = typed.text !== typed.value ? check?.(typed.text) : undefined;
  if (!why) typed.save(work, opts);
  else if (typed.text.trim()) typed.refuse(why);
  else if (!typed.overtaken) typed.revert();
}

const short = (text: string) => {
  const line = text.replaceAll(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
};

/** Under a field whose typing is not saved: why, and the person's choice. */
export function TypedNote({ typed, save }: { typed: Typed; save(): void }) {
  if (!typed.overtaken && !(typed.refused && typed.dirty)) return null;
  // The field keeps the focus: leaving it would be one more save.
  const hold = (e: { preventDefault(): void }) => e.preventDefault();
  return (
    <div
      className="afd-typed-note"
      role="status"
      data-typed-note={typed.overtaken ? 'overtaken' : 'refused'}
    >
      {typed.overtaken ? (
        <span>
          This field was changed elsewhere while you typed, to{' '}
          {typed.value.trim() ? <q>{short(typed.value)}</q> : 'nothing'}. Your text is not saved
          {typed.refused ? ` (${typed.refused.replace(/\.$/, '')})` : ''}.
        </span>
      ) : (
        <span>Not saved: {typed.refused?.replace(/\.$/, '')}. Your text is kept here.</span>
      )}{' '}
      <button type="button" className="link" onMouseDown={hold} onClick={save}>
        {typed.overtaken ? 'Save Mine' : 'Try Again'}
      </button>{' '}
      <button type="button" className="link" onMouseDown={hold} onClick={typed.revert}>
        {typed.overtaken ? 'Take Theirs' : 'Drop Mine'}
      </button>
    </div>
  );
}

/** Typed texts not saved whose fields are not on the screen: named, with the way back to them. */
export function UnsavedNote() {
  useSyncExternalStore(subscribe, () => version);
  const doc = useUi((s) => s.snapshot?.doc);
  const away = [...entries].filter(([k, e]) => e.phase === 'typed' && e.field && !shown.has(k));
  if (away.length === 0) return null;
  const open = (e: Entry) => {
    const ui = useUi.getState();
    if (!e.where) return;
    if (e.where.mode !== ui.mode) ui.setMode(e.where.mode);
    if (e.where.level !== ui.level) ui.setLevel(e.where.level);
    ui.select(e.where.selection);
    ui.setDetailsTab(e.where.detailsTab);
  };
  return (
    <div className="afd-outside-note" role="status" data-unsaved-note={away.length}>
      <span>What you typed is not saved:</span>
      <ul className="afd-unsaved-list">
        {away.map(([k, e]) => (
          <li key={k}>
            {e.field}
            {ownerTitle(doc, e.owner)}
            {e.refused ? ` (${e.refused})` : ''}{' '}
            <button type="button" className="link" onClick={() => open(e)}>
              Open
            </button>{' '}
            <button type="button" className="link" onClick={() => put(k, undefined)}>
              Drop
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The typed texts not saved, as text to copy: for a screen that may not draw their fields. */
export function TypedTexts() {
  useSyncExternalStore(subscribe, () => version);
  const kept = [...entries].filter(([, e]) => e.phase !== 'done' && e.field && e.text);
  if (kept.length === 0) return null;
  return (
    <>
      <p>What you typed is not saved. It is kept here until you close the designer:</p>
      {kept.map(([k, e]) => (
        <div key={k} data-typed-text={e.field}>
          <span className="muted">{e.field}</span>
          <pre className="afd-not-a-flow-error afd-typed-text">{e.text}</pre>
        </div>
      ))}
    </>
  );
}

function ownerTitle(doc: FlowDocument | null | undefined, owner?: string): string {
  const node = doc && owner ? modelOf(doc).nodes.get(owner)?.node : undefined;
  return node ? ` of ${node.title}` : '';
}

/** What a page around the canvas is told: never the text itself. */
function unsavedTexts(): UnsavedText[] {
  const { snapshot, pendingBinding } = useUi.getState();
  const model = snapshot?.doc ? modelOf(snapshot.doc) : undefined;
  const out: UnsavedText[] = [];
  for (const e of entries.values()) {
    if (!e.field || e.phase === 'done') continue;
    const node = e.owner && model?.nodes.has(e.owner) ? e.owner : undefined;
    out.push({
      field: e.field,
      ...(node ? { node } : {}),
      state: e.phase === 'sending' ? 'saving' : e.refused ? 'refused' : 'typed',
    });
  }
  if (pendingBinding) out.push({ field: 'Implementation', node: pendingBinding, state: 'typed' });
  return out;
}

/** Drops the typing of a step or note the flow no longer has: there is nothing to save it to. */
function dropGone(doc: FlowDocument, before: FlowDocument): void {
  const now = modelOf(doc);
  const had = modelOf(before);
  for (const [k, e] of entries) {
    if (!e.owner) continue;
    const gone =
      (had.nodes.has(e.owner) && !now.nodes.has(e.owner)) ||
      (had.annotations.has(e.owner) && !now.annotations.has(e.owner));
    if (gone) put(k, undefined);
  }
}

/**
 * Tells a page around the canvas what is typed and not saved (`unsavedText`, on each change), and has
 * the browser ask before the page is reloaded or closed. Not in VS Code, which closes and hides its
 * panels by itself.
 */
export function installTyped(): () => void {
  let last = '[]';
  const report = () => {
    if (inVsCode()) return;
    const texts = unsavedTexts();
    const now = JSON.stringify(texts);
    if (now === last) return;
    last = now;
    send({ type: 'unsavedText', texts });
  };
  const ask = (e: BeforeUnloadEvent) => {
    if (inVsCode() || unsavedTexts().length === 0) return;
    e.preventDefault();
    e.returnValue = '';
  };
  const offEntries = subscribe(report);
  const offStore = useUi.subscribe((s, b) => {
    if (s.snapshot !== b.snapshot && s.snapshot?.doc && b.snapshot?.doc)
      dropGone(s.snapshot.doc, b.snapshot.doc);
    if (s.pendingBinding !== b.pendingBinding) report();
  });
  window.addEventListener('beforeunload', ask);
  return () => {
    offEntries();
    offStore();
    window.removeEventListener('beforeunload', ask);
  };
}

/** For tests: nothing typed. */
export function forgetTyped(): void {
  entries = new Map();
  shown.clear();
  told();
}
