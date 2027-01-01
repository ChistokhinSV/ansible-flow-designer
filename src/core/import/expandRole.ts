// Expand into Subflow (AFD-293): a step bound to a role becomes a subflow of the role's work, so each
// part gets its own ports and routing. A role whose main only includes task files keeps running as
// the role: a step per file (include_role tasks_from), as import does. Any other role is copied: a
// step per task, read as import reads a playbook, its handlers as notify links (AFD-292), its
// defaults and vars (and the values the step passed) as the subflow's inputs, and its templates and
// files written from the repository root (AFD-291). The host reads the files; the command
// (expandRole) puts the subflow in the step's place.
// AFD-566: a step bound to a playbook too. Ansible imports a playbook whole: a host that fails in it
// is out of the run, and the run ends when all of them do. As steps, each failure has its own way.

import type { IdFactory } from '../flow/ids';
import type { Contract, Edge, Expansion, FlowDocument, FlowNode, SubflowBody } from '../flow/types';
import { walkNodes } from '../flow/walk';
import { flatPlays, importPlaybook } from './playbook';
import {
  dirname,
  isMapping,
  join,
  normalize,
  parseAnsible,
  repeatedNotes,
  type SourceIO,
} from './read';
import type { ImportResult } from './result';
import { VAULT } from './secrets';
import {
  mergeKeywords,
  type PlaybookForm,
  type ReadOptions,
  type RoleForm,
  readPlaybook,
} from './source';

/** What a host hands the expandRole command: the subflow to put in place and where it came from. */
export interface RoleExpansion {
  source?: Pick<FlowNode, 'subflow' | 'inputs' | 'intent'>;
  expanded?: Expansion;
  notes: string[];
  error?: string;
  /**
   * AFD-436: variables the role's tasks read that neither the role nor the step sets, sorted. A
   * host that knows the repository's variables says which of them it sets (`expansionNotes`).
   */
  unknown?: string[];
}

/** The role folders that shape an expansion; a change to any file in them is a change to the role. */
export const ROLE_PARTS = ['tasks', 'handlers', 'defaults', 'vars'] as const;

