// The launch dialog (AFD-82, wave 8 group B): a run's inputs, targets and confirmation in one
// place in the designer, instead of an input box per input and a modal. Pure: the host gathers the
// facts and runs, the webview shows the fields, and both use these to read and say the same thing.

import { fieldSecret } from '../flow/secretInput';
import type { ContractField, FlowDocument } from '../flow/types';
import { defaultInventory } from '../inventory/origins';
import { listTerms } from '../scenario/hostPattern';
import { parseAnsibleExact } from '../yaml/ansible';
import { exactJson, exactNumber, isKept, parseExact, shownNumbers } from './exactNumbers';
import { inputSuggestion } from './prompt';
import { hostsWord } from './words';

/** A flow input as the dialog shows it. */
export interface LaunchField {
  name: string;
  type: ContractField['type'] | undefined;
  required: boolean;
  /** A secret (AFD-28; AFD-442: by its flag, else its name): typed hidden, never remembered, never in the webview's state. */
  secret: boolean;
  /** The text the field starts with: remembered, else the default, else a suggestion. */
  text: string;
  /**
   * AFD-498: the value the text was made of, where reading the text again may give another (a list
   * of maps, null, 1.5): a field left as it was runs with it. A text too, byte for byte (AFD-512):
   * a key file ends with a line end. Never set on a secret.
   */
  value?: unknown;
  /** The host list the start node runs on (`targets`). */
  targets?: boolean;
  /** AFD-95: what the input is for (the flow's words). */
  description?: string;
}

/** An input's value as text in a field (the reverse of `parseInput`). */
export function inputText(value: unknown, type?: string): string {
  if (Array.isArray(value)) {
    // Items that commas would cut or change are shown as the JSON list they are; so is a host
    // whose name has a blank, which typed as text is refused.
    const plain = value.every(
      (v) =>
        typeof v === 'string' &&
        !isKept(v) &&
        v !== '' &&
        v === v.trim() &&
        !v.includes(',') &&
        !(type === 'host_list' && /\s/.test(v)),
    );
    return !value.length || (plain && !value[0].startsWith('['))
      ? value.join(', ')
      : exactJson(value);
  }
  if (value !== null && typeof value === 'object') return exactJson(value);
  return value === undefined ? '' : String(shownNumbers(value));
}

const isText = (type: string | undefined): boolean =>
  type === undefined || type === 'any' || type === 'string';

/** A text of an input of another type is read by that type ("3"), unless it is a template. */
const keptAsText = (type: string | undefined, value: unknown): boolean =>
  typeof value !== 'string' || isText(type) || value.includes('{{');

/**
 * The fields of a run of this flow: required inputs and host lists first (what the prompts asked),
 * then the optional ones with what they will be.
 */
export function launchFields(
  doc: FlowDocument,
  remembered: Record<string, unknown>,
  check: boolean,
  /** AFD-95 (X5): with inventory groups to pick from, a skeleton run's hosts start empty. */
  suggestLocalhost = true,
): LaunchField[] {
  const out: LaunchField[] = [];
  for (const [name, field] of Object.entries(doc.flow.inputs ?? {})) {
    const secret = fieldSecret(name, field);
    const value = secret
      ? undefined
      : inputSuggestion(field, remembered[name], check && suggestLocalhost);
    out.push({
      name,
      type: field?.type,
      required: !!field?.required || field?.type === 'host_list',
      secret,
      text: inputText(value, field?.type),
      ...(value === undefined || field?.type === 'host_list' || !keptAsText(field?.type, value)
        ? {}
        : { value }),
      ...(field?.targets ? { targets: true } : {}),
      ...(field?.description ? { description: field.description } : {}),
    });
  }
  return out.sort((a, b) => Number(b.required) - Number(a.required));
}

