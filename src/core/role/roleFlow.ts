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
import { type Document, isMap, isScalar, isSeq, type YAMLMap } from 'yaml';
import type { IdFactory } from '../flow/ids';
import { slugify, uniqueKey } from '../flow/ids';
import { RESERVED_KEYWORDS } from '../flow/keywords';
import type {
  Contract,
  Edge,
  FlowDocument,
  FlowNode,
  ImplBinding,
  SubflowBody,
} from '../flow/types';
import { walkNodes } from '../flow/walk';
import { isTaskKey, moduleArgs } from '../import/source';
import { applyEdits, parseYaml, YamlEditError, type YamlFile } from '../yaml';
import { nodeOf, pairsOf, plainOf } from '../yaml/ansible';
import { defaultInput, flowMisfits, type Placed, stepMisfits } from './roleFits';
import {
  Composer,
  type Lists,
  newTask,
  Patch,
  patchDefaults,
  patchTask,
  RoleWriteError,
  SETTING_KEYS,
  type SettingKey,
  same,
  taskData,
  toSetting,
} from './roleWrite';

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
const TOP = '';
const START = 'start';
const DONE = 'done';
const FAILED = 'failed';

// Values as Ansible holds them (AFD-495): `mode: 0644` is the number 420.
const parse = (text: string) => parseYaml(text, 'tasks');
const plainKey = (k: unknown) => (isScalar(k) ? String(k.value) : String(k));
const shortModule = (m: string) => m.replace(/^ansible\.(builtin|legacy)\./, '');
const isPlain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** A value as JSON for the flow: `!vault` text (a secret) reads as undefined. */
function yamlValue(given: unknown): unknown {
  const node = nodeOf(given);
  if (isScalar(node)) return node.tag === '!vault' ? undefined : node.value;
  return isMap(node) || isSeq(node) ? plainOf(node) : node;
}

/** AFD-510: a task's key, written in it or merged into it. */
const keyValue = (task: YAMLMap, key: string): unknown =>
  pairsOf(task).find((p) => plainKey(p.key) === key)?.value;