/** FNV-1a of the role's files (paths relative to the role folder, sorted). */
export function roleFingerprint(files: { path: string; text: string }[]): string {
  const text = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\n${f.text}`)
    .join('\n\u0000\n');
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const MAX_FILES = 500;

/** The role's YAML files under ROLE_PARTS, read through the host. */
export async function roleFiles(
  io: SourceIO,
  dir: string,
): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  const walk = async (rel: string, depth: number) => {
    if (depth > 6 || out.length >= MAX_FILES) return;
    for (const e of await io.list(join(dir, rel))) {
      const path = `${rel}/${e.name}`;
      if (e.dir) await walk(path, depth + 1);
      else if (/\.ya?ml$/.test(e.name)) {
        const text = await io.read(join(dir, path));
        if (text !== undefined) out.push({ path, text });
      }
    }
  };
  for (const part of ROLE_PARTS) await walk(part, 0);
  return out;
}

const VIRTUAL = '.afd-expand-role.yml';

/** The host's files with one more: the playbook the expansion reads. */
function withFile(io: SourceIO, path: string, text: string): SourceIO {
  return {
    read: (p) => (normalize(p) === path ? Promise.resolve(text) : io.read(p)),
    list: (d) => io.list(d),
    exists: (p) =>
      normalize(p) === path
        ? Promise.resolve(true)
        : io.exists
          ? io.exists(p)
          : io.read(p).then((t) => t !== undefined),
  };
}

/** A YAML file's text under a key of the virtual play, indented; empty when it holds nothing. */
export function nested(text: string | undefined, indent: string): string {
  if (!text) return '';
  const lines = text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .filter((l) => !/^(---|\.\.\.)\s*$/.test(l) && !l.startsWith('%'));
  return lines.map((l) => (l ? indent + l : l)).join('\n');
}

const readText = async (io: SourceIO, base: string) =>
  (await io.read(`${base}.yml`)) ?? (await io.read(`${base}.yaml`));

/**
 * AFD-436: a role's defaults or vars: `main.yml`, or every YAML file of a `main/` folder in name
 * order, as Ansible reads them (a later file's value wins: YAML's last key, said by the parser
 * only as a duplicate, so the earlier lines of a repeated name are dropped here).
 */
async function readVars(io: SourceIO, base: string): Promise<string | undefined> {
  const one = await readText(io, base);
  if (one !== undefined) return one;
  const files = (await io.list(base))
    .filter((e) => !e.dir && /\.ya?ml$/.test(e.name))
    .map((e) => e.name)
    .sort();
  const merged: Record<string, unknown> = {};
  for (const name of files) {
    const text = await io.read(join(base, name));
    const value = text === undefined ? undefined : parseAnsible(text).value;
    if (value && typeof value === 'object' && !Array.isArray(value)) Object.assign(merged, value);
  }
  const names = Object.keys(merged);
  if (!names.length) return undefined;
  return names.map((k) => `${JSON.stringify(k)}: ${JSON.stringify(merged[k])}`).join('\n');
}

/**
 * The repository folder of a role, as a play at the repository root finds it (roles/, then
 * roles_path), and whether its main only includes task files (`split`). Undefined for a role
 * that is not in the repository (a collection's).
 */
export async function roleFolder(
  io: SourceIO,
  ref: string,
  opts: ReadOptions = {},
): Promise<{ dir: string; split: boolean } | undefined> {
  const finder = withFile(
    io,
    VIRTUAL,
    `- hosts: all\n  roles:\n    - role: ${JSON.stringify(ref)}\n`,
  );
  const found = await readPlaybook(finder, VIRTUAL, opts);
  const play = found.playbook?.plays[0];
  const form = play?.kind === 'play' ? (play.roles[0] as RoleForm | undefined) : undefined;
  return form?.dir ? { dir: form.dir, split: !!form.split } : undefined;
}

/** `{{ name }}` and nothing else: the name. */
const WHOLE_VAR = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/;

/**
 * The subflow a role step expands into. `step` is the role step (or an expanded subflow being
 * updated: its `expanded_from.step`); `newId` mints the IDs of the steps (the command copies them
 * again).
 */
export async function expandRoleSource(
  io: SourceIO,
  step: Pick<FlowNode, 'key'> & { impl: FlowNode['impl']; inputs?: FlowNode['inputs'] },
  newId: IdFactory,
  opts: ReadOptions = {},
): Promise<RoleExpansion> {
  const impl = step.impl;
  if (impl?.kind === 'playbook') return expandPlaybookSource(io, step, newId, opts);
  if (impl?.kind !== 'role')
    return { notes: [], error: 'The step is not bound to a role or a playbook' };
  const params = impl.params ?? {};
  if (params.tasks_from !== undefined)
    return {
      notes: [],
      error: `The step runs one task file of ${impl.ref} (tasks_from): there is nothing to expand`,
    };
  // Where the role is, as a play at the repository root finds it (roles/, then roles_path).
  const finder = withFile(
    io,
    VIRTUAL,
    `- hosts: all\n  roles:\n    - role: ${JSON.stringify(impl.ref)}\n`,
  );
  const found = await readPlaybook(finder, VIRTUAL, opts);
  const play = found.playbook?.plays[0];
  const form = play?.kind === 'play' ? (play.roles[0] as RoleForm | undefined) : undefined;
  if (!form?.dir)
    return {
      notes: [],
      error: `Role ${impl.ref} is not in the repository (a role of a collection cannot be expanded)`,
    };
  const dir = form.dir;
  const source = roleFingerprint(await roleFiles(io, dir));
  const keywords = impl.keywords ?? {};
  if (form.split) {
    const result = importPlaybook(found.playbook ?? { path: VIRTUAL, plays: [] }, {
      key: step.key,
      newId,
      generatedDir: 'flows/expand/generated',
    });
    const sub = result.doc.nodes.find((n) => n.type === 'subflow' && n.subflow);
    if (!sub?.subflow) return { notes: result.notes, error: `Role ${impl.ref} read as no steps` };
    // What the step passed and its keywords reach every task file, as they reached the role.
    for (const n of walkNodes(sub.subflow.nodes)) {
      if (n.impl?.kind !== 'role') continue;
      n.impl.params = { ...params, ...n.impl.params };
      const kw = mergeKeywords(keywords, n.impl.keywords ?? {});
      if (Object.keys(kw).length) n.impl.keywords = kw;
    }
    clean(sub.subflow);
    return {
      source: { subflow: sub.subflow, intent: `Runs role ${impl.ref}, one step per task file` },
      expanded: { role: impl.ref, dir, mode: 'files', source },
      notes: [],
    };
  }

  // A copy of each task: the role's main, handlers and variables in a play next to its tasks, so
  // includes and files resolve as they do in the role.
  const tasksText = await readText(io, `${dir}/tasks/main`);
  if (tasksText === undefined)
    return { notes: [], error: `Role ${impl.ref} has no tasks/main.yml` };
  const tasks = parseAnsible(tasksText);
  if (tasks.error || !Array.isArray(tasks.value))
    return { notes: [], error: `${dir}/tasks/main.yml is not a list of tasks` };
  const handlersText = await readText(io, `${dir}/handlers/main`);
  const defaultsText = await readVars(io, `${dir}/defaults/main`);
  const varsText = await readVars(io, `${dir}/vars/main`);
  const passed = Object.entries(params)
    .map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`)
    .join('\n');
  const vars = [
    isMap(defaultsText) ? nested(defaultsText, '    ') : '',
    isMap(varsText) ? nested(varsText, '    ') : '',
    passed,
  ]
    .filter(Boolean)
    .join('\n');
  // The roles it depends on run before its tasks: steps of their own before the copy.
  const meta = parseAnsible((await readText(io, `${dir}/meta/main`)) ?? '').value;
  const needs = isMapping(meta) && Array.isArray(meta.dependencies) ? meta.dependencies : [];
  let hidden = false;
  const seen = (_: string, v: unknown) => {
    if (v === VAULT) hidden = true;
    return v;
  };
  const roles = needs.map((d) => `    - ${JSON.stringify(d, seen)}`);
  if (hidden)
    return {
      notes: [],
      error: `${dir}/meta/main.yml gives a role it depends on a vaulted value: a copy cannot keep it`,
    };
  const handlers = isList(handlersText) ? nested(handlersText, '    ') : '';
  const text = [
    `- name: ${JSON.stringify(impl.ref)}`,
    '  hosts: all',
    '  gather_facts: false',
    ...(vars ? ['  vars:', vars] : []),
    ...(roles.length ? ['  roles:', ...roles] : []),
    '  tasks:',
    nested(tasksText, '    '),
    ...(handlers ? ['  handlers:', handlers] : []),
    '',
  ].join('\n');
  const path = `${dir}/tasks/${VIRTUAL}`;
  const read = await readPlaybook(withFile(io, path, text), path, opts);
  if (!read.playbook?.plays.length)
    return { notes: read.notes, error: `Role ${impl.ref} could not be read` };
  const result = importPlaybook(
    read.playbook,
    { key: step.key, newId, generatedDir: 'flows/expand/generated', allInputs: true },
    read.notes,
  );
  const { body, inputs } = copyOf(result, step, params);
  if (!body.nodes?.length)
    return { notes: result.notes, error: `Role ${impl.ref} has no tasks to copy` };
  for (const n of walkNodes(body.nodes)) {
    if ((n.impl?.kind === 'module' || n.impl?.kind === 'role') && Object.keys(keywords).length) {
      const kw = mergeKeywords(keywords, n.impl.keywords ?? {});
      if (Object.keys(kw).length) n.impl.keywords = kw;
    }
  }
  const notes = [
    ...repeatedNotes(`${dir}/tasks/main.yml`, tasks),
    ...repeatedNotes(
      `${dir}/handlers/main.yml`,
      parseAnsible(handlers ? (handlersText ?? '') : ''),
    ),
    ...result.notes.filter((n) => !n.includes(VIRTUAL)),
  ];
  if (varsText && isMap(varsText))
    notes.push(
      `The variables in ${dir}/vars are inputs of the subflow now: inventory and group_vars can set them, which they could not in the role.`,
    );
  return {
    source: {
      subflow: body,
      ...(Object.keys(inputs).length ? { inputs } : {}),
      intent: `A copy of role ${impl.ref}, one step per task`,
    },
    expanded: { role: impl.ref, dir, mode: 'tasks', source },
    notes,
    ...(result.unknown?.length ? { unknown: result.unknown } : {}),
  };
}

