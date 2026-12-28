// AFD-81: secret run inputs out of the events. The callback now records each task's output, so a
// debug of a secret, or a module that echoes it, would put the value in events.jsonl (kept in the
// extension storage, read into the designer). The words and values inside each event lose them;
// keys, structure and the names of hosts stay, so the line stays JSON and says who it is about.
import type { RunSummary } from './events';
import { exactJson, isKept, parseExact, shownNumbers } from './exactNumbers';

export const REDACTED = '********';

/**
 * AFD-139: every string and number inside a list or dict secret, since tasks print those parts,
 * not the whole JSON (`debug: msg="{{ creds.password }}"`). The same rule as the event callback's.
 */
function leaves(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    if (value) out.add(value);
  } else if (typeof value === 'number') out.add(String(value));
  else if (Array.isArray(value)) for (const v of value) leaves(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) leaves(v, out);
}

/** The text forms a secret input can take in output: strings as they are, others as JSON. */
export function secretValues(secret: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const value of Object.values(secret)) {
    const v = isKept(value) ? shownNumbers(value) : value;
    if (v === undefined || v === null || v === '') continue;
    if (typeof v === 'string') out.add(v);
    else {
      out.add(exactJson(v));
      if (typeof v === 'number' || typeof v === 'boolean') out.add(String(v));
      if (typeof v === 'object') leaves(shownNumbers(v), out);
    }
  }
  // Longest first: a secret that contains another is replaced whole.
  return [...out].sort((a, b) => b.length - a.length);
}

function scrub(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') {
    let s = value;
    for (const secret of secrets) if (s.includes(secret)) s = s.split(secret).join(REDACTED);
    return s;
  }
  if (Array.isArray(value)) return value.map((v) => scrub(v, secrets));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, secrets)]));
  return value;
}

/** A plain text (a line of the run's output) without the secret values. */
export const redactPlain = <T extends string | undefined>(text: T, secrets: readonly string[]): T =>
  scrub(text, secrets) as T;

/**
 * What an event is, how its task went, and the hosts and groups it is about: never a secret,
 * whatever secret has the same text. The callback knows the inventory and has masked the name of a
 * host made from a secret already (probe/callback_plugins/afd_events.py).
 */
const FACTS = 'event status action node step steps kind command reason id'.split(' ');
const NAMES = 'host hosts matched on group groups'.split(' ');
/** The run's own values, whatever keys are inside them. */
const VALUES = ['out', 'inputs', 'custom'];
/** The words among the set_stats data; the rest is what the next part of a run starts with. */
const SAID = ['afd_outputs', 'afd_summaries', 'afd_messages'];
const ROUTING = /(^|\.)(group_by|add_host)$/;

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);

function putNamesBack(was: Fields, now: Fields): void {
  for (const [k, v] of Object.entries(was)) {
    if (VALUES.includes(k)) continue;
    if (NAMES.includes(k)) now[k] = v;
    else if (isFields(v)) putNamesBack(v, now[k] as Fields);
    else if (Array.isArray(v))
      v.forEach((x, i) => {
        if (isFields(x)) putNamesBack(x, (now[k] as Fields[])[i] as Fields);
      });
  }
}

function scrubEvent(e: unknown, secrets: readonly string[]): unknown {
  const out = scrub(e, secrets);
  if (!isFields(e) || !isFields(out)) return out;
  putNamesBack(e, out);
  for (const k of FACTS) if (k in e) out[k] = e[k];
  // Its name holds the port its hosts leave by.
  if (typeof e.action === 'string' && ROUTING.test(e.action) && 'task' in e) out.task = e.task;
  if (typeof e.name === 'string' && e.name.endsWith('] Outcome')) out.name = e.name;
  if (isFields(e.custom) && isFields(out.custom)) {
    // Real values, the secret ones left out by the callback: masked text must not go on to a device.
    const carried = 'afd_held' in e.custom;
    for (const [k, v] of Object.entries(e.custom))
      if (k === 'afd_hostsets' || (carried && !SAID.includes(k))) out.custom[k] = v;
  }
  return out;
}

/** One events.jsonl line without the secret values; a line that is not JSON is dropped. */
export function redactLine(line: string, secrets: readonly string[]): string {
  if (secrets.length === 0 || !line.trim()) return line;
  try {
    return exactJson(scrubEvent(parseExact(line) as Fields, secrets));
  } catch {
    return '';
  }
}

export function redactText(text: string, secrets: readonly string[]): string {
  if (secrets.length === 0) return text;
  return text
    .split('\n')
    .map((l) => redactLine(l, secrets))
    .join('\n');
}

/**
 * Whether the run's terminal is shown when the run ends (AFD-81). It stays out of the way while
 * the designer is open (the canvas shows the run) unless the canvas has nothing to say: the run did
 * not start, produced no events, or failed with nothing the summary explains (an inventory or
 * syntax error before the first play). Without a designer it was shown from the start.
 */
export function revealAfterRun(r: {
  designerOpen: boolean;
  stopped: boolean;
  rc: number | undefined;
  events: boolean;
  summary?: RunSummary;
}): boolean {
  if (!r.designerOpen || r.stopped) return false;
  if (r.rc === undefined || !r.events) return true;
  if (r.rc === 0) return false;
  const s = r.summary;
  const explained =
    !!s &&
    (s.failures.length > 0 ||
      Object.keys(s.outcome).length > 0 ||
      s.unreachable.length > 0 ||
      Object.keys(s.problems ?? {}).length > 0);
  return !explained;
}