const hasVault = (given: unknown): boolean => {
  const node = nodeOf(given);
  if (isScalar(node)) return node.tag === '!vault';
  if (isMap(node)) return pairsOf(node).some((p) => hasVault(p.value));
  if (isSeq(node)) return node.items.some(hasVault);
  return false;
};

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
  if (pairsOf(task).some((p) => /^(loop|with_[a-z_]+)$/.test(plainKey(p.key)))) return undefined;
  const value = yamlValue(keyValue(task, module));
  const name = typeof value === 'string' ? value : isPlain(value) ? value.file : undefined;
  if (typeof name !== 'string' || /{{|{%/.test(name)) return undefined;
  const path = `tasks/${name.trim().replace(/^\.\//, '')}`;
  return files.some((f) => f.path === path) ? path : undefined;
}

/** The module of a task map: its first key that is no task keyword. */
function moduleKey(task: YAMLMap): string | undefined {
  for (const p of pairsOf(task)) {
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
  /** The same of blocks and includes, by their titles: they hold for every task inside. */
  readonly around: string[] = [];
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
    const name = yamlValue(keyValue(task, 'name'));
    if (!task.has('block') && keyValue(task, 'block'))
      this.notes.push(
        `${file}: a block that comes from a YAML anchor (<<) is not shown here. It is kept in the YAML as it is.`,
      );
    if (task.has('block')) {
      const title = typeof name === 'string' && name ? name : 'Block';
      const block = this.subflow(title, { kind: 'block' }, file, [...at, 'block']);
      this.map.steps[block.id] = { file, at };
      this.unseen(title, task, []);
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
      const value = nodeOf(keyValue(task, module));
      const params = isMap(value) ? pairsOf(value).map((p) => plainKey(p.key)) : [];
      this.unseen(
        title,
        task,
        params.filter((k) => k !== 'file'),
        module,
      );
      return [sub];
    }
    const step = this.task(task, module, name);
    this.map.steps[step.id] = { file, at };
    if (keyValue(task, 'action') || keyValue(task, 'local_action')) this.map.actions.push(step.id);
    return [step];
  }

  /** AFD-544: what a block or an include sets for its tasks and its subflow does not show. */
  private unseen(title: string, task: YAMLMap, more: string[], module?: string): void {
    const keys = pairsOf(task).map((p) => plainKey(p.key));
    const all = [...more, ...keys.filter((k) => k !== module && !OWN_KEYS.has(k))];
    if (all.length) this.around.push(`"${title}" has ${all.join(', ')}`);
  }

  private task(task: YAMLMap, module: string, name: unknown): FlowNode {
    const called = keyValue(task, 'action') ?? keyValue(task, 'local_action');
    const action = called !== undefined;
    const ref = action
      ? String(yamlValue(called) ?? '')
          .trim()
          .split(/\s+/)[0] || 'action'
      : module;
    const params = action
      ? {}
      : moduleArgs(module, yamlValue(keyValue(task, module)), yamlValue(keyValue(task, 'args')));
    const keywords: Record<string, unknown> = {};
    const settings: Record<string, unknown> = {};
    for (const p of pairsOf(task)) {
      const k = plainKey(p.key);
      if (k === module || OWN_KEYS.has(k) || (k === 'args' && !action)) continue;
      // A vaulted value is not shown: the key stays in the YAML, unseen.
      if (yamlValue(p.value) === undefined) {
        this.hidden.add(k);
        continue;
      }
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
    const register = yamlValue(keyValue(task, 'register'));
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
    const notify = yamlValue(keyValue(task, 'notify'));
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
      const listen = isMap(task) ? yamlValue(keyValue(task, 'listen')) : undefined;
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
    const { doc, errors } = parse(f.text);
    if (errors.length)
      return { error: `${f.path} is not valid YAML: ${errors[0]?.message.split('\n')[0]}` };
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
  if (reader.around.length) {
    const more = reader.around.length - 5;
    reader.notes.push(
      `Some blocks and includes set more for their tasks than is shown here: ${reader.around.slice(0, 5).join('; ')}${more > 0 ? `; and ${more} more` : ''}. It is kept in the YAML as it is.`,
    );
  }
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
    for (const p of pairsOf(vars)) {
      const name = plainKey(p.key);
      if (hasVault(p.value)) inputs[name] = { type: 'string', required: true };
      else inputs[name] = defaultInput(yamlValue(p.value));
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
function refusals(edited: FlowDocument, map: RoleMap, files: readonly RoleFile[]): string[] {
  const out: string[] = [];
  const base = new Map<string, Placed>();
  for (const l of levelsOf(map.base))
    for (const n of l.nodes) base.set(n.id, { node: n, level: l.id });
  const misfits = (node: FlowNode, level: string) => {
    const say = stepMisfits(edited, map, base.get(node.id), { node, level });
    if (say) out.push(say);
  };
  for (const level of levelsOf(edited)) {
    // A step a role cannot hold is said once, not again as the path or the wires around it.
    const foreign = new Set<string>();
    for (const n of level.nodes) {
      if (n.type === 'start' || n.type === 'end') {
        if (level.id !== TOP) out.push(`"${n.title}": a role has no ${n.type} inside a block`);
        else if (!base.has(n.id))
          out.push(`"${n.title}" is a new ${n.type}: a role ends after its last task`);
        else misfits(n, level.id);
        continue;
      }
      if (n.type === 'subflow') {
        if (!map.parts[n.id])
          out.push(
            `"${n.title}" is a new subflow: a role holds blocks and includes, which are made in its YAML`,
          );
        else misfits(n, level.id);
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
      misfits(n, level.id);
      const was = base.get(n.id)?.node;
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
      const end = level.nodes.find((n) => n.id === e.to.node);
      if (e.from.port === 'ok_hosts' && end?.type === 'end' && end.outcome === 'failed')
        out.push(
          `The ok_hosts wire of "${level.nodes.find((n) => n.id === e.from.node)?.title}" leads to "${end.title}": in a role, only a failing task fails a host`,
        );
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
  const bodies = [...walkNodes(edited.nodes)].flatMap((n) => n.subflow ?? []);
  if ([edited, ...bodies].some((b) => b.annotations?.length))
    out.push('Notes and sections cannot be kept in a role: delete them before saving');
  // A way out of a block as another port: failed hosts that go on, or good ones that fail.
  for (const n of walkNodes(edited.nodes))
    for (const [port, exits] of Object.entries(n.subflow?.boundary?.outputs ?? {}))
      for (const x of exits) {
        const from = n.subflow?.nodes?.find((s) => s.id === x.node);
        if ((x.port === 'ok_hosts') !== (port === 'ok_hosts'))
          out.push(
            `${x.port} of "${from?.title ?? x.node}" leaves "${n.title}" as ${port}: in a role, a failing host stops and the others go on`,
          );
        else if (x.reason)
          out.push(
            `${x.port} of "${from?.title ?? x.node}" has changes a role has no place for: reason`,
          );
      }
  out.push(...flowMisfits(edited, map));
  if (
    !pick(files, DEFAULT_FILES) &&
    files.some((f) => f.path.startsWith('defaults/main/')) &&
    Object.keys(edited.flow.inputs ?? {}).length
  )
    out.push(
      "The role's defaults are in a defaults/main/ folder: an input cannot be added here. Add it in the YAML",
    );
  return [...new Set(out)];
}

/** The edited flow written into the role's files. */
export function flowToRole(
  edited: FlowDocument,
  map: RoleMap,
  files: readonly RoleFile[],
): RoleSave {
  const refused = refusals(edited, map, files);
  if (refused.length) return { files: [], refused };
  const original = new Map(files.map((f) => [f.path, f.text]));
  /** Runs a part of the save; what the YAML does not let it do is said with where it was. */
  const attempt = <T>(where: string, run: () => T): T | undefined => {
    try {
      return run();
    } catch (e) {
      if (!(e instanceof RoleWriteError || e instanceof YamlEditError)) throw e;
      refused.push(`${where} cannot be written: ${e.message}. Change it in the YAML`);
      return undefined;
    }
  };

  const base = new Map<string, FlowNode>();
  for (const l of levelsOf(map.base)) for (const n of l.nodes) base.set(n.id, n);
  const levels = levelsOf(edited);
  const nodes = new Map(levels.flatMap((l) => l.nodes.map((n) => [n.id, n] as const)));
  // Names the steps notify: a handler's key is written as the handler's name (its title).
  const namesOf = (steps: Iterable<FlowNode>) =>
    new Map([...steps].filter((n) => n.notified).map((n) => [n.key, n.title]));
  const handlers = { was: namesOf(base.values()), now: namesOf(nodes.values()) };

  // What changed inside the tasks, where they are now.
  const patches = new Map<string, Patch>();
  for (const [id, spot] of Object.entries(map.steps)) {
    const was = base.get(id);
    const now = nodes.get(id);
    const text = original.get(spot.file);
    if (!was || !now || text === undefined) continue;
    attempt(`"${now.title}" (${spot.file})`, () => {
      const patch = patches.get(spot.file) ?? new Patch(text);
      patches.set(spot.file, patch);
      patchTask(patch, spot.at, was, now, handlers);
    });
  }
  if (refused.length) return { files: [], refused };

  // The lists of tasks: which steps they held, and hold now.
  const patched = new Map<string, YamlFile>();
  for (const [path, text] of original)
    if (/\.ya?ml$/.test(path)) patched.set(path, patches.get(path)?.file ?? parse(text));
  const before = new Map<string, string[]>();
  const listSpot = (id: string): ListSpot | undefined => {
    if (map.lists[id]) return map.lists[id];
    const part = map.parts[id];
    if (!part) return undefined;
    if (part.kind === 'include') return { file: part.file, at: [] };
    const spot = map.steps[part.kind === 'block' ? id : part.of];
    return spot && { file: spot.file, at: [...spot.at, part.kind] };
  };
  const placeOf = (s: ListSpot) => JSON.stringify([s.file, s.at]);
  const byPlace = new Map<string, string[]>();
  for (const [id, spot] of Object.entries(map.steps)) {
    const place = placeOf({ file: spot.file, at: spot.at.slice(0, -1) });
    const list = byPlace.get(place) ?? [];
    list[Number(spot.at.at(-1))] = id;
    byPlace.set(place, list);
  }
  const listIds = [TOP, 'handlers', ...Object.keys(map.parts)];
  for (const id of listIds) {
    const spot = listSpot(id);
    before.set(id, [...((spot && byPlace.get(placeOf(spot))) ?? [])]);
  }
  const after = new Map<string, string[]>();
  for (const level of levels) {
    const order = orderOf(level, map.parts) as FlowNode[];
    const ids = (steps: FlowNode[]) => steps.map((n) => n.id);
    if (level.id === TOP) {
      after.set(TOP, ids(order.filter((n) => !n.notified)));
      after.set('handlers', ids(order.filter((n) => n.notified)));
    } else after.set(level.id, ids(order));
  }
  const lists: Lists = {
    files: patched,
    spotOf: (id) => map.steps[id],
    before: (id) => before.get(id) ?? [],
    after: (id) => after.get(id),
    inside: (id) =>
      Object.entries(map.parts).flatMap(([part, p]) => {
        if (p.kind === 'include') return [];
        return (p.kind === 'block' ? part : p.of) === id ? [{ list: part, key: p.kind }] : [];
      }),
    fresh: (id) => newTask(nodes.get(id) as FlowNode, handlers.now),
  };
  const composer = new Composer(lists);
  const texts = new Map<string, string>();
  for (const id of listIds) {
    const spot = listSpot(id);
    // The lists of a block are written with the list the block is in.
    if (!spot || spot.at.length) continue;
    const file = patched.get(spot.file) ?? parse('');
    attempt(spot.file, () => {
      const held = isSeq(file.doc.contents) && file.doc.contents.items.length > 0;
      const text = held
        ? applyEdits(file.text, composer.edits(id, spot))
        : composer.whole(file, id);
      if (text !== (original.get(spot.file) ?? '')) texts.set(spot.file, text);
    });
  }

  // Defaults: the flow's inputs.
  const defaults = pick(files, DEFAULT_FILES)?.path ?? 'defaults/main.yml';
  const inputs = { was: map.base.flow.inputs ?? {}, now: edited.flow.inputs ?? {} };
  if (!same(inputs.was, inputs.now))
    attempt(defaults, () => {
      const text = patchDefaults(original.get(defaults), inputs.was, inputs.now);
      if (text !== (original.get(defaults) ?? '')) texts.set(defaults, text);
    });
  if (refused.length) return { files: [], refused };

  // Every task that was there must read as it did (an anchor or a kept line break may have moved
  // away from what needs it): else nothing is written.
  const next = mapAfter(edited, map);
  const written = new Map([...texts].map(([path, text]) => [path, parse(text)]));
  for (const [path, file] of written)
    if (file.errors.length) return { files: [], refused: [broken(path)] };
  for (const [id, spot] of Object.entries(next.steps)) {
    const was = map.steps[id];
    const file = written.get(spot.file) ?? patched.get(spot.file);
    const now = taskData(file, spot.at);
    if (now === undefined || (was && now !== taskData(patched.get(was.file), was.at)))
      return { files: [], refused: [broken(spot.file, nodes.get(id)?.title)] };
  }
  return { files: [...texts].map(([path, text]) => ({ path, text })), refused: [], map: next };
}

const broken = (path: string, title?: string) =>
  `${path} cannot be written with this change: ${title ? `"${title}"` : 'a task'} would read differently afterwards (an anchor, or lines that only work where they are). Change it in the YAML`;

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