/** The names of a host list's text: between commas or on their own lines, or those of a JSON list. */
export function hostNames(text: string): string[] {
  const t = text.trim();
  if (t.startsWith('[')) {
    try {
      const v: unknown = JSON.parse(t);
      if (Array.isArray(v)) return v.map((n) => String(n).trim()).filter(Boolean);
    } catch {
      // Not a list yet: as typed so far.
    }
  }
  return t
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** What an emptied field of this type gives the run; a number or a yes/no has no empty value. */
function emptyValue(type: string | undefined): unknown {
  if (isText(type)) return '';
  return type === 'list' ? [] : type === 'dict' ? {} : undefined;
}

/** A map's text: JSON as it is, else YAML, which `{h1: a}` is too. A template is no map. */
function dictOf(t: string): unknown {
  if (t.startsWith('{')) {
    try {
      return parseExact(t);
    } catch {
      if (/^\{[{%#]/.test(t)) return undefined;
    }
  }
  return parseAnsibleExact(t, exactNumber);
}

/**
 * What a field's text means for its type (AFD-82: round 1, W10). A host list or a list takes
 * comma-separated items or a JSON list; a dict takes JSON or YAML. Text that does not read as the
 * type is a problem, not a silent string.
 */
export function parseInput(
  type: string | undefined,
  text: string,
): { value: unknown } | { error: string } {
  const t = text.trim();
  switch (type) {
    case 'host_list': {
      // AFD-355: a JSON list is its names; a broken one is refused, not taken as a host name.
      if (t.startsWith('[')) {
        let v: unknown;
        try {
          v = JSON.parse(t);
        } catch {
          v = undefined;
        }
        const names = Array.isArray(v)
          ? v.map((n) =>
              typeof n === 'string' ? n.trim() : typeof n === 'number' ? String(n) : '',
            )
          : [];
        // A device named "core 01" is one name here: nothing cuts it.
        return Array.isArray(v) && names.every((n) => n && !/[,\n]/.test(n))
          ? { value: listTerms(names) }
          : { error: 'a JSON list of names, or names separated by commas' };
      }
      const names = hostNames(t);
      // "core 01" is one device or two names: read as two, it ran on the group core.
      const two = names.find((n) => /\s/.test(n));
      return two === undefined
        ? { value: listTerms(names) }
        : {
            error: `names separated by commas (one name with a blank in it: ${JSON.stringify([two])})`,
          };
    }
    case 'integer':
      return /^-?[0-9]+$/.test(t) ? { value: exactNumber(t) } : { error: 'a whole number' };
    case 'boolean':
      if (/^(true|yes|1)$/i.test(t)) return { value: true };
      if (/^(false|no|0)$/i.test(t)) return { value: false };
      return { error: 'true or false' };
    case 'list': {
      if (t.startsWith('[')) {
        try {
          const v = parseExact(t);
          return Array.isArray(v) ? { value: v } : { error: 'a list' };
        } catch {
          return { error: 'a JSON list, or items separated by commas' };
        }
      }
      return {
        value: t
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      };
    }
    case 'dict': {
      if (!t) return { value: {} };
      try {
        const v = dictOf(t);
        return v && typeof v === 'object' && !Array.isArray(v)
          ? { value: v }
          : { error: 'key: value pairs, as YAML or JSON' };
      } catch {
        return { error: 'key: value pairs, as YAML or JSON' };
      }
    }
    default:
      // A text of several lines (a key, a certificate) is kept whole: its last line end counts.
      return { value: text.includes('\n') && t ? text : t };
  }
}

/** The parsed value, short, as the dialog shows it under a field. */
export function parsedPreview(type: string | undefined, text: string): string {
  const r = parseInput(type, text);
  if ('error' in r) return `Expected ${r.error}`;
  if (Array.isArray(r.value))
    return r.value.length === 0
      ? 'An empty list'
      : `${r.value.length} item${r.value.length === 1 ? '' : 's'}: ${r.value.map((v) => exactJson(v)).join(', ')}`;
  return exactJson(r.value);
}

/**
 * Whether the spaces round a one-line text go as it is read: said at the field, since they can be
 * meant (a banner). A text that started with such spaces, or has several lines, keeps them.
 */
export const losesSpaces = (field: { type?: string; text: string }, text: string): boolean =>
  (field.type === undefined || field.type === 'string' || field.type === 'any') &&
  !!text.trim() &&
  text !== text.trim() &&
  text !== field.text &&
  !(text + field.text).includes('\n') &&
  field.text === field.text.trim();

/** What a field's text stands for: its own value while it is as it was, else as its type reads. */
function fieldValue(f: LaunchField, text: string): ReturnType<typeof parseInput> {
  const { value } = f;
  if (value === undefined) return parseInput(f.type, text);
  if (typeof value === 'string' && !isKept(value)) {
    if (text === value) return { value };
    // Its spaces and lines count, so those typed in their place do too.
    if (isText(f.type) && (value !== value.trim() || value.includes('\n'))) return { value: text };
    return parseInput(f.type, text);
  }
  if (inputText(value).trim() === text.trim()) return { value };
  // An input of any kind: a number typed over a number is one, as is a list or a map.
  if (f.type === undefined || f.type === 'any') {
    try {
      const v = parseExact(text);
      const kind = (x: unknown) => (isKept(x) ? 'number' : Array.isArray(x) ? 'list' : typeof x);
      if (v && value && kind(v) === kind(value)) return { value: v };
    } catch {
      // Text, then.
    }
  }
  return parseInput(f.type, text);
}

/** Inputs from the dialog's texts; the first field that does not read, by name. */
export function readFields(
  fields: readonly LaunchField[],
  texts: Record<string, string>,
): { inputs: Record<string, unknown> } | { error: string; field: string } {
  const inputs: Record<string, unknown> = {};
  for (const f of fields) {
    const text = texts[f.name] ?? f.text;
    if (!text.trim()) {
      if (f.required) return { error: `${f.name} is required`, field: f.name };
      // A default that is empty, and a start value someone emptied, are given as that: left out,
      // the inventory's value of the same name ran in its place. A field that started empty and
      // stayed so is not given.
      const empty =
        f.value !== undefined && !inputText(f.value).trim()
          ? f.value
          : f.text.trim() && !f.secret
            ? emptyValue(f.type)
            : undefined;
      if (empty !== undefined) inputs[f.name] = empty;
      continue;
    }
    const r = fieldValue(f, text);
    if ('error' in r) return { error: `${f.name}: expected ${r.error}`, field: f.name };
    inputs[f.name] = r.value;
  }
  return { inputs };
}

/**
 * The inputs to count the hosts with while the dialog is filled in (AFD-91): every field that
 * reads, the others left out. Only a host list that does not read holds the count back, since the
 * hosts come from the host lists. Round 2 (S5): with another required input still empty, the
 * dialog kept "devices is required" from when it opened, and Run disabled, after devices was set.
 */
export function checkInputs(
  fields: readonly LaunchField[],
  texts: Record<string, string>,
): { inputs: Record<string, unknown> } | { error: string; field: string } {
  const inputs: Record<string, unknown> = {};
  for (const f of fields) {
    const r = readFields([f], texts);
    if ('inputs' in r) Object.assign(inputs, r.inputs);
    else if (f.type === 'host_list') return r;
  }
  return { inputs };
}

/** A run as the dialog starts it: its fields, the inventory's groups, the facts for the start values. */
export interface LaunchPlan {
  /** Single-use and kept by the host (10 minutes): only Run in this dialog skips the prompts. */
  token: string;
  mode: 'check' | 'real';
  flow: string;
  fields: LaunchField[];
  /** The inventory's groups, offered for host lists. */
  groups: string[];
  /** AFD-95: each group's host count and first hosts, so a group shows what it holds (S2). */
  groupHosts?: Record<string, { count: number; hosts: string[] }>;
  facts?: LaunchFacts;
  /** Why there are no facts (the targets do not read, nothing matches, no answer). */
  factsError?: string;
  /** Ask for the vault password in the dialog. */
  vault: boolean;
  environment: string;
  /** AFD-257: the inventory the run reads: the setting, or what ansible.cfg names. */
  inventory?: string;
  /** AFD-300: the host keeps these inputs as an operation (Ansible Flow Server). */
  canSave?: boolean;
  /**
   * AFD-355: per input, where it goes in one line (the steps that read it, its default, what it
   * wins over), as the host's own launch form says it.
   */
  origins?: Record<string, string>;
  /**
   * AFD-346: the host runs step by step: the dialog offers it, chosen when `on` (Run Step by
   * Step). Absent: not offered (a server's pages, AFS-177).
   */
  steps?: {
    on: boolean;
    /** ADR-0040: Run ▾ › Debug: the run is a debug run (Run says Debug). */
    debug?: boolean;
  };
  /**
   * AFD-445: what a check run cannot promise. `steps`: steps set to run for real in a check, and
   * role or playbook steps whose tasks are ("key (role x: check_mode: false)"). `unchecked`: role
   * and playbook steps whose tasks the host could not read.
   */
  realInCheck?: { steps: string[]; unchecked: string[] };
  /**
   * AFD-438: the host is connected to Ansible Flow Server: a check dialog offers Check My Work on
   * Server. `environment`: the server environment the work runs in (absent: the launch
   * configuration's).
   */
  server?: { environment?: string };
}

/**
 * The dialog's Inventory line: the setting, else the sources the inventory answered with, else
 * what the folder's ansible.cfg names (AFD-385: a dialog that opens before it has hosts knows no
 * sources yet, and said Ansible's default while the run read the ansible.cfg one), else Ansible's
 * own default.
 */
export function inventoryLine(
  setting: string | undefined,
  sources: readonly string[] | undefined,
  ansibleCfg: string | undefined,
): string {
  if (setting) return setting;
  const named = ansibleCfg ? defaultInventory(ansibleCfg) : [];
  const cfg = named.length ? `${named.join(', ')} (from ansible.cfg)` : undefined;
  // AFD-406: the sources are absolute paths: the ones ansible.cfg names are said as it names them.
  const ofCfg = (s: string) =>
    named.some((n) => s.replaceAll('\\', '/').endsWith(`/${n.replace(/^\.\//, '')}`));
  if (sources?.length) return cfg && sources.every(ofCfg) ? cfg : sources.join(', ');
  if (cfg) return cfg;
  return "Ansible's default (/etc/ansible/hosts, unless an ansible.cfg names one)";
}

/** A target the run touches beyond the flow targets: nodes with an inventory_target (AFD-14). */
export interface TargetUse {
  /** The pattern with flow inputs filled in; undefined when it needs Jinja beyond that. */
  pattern?: string;
  declared: string;
  nodes: string[];
  /** Those steps are passed over when none of it is in the run (`target_optional`). */
  optional?: true;
  /** AFD-587: a host those steps are delegated to, by name. */
  delegated?: true;
  /** AFD-592: the hosts a playbook of those steps names itself. */
  playbook?: true;
  count?: number;
  prod: string[];
}

/** What a run would touch, as the host found it in the inventory just now. */
export interface LaunchFacts {
  sources: string[];
  count: number;
  hosts: string[];
  unknown: string[];
  uses: TargetUse[];
  /** Production-looking groups and hosts, the targets' and the inventory_targets' together. */
  prod: string[];
  vault: boolean;
  environment: string;
  /**
   * AFD-584: digests of how the hosts are reached, by variable: the same names can have other addresses. Kept by
   * the host and never sent on: variable files with passwords in them count too.
   */
  state?: Record<string, string>;
}

/** Confirmation lines for the targets: pattern, host count and the nodes that run there. */
export function targetLines(uses: TargetUse[]): string[] {
  return uses.map((u) => {
    const where = u.nodes.map((k) => `[${k}]`).join(', ');
    if (u.delegated)
      return `Also on ${u.pattern ?? `${u.declared}, resolved at run time`}, delegated to by ${where}${
        u.count === 0 ? ': not in the inventory, so reached by this name' : ''
      }`;
    if (u.playbook)
      return `Also on ${u.pattern ?? u.declared}${
        u.count === undefined ? ', resolved at run time' : `: ${hostsWord(u.count)}`
      }, the hosts the playbook of ${where} names itself`;
    const hosts =
      u.count === undefined
        ? 'resolved at run time'
        : u.count === 0
          ? u.optional
            ? 'matches no host in the inventory, so those nodes are passed over (check the name)'
            : 'matches no host, so those nodes fail every arriving host'
          : hostsWord(u.count);
    return `Also on inventory_target ${u.pattern ?? u.declared}: ${hosts} (${where})`;
  });
}

/** Hosts the run's inventory_targets add. */
export const extraHosts = (f: LaunchFacts) =>
  f.uses.reduce((n, u) => n + ((!u.delegated && !u.playbook && u.count) || 0), 0);

/** The real-run question: the same words in the modal and the dialog. */
export function realRunQuestion(flowName: string, f: LaunchFacts): string {
  const extra = extraHosts(f);
  return `Run "${flowName}" for real on ${hostsWord(f.count)}${extra ? ` and ${extra} inventory_target ${extra === 1 ? 'host' : 'hosts'}` : ''}?`;
}

/** The real-run confirmation's lines (the modal's detail, the dialog's facts). */
export function realRunLines(f: LaunchFacts): string[] {
  const shown = f.hosts.slice(0, 8).join(', ') + (f.count > 8 ? ', …' : '');
  return [
    'This is not check mode: bound nodes change the devices.',
    `Inventory: ${f.sources.join(', ')}`,
    `Hosts: ${f.count} (${shown})`,
    f.unknown.length ? `Not in the inventory: ${f.unknown.join(', ')}` : '',
    ...targetLines(f.uses),
    f.prod.length
      ? `Production-looking: ${f.prod.slice(0, 8).join(', ')}`
      : 'No production-looking groups or hosts',
    `Environment: ${f.environment}`,
  ].filter(Boolean);
}

/**
 * Whether the facts at launch are those the dialog showed (AFD-82): otherwise the person has not
 * seen what the run will touch, and the dialog shows them again before anything runs.
 */
export function sameFacts(a: LaunchFacts, b: LaunchFacts): boolean {
  const key = (f: LaunchFacts) =>
    JSON.stringify([
      f.count,
      [...f.hosts].sort(),
      [...f.unknown].sort(),
      [...f.prod].sort(),
      f.uses.map((u) => [u.pattern ?? u.declared, u.count ?? null]),
      f.environment,
      // AFD-584: the same names in another file are other hosts, with other variables.
      f.sources,
      Object.entries(f.state ?? {}).sort(([x], [y]) => (x < y ? -1 : 1)),
    ]);
  return key(a) === key(b);
}

/**
 * AFD-584: a person takes a while to answer, and a branch can be switched meanwhile. The facts read
 * again after a question until they are those last agreed to; `ask` shows other ones, and without
 * it they are not agreed to.
 */
export async function agreedFacts(
  shown: LaunchFacts,
  read: () => Promise<{ ok: true; facts: LaunchFacts } | { ok: false; error: string }>,
  ask?: (facts: LaunchFacts) => Promise<boolean>,
): Promise<{ facts: LaunchFacts } | { error: string } | 'changed' | 'cancelled'> {
  let facts = shown;
  for (;;) {
    let now = await read();
    if (!now.ok) return { error: now.error };
    if (sameFacts(facts, now.facts)) return { facts: now.facts };
    if (sameFacts({ ...facts, state: undefined }, { ...now.facts, state: undefined })) {
      // An inventory can name a new key file or socket at each read: what differs between two reads
      // in a row is nothing to agree to, and asking would never end.
      const again = await read();
      if (!again.ok) return { error: again.error };
      const [one = {}, two = {}] = [now.facts.state, again.facts.state];
      const as = (f: LaunchFacts) => ({
        ...f,
        state: Object.fromEntries(
          Object.entries(f.state ?? {}).filter(([name]) => one[name] === two[name]),
        ),
      });
      if (sameFacts(as(facts), as(again.facts))) return { facts: again.facts };
      now = again;
    }
    if (!ask) return 'changed';
    facts = now.facts;
    if (!(await ask(facts))) return 'cancelled';
  }
}

/**
 * The hosts and groups a run targets: the value of the flow's targets input (the host_list input
 * marked `targets`, else the first host_list input).
 */
export function targetsOf(doc: FlowDocument, inputs: Record<string, unknown>): string[] {
  const lists = Object.entries(doc.flow.inputs ?? {}).filter(([, f]) => f?.type === 'host_list');
  const name = (lists.find(([, f]) => f.targets) ?? lists[0])?.[0];
  const value = name ? inputs[name] : undefined;
  return Array.isArray(value) ? value.map(String) : [];
}
