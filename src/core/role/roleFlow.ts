// A role as a flow (AFD-447): a repository role opened on the canvas, edited, and saved back as the
// role's own files. The role stays the source: each step remembers the task it came from (its file
// and its place in that file's YAML), and Save patches only what changed there, so comments, key
// order and keys the flow does not know are kept, and other Ansible tools still see a role.
//
// What a role level is:
// - the top level runs tasks/main.yml, then the handlers of handlers/main.yml (steps marked
//   `notified`, as AFD-292 has them); every step's failed_hosts goes to the Failed end;
// - a block is a subflow of its tasks, with its rescue and always as subflows beside it;
// - a static include of one of the role's task files is a subflow of that file's tasks;
// - the role's defaults (defaults/main.yml) are the flow's inputs.
// What a role cannot hold (decisions, approvals, new subflows, wires that branch, a step bound to
// something else than a module) is refused at Save, saying why, and nothing is written.
import {
  Document,
  isMap,
  isScalar,
  isSeq,
  type Node,
  parseDocument,
  Scalar,
  type YAMLMap,
  YAMLSeq,
} from 'yaml';
import type { IdFactory } from '../flow/ids';
import { slugify, uniqueKey } from '../flow/ids';
import { RESERVED_KEYWORDS } from '../flow/keywords';
import { canonical } from '../flow/semantic';
import type {
  Contract,
  ContractType,
  Edge,
  FlowDocument,
  FlowNode,
  ImplBinding,
  SubflowBody,
} from '../flow/types';
import { isTaskKey, moduleArgs } from '../import/source';

/** A file of the role: its path inside the role folder (`tasks/main.yml`) and its text. */
export interface RoleFile {
  path: string;
  text: string;
}

/** A place in a file's YAML: the keys and indexes from the document's top. */
type At = (string | number)[];

/** Where a level's steps are written: a list of tasks in a file. */
export interface ListSpot {
  file: string;
  at: At;
}

/** What a subflow of a role level stands for. */
export type RolePart =
  | { kind: 'block' }
  /** The rescue or always tasks of the block `of` (a step ID): they ride with it in the YAML. */
  | { kind: 'rescue' | 'always'; of: string }
  /** The tasks of an included file of the role. */
  | { kind: 'include'; file: string };

/** How the steps of a role flow map onto the role's files; kept by the host between saves. */
export interface RoleMap {
  role: string;
  /** Step ID: where its task is (a map in a list). */
  steps: Record<string, ListSpot>;
  /** Subflow step ID: what it stands for. */
  parts: Record<string, RolePart>;
  /** The top level's two lists: tasks (`''`) and `handlers`. */
  lists: Record<string, ListSpot>;
  /** Steps written with `action:` or `local_action:`: their module is not rewritten in place. */
  actions: string[];
  /** The flow as it was read or last saved: Save compares the edited flow with it. */
  base: FlowDocument;
}

export interface RoleFlow {
  doc: FlowDocument;
  map: RoleMap;
  /** What was read but cannot be edited here, in words (an include in a loop, a defaults folder). */
  notes: string[];
}

export interface RoleSave {
  /** Files to write (changed only), with their new text. Empty when refused. */
  files: RoleFile[];
  /** Why nothing was written, one sentence each. */
  refused: string[];
  /** The map after the save, for the next one. */
  map?: RoleMap;
}

const TASK_FILES = ['tasks/main.yml', 'tasks/main.yaml'];
const HANDLER_FILES = ['handlers/main.yml', 'handlers/main.yaml'];
const DEFAULT_FILES = ['defaults/main.yml', 'defaults/main.yaml'];
const INCLUDES = new Set(['include_tasks', 'import_tasks', 'include']);
/** Keys of a task map that are fields of the step, not keywords. */
const OWN_KEYS = new Set(['name', 'register', 'notify', 'listen', 'block', 'rescue', 'always']);
/** Task keys the flow keeps in a step's settings. */
const SETTING_KEYS = ['tags', 'become', 'timeout', 'retries', 'delay', 'until'] as const;
type SettingKey = (typeof SETTING_KEYS)[number];

/** A task key's value as the step's setting (Ansible's whole seconds as a duration). */
function toSetting(key: SettingKey, value: unknown): unknown {
  if (key === 'tags') return Array.isArray(value) ? value.map(String) : [String(value)];
  if (key === 'timeout' && typeof value === 'number') return `${value}s`;
  return value;
}