/** The imported steps as a subflow of the flow: its level, and the inputs they read from it. */
function copyOf(
  result: ImportResult,
  step: Pick<FlowNode, 'key' | 'inputs'>,
  params: Record<string, unknown>,
): { body: SubflowBody; inputs: Contract } {
  const body = levelOf(result.doc);
  // Flow inputs of the copy are the subflow's inputs: steps read them from the subflow.
  // The import's hosts input is the flow's business, not the subflow's.
  const inputs: Contract = Object.fromEntries(
    Object.entries(structuredClone(result.doc.flow.inputs ?? {})).filter(
      ([, f]) => f?.type !== 'host_list',
    ),
  );
  // AFD-430: a value the step passed that is one of its own inputs, whole (`{{ token }}`), is that
  // input's value: the subflow's input takes it from where the step's input does. Read as a play
  // variable it was a text default, never rendered (or, for a secret-looking name, required with
  // no source at all).
  for (const [name, value] of Object.entries(params)) {
    const read = typeof value === 'string' ? WHOLE_VAR.exec(value.trim())?.[1] : undefined;
    const from = read ? step.inputs?.[read] : undefined;
    if (!from?.from) continue;
    inputs[name] = {
      type: from.type ?? inputs[name]?.type ?? 'string',
      ...(from.default !== undefined ? { default: from.default } : {}),
      from: from.from,
      ...(inputs[name]?.description ? { description: inputs[name].description } : {}),
    };
  }
  for (const n of walkNodes(body.nodes)) {
    // A template reads the role's variables where the import cannot see them.
    if (n.impl?.kind === 'module' && /(^|\.)(win_)?template$/.test(n.impl.ref))
      for (const [name, f] of Object.entries(inputs))
        if (!n.inputs?.[name])
          n.inputs = { ...n.inputs, [name]: { type: f.type, from: `${step.key}.${name}` } };
    for (const side of ['inputs', 'outputs'] as const)
      for (const f of Object.values(n[side] ?? {}))
        if (f?.from?.startsWith('flow.')) f.from = `${step.key}.${f.from.slice(5)}`;
  }
  clean(body);
  return { body, inputs };
}

