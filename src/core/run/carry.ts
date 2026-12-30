// What a run may take past an approval. While it waits, the values its later steps read are kept
// outside Ansible. The run's callback leaves out every value that holds a secret and says where
// (`afd_held`); an older one put ******** in its place. Neither the secret nor the stars may reach a
// device, so a run whose later steps read such a value ends before anybody is asked. What nothing
// reads is only left out.
import { withoutDisabled } from '../engine/bypass';
import { carriedReads, outputPlaces, overlaps } from '../flow/carried';
import { modelOf } from '../flow/model';
import { flowInputSecret } from '../flow/secretInput';
import type { FlowDocument } from '../flow/types';
import { REDACTED } from './redact';

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Shown to people, and read by no later part of the run. */
const SAID = ['afd_outputs', 'afd_summaries', 'afd_messages'];

/** `value` without what was masked in it; the places go to `held`. Undefined: nothing is left. */
function unmasked(value: unknown, at: string[], held: string[][]): unknown {
  if (typeof value === 'string') return value.includes(REDACTED) ? undefined : value;
  if (Array.isArray(value)) {
    const inside: string[][] = [];
    const out = value.map((v, i) => unmasked(v, [...at, String(i)], inside));
    // Without one of its items, the others would stand at other places.
    if (out.some((v, i) => v === undefined && value[i] !== undefined)) return undefined;
    held.push(...inside);
    return out;
  }
  if (!isFields(value)) return value;
  if (Object.keys(value).some((k) => k.includes(REDACTED))) return undefined;
  const out: Fields = {};
  for (const [k, v] of Object.entries(value)) {
    const kept = unmasked(v, [...at, k], held);
    if (kept === undefined && v !== undefined) held.push([...at, k]);
    else out[k] = kept;
  }
  return out;
}

export interface Vetted {
  /** What the next part of the run starts with. */
  carried: Record<string, unknown>;
  /** Why the run cannot go past the approval. */
  stop?: string;
}

/** The secrets a run of the flow has, by name: which of them a value holds is not known. */
function secretsOf(doc: FlowDocument): string {
  const names = Object.keys(doc.flow.inputs ?? {}).filter((name) => flowInputSecret(doc, name));
  return names.length
    ? `The secret inputs of this flow: ${names.join(', ')}. A vaulted file or the inventory can hold others`
    : 'This flow has no secret input: look for the secret in vaulted files and in the inventory';
}

const named = (n: { title: string; key: string }) => `"${n.title}" (${n.key})`;

/**
 * What `segment` carried, fit to be read by the steps behind its approval, or why it is not.
 * `empty`: nobody waits there, so no step behind it runs.
 */
export function vetCarried(
  doc: FlowDocument,
  segment: string,
  carried: Fields,
  empty = false,
): Vetted {
  const told = isFields(carried.afd_held) ? carried.afd_held : undefined;
  const out: Fields = {};
  const held: string[][] = [];
  const stats: string[] = [];
  const changed = list(told?.changed).map(String);
  const hosts = new Set(list(told?.hosts).map(String));
  if (told) {
    held.push(...list(told.carried).map((p) => list(p).map(String)));
    stats.push(...list(told.stats).map(String));
  }
  const real = (name: unknown): boolean => {
    if (told || !String(name).includes(REDACTED)) return true;
    hosts.add(String(name));
    return false;
  };
  for (const [key, value] of Object.entries(carried)) {
    if (key === 'afd_held' || SAID.includes(key)) continue;
    if (key === 'afd_hostsets' && isFields(value))
      out[key] = Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, Array.isArray(v) ? v.filter(real) : v]),
      );
    else if (told) out[key] = value;
    else if (key === 'afd_carried' && isFields(value))
      out[key] = Object.fromEntries(
        Object.entries(value)
          .filter(([host]) => real(host))
          .map(([host, vars]) => {
            const kept = unmasked(vars, [host], held);
            if (kept === undefined) held.push([host]);
            return [host, kept ?? {}];
          }),
      );
    else {
      const before = held.length;
      const kept = unmasked(value, [], held);
      if (kept === undefined || held.length > before) stats.push(key);
      else out[key] = value;
      held.length = before;
    }
  }
  if (hosts.size > 0)
    return {
      carried: out,
      stop: `The run stops before the approval: the name of a host it works on (${[...hosts].slice(0, 3).join(', ')}) holds the text of a secret and is not one of the inventory's as the run started, so the run cannot keep it while it waits. Give a host that is added during a run a name without the secret. ${secretsOf(doc)}`,
    };
  if (empty || (held.length === 0 && stats.length === 0 && changed.length === 0))
    return { carried: out };
  const model = modelOf(withoutDisabled(doc));
  const reads = carriedReads(model, segment, [
    ...new Set([...held.flatMap((h) => h[1] ?? []), ...stats, ...changed]),
  ]);
  for (const [host = '', name, ...path] of held) {
    const by = reads.find((r) => (name === undefined || r.name === name) && overlaps(r.path, path));
    if (!by) continue;
    const from = outputPlaces(model).filter((o) => o.at.name === by.name);
    const of =
      from.find((o) => o.output && overlaps(o.at.path, path)) ?? from.find((o) => !o.output);
    const what = of
      ? `${of.output ? `the output ${of.output}` : `the result (${[by.name, ...path].join('.')})`} of ${named(of.node)}`
      : [by.name, ...path].join('.');
    return { carried: out, stop: `${refusal(named(by.node), what, host)}. ${secretsOf(doc)}` };
  }
  for (const name of stats) {
    const by = reads.find((r) => r.name === name);
    if (by)
      return {
        carried: out,
        stop: `${refusal(named(by.node), `the value ${name}`)}. ${secretsOf(doc)}`,
      };
  }
  for (const name of changed) {
    const by = reads.find((r) => r.name === name);
    if (by) return { carried: out, stop: otherKeys(named(by.node), name) };
  }
  return { carried: out };
}

/**
 * AFD-560: data of a set_stats step is kept as JSON, whose keys are all text. An output is carried as
 * it is; a value only set_stats has is not, so a step that reads it would find other keys.
 */
const otherKeys = (reader: string, name: string) =>
  `The run stops before the approval: ${reader} comes after it and reads ${name}, which a set_stats step gives with keys that are numbers, or with a date. Kept while a run waits, they would be texts, and the step would not find them. Keep the value with set_fact and declare it as an output of that step, or make it after the approval`;

const refusal = (reader: string, what: string, host?: string) =>
  `The run stops before the approval: ${reader} comes after it and reads ${what}, which holds the text of a secret${host ? ` on ${host}` : ''}. A secret is not kept while a run waits, and its masked text must not reach a device. Give the secret to ${reader} as an input of its own, or make the value after the approval. If the text is no secret and only the same as one by chance, read a part of the value without it`;
