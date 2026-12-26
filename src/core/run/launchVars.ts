// AFD-502: what a person types at launch is data. Ansible renders every text of an extra vars file
// as a template (`load_extra_vars` marks the file trusted), so a typed `{{ lookup('env', ...) }}`
// or `{{ lookup('file', ...) }}` ran on the controller, with the run's credentials, in whatever
// step read the input. A text marked `__ansible_unsafe` in the JSON is never rendered, wherever it
// is passed on to: a parameter, a condition, a loop, a fact, another host. Pure.
import type { FlowDocument } from '../flow/types';
import { inputText } from './launch';

/** Keys Ansible reads as an instruction when it loads JSON, not as a key of the value. */
const RESERVED = ['__ansible_unsafe', '__ansible_vault'];

/** Texts Ansible takes as a condition's result; they can run nothing, so they stay as they are. */
const WORD = /^(true|false)$/i;

/** The value with every text in it marked as data. Keys are never rendered. */
function asData(value: unknown): unknown {
  if (typeof value === 'string') return WORD.test(value) ? value : { __ansible_unsafe: value };
  if (Array.isArray(value)) return value.map(asData);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, asData(v)]));
  return value;
}

/** The first reserved key inside a value, or undefined. */
function reservedIn(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  for (const [k, v] of Object.entries(value)) {
    if (!Array.isArray(value) && RESERVED.includes(k)) return k;
    const inside = reservedIn(v);
    if (inside) return inside;
  }
  return undefined;
}

/**
 * Whether the value is the input's own default as the flow's author wrote it: forms start with it,
 * and a default may be a template on purpose (`{{ groups['web'] }}`).
 */
function isDefault(doc: Pick<FlowDocument, 'flow'>, name: string, value: unknown): boolean {
  const inputs = doc.flow?.inputs ?? {};
  const own = Object.hasOwn(inputs, name) ? inputs[name]?.default : undefined;
  return own !== undefined && own !== null && inputText(own).trim() === inputText(value).trim();
}

/**
 * The extra vars file's content for a run's values: each is data, except an input left at the
 * flow's own default. Only the JSON the run reads has the marks; nothing else should.
 */
export function launchVars(
  doc: Pick<FlowDocument, 'flow'>,
  values: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, isDefault(doc, k, v) ? v : asData(v)]),
  );
}

/**
 * `launchVars` as the JSON Ansible loads. AFD-512: Python's JSON has words for `.inf` and `.nan`,
 * where JavaScript's writes null for both.
 */
export function launchVarsJson(
  doc: Pick<FlowDocument, 'flow'>,
  values: Record<string, unknown>,
  indent?: number,
): string {
  const mark = (word: string) => `\u0000${word}`;
  const json = JSON.stringify(
    launchVars(doc, values),
    (_, v) =>
      typeof v !== 'number' || Number.isFinite(v) ? v : mark(Number.isNaN(v) ? 'NaN' : String(v)),
    indent,
  );
  return json.replace(/"\\u0000(NaN|-?Infinity)"/g, '$1');
}

/**
 * Why the values cannot be handed to Ansible, or undefined: a reserved key in a typed map would
 * be obeyed (`__ansible_vault` decrypts), and one that does not read makes Ansible load the whole
 * file another way, in which nothing is marked.
 */
export function launchVarsProblem(
  doc: Pick<FlowDocument, 'flow'>,
  values: Record<string, unknown>,
): string | undefined {
  for (const [name, value] of Object.entries(values)) {
    const key = isDefault(doc, name, value) ? undefined : reservedIn(value);
    if (key)
      return `Ansible was not started: the value of ${name} has the key ${key}, which Ansible takes as an instruction and not as data. Remove that key and run again.`;
  }
  return undefined;
}