/** A setting as the task key is written. */
function fromSetting(key: SettingKey, value: unknown): unknown {
  if (key === 'timeout' && typeof value === 'string') {
    const s = /^(\d+)s$/.exec(value.trim());
    if (s) return Number(s[1]);
  }
  return value;
}
const TOP = '';
const START = 'start';
const DONE = 'done';
const FAILED = 'failed';

const parse = (text: string) => parseDocument(text, { uniqueKeys: false, keepSourceTokens: true });
const plainKey = (k: unknown) => (isScalar(k) ? String(k.value) : String(k));
const shortModule = (m: string) => m.replace(/^ansible\.(builtin|legacy)\./, '');
const isPlain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));

/** A value as JSON for the flow: `!vault` text (a secret) reads as undefined. */
function yamlValue(node: unknown): unknown {
  if (isScalar(node)) return node.tag === '!vault' ? undefined : node.value;
  if (isMap(node) || isSeq(node)) return (node as Node).toJSON();
  return node;
}

const hasVault = (node: unknown): boolean => {
  if (isScalar(node)) return node.tag === '!vault';
  if (isMap(node)) return node.items.some((p) => hasVault(p.value));
  if (isSeq(node)) return node.items.some(hasVault);
  return false;
};

function typeOf(v: unknown): ContractType {
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number' && Number.isInteger(v)) return 'integer';
  if (Array.isArray(v)) return 'list';
  if (isPlain(v)) return 'dict';
  return 'string';
}

/** The file of a role the list names, from the files given (`.yml` or `.yaml`). */
const pick = (files: readonly RoleFile[], names: readonly string[]) =>
  names.map((n) => files.find((f) => f.path === n)).find(Boolean);