/** The hosts that arrive, as the generated code hands them to a playbook. */
const ARRIVING = '{{ afd_hosts }}';
/** The same as a playbook may write it, also with what it runs on when nobody hands it hosts. */
const ARRIVE = /^\{\{-?\s*afd_hosts\s*(\|\s*default\([^()]*\)\s*)?-?\}\}$/;

/**
 * AFD-566: the subflow a playbook step expands into: its plays as an import reads them, those on
 * `afd_hosts` on the hosts that arrive and any other on its own hosts. What the import could only
 * say in a note, and would change which hosts or values the work gets, is refused here: nobody
 * asked for another playbook.
 */
async function expandPlaybookSource(
  io: SourceIO,
  step: Pick<FlowNode, 'key'> & { impl: FlowNode['impl']; inputs?: FlowNode['inputs'] },
  newId: IdFactory,
  opts: ReadOptions,
): Promise<RoleExpansion> {
  const ref = step.impl?.ref ?? '';
  const refused = (why: string, notes: string[] = []): RoleExpansion => ({
    notes,
    error: `Playbook ${ref} cannot be expanded: ${why}`,
  });
  if (/\{[{%]/.test(ref)) return refused('its path is known only when the flow runs');
  const path = normalize(ref);
  const read = await readPlaybook(io, path, opts);
  const book = read.playbook;
  if (!book?.plays.length) return refused(read.notes[0] ?? 'it has no plays', read.notes);
  const why = (await otherwise(io, book)) ?? undefined;
  if (why) return refused(why);

  const params = step.impl?.params ?? {};
  // What the step gives the playbook wins over the vars of its plays, as the vars of an import do.
  // An input without a value yet is named too, so the steps that read it take it from the subflow.
  const given = {
    ...Object.fromEntries(Object.entries(step.inputs ?? {}).map(([k, f]) => [k, f?.default ?? ''])),
    ...params,
  };
  for (const play of flatPlays(book)) {
    play.vars = { ...play.vars, ...structuredClone(given) };
    if (ARRIVE.test(play.hosts.trim())) play.hosts = ARRIVING;
  }
  const result = importPlaybook(
    book,
    {
      key: step.key,
      newId,
      generatedDir: 'flows/expand/generated',
      allInputs: true,
      arriving: ARRIVING,
    },
    read.notes,
  );
  const { body, inputs } = copyOf(result, step, params);
  if (/\bafd_hosts\b/.test(JSON.stringify(body)))
    return refused('its tasks read afd_hosts, which only a playbook step has');
  if (!body.nodes?.length) return refused('it has no tasks', result.notes);
  const files = [path, ...read.files.filter((f) => f !== path && !/(^|\/)roles\//.test(f)).sort()];
  return {
    source: {
      subflow: body,
      ...(Object.keys(inputs).length ? { inputs } : {}),
      intent: `A copy of playbook ${path}, one step per task`,
    },
    expanded: { playbook: path, files, mode: 'tasks', source: await playbookSource(io, files) },
    notes: result.notes,
    ...(result.unknown?.length ? { unknown: result.unknown } : {}),
  };
}

const playbookSource = async (io: SourceIO, files: readonly string[]) =>
  roleFingerprint(
    await Promise.all(files.map(async (path) => ({ path, text: (await io.read(path)) ?? '' }))),
  );

/** Why the steps of a playbook would not do what the playbook does; undefined when they would. */
async function otherwise(io: SourceIO, book: PlaybookForm): Promise<string | undefined> {
  const folder = dirname(book.path);
  const beside = await io.list(folder);
  const vars = beside.find((e) => e.dir && /^(group|host)_vars$/.test(e.name));
  // Ansible reads them for an inventory in the same folder too, and the flow has that one.
  const inventory = beside.some((e) => !e.dir && /^(hosts|inventory)[^/]*$|\.ini$/i.test(e.name));
  if (vars && !inventory)
    return `it reads ${join(folder, vars.name)}, which the steps of a flow do not see. Put those variables beside the inventory first`;
  for (const play of book.plays) {
    if (play.kind === 'import_playbook') {
      if (!play.playbook) return `${play.file} could not be read (${play.missing ?? 'not found'})`;
      const keywords = Object.keys(play.keywords).filter((k) => k !== 'name');
      if (keywords.length)
        return `it imports ${play.file} with ${keywords.join(', ')}, which its steps would not have`;
      const inner = await otherwise(io, play.playbook);
      if (inner) return inner;
      continue;
    }
    if (play.batches)
      return `its play "${play.name}" runs in batches of several sizes (${play.batches}). A flow has one size, and its steps would run on all hosts at once`;
    if (play.hosts.includes('afd_hosts') && !ARRIVE.test(play.hosts.trim()))
      return `its play "${play.name}" runs on ${play.hosts}, and a flow cannot combine the hosts that arrive with others`;
  }
  return undefined;
}

const isMap = (text: string | undefined) => {
  if (!text) return false;
  const v = parseAnsible(text).value;
  return !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0;
};
const isList = (text: string | undefined) => {
  if (!text) return false;
  const v = parseAnsible(text).value;
  return Array.isArray(v) && v.length > 0;
};

/** Imported steps carry where they came from (AFD-61); a copy of a role is no import. */
function clean(body: SubflowBody): void {
  for (const n of walkNodes(body.nodes)) delete n.origin;
}

/**
 * The imported play's top level as a subflow's level: start's wire is the entry, wires into the
 * success end leave through ok_hosts, those into the failed end through failed_hosts.
 */
function levelOf(doc: FlowDocument): SubflowBody {
  const ends = new Map(
    doc.nodes.filter((n) => n.type === 'start' || n.type === 'end').map((n) => [n.id, n] as const),
  );
  const nodes = doc.nodes.filter((n) => !ends.has(n.id));
  const edges: Edge[] = [];
  let entry: string | undefined;
  const outputs: Record<string, { node: string; port: string }[]> = {};
  for (const e of doc.edges) {
    const from = ends.get(e.from.node);
    const to = ends.get(e.to.node);
    if (from?.type === 'start') {
      if (!to) entry ??= e.to.node;
      continue;
    }
    if (to?.type === 'end') {
      const port = to.outcome === 'failed' ? 'failed_hosts' : 'ok_hosts';
      outputs[port] = [...(outputs[port] ?? []), { node: e.from.node, port: e.from.port }];
      continue;
    }
    if (!from && !to) edges.push(e);
  }
  const annotations = (doc.annotations ?? []).filter((a) => !a.on || !ends.has(a.on));
  return {
    nodes,
    ...(edges.length ? { edges } : {}),
    ...(annotations.length ? { annotations } : {}),
    ...(entry || Object.keys(outputs).length
      ? {
          boundary: {
            ...(entry ? { in: entry } : {}),
            ...(Object.keys(outputs).length ? { outputs } : {}),
          },
        }
      : {}),
  };
}

/** The start of the import's note on variables nothing sets (playbook.ts). */
export const UNKNOWN_NOTE = 'Read but not set in the playbook';

/**
 * AFD-436: the expansion's notes as a host that knows the repository's variables says them. The
 * import cannot see the inventory, so its note calls every name the tasks read from group_vars an
 * unknown variable; `setBy` says where the repository sets a name (undefined: nowhere it knows).
 */
export function expansionNotes(
  notes: readonly string[],
  unknown: readonly string[],
  setBy: (name: string) => string | undefined,
): string[] {
  const set = unknown.flatMap((n) => {
    const where = setBy(n);
    return where ? [`${n} (${where})`] : [];
  });
  if (!set.length) return [...notes];
  const left = unknown.filter((n) => !setBy(n));
  return [
    ...notes.filter((n) => !n.startsWith(UNKNOWN_NOTE)),
    `Read from the repository's variables: ${set.join(', ')}.`,
    ...(left.length
      ? [
          `Read but set by nothing in the repository: ${left.join(', ')}. The banner shows them as unknown variables.`,
        ]
      : []),
  ];
}