/** The literal task file a static include names, inside the role's tasks/ folder. */
function includedFile(
  task: YAMLMap,
  module: string,
  files: readonly RoleFile[],
): string | undefined {
  if (!INCLUDES.has(shortModule(module))) return undefined;
  if (task.items.some((p) => /^(loop|with_[a-z_]+)$/.test(plainKey(p.key)))) return undefined;
  const value = yamlValue(task.get(module, true));
  const name = typeof value === 'string' ? value : isPlain(value) ? value.file : undefined;
  if (typeof name !== 'string' || /{{|{%/.test(name)) return undefined;
  const path = `tasks/${name.trim().replace(/^\.\//, '')}`;
  return files.some((f) => f.path === path) ? path : undefined;
}

/** The module of a task map: its first key that is no task keyword. */
function moduleKey(task: YAMLMap): string | undefined {
  for (const p of task.items) {
    const k = plainKey(p.key);
    if (!isTaskKey(k)) return k;
  }
  return undefined;
}

class Reader {
  readonly nodes = new Map<string, FlowNode>();
  readonly map: Omit<RoleMap, 'base' | 'lists'>;
  readonly notes: string[] = [];
  private readonly taken = new Set<string>([START, DONE, FAILED]);
  private readonly expanded = new Set<string>();
  /** Task keys left in the YAML, unseen on the canvas. */
  readonly hidden = new Set<string>();
  /** Handler name (and listen topic) to its step key. */
  readonly handlerKeys = new Map<string, string>();

  constructor(
    role: string,
    private readonly files: readonly RoleFile[],
    private readonly docs: Map<string, Document>,
    private readonly newId: IdFactory,
  ) {
    this.map = { role, steps: {}, parts: {}, actions: [] };
  }

  private key(title: string): string {
    const k = uniqueKey(slugify(title, 'task'), this.taken);
    this.taken.add(k);
    return k;
  }

  /** The steps of one list of tasks, in order. */
  list(file: string, at: At): FlowNode[] {
    const seq = this.docs.get(file)?.getIn(at, true);
    if (!isSeq(seq)) return [];
    const out: FlowNode[] = [];
    seq.items.forEach((item, i) => {
      if (!isMap(item)) return;
      for (const n of this.item(item, file, [...at, i])) out.push(n);
    });
    return out;
  }

  private item(task: YAMLMap, file: string, at: At): FlowNode[] {
    const name = yamlValue(task.get('name', true));
    if (task.has('block')) {
      const title = typeof name === 'string' && name ? name : 'Block';
      const block = this.subflow(title, { kind: 'block' }, file, [...at, 'block']);
      this.map.steps[block.id] = { file, at };
      const out = [block];
      for (const kind of ['rescue', 'always'] as const)
        if (task.has(kind)) {
          const label = kind === 'rescue' ? 'Rescue' : 'Always';
          const part = this.subflow(`${label}: ${title}`, { kind, of: block.id }, file, [
            ...at,
            kind,
          ]);
          out.push(part);
        }
      return out;
    }
    const module = moduleKey(task) ?? '';
    const include = module ? includedFile(task, module, this.files) : undefined;
    if (include && !this.expanded.has(include)) {
      this.expanded.add(include);
      const title = typeof name === 'string' && name ? name : include;
      const sub = this.subflow(title, { kind: 'include', file: include }, include, []);
      this.map.steps[sub.id] = { file, at };
      return [sub];
    }
    const step = this.task(task, module, name);
    this.map.steps[step.id] = { file, at };
    if (task.has('action') || task.has('local_action')) this.map.actions.push(step.id);
    return [step];
  }

  private task(task: YAMLMap, module: string, name: unknown): FlowNode {
    const action = task.has('action') || task.has('local_action');
    const ref = action
      ? String(yamlValue(task.get(task.has('action') ? 'action' : 'local_action', true)) ?? '')
          .trim()
          .split(/\s+/)[0] || 'action'
      : module;
    const params = action
      ? {}
      : moduleArgs(module, yamlValue(task.get(module, true)), yamlValue(task.get('args', true)));
    const keywords: Record<string, unknown> = {};
    const settings: Record<string, unknown> = {};
    for (const p of task.items) {
      const k = plainKey(p.key);
      if (k === module || OWN_KEYS.has(k) || (k === 'args' && !action)) continue;
      if ((SETTING_KEYS as readonly string[]).includes(k)) {
        settings[k] = toSetting(k as SettingKey, yamlValue(p.value));
        continue;
      }
      // A key the flow models elsewhere and a role step cannot show (action, any_errors_fatal...)
      // stays in the YAML as it is: Save writes only what changed.
      if (RESERVED_KEYWORDS[k]) {
        this.hidden.add(k);
        continue;
      }
      keywords[k] = yamlValue(p.value);
    }
    const register = yamlValue(task.get('register', true));
    const impl: ImplBinding = {
      kind: 'module',
      ref,
      params: params as Record<string, unknown>,
      ...(typeof register === 'string' ? { register } : {}),
      ...(Object.keys(keywords).length ? { keywords } : {}),
    };
    const title = typeof name === 'string' && name ? name : shortModule(ref);
    const node: FlowNode = {
      id: this.newId(),
      key: this.key(title),
      type: 'task',
      title,
      status: 'implemented',
      impl,
      ...(Object.keys(settings).length ? { settings } : {}),
    };
    const notify = yamlValue(task.get('notify', true));
    const names = Array.isArray(notify) ? notify.map(String) : notify ? [String(notify)] : [];
    if (names.length) node.notify = names;
    this.nodes.set(node.id, node);
    return node;
  }

  private subflow(title: string, part: RolePart, file: string, at: At): FlowNode {
    const node: FlowNode = {
      id: this.newId(),
      key: this.key(title),
      type: 'subflow',
      title,
      status: 'implemented',
      subflow: { nodes: [] },
    };
    this.map.parts[node.id] = part;
    this.nodes.set(node.id, node);
    // The level's steps are read after its node, so its key comes first, as on the canvas.
    const steps = this.list(file, at);
    node.subflow = chained(steps, this.newId, this.map.parts);
    return node;
  }

  /** The handlers, marked as such; a notify by handler name reads as its key. */
  handlers(file: string): FlowNode[] {
    const steps = this.list(file, []);
    const doc = this.docs.get(file);
    steps.forEach((step) => {
      const at = this.map.steps[step.id]?.at;
      const task = at ? doc?.getIn(at, true) : undefined;
      const listen = isMap(task) ? yamlValue(task.get('listen', true)) : undefined;
      const topics = Array.isArray(listen) ? listen.map(String) : listen ? [String(listen)] : [];
      step.notified = topics.length ? { listen: topics } : {};
      this.handlerKeys.set(step.title, step.key);
    });
    return steps;
  }
}

/** The edges of a level whose steps run one after another, failures to its failed exit. */
function chained(
  steps: FlowNode[],
  newId: IdFactory,
  parts: Record<string, RolePart>,
): SubflowBody {
  const edges: Edge[] = [];
  const exits: Record<string, { node: string; port: string }[]> = {
    ok_hosts: [],
    failed_hosts: [],
  };
  const { chain, rescue, always } = shape(steps, parts);
  chain.forEach((n, i) => {
    const next = chain[i + 1];
    const a = always.get(n.id);
    const r = rescue.get(n.id);
    const after = (from: FlowNode) => {
      if (next) edges.push(edge(newId, from.id, 'ok_hosts', next.id));
      else exits.ok_hosts?.push({ node: from.id, port: 'ok_hosts' });
    };
    if (a) {
      edges.push(edge(newId, n.id, 'ok_hosts', a.id));
      after(a);
    } else after(n);
    if (r) {
      edges.push(edge(newId, n.id, 'failed_hosts', r.id));
      if (a) edges.push(edge(newId, r.id, 'ok_hosts', a.id));
      else after(r);
      exits.failed_hosts?.push({ node: r.id, port: 'failed_hosts' });
    } else exits.failed_hosts?.push({ node: n.id, port: 'failed_hosts' });
    if (a) exits.failed_hosts?.push({ node: a.id, port: 'failed_hosts' });
  });
  return {
    nodes: steps,
    ...(edges.length ? { edges } : {}),
    boundary: {
      ...(chain[0] ? { in: chain[0].id } : {}),
      outputs: Object.fromEntries(Object.entries(exits).filter(([, v]) => v.length)),
    },
  };
}

const edge = (newId: IdFactory, from: string, port: string, to: string): Edge => ({
  id: newId(),
  from: { node: from, port },
  to: { node: to, port: 'in' },
});

/** A level's steps in their order, with each block's rescue and always apart. */
function shape(steps: readonly FlowNode[], parts: Record<string, RolePart>) {
  const rescue = new Map<string, FlowNode>();
  const always = new Map<string, FlowNode>();
  const chain: FlowNode[] = [];
  for (const n of steps) {
    const p = parts[n.id];
    if (p?.kind === 'rescue') rescue.set(p.of, n);
    else if (p?.kind === 'always') always.set(p.of, n);
    else chain.push(n);
  }
  return { chain, rescue, always };
}

/** The role's files as a flow, and where each step's task is. */
export function roleAsFlow(
  role: string,
  files: readonly RoleFile[],
  newId: IdFactory,
): RoleFlow | { error: string } {
  const docs = new Map<string, Document>();
  for (const f of files) {
    if (!/\.ya?ml$/.test(f.path)) continue;
    const doc = parse(f.text);
    if (doc.errors.length)
      return { error: `${f.path} is not valid YAML: ${doc.errors[0]?.message.split('\n')[0]}` };
    docs.set(f.path, doc);
  }
  const tasks = pick(files, TASK_FILES);
  if (!tasks) return { error: `Role ${role} has no tasks/main.yml` };
  if (!isSeq(docs.get(tasks.path)?.contents))
    return { error: `${tasks.path} is not a list of tasks` };
  const reader = new Reader(role, files, docs, newId);
  const steps = reader.list(tasks.path, []);
  const handlerFile = pick(files, HANDLER_FILES);
  const handlers =
    handlerFile && isSeq(docs.get(handlerFile.path)?.contents)
      ? reader.handlers(handlerFile.path)
      : [];
  // A notify by a handler's name reads as its key; a topic stays as written.
  for (const n of reader.nodes.values())
    if (n.notify) n.notify = n.notify.map((name) => reader.handlerKeys.get(name) ?? name);

  if (reader.hidden.size)
    reader.notes.push(
      `Some tasks use ${[...reader.hidden].sort().join(', ')}: kept in the YAML as they are, not shown here.`,
    );
  const top = [...steps, ...handlers];
  const body = chained(top, newId, reader.map.parts);
  const start: FlowNode = { id: newId(), key: START, type: 'start', title: 'Start' };
  const done: FlowNode = { id: newId(), key: DONE, type: 'end', title: 'Done', outcome: 'success' };
  const failed: FlowNode = {
    id: newId(),
    key: FAILED,
    type: 'end',
    title: 'Failed',
    outcome: 'failed',
  };
  const edges: Edge[] = [...(body.edges ?? [])];
  const entry = body.boundary?.in;
  edges.push(edge(newId, start.id, 'ok_hosts', entry ?? done.id));
  for (const [port, exits] of Object.entries(body.boundary?.outputs ?? {}))
    for (const x of exits)
      edges.push(edge(newId, x.node, x.port, port === 'ok_hosts' ? done.id : failed.id));

  const inputs: Contract = {};
  const defaults = pick(files, DEFAULT_FILES);
  const vars = defaults ? docs.get(defaults.path)?.contents : undefined;
  if (isMap(vars))
    for (const p of vars.items) {
      const name = plainKey(p.key);
      if (hasVault(p.value)) inputs[name] = { type: 'string', required: true };
      else {
        const value = yamlValue(p.value);
        inputs[name] = { type: typeOf(value), ...(value !== null ? { default: value } : {}) };
      }
    }
  else if (files.some((f) => f.path.startsWith('defaults/main/')))
    reader.notes.push(
      'The defaults are in a defaults/main/ folder: they are not shown as inputs and cannot be changed here.',
    );

  const doc: FlowDocument = {
    schema_version: 2,
    flow: {
      id: newId(),
      key: slugify(role.split(/[./]/).pop() ?? role, 'role'),
      name: `Role ${role}`,
      version: 1,
      ...(Object.keys(inputs).length ? { inputs } : {}),
    },
    nodes: [start, ...top, done, failed],
    edges,
  };
  const map: RoleMap = {
    ...reader.map,
    lists: {
      [TOP]: { file: tasks.path, at: [] },
      handlers: { file: handlerFile?.path ?? 'handlers/main.yml', at: [] },
    },
    base: structuredClone(doc),
  };
  return { doc, map, notes: reader.notes };
}

// ---- Save ----------------------------------------------------------------------------------------

interface Level {
  /** The subflow step whose level this is, or TOP. */
  id: string;
  nodes: FlowNode[];
  edges: Edge[];
  entry?: string;
}

function levelsOf(doc: FlowDocument): Level[] {
  const out: Level[] = [];
  const start = doc.nodes.find((n) => n.type === 'start');
  const entry = doc.edges.find((e) => e.from.node === start?.id && e.from.port === 'ok_hosts');
  out.push({
    id: TOP,
    nodes: doc.nodes,
    edges: doc.edges,
    ...(entry ? { entry: entry.to.node } : {}),
  });
  const walk = (nodes: readonly FlowNode[]) => {
    for (const n of nodes)
      if (n.type === 'subflow' && n.subflow) {
        const b = n.subflow;
        out.push({
          id: n.id,
          nodes: b.nodes ?? [],
          edges: b.edges ?? [],
          ...(b.boundary?.in ? { entry: b.boundary.in } : {}),
        });
        walk(b.nodes ?? []);
      }
  };
  walk(doc.nodes);
  return out;
}

/** The steps of a level in the order they run, or why they do not run one after another. */
function orderOf(level: Level, parts: Record<string, RolePart>): FlowNode[] | string {
  const byId = new Map(level.nodes.map((n) => [n.id, n]));
  const okNext = new Map<string, string>();
  for (const e of level.edges) if (e.from.port === 'ok_hosts') okNext.set(e.from.node, e.to.node);
  const order: FlowNode[] = [];
  const seen = new Set<string>();
  let at = level.entry;
  while (at && byId.has(at) && !seen.has(at)) {
    seen.add(at);
    const n = byId.get(at) as FlowNode;
    if (n.type === 'end') break;
    const part = parts[n.id];
    if (part?.kind !== 'rescue' && part?.kind !== 'always') order.push(n);
    at = okNext.get(at);
  }
  const off = level.nodes.filter(
    (n) =>
      (n.type === 'task' || n.type === 'subflow') &&
      !seen.has(n.id) &&
      parts[n.id]?.kind !== 'rescue' &&
      parts[n.id]?.kind !== 'always',
  );
  if (off.length)
    return `${off.map((n) => `"${n.title}"`).join(', ')} ${off.length === 1 ? 'is' : 'are'} not on the path from the start: in a role, tasks run one after another`;
  return order;
}

/** What in the edited flow a role cannot hold. */
function refusals(edited: FlowDocument, map: RoleMap): string[] {
  const out: string[] = [];
  const base = new Map<string, FlowNode>();
  for (const l of levelsOf(map.base)) for (const n of l.nodes) base.set(n.id, n);
  for (const level of levelsOf(edited)) {
    // A step a role cannot hold is said once, not again as the path or the wires around it.
    const foreign = new Set<string>();
    for (const n of level.nodes) {
      if (n.type === 'start' || n.type === 'end') {
        if (level.id !== TOP) out.push(`"${n.title}": a role has no ${n.type} inside a block`);
        continue;
      }
      if (n.type === 'subflow') {
        if (!map.parts[n.id])
          out.push(
            `"${n.title}" is a new subflow: a role holds blocks and includes, which are made in its YAML`,
          );
        continue;
      }
      if (n.type !== 'task') {
        out.push(`"${n.title}" is a ${n.type}: a role has tasks only`);
        foreign.add(n.id);
        continue;
      }
      if (n.impl?.kind !== 'module' || !n.impl.ref)
        out.push(`"${n.title}" is not bound to a module: bind one, or delete the step`);
      if (n.notified && level.id !== TOP)
        out.push(
          `"${n.title}" is a handler inside a block or an included file: handlers are on the top level`,
        );
      const was = base.get(n.id);
      const actionTask =
        map.actions.includes(n.id) &&
        (!same(was?.impl?.ref, n.impl?.ref) || !same(was?.impl?.params, n.impl?.params));
      if (actionTask)
        out.push(
          `"${n.title}" is written with action: in the YAML: change its module or parameters there`,
        );
    }
    const order = foreign.size ? undefined : orderOf(level, map.parts);
    if (typeof order === 'string') out.push(order);
    // A failure goes to the Failed end (or the level's failed exit), or to the block's own rescue.
    const ids = new Set(level.nodes.map((n) => n.id));
    for (const e of level.edges) {
      if (e.from.port === 'ok_hosts' || !ids.has(e.to.node) || foreign.has(e.from.node)) continue;
      const to = level.nodes.find((n) => n.id === e.to.node);
      const part = to ? map.parts[to.id] : undefined;
      if (to?.type === 'end' && to.outcome === 'failed') continue;
      if (part?.kind === 'rescue' && part.of === e.from.node && e.from.port === 'failed_hosts')
        continue;
      const from = level.nodes.find((n) => n.id === e.from.node);
      out.push(
        `The ${e.from.port} wire of "${from?.title ?? e.from.node}" leads to "${to?.title ?? e.to.node}": in a role, a failing host stops (use a block with a rescue in the YAML for more)`,
      );
    }
  }
  for (const a of edited.annotations ?? [])
    if (!(map.base.annotations ?? []).some((b) => b.id === a.id)) {
      out.push('Notes and sections cannot be kept in a role: delete them before saving');
      break;
    }
  return [...new Set(out)];
}

/** The edited flow written into the role's files. */
export function flowToRole(
  edited: FlowDocument,
  map: RoleMap,
  files: readonly RoleFile[],
): RoleSave {
  const docs = new Map<string, Document>();
  for (const f of files) if (/\.ya?ml$/.test(f.path)) docs.set(f.path, parse(f.text));
  const refused = refusals(edited, map);
  if (refused.length) return { files: [], refused };

  const lists = map.lists;
  const base = new Map<string, FlowNode>();
  for (const l of levelsOf(map.base)) for (const n of l.nodes) base.set(n.id, n);
  const editedNodes = new Map<string, FlowNode>();
  for (const l of levelsOf(edited)) for (const n of l.nodes) editedNodes.set(n.id, n);
  const touched = new Set<string>();

  // Every task map as it is now, taken before any list changes (a step may move to another list).
  const maps = new Map<string, YAMLMap>();
  for (const [id, spot] of Object.entries(map.steps)) {
    const node = docs.get(spot.file)?.getIn(spot.at, true);
    if (isMap(node)) maps.set(id, node);
  }
  // Each level's list as it is now, by the level it is (blocks, rescues, always, files).
  const seqOf = new Map<string, { file: string; seq: YAMLSeq | undefined; at: At }>();
  const listAt = (id: string): ListSpot | undefined => {
    if (id === TOP) return lists[TOP];
    if (id === 'handlers') return lists.handlers;
    const part = map.parts[id];
    if (!part) return undefined;
    if (part.kind === 'include') return { file: part.file, at: [] };
    const owner = part.kind === 'block' ? id : part.of;
    const spot = map.steps[owner];
    return spot ? { file: spot.file, at: [...spot.at, part.kind] } : undefined;
  };
  for (const id of [TOP, 'handlers', ...Object.keys(map.parts)]) {
    const spot = listAt(id);
    if (!spot) continue;
    const node = docs.get(spot.file)?.getIn(spot.at, true);
    seqOf.set(id, { file: spot.file, seq: isSeq(node) ? node : undefined, at: spot.at });
  }

  // Names the steps notify: a handler's key is written as the handler's name (its title).
  const handlerNames = new Map<string, string>();
  for (const n of editedNodes.values()) if (n.notified) handlerNames.set(n.key, n.title);
  const baseHandlerNames = new Map<string, string>();
  for (const n of base.values()) if (n.notified) baseHandlerNames.set(n.key, n.title);

  const newLists = new Map<string, YAMLMap[]>();
  for (const level of levelsOf(edited)) {
    const order = orderOf(level, map.parts) as FlowNode[];
    const ids =
      level.id === TOP
        ? [
            [TOP, order.filter((n) => !n.notified)],
            ['handlers', order.filter((n) => n.notified)],
          ]
        : [[level.id, order]];
    for (const [listId, steps] of ids as [string, FlowNode[]][]) {
      const target = seqOf.get(listId);
      const file = target?.file ?? listAt(listId)?.file;
      if (!file) continue;
      const doc = docs.get(file) ?? new Document(new YAMLSeq());
      docs.set(file, doc);
      const items: YAMLMap[] = [];
      for (const step of steps) {
        let task = maps.get(step.id);
        if (!task) {
          task = doc.createNode({}) as YAMLMap;
          touched.add(file);
        }
        if (patchTask(doc, task, base.get(step.id), step, handlerNames, baseHandlerNames))
          touched.add(file);
        items.push(task);
      }
      const before = target?.seq?.items ?? [];
      if (before.length !== items.length || before.some((item, i) => item !== items[i]))
        touched.add(file);
      newLists.set(listId, items);
    }
  }
  // Lists change last: the task maps above were found by where they were.
  for (const [listId, items] of newLists) {
    const target = seqOf.get(listId);
    if (target?.seq) {
      // A blank line before a task belongs to its place in the list, not to the task: a moved task
      // takes the spacing of where it lands, and the file keeps its rhythm.
      const spaced = target.seq.items.map((item) => !!(item as Node).spaceBefore);
      const last = spaced.length > 1 ? (spaced[spaced.length - 1] ?? false) : false;
      items.forEach((item, i) => {
        item.spaceBefore = i < spaced.length ? spaced[i] : i > 0 && last;
      });
      target.seq.items = items;
    } else if (items.length) {
      const spot = listAt(listId);
      const doc = spot ? docs.get(spot.file) : undefined;
      if (!spot || !doc) continue;
      const seq = new YAMLSeq();
      seq.items = items;
      if (spot.at.length) doc.setIn(spot.at, seq);
      else doc.contents = seq;
      touched.add(spot.file);
    }
  }

  // Defaults: the flow's inputs.
  const defaults = pick(files, DEFAULT_FILES)?.path ?? 'defaults/main.yml';
  const before = map.base.flow.inputs ?? {};
  const after = edited.flow.inputs ?? {};
  if (!same(before, after)) {
    const doc = docs.get(defaults) ?? new Document({});
    docs.set(defaults, doc);
    if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as YAMLMap;
    const vars = doc.contents as YAMLMap;
    for (const name of Object.keys(before))
      if (!(name in after)) {
        vars.delete(name);
        touched.add(defaults);
      }
    for (const [name, field] of Object.entries(after)) {
      const was = before[name];
      if (was && same(was.default, field?.default)) continue;
      if (field?.default === undefined && was) continue;
      vars.set(name, doc.createNode(field?.default ?? null));
      touched.add(defaults);
    }
  }

  const out: RoleFile[] = [];
  for (const file of touched) {
    const doc = docs.get(file);
    if (!doc) continue;
    const original = files.find((f) => f.path === file)?.text;
    const text = doc.toString(formatOf(original));
    if (text !== original) out.push({ path: file, text });
  }
  return { files: out, refused: [], map: mapAfter(edited, map) };
}

/** Writes what changed in a step into its task map; true when anything did. */
function patchTask(
  doc: Document,
  task: YAMLMap,
  was: FlowNode | undefined,
  now: FlowNode,
  handlerNames: Map<string, string>,
  baseHandlerNames: Map<string, string>,
): boolean {
  let changed = false;
  const set = (key: string, value: unknown) => {
    task.set(key, styled(doc, task.get(key, true), value));
    changed = true;
  };
  const drop = (key: string) => {
    if (task.has(key)) {
      task.delete(key);
      changed = true;
    }
  };
  const fresh = !was;
  if (fresh || was.title !== now.title) {
    const module = now.impl?.ref ?? '';
    // A new task gets its name first, as tasks are written.
    if (fresh) task.items.unshift(doc.createPair('name', now.title));
    else if (task.has('name') || now.title !== shortModule(module)) set('name', now.title);
    changed = true;
  }
  const impl = now.impl;
  const old = was?.impl;
  if (impl?.kind === 'module' && !task.has('action') && !task.has('local_action')) {
    const oldKey = old?.ref && task.has(old.ref) ? old.ref : undefined;
    if (fresh || !oldKey || old?.ref !== impl.ref || !same(old?.params, impl.params)) {
      const params = impl.params ?? {};
      const value = Object.keys(params).length ? params : null;
      if (oldKey && oldKey !== impl.ref) {
        const pair = task.items.find((p) => plainKey(p.key) === oldKey);
        if (pair) {
          pair.key = new Scalar(impl.ref);
          pair.value = doc.createNode(value) as Node;
        }
        changed = true;
      } else if (oldKey) {
        set(oldKey, value);
      } else {
        task.set(impl.ref, doc.createNode(value));
        changed = true;
      }
      // Parameters under args: are now under the module.
      drop('args');
    }
    if (old?.register !== impl.register) {
      if (impl.register) set('register', impl.register);
      else drop('register');
    }
    const before = old?.keywords ?? {};
    const after = impl.keywords ?? {};
    for (const k of Object.keys(before)) if (!(k in after)) drop(k);
    for (const [k, v] of Object.entries(after)) if (!same(before[k], v)) set(k, v);
  }
  const was0 = (was?.settings ?? {}) as Record<string, unknown>;
  const now0 = (now.settings ?? {}) as Record<string, unknown>;
  for (const k of SETTING_KEYS) {
    if (same(was0[k], now0[k])) continue;
    const v = now0[k];
    if (v === undefined || (Array.isArray(v) && !v.length)) drop(k);
    else set(k, fromSetting(k, v));
  }
  // notify: keys of handlers are written as their names.
  const names = (node: FlowNode | undefined, by: Map<string, string>) =>
    (node?.notify ?? []).map((n) => by.get(n) ?? n);
  const nowNames = names(now, handlerNames);
  if (!same(names(was, baseHandlerNames), nowNames) || (fresh && nowNames.length)) {
    if (!nowNames.length) drop('notify');
    else
      set(
        'notify',
        nowNames.length === 1 && !isSeq(task.get('notify', true)) ? nowNames[0] : nowNames,
      );
  }
  const listen = (node: FlowNode | undefined) => node?.notified?.listen ?? [];
  if (!same(listen(was), listen(now))) {
    const topics = listen(now);
    if (topics.length) set('listen', topics.length === 1 ? topics[0] : topics);
    else drop('listen');
  }
  return changed;
}

/**
 * A new value written as the old one was: a flow list stays a flow list, a quoted string stays
 * quoted, and the comment on its line stays.
 */
function styled(doc: Document, old: unknown, value: unknown): Node {
  const node = doc.createNode(value) as Node;
  if ((isSeq(old) || isMap(old)) && (isSeq(node) || isMap(node)) && old.flow) node.flow = true;
  if (
    isScalar(old) &&
    isScalar(node) &&
    typeof node.value === 'string' &&
    typeof old.value === 'string'
  )
    node.type = old.type;
  if (old && typeof old === 'object' && 'comment' in old && (old as Node).comment)
    node.comment = (old as Node).comment;
  return node;
}

/** How the file was written, so what is written again looks the same. */
function formatOf(text: string | undefined) {
  const indent = /\n( +)\S/.exec(text ?? '')?.[1]?.length ?? 2;
  // `key:\n- item` (sequences not indented under their key) or `key:\n  - item`.
  const flat = /:\s*\n(-\s)/.test(text ?? '');
  return {
    indent: Math.min(Math.max(indent, 2), 8),
    indentSeq: !flat,
    lineWidth: 0,
    minContentWidth: 0,
    // `key: [ a ]`, not a template's `{{ x }}`.
    flowCollectionPadding: /:[ \t]+[[{] [^{\s]/.test(text ?? ''),
  };
}

/** Where each step is after the save (indexes moved), and the saved flow as the next base. */
function mapAfter(edited: FlowDocument, map: RoleMap): RoleMap {
  const steps: Record<string, ListSpot> = {};
  const levels = new Map(levelsOf(edited).map((l) => [l.id, l]));
  const walk = (levelId: string, spot: ListSpot, keep: (n: FlowNode) => boolean = () => true) => {
    const level = levels.get(levelId);
    if (!level) return;
    (orderOf(level, map.parts) as FlowNode[]).filter(keep).forEach((n, i) => {
      const at: At = [...spot.at, i];
      steps[n.id] = { file: spot.file, at };
      const part = map.parts[n.id];
      if (part?.kind === 'block') {
        walk(n.id, { file: spot.file, at: [...at, 'block'] });
        for (const [id, p] of Object.entries(map.parts))
          if ((p.kind === 'rescue' || p.kind === 'always') && p.of === n.id)
            walk(id, { file: spot.file, at: [...at, p.kind] });
      } else if (part?.kind === 'include') walk(n.id, { file: part.file, at: [] });
    });
  };
  const top = map.lists[TOP];
  const handlers = map.lists.handlers;
  if (top) walk(TOP, top, (n) => !n.notified);
  if (handlers) walk(TOP, handlers, (n) => !!n.notified);
  const alive = new Set([...levels.values()].flatMap((l) => l.nodes.map((n) => n.id)));
  return {
    role: map.role,
    steps,
    parts: Object.fromEntries(Object.entries(map.parts).filter(([id]) => alive.has(id))),
    lists: map.lists,
    actions: map.actions.filter((id) => alive.has(id)),
    base: structuredClone(edited),
  };
}
