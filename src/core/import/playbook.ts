// Playbooks → flow document, as is (AFD-26, ADR-0021): one step per task, in source order, a
// one-time copy that starts a design.
// - one play is the top level; several plays (or import_playbook) are one subflow each;
// - a block with rescue/always is a subflow: its failed_hosts lead to the rescue steps, and the
//   always steps run once after both paths; hosts that failed are marked first and fail after it
//   (AFD-178);
// - roles are steps bound to the role; a role whose main only includes task files is a subflow
//   bound to the role with a step per file (include_role tasks_from);
// - handlers are steps at each flush point, marked `notified`, and the steps that notified them
//   name them in `notify` (AFD-292): they run for the hosts those steps changed;
// - registered and set variables become outputs, and the steps that read them get inputs.
// A failure nothing handles stays open: Ansible stops that host there too. Secrets are imported by
// name only.

import { duration } from '../engine/util';
import { whenAsCondition } from '../flow/backslashes';
import { importedFlow, LevelBuilder } from '../flow/builder';
import { groupPart, registerName, registersResult } from '../flow/dataNames';
import { type IdFactory, slugify } from '../flow/ids';
import { exprRefs, mapStrings, parseRefs, refsIn, templated } from '../flow/jinja';
import { keywordReads } from '../flow/keywords';
import type {
  BoundaryExit,
  Contract,
  ContractType,
  FlowDocument,
  FlowNode,
  ImplBinding,
  NodeSettings,
  PortRef,
  Ulid,
} from '../flow/types';
import { bareParams, MAGIC_VARS, validateFlow } from '../flow/validate';
import { walkNodes } from '../flow/walk';
import { patternTerms } from '../scenario/hostPattern';
import { shortName } from './builtins';
import { fromRoot, localize, readsPlaybookDir } from './paths';
import { basename, dirname } from './read';
import { stepDesign } from './reimport';
import type { ImportResult } from './result';
import { isSecret, SECRET, VAULT } from './secrets';
import type {
  BlockForm,
  ImportPlaybookForm,
  IncludeForm,
  Item,
  LocalFile,
  MetaForm,
  PlaybookForm,
  PlayForm,
  RoleForm,
  SetVar,
  TaskForm,
} from './source';
import { mergeKeywords } from './source';

export interface PlaybookImportOptions {
  key: string;
  newId: IdFactory;
  /** Repository path of the folder the flow's playbooks are generated into (flows/<key>/generated). */
  generatedDir: string;
  /** The flow name; default: the first play's name, else the file name. */
  name?: string;
  /**
   * AFD-490: every play var becomes an input, whatever else sets it. For Expand into Subflow,
   * whose inputs are not extra vars: what a step sets wins over them as it is.
   */
  allInputs?: boolean;
  /** The other playbooks that become part of the same flow, and what this one is given in vars. */
  others?: readonly PlaybookForm[];
  given?: { names: readonly string[]; by: string };
  /**
   * AFD-524: tasks or plays from the clipboard, for a flow that exists. Paths stay as written, with
   * `plays` each play is a subflow and runs on the hosts that arrive, and a variable that is one of
   * `flowInputs` (the flow's own) is read from it.
   */
  pasted?: { flowInputs: Contract; plays: boolean };
  /**
   * AFD-566: the pattern of the hosts that arrive, for a playbook that becomes part of a flow: every
   * play on another one runs on hosts of its own, the first too. Default: the first play's.
   */
  arriving?: string;
}

/** A level being built: nodes, wires, and the ports the next step hangs off. */
class Level extends LevelBuilder {
  cursor: PortRef[] = [];
  entry?: Ulid;
  readonly exits: Record<string, BoundaryExit[]> = {};
  failedEnd?: FlowNode;
  /** In a rescue with always steps: hosts that must fail go there first, not to the failed end. */
  caught?: PortRef[];
  /** Steps of the current play section, for play settings (serial, any_errors_fatal). */
  constructor(
    newId: IdFactory,
    readonly parents: FlowNode[],
    readonly top: boolean,
  ) {
    super(newId, top ? ['start', 'done', 'failed'] : []);
  }
}

/** What the data pass needs per step. */
interface StepInfo {
  seq: number;
  level: Level;
  node: FlowNode;
  produces: Map<string, 'register' | 'fact'>;
  /** AFD-490: the play vars its play gives it (not flow inputs), with their values there. */
  vars: Record<string, unknown>;
}

/** Handlers of the play being built, and the steps that notified them since the last flush. */
interface Handlers {
  list: { form: TaskForm; topics: Set<string> }[];
  notified: Map<number, Set<Notifier>>;
  /**
   * On a way only some hosts take (a rescue, a block that may fail, an include with a `when`): the
   * notifications flushed there, which hold on for the hosts that did not come by.
   */
  flushed?: { handler: number; by: Notifier; result?: string }[];
}

/** A step that notified a handler: where it is, and the register its change is read from. */
interface Notifier {
  node: FlowNode;
  level: Level;
  register: string;
  /** Results of the handler where a flush ran it for some hosts: not for those again. */
  ran?: string[];
}

const typeOf = (v: unknown): ContractType =>
  typeof v === 'string'
    ? 'string'
    : typeof v === 'boolean'
      ? 'boolean'
      : typeof v === 'number'
        ? Number.isInteger(v)
          ? 'integer'
          : 'any'
        : Array.isArray(v)
          ? 'list'
          : v && typeof v === 'object'
            ? 'dict'
            : 'any';

/** A key from a title, cut at a word boundary (AFD-194: a cut mid-word read as a typo). */
const keyBase = (text: string, fallback: string): string => {
  const slug = slugify(text, fallback);
  if (slug.length <= 40) return slug;
  const cut = slug.slice(0, 41);
  const at = cut.lastIndexOf('-');
  return (at >= 20 ? cut.slice(0, at) : slug.slice(0, 40)).replace(/-+$/, '') || fallback;
};

/**
 * A task name as a title (AFD-194): `{{ x }}` reads `<x>`, so a title says what varies without the
 * template; an expression shows its first variable.
 */
export function cleanTitle(name: string): string {
  return name
    .replaceAll(
      /\{\{-?([\s\S]*?)-?\}\}/g,
      (_m, body: string) => `<${parseRefs(`{{${body}}}`)[0] ?? '…'}>`,
    )
    .replaceAll(/\{%[\s\S]*?%\}|\{#[\s\S]*?#\}/g, '')
    .replaceAll(/\s+/g, ' ')
    .trim();
}

class PlaybookImporter {
  readonly notes: string[] = [];
  private readonly hidden = new Set<string>();
  private readonly inputs: Contract = {};
  private readonly varValues = new Map<string, unknown[]>();
  /** AFD-490: play vars that stay with the steps of their play instead of becoming flow inputs. */
  private readonly scoped = new Set<string>();
  private playVars: Record<string, unknown> = {};
  /** The current play runs on hosts of its own. */
  private onOwnHosts = false;
  /** It runs in batches (`serial`). */
  private batched = false;
  /** On a way only some hosts take: the ends of the play there, for the hosts that did not come by. */
  private ends?: { m: MetaForm; flag: string }[];
  private readonly steps = new Map<Ulid, StepInfo>();
  /** The steps in a block that has a rescue: a failure there is handled, for Ansible none at all. */
  private readonly rescued = new Set<Ulid>();
  /** The later plays that run on hosts of their own, as the note names them. */
  private readonly ownHosts: string[] = [];
  /** The add_host steps so far, and the groups they fill (AFD-562). */
  private readonly adders: { key: string; groups: string }[] = [];
  private readonly rolesWithHandlers = new Set<string>();
  private seq = 0;
  private targets = 'devices';
  private hosts?: string;
  private readonly unknownReads = new Set<string>();
  /** The folder of the playbook the current play is in: playbook_dir for its tasks (AFD-176). */
  private playDir = '';
  /** Tasks seen per file and name, for their re-import identity (AFD-61). */
  private readonly occurrences = new Map<string, number>();
  /** Registers and marks of the steps so far, and the registers that handlers read. */
  private readonly names = new Set<string>();
  private readonly changes = new Set<string>();
  /** The last step that registered each name. */
  private readonly registered = new Map<string, FlowNode>();
  /** AFD-524: what pasted steps name by a path relative to a folder nobody knows. */
  private readonly relative: string[] = [];

  constructor(private readonly opts: PlaybookImportOptions) {}

  run(book: PlaybookForm, readNotes: string[]): ImportResult {
    this.notes.push(...readNotes);
    const plays = flatPlays(book);
    const names = new Set(
      plays.flatMap((p) => [...Object.keys(p.vars), ...p.varsPrompt.map((v) => v.name)]),
    );
    this.targets = ['devices', 'targets', 'hosts'].find((n) => !names.has(n)) ?? 'flow_targets';
    const first = plays[0];
    const { arriving } = this.opts;
    this.hosts = arriving ?? first?.hosts;
    this.collectVars(plays);

    const top = new Level(this.opts.newId, [], true);
    const start = top.start();
    top.cursor = [{ node: start.id, port: 'ok_hosts' }];
    // A play on hosts of its own needs a subflow to say so on, also when it is the only one.
    const alone = arriving !== undefined && first?.hosts !== arriving;
    this.book(book, top, plays.length > 1 || alone || !!this.opts.pasted?.plays);
    const done: FlowNode = {
      id: this.opts.newId(),
      key: 'done',
      type: 'end',
      title: 'Done',
      outcome: 'success',
    };
    this.place(top, done);
    this.wireData(top);

    const inputs: Contract = {
      [this.targets]: {
        type: 'host_list',
        required: true,
        targets: true,
        ...(this.hosts && /^[\w.-]+([,:][\w.-]+)*$/.test(this.hosts)
          ? { default: patternTerms(this.hosts) }
          : {}),
      },
      ...this.inputs,
    };
    if (!arriving && this.hosts && !/^[\w.-]+([,:][\w.-]+)*$/.test(this.hosts))
      this.notes.push(
        `The first play targets "${this.hosts}", a pattern the flow cannot use as a default: give ${this.targets} when running.`,
      );
    if (this.ownHosts.length)
      this.notes.push(
        `${arriving ? 'As in the playbook, these run on hosts of their own, whatever hosts arrive' : `${this.targets} picks the hosts of the first play only. As in the playbook, these run on hosts of their own, whatever you pick`}: ${this.ownHosts.join(', ')}. One whose hosts are not in the run is passed over: check that the inventory has these names.`,
      );
    if (this.rolesWithHandlers.size)
      this.notes.push(
        `The handlers of a role run when its step ends, not at the end of the play: ${[...this.rolesWithHandlers].join(', ')}. Check that nothing between the two needs the old order.`,
      );
    if (this.hidden.size)
      this.notes.push(
        `Imported by name only (vault, prompted or secret-looking): ${[...this.hidden].sort().join(', ')}. Give them when running.`,
      );
    if (this.unknownReads.size)
      this.notes.push(
        `Read but not set in the playbook (inventory, role defaults or extra vars): ${[...this.unknownReads].sort().join(', ')}. The banner shows them as unknown variables; those set at run time outside the flow (AWX or Kestra extra vars, a caller) go into flow.external_vars (update_flow).`,
      );
    // AFD-528: a path from the repository root is already right.
    const relative = this.relative.filter((p) => !/^\{\{-?\s*afd_repo_root\b/.test(p));
    if (relative.length)
      this.notes.push(
        `Kept as written: ${[...new Set(relative)].join(', ')}. Pasted text does not say which folder these start from, and the flow runs from another one: write them from the repository root ({{ afd_repo_root }}/...).`,
      );
    const never = [...walkNodes(top.nodes)].filter((n) => n.settings?.tags?.includes('never'));
    if (never.length)
      this.notes.push(
        `Tagged never, so Ansible skips ${never.length === 1 ? 'this step' : 'these steps'} and nothing behind ${never.length === 1 ? 'it' : 'them'} runs: ${never.map((n) => n.title).join(', ')}. Take the tag off to run ${never.length === 1 ? 'it' : 'them'}, or disable ${never.length === 1 ? 'it' : 'them'} to pass ${never.length === 1 ? 'it' : 'them'} by.`,
      );
    // What each step looks like as imported: a re-import tells the designer's edits by it.
    for (const n of walkNodes(top.nodes)) if (n.origin) n.origin.design = stepDesign(n);
    const doc = importedFlow(
      this.opts.newId(),
      {
        key: this.opts.key,
        // A playbook of imports (site.yml) is named after its file; a playbook of plays after its
        // largest play (AFD-210: a one-task helper play first named a 112-task flow).
        name:
          this.opts.name ??
          ((book.plays[0]?.kind === 'play' && mainPlay(plays)?.name) ||
            basename(book.path).replace(/\.ya?ml$/, '')),
        imported_from: { kind: 'playbook', path: book.path },
        // AFD-440: a task of a playbook that fails stops its host; the flow means the same.
        policy: { fail_ports: 'stop' },
        inputs,
      },
      top,
    );
    this.lostAtApprovals(doc);
    return {
      doc,
      notes: this.notes,
      counts: this.counts(top.nodes),
      ...(this.unknownReads.size ? { unknown: [...this.unknownReads].sort() } : {}),
    };
  }

  /** AFD-560: a pause goes on in the same run, an approval in a new one: what is gone after it. */
  private lostAtApprovals(doc: FlowDocument): void {
    if (![...walkNodes(doc.nodes)].some((n) => n.type === 'approval')) return;
    const { model, findings } = validateFlow(doc);
    const lost = findings.filter((f) => /^(value|facts|groups)-lost-at-approval$/.test(f.code));
    if (!lost.length) return;
    const steps = [
      ...new Set(lost.map((f) => (f.node && model.nodes.get(f.node)?.node.key) || '')),
    ];
    const names = [...new Set(lost.map((f) => f.subject))];
    this.notes.push(
      `${steps.join(', ')}: ${steps.length === 1 ? 'reads' : 'read'} ${names.join(', ')} from before an approval. After a pause the playbook still had ${names.length === 1 ? 'it' : 'them'}; a run that waits at an approval goes on without registered results, gathered facts and groups made on the way. Problems says for each step what to do.`,
    );
  }

  // ---- variables ---------------------------------------------------------------------------------

  /**
   * Play vars and prompts become flow inputs. A flow input is an extra var, which wins over
   * everything, while anything a play sets wins over its vars (AFD-490): a play var that something
   * may replace, or that has another value (or none) in another play, stays a var of its play's
   * steps, as an input with that default.
   */
  private collectVars(plays: PlayForm[]): void {
    const { others = [], given: passed } = this.opts;
    const all = [...plays, ...others.flatMap(flatPlays)];
    const sets = [
      ...all.flatMap((p) => p.sets),
      ...(passed?.names ?? []).map(
        (name): SetVar => ({ name, kind: 'vars', by: passed?.by ?? '' }),
      ),
    ];
    const unread = [...new Set(all.flatMap((p) => p.unread))];
    const setBy = (name: string) => [
      ...new Set(sets.filter((s) => s.name === name).map((s) => s.by)),
    ];
    const few = (list: string[]) =>
      `${list.slice(0, 3).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}`;
    // Host patterns are read before a play starts: only an extra var reaches them.
    const inHosts = new Set(plays.flatMap((p) => refsIn(p.hosts)));
    const replaced: string[] = [];
    const unsure: string[] = [];
    const given: string[] = [];
    for (const p of plays)
      for (const [k, v] of Object.entries(p.vars)) {
        const list = this.varValues.get(k) ?? [];
        list.push(v);
        this.varValues.set(k, list);
      }
    for (const [name, values] of this.varValues) {
      const value = values[0];
      const by = setBy(name);
      if (values.some((v) => isSecret(name, v))) {
        this.inputs[name] = { type: 'string', required: true };
        this.hidden.add(name);
        if (by.length) given.push(`${name} (${few(by)})`);
        continue;
      }
      const same = all.every(
        (p) => !(name in p.vars) || JSON.stringify(p.vars[name]) === JSON.stringify(value),
      );
      const elsewhere = all.some((p) => !(name in p.vars) && mentions(p, name, value));
      if (this.opts.allInputs || !(by.length || unread.length || !same || elsewhere)) {
        this.inputs[name] = { type: typeOf(value), default: value };
        continue;
      }
      if (inHosts.has(name)) {
        this.inputs[name] = { type: typeOf(value), default: value };
        this.notes.push(
          `Variable ${name} is in a play's hosts, so it is a flow input: it wins over every other value of ${name} in the playbook${by.length ? ` (${few(by)})` : ''}. Check the steps that read it.`,
        );
        continue;
      }
      this.scoped.add(name);
      if (by.length) replaced.push(`${name} (${few(by)})`);
      else if (!same || elsewhere)
        this.notes.push(
          `Variable ${name} is not the same in every play: it is not a flow input, and the steps of each play have its value there as an input default.`,
        );
      else unsure.push(name);
    }
    const why =
      'A flow input would win over that, so the steps that read them have the value of the play vars as an input default instead, and what the playbook sets later still wins.';
    if (replaced.length)
      this.notes.push(`Play vars the playbook sets again: ${replaced.join(', ')}. ${why}`);
    if (unsure.length)
      this.notes.push(
        `Play vars ${unsure.join(', ')} may be set again where the import could not read: ${few(unread)}. ${why}`,
      );
    for (const p of plays)
      for (const q of p.varsPrompt) {
        if (!q.name || this.inputs[q.name]) continue;
        const secret = q.private || SECRET.test(q.name);
        this.inputs[q.name] = {
          type: typeOf(q.default ?? ''),
          ...(secret || q.default === undefined ? { required: true } : { default: q.default }),
        };
        if (secret) this.hidden.add(q.name);
        const by = setBy(q.name);
        if (by.length) given.push(`${q.name} (${few(by)})`);
      }
    if (given.length && !this.opts.allInputs)
      this.notes.push(
        `Given when the flow runs, and set again in the playbook: ${given.join(', ')}. In the flow the value given wins everywhere; in the playbook the later one did. Rename one of the two if both are needed.`,
      );
  }

  /** AFD-490: where a play's variables rank differently once its vars files are a step. */
  private varsFileNotes(play: PlayForm): void {
    for (const f of play.varsFiles) {
      const over = f.keys.filter((k) =>
        play.sets.some((s) => s.name === k && (s.kind === 'vars' || s.kind === 'role')),
      );
      if (over.length)
        this.notes.push(
          `Play "${play.name}": ${f.file} is loaded by a step, so its ${over.join(', ')} now win${over.length === 1 ? 's' : ''} over the value a role, block or task gives in vars; in the playbook that value won. Check the steps that read ${over.length === 1 ? 'it' : 'them'}.`,
        );
    }
  }

  /** A secret value inside params or keywords becomes a read of a flow input of that name. */
  /** Source task identity for a re-import (AFD-61): its file, its name, its occurrence there. */
  private origin(path: string, name: string): { task: string; design: string } {
    const id = `${path}#${name}`;
    const n = (this.occurrences.get(id) ?? 0) + 1;
    this.occurrences.set(id, n);
    // The fingerprint is taken once the import is done (`run`): later passes add data wiring.
    return { task: `${id}#${n}`, design: '' };
  }

  private scrub(value: unknown, name: string): unknown {
    if (value === VAULT) {
      const input = name.replace(/[^A-Za-z0-9_]/g, '_') || 'secret';
      if (!this.inputs[input]) this.inputs[input] = { type: 'string', required: true };
      this.hidden.add(input);
      return `{{ ${input} }}`;
    }
    if (Array.isArray(value)) return value.map((v) => this.scrub(v, name));
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.scrub(v, k)]));
    return value;
  }

  /** A variable name nothing else of this import has: steps of two levels may have the same key. */
  private own(name: string): string {
    let free = name;
    for (let i = 2; this.names.has(free); i++) free = `${name}_${i}`;
    this.names.add(free);
    return free;
  }

  // ---- levels ------------------------------------------------------------------------------------

  private info(node: FlowNode, level: Level): StepInfo {
    const info: StepInfo = {
      seq: this.seq++,
      level,
      node,
      produces: new Map(),
      vars: this.playVars,
    };
    this.steps.set(node.id, info);
    return info;
  }

  private key(level: Level, text: string, fallback: string): string {
    return level.key(keyBase(text, fallback));
  }

  /** Adds a node after the cursor; it becomes the cursor (its ok_hosts, or approved). */
  private place(level: Level, node: FlowNode, extraPorts: string[] = []): void {
    level.nodes.push(node);
    if (!this.steps.has(node.id)) this.info(node, level);
    if (registersResult(node.impl)) {
      this.names.add(registerName(node));
      this.registered.set(registerName(node), node);
    }
    if (level.cursor.length) for (const from of level.cursor) level.wire(from, node.id);
    else if (!level.top && !level.entry) level.entry = node.id;
    if (node.type === 'end') {
      level.cursor = [];
      return;
    }
    const out = node.type === 'approval' ? 'approved' : 'ok_hosts';
    level.cursor = [out, ...extraPorts].map((port) => ({ node: node.id, port }));
  }

  /** Hosts that must fail here: the shared end `failed`, or inside a subflow its failed_hosts exit. */
  private failExit(level: Level, ports: PortRef[], reason: string): void {
    if (!ports.length) return;
    if (level.caught) {
      level.caught.push(...ports);
      return;
    }
    if (level.top) {
      if (!level.failedEnd) {
        level.failedEnd = {
          id: this.opts.newId(),
          key: 'failed',
          type: 'end',
          title: 'Failed',
          outcome: 'failed',
          intent: reason,
        };
        level.nodes.push(level.failedEnd);
        this.info(level.failedEnd, level);
      }
      for (const p of ports) level.wire(p, level.failedEnd.id);
      return;
    }
    const list = level.exits.failed_hosts ?? [];
    list.push(...ports.map((p) => ({ ...p, reason })));
    level.exits.failed_hosts = list;
  }

  /** A subflow node whose inner level `build` fills; placed after the cursor. */
  private subflow(
    level: Level,
    title: string,
    build: (inner: Level) => void,
    extra: Partial<FlowNode> = {},
  ): FlowNode {
    const node: FlowNode = {
      id: this.opts.newId(),
      key: this.key(level, title, 'subflow'),
      type: 'subflow',
      title: title || 'Subflow',
      ...extra,
    };
    this.info(node, level);
    const inner = new Level(this.opts.newId, [...level.parents, node], false);
    build(inner);
    const outputs: Record<string, BoundaryExit[]> = { ...inner.exits };
    if (inner.cursor.length) outputs.ok_hosts = [...(outputs.ok_hosts ?? []), ...inner.cursor];
    node.subflow = {
      nodes: inner.nodes,
      edges: inner.edges,
      boundary: {
        ...(inner.entry ? { in: inner.entry } : {}),
        ...(Object.keys(outputs).length ? { outputs } : {}),
      },
    };
    node.status = inner.nodes.length && inner.nodes.every(isDone) ? 'implemented' : 'draft';
    this.place(level, node);
    return node;
  }

  // ---- playbooks and plays -----------------------------------------------------------------------

  private book(book: PlaybookForm, level: Level, several: boolean): void {
    for (const entry of book.plays) {
      if (entry.kind === 'import_playbook') this.imported(entry, level);
      else if (several || book.plays.length > 1) {
        this.subflow(level, entry.name || `Play ${book.plays.indexOf(entry) + 1}`, (inner) =>
          this.play(entry, inner, !this.opts.pasted && entry.hosts !== this.hosts),
        );
        if (!this.opts.pasted) this.playTarget(entry, level);
        else if (entry.hosts !== 'all')
          this.notes.push(
            `Play "${entry.name}" was for ${entry.hosts}; here it runs on the hosts that arrive at ${level.nodes.at(-1)?.key}.`,
          );
      } else {
        this.play(entry, level);
        if (entry.hosts !== this.hosts)
          this.notes.push(
            `Play "${entry.name}" targets ${entry.hosts}; the flow runs it on the hosts that arrive.`,
          );
      }
    }
  }

  /** A later play with its own hosts runs there (settings.inventory_target on its subflow). */
  private playTarget(play: PlayForm, level: Level): void {
    const node = level.nodes[level.nodes.length - 1];
    if (!node || play.hosts === this.hosts) return;
    node.settings = {
      ...node.settings,
      inventory_target: play.hosts,
      target_optional: true,
      target_mode: 'play',
    };
    if (play.hosts !== 'localhost') this.ownHosts.push(`${node.title} (${play.hosts})`);
  }

  private imported(entry: ImportPlaybookForm, level: Level): void {
    const book = entry.playbook;
    if (!book) {
      const node = this.draft(level, entry.name, `import_playbook ${entry.file}: ${entry.missing}`);
      this.notes.push(
        `${node.key}: ${entry.file} could not be read (${entry.missing}): a draft step.`,
      );
      return;
    }
    if (Object.keys(entry.keywords).length)
      this.notes.push(
        `import_playbook ${entry.file} has ${Object.keys(entry.keywords).join(', ')}: not applied to its steps.`,
      );
    const title = entry.name || basename(entry.file).replace(/\.ya?ml$/, '');
    const plays = book.plays;
    if (plays.length === 1 && plays[0]?.kind === 'play') {
      const play = plays[0];
      this.subflow(level, play.name || title, (inner) =>
        this.play(play, inner, play.hosts !== this.hosts),
      );
      this.playTarget(play, level);
    } else this.subflow(level, title, (inner) => this.book(book, inner, true));
  }

  /** `own`: its hosts are its own (`playTarget`). */
  private play(play: PlayForm, level: Level, own = false): void {
    this.onOwnHosts = own;
    this.batched = play.serial !== undefined;
    const adders = own || this.opts.pasted ? [] : this.adders.filter((a) => fills(a.groups, play));
    if (adders.length)
      this.notes.push(
        `Play "${play.name}" is for ${play.hosts}. In the playbook that includes the hosts ${adders.map((a) => a.key).join(', ')} adds with add_host; in the flow it runs only on the hosts the flow started with, so the added hosts miss it. To have them, set an Inventory target and target_mode: play on its subflow.`,
      );
    const outer = this.playDir;
    this.playDir = dirname(play.origin.path);
    // The vars of a static role are the play's too, and win over its own (AFD-490).
    const values: Record<string, unknown> = {};
    for (const name of this.scoped) {
      if (name in play.vars) values[name] = play.vars[name];
      if (!(name in play.roleVars)) continue;
      if (isSecret(name, play.roleVars[name])) {
        delete values[name];
        this.notes.push(
          `Play "${play.name}": ${name} is a secret in a role's vars: only the role's own step reads it.`,
        );
      } else values[name] = play.roleVars[name];
    }
    const outerVars = this.playVars;
    this.playVars = values;
    this.varsFileNotes(play);
    try {
      this.playSteps(play, level);
    } finally {
      this.playDir = outer;
      this.playVars = outerVars;
    }
  }

  private playSteps(play: PlayForm, level: Level): void {
    const before = new Set(this.steps.keys());
    const handlers: Handlers = {
      list: play.handlers
        .filter((h): h is TaskForm => {
          if (h.kind === 'task') return true;
          this.notes.push(`Play "${play.name}": a handler that is not a plain task was skipped.`);
          return false;
        })
        .map((form) => ({ form, topics: new Set([form.name, ...form.listen].filter(Boolean)) })),
      notified: new Map(),
    };
    for (const f of play.varsFiles) {
      if (!f.path && !f.several && this.opts.pasted) {
        const node = this.module(level, {
          title: `Load ${basename(f.file)}`,
          intent: `Load the variables of ${f.file}`,
          ref: 'ansible.builtin.include_vars',
          params: { file: f.file },
        });
        if (!f.file.startsWith('/')) this.relative.push(`${f.file} (${node.key})`);
        continue;
      }
      if (!f.path) {
        this.notes.push(
          `Play "${play.name}": vars file ${f.file} was not found or is templated; not loaded.`,
        );
        continue;
      }
      const node = this.module(level, {
        title: `Load ${basename(f.file)}`,
        intent: `Load the variables of ${f.file}`,
        ref: 'ansible.builtin.include_vars',
        params: { file: fromRoot(f.path) },
      });
      const info = this.steps.get(node.id);
      for (const k of f.keys) info?.produces.set(k, 'fact');
    }
    if (play.gatherFacts) {
      const node = this.module(
        level,
        {
          title: 'Gather facts',
          intent: 'Gather the facts of the hosts (the play gathered them)',
          ref: 'ansible.builtin.gather_facts',
          params: play.gatherParams,
        },
        play.ignoreUnreachable ? ['unreachable'] : [],
      );
      // How the play reaches its hosts holds for this step too.
      const keywords = this.scrub(
        this.opts.pasted ? play.keywords : localize({}, play.keywords, [], this.playDir).keywords,
        'keywords',
      ) as Record<string, unknown>;
      if (node.impl && Object.keys(keywords).length) node.impl.keywords = keywords;
      const settings = withTimeout(play.become ? { become: true } : {}, play.timeout);
      if (Object.keys(settings).length) node.settings = settings;
    }
    this.items(play.preTasks, level, handlers);
    this.flush(level, handlers);
    this.items(play.roles, level, handlers);
    this.items(play.tasks, level, handlers);
    this.flush(level, handlers);
    this.items(play.postTasks, level, handlers);
    this.flush(level, handlers);

    // Play-wide settings go onto each of its steps (Option A runs a play per step).
    const own = [...this.steps.values()].filter(
      (s) => !before.has(s.node.id) && (s.node.type === 'task' || s.node.type === 'approval'),
    );
    const settings: NodeSettings = {};
    if (play.serial !== undefined) settings.serial = play.serial;
    if (play.anyErrorsFatal) settings.max_fail_percentage = 0;
    else if (play.maxFailPercentage !== undefined)
      settings.max_fail_percentage = play.maxFailPercentage;
    if (Object.keys(settings).length) {
      // AFD-562: any_errors_fatal sends every host into the rescue. A share of failed hosts does not:
      // Ansible does not count a failure that a rescue takes, so only the failed hosts roll back.
      const { max_fail_percentage: limit, ...rest } = settings;
      // AFD-562: Ansible holds the failed hosts of a batch against that batch, not against all.
      const batch =
        play.serial !== undefined && limit && limit < 100 ? { max_fail_per_batch: true } : {};
      const uncounted =
        limit === undefined || play.anyErrorsFatal
          ? []
          : own.filter((s) => this.rescued.has(s.node.id));
      for (const s of own) {
        // AFD-562: no host fails at an approval, so it has no limit.
        const free = uncounted.includes(s) || s.node.type === 'approval';
        const set = { ...(free ? rest : { ...settings, ...batch }), ...s.node.settings };
        if (Object.keys(set).length) s.node.settings = set;
      }
      const handled = own.some((s) => this.rescued.has(s.node.id));
      this.notes.push(
        `Play "${play.name}": ${Object.keys(settings).join(' and ')} now apply to each of its steps, not to the play as a whole${play.anyErrorsFatal ? ' (any_errors_fatal became max_fail_percentage 0)' : ''}.${
          play.anyErrorsFatal && handled
            ? ' When one host fails in a block with a rescue, all hosts take the rescue, as in the playbook. Later plays of the playbook leave out the hosts that had not failed; in the flow all of them go on.'
            : ''
        }${
          uncounted.length
            ? ' The steps of a block with a rescue got no max_fail_percentage: Ansible does not count a failure that is rescued, and only the failed hosts take the rescue.'
            : ''
        }${
          batch.max_fail_per_batch && uncounted.length < own.length
            ? ' As in the playbook, max_fail_percentage is a share of each batch (max_fail_per_batch); the failures of each step count for themselves.'
            : ''
        }${play.serial !== undefined ? ` ${BATCHES}` : ''}`,
      );
    }
    const lists = own.filter((s, i) => i > 0 && READS_ALL_HOSTS.test(JSON.stringify(s.node)));
    if (lists.length)
      this.notes.push(
        `${lists.map((s) => s.node.key).join(', ')}: ansible_play_hosts_all has the hosts that come to the step. In the playbook it also has those that failed or ended earlier in the play.`,
      );
    if (play.batches)
      this.notes.push(
        `Play "${play.name}": serial with a list of batches (${play.batches}) has no place in a flow and was left out, so every step runs on all hosts at once. ${BATCHES}`,
      );
    if (play.repeated.length)
      this.notes.push(
        `Play "${play.name}": ${play.repeated.join(', ')} ${play.repeated.length === 1 ? 'is a role' : 'are roles'} named more than once (under roles: or as a dependency). Ansible runs such a role once in a play; the flow runs it each time. Delete the step that is too many, or take the dependency out of the role's meta.`,
      );
    if (play.dropped.length) this.notes.push(`Play "${play.name}": ${noPlace(play.dropped)}.`);
    if (play.collections.length)
      this.notes.push(
        `Play "${play.name}" searches collections ${play.collections.join(', ')}: steps are bound by full name where it was known.`,
      );
  }

  // ---- items -------------------------------------------------------------------------------------

  private items(list: Item[], level: Level, handlers: Handlers, suffix = ''): void {
    for (const item of list) this.item(item, level, handlers, suffix);
  }

  /**
   * Builds a part only some hosts run: a handler flushed in it still runs later for the others. The
   * ends of the play in it are given back, for `endOthers` where the ways meet.
   */
  private aside(handlers: Handlers, build: () => void): { m: MetaForm; flag: string }[] {
    const ends: { m: MetaForm; flag: string }[] = [];
    const outerEnds = this.ends;
    this.ends = ends;
    const outer = handlers.flushed;
    const flushed: NonNullable<Handlers['flushed']> = [];
    handlers.flushed = flushed;
    build();
    handlers.flushed = outer;
    for (const { handler, by, result } of flushed) {
      const set = handlers.notified.get(handler) ?? new Set<Notifier>();
      set.add(result ? { ...by, ran: [...(by.ran ?? []), result] } : by);
      handlers.notified.set(handler, set);
    }
    this.ends = outerEnds;
    return ends;
  }

  private item(item: Item, level: Level, handlers: Handlers, suffix: string): void {
    switch (item.kind) {
      case 'task':
        this.task(item, level, handlers, suffix);
        return;
      case 'block':
        this.block(item, level, handlers, suffix);
        return;
      case 'include':
        this.include(item, level, handlers, suffix);
        return;
      case 'role':
        this.role(item, level, suffix);
        return;
      case 'meta':
        this.meta(item, level, handlers);
        return;
    }
  }

  private task(
    t: TaskForm,
    level: Level,
    handlers: Handlers,
    suffix: string,
    when?: string,
    titled?: string,
    /** Its result is read later: a name of its own. */
    kept = false,
  ): void {
    // AFD-562: with a time, the pause goes on by itself: no approval, which waits for a person.
    const timed = t.params.seconds != null || t.params.minutes != null;
    if (shortName(t.module) === 'pause' && typeof t.params.prompt === 'string' && !timed) {
      const node: FlowNode = {
        id: this.opts.newId(),
        key: this.key(level, `${t.name || 'approval'}${suffix}`, 'approval'),
        type: 'approval',
        title: t.name || 'Approval',
        intent: t.params.prompt,
        status: 'draft',
      };
      this.place(level, node);
      this.notes.push(
        `${node.key}: the pause with a prompt became an approval (approved locally, asked in AWX).`,
      );
      const gone = Object.keys(t.params).filter((k) => k !== 'prompt');
      if (gone.length) this.notes.push(`${node.key}: ${noPlace(gone, true)}.`);
      if (t.register)
        this.notes.push(
          `${node.key}: nothing is registered as ${t.register}: an approval keeps no typed answer. Make it an input of the flow if a step reads it.`,
        );
      const left = Object.keys(t.keywords).filter((k) => /^(when|loop|with_.*)$/.test(k));
      if (left.length)
        this.notes.push(
          `${node.key}: ${noPlace(left, true)}: the approval is asked every time. For a when, put a decision before it.`,
        );
      return;
    }
    const title = titled || cleanTitle(t.name) || shortName(t.module);
    const key = this.key(level, `${title}${suffix}`, 'step');
    if (shortName(t.module) === 'add_host') {
      const { groups, group, groupname } = t.params;
      this.adders.push({ key, groups: [groups ?? group ?? groupname ?? []].flat().join(',') });
    }
    const origin = this.origin(t.origin.path, t.name || t.module);
    // AFD-524: a pasted task may notify a handler that was not copied with it.
    const lost = t.notify.filter((n) => !handlers.list.some((h) => h.topics.has(n)));
    const plain = lost.filter((n) => !n.includes('{{'));
    if (plain.length)
      this.notes.push(
        this.opts.pasted
          ? `${key}: notifies ${plain.join(', ')}, which was not copied: the notification is left out.`
          : `${key}: notifies ${plain.join(', ')}, which is not a handler of its play (it may be a role's): the notification is left out, so the handler does not run. Add its work as a step this one notifies.`,
      );
    for (const n of lost.filter((n) => n.includes('{{'))) {
      const may = [
        ...new Set(handlers.list.flatMap((h) => (mayMean(n, h.topics) ? [h.form.name] : []))),
      ].filter(Boolean);
      this.notes.push(
        `${key}: notifies "${n}", a name only a run knows, so no handler runs for it in the flow${may.length ? ` (it may mean ${may.join(', ')})` : ''}. Write the name of the handler and ${this.opts.pasted ? 'paste' : 'import'} again, or add its work as a step this one notifies.`,
      );
    }
    const notifies = t.notify.length > lost.length;
    // A handler reads the change from the register, which no step of another level may take.
    const auto = `${groupPart(key)}_result`;
    const register =
      t.register ?? (notifies || kept || this.changes.has(auto) ? this.own(auto) : undefined);
    if (register && kept) this.changes.add(register);
    if (register && notifies) this.changes.add(register);
    if (this.opts.pasted) {
      for (const f of t.files) if (!f.templated) this.relative.push(`${f.written} (${key})`);
      if (readsPlaybookDir([t.params, t.keywords])) this.relative.push(`playbook_dir (${key})`);
    }
    this.fileNotes(key, t.files, t.origin.path);
    // AFD-176: local files and playbook_dir as the generated play finds them.
    const local = this.opts.pasted
      ? { params: t.params, keywords: t.keywords }
      : localize(t.params, t.keywords, t.files, this.playDir);
    const params = local.params;
    let keywords = { ...local.keywords };
    if (when) {
      const list = [...(keywords.when === undefined ? [] : [keywords.when].flat()), when];
      keywords.when = list.length === 1 ? list[0] : list;
    }
    keywords = this.scrub(keywords, 'keywords') as Record<string, unknown>;
    const ref = t.fqcn ?? t.module;
    const impl: ImplBinding = {
      kind: 'module',
      ref,
      ...(Object.keys(params).length
        ? { params: this.scrub(params, 'params') as Record<string, unknown> }
        : {}),
      ...(register ? { register } : {}),
      ...(Object.keys(keywords).length ? { keywords } : {}),
    };
    const settings: NodeSettings = {};
    if (t.become) settings.become = true;
    if (t.tags.length) settings.tags = [...new Set(t.tags)];
    withTimeout(settings, t.timeout);
    if (t.retries !== undefined) settings.retries = t.retries;
    if (t.delay !== undefined) settings.delay = t.delay;
    if (t.until) settings.until = t.until;
    const node: FlowNode = {
      id: this.opts.newId(),
      key,
      type: 'task',
      title: titled || cleanTitle(t.name) || shortName(ref),
      // AFD-194: the title already says what the source's name says.
      ...(titled && t.name && t.name !== titled
        ? { intent: t.name }
        : t.name
          ? {}
          : { intent: `Runs ${ref}` }),
      status: t.fqcn ? 'implemented' : 'draft',
      impl,
      ...(t.strange ? { disabled: true } : {}),
      ...(Object.keys(settings).length ? { settings } : {}),
      ...(t.ignoreUnreachable ? { ports: ['unreachable'] } : {}),
      origin,
    };
    if (!t.fqcn)
      this.notes.push(
        `${key}: module ${t.module} is not fully qualified and not known here; check the binding (draft).`,
      );
    if (t.dropped.length) this.notes.push(`${key}: ${noPlace(t.dropped, true)}.`);
    const info = this.info(node, level);
    if (register) info.produces.set(register, 'register');
    if (shortName(ref) === 'set_fact')
      for (const k of Object.keys(t.params)) if (k !== 'cacheable') info.produces.set(k, 'fact');
    this.place(level, node, t.ignoreUnreachable ? ['unreachable'] : []);
    // Notifications: the handlers this step notifies until the next flush (AFD-292).
    for (const topic of register ? t.notify : [])
      handlers.list.forEach((h, i) => {
        if (!h.topics.has(topic)) return;
        const set = handlers.notified.get(i) ?? new Set<Notifier>();
        set.add({ node, level, register: register as string });
        handlers.notified.set(i, set);
      });
  }

  /** What a step names by a path that was not found. */
  private fileNotes(key: string, files: LocalFile[], from: string): void {
    for (const f of files)
      if (f.also)
        this.notes.push(
          `${key}: ${f.written} (${f.param}) can be in two folders, and Ansible takes the first that has the file: ${f.path}, then ${f.also}. The flow reads only the first: a host whose file is in the other one fails.`,
        );
      else if (f.templated)
        this.notes.push(
          `${key}: ${f.written} (${f.param}) is found only when the flow runs. If it is a relative path, the flow looks for it in another folder: write it from the repository root ({{ afd_repo_root }}/...).`,
        );
      else if (!f.path && !this.opts.pasted)
        this.notes.push(
          `${key}: ${f.written} (${f.param}) was not found next to ${from}; kept as written.`,
        );
  }

  /** A step bound to a module that the import adds itself (vars files, facts). */
  private module(
    level: Level,
    spec: { title: string; intent: string; ref: string; params: Record<string, unknown> },
    ports: string[] = [],
  ): FlowNode {
    const node: FlowNode = {
      id: this.opts.newId(),
      key: this.key(level, spec.title, 'step'),
      type: 'task',
      title: spec.title,
      intent: spec.intent,
      status: 'implemented',
      impl: {
        kind: 'module',
        ref: spec.ref,
        ...(Object.keys(spec.params).length ? { params: spec.params } : {}),
      },
      ...(ports.length ? { ports } : {}),
    };
    this.place(level, node, ports);
    return node;
  }

  private draft(level: Level, title: string, intent: string): FlowNode {
    const node: FlowNode = {
      id: this.opts.newId(),
      key: this.key(level, title, 'step'),
      type: 'task',
      title: title || 'Step',
      intent,
      status: 'draft',
    };
    this.place(level, node);
    return node;
  }

  /**
   * Handlers notified since the last flush run now, once each, in the order they are defined
   * (AFD-292): a step marked `notified`, which the steps that notified it name in `notify`. A
   * handler flushed twice is two steps, each named by the steps before its own flush.
   */
  private flush(level: Level, handlers: Handlers): void {
    handlers.list.forEach((h, i) => {
      const by = [...(handlers.notified.get(i) ?? [])];
      if (!by.length) return;
      // A handler may notify others: one defined later runs in this flush, one before it (still
      // notified then) in the next, as in Ansible.
      handlers.notified.delete(i);
      const registered = new Map(this.registered);
      // Notify links are within one level. A handler notified from another level (a task in a
      // block, which is a subflow) runs on the notifying steps' registers instead, as before.
      const linked = by.every((n) => n.level === level && !n.ran);
      const when = linked
        ? undefined
        : by
            .map((n) =>
              [
                `(${n.register} | default({})) is changed`,
                ...(n.ran ?? []).map((r) => `(${r} | default({})).changed is not defined`),
              ].join(' and '),
            )
            .map((c) => (by.length > 1 && c.includes(' and ') ? `(${c})` : c))
            .join(' or ');
      const before = level.nodes.length;
      this.task(h.form, level, handlers, '', when, undefined, !!handlers.flushed);
      const handler = level.nodes.slice(before).find((n) => n.type === 'task');
      if (!handler) return;
      // A register the handler names itself may hold an earlier run. Then the hosts it ran for run
      // it again, which is better than a handler that never does.
      const result =
        h.form.register && registered.has(h.form.register) ? undefined : handler.impl?.register;
      if (handlers.flushed)
        for (const n of by)
          handlers.flushed.push({ handler: i, by: n, ...(result ? { result } : {}) });
      for (const n of by) {
        const later = registered.get(n.register);
        if (later && later !== n.node)
          this.notes.push(
            `${handler.key}: does not see a change of ${n.node.key}, which notifies it: ${later.key} registers ${n.register} again before the handler runs. Give ${n.node.key} a register of its own (Binding).`,
          );
      }
      if (!linked) return;
      const listen = h.form.listen.filter(Boolean);
      handler.notified = listen.length ? { listen } : {};
      for (const { node } of by) node.notify = [...new Set([...(node.notify ?? []), handler.key])];
    });
  }

  private block(b: BlockForm, level: Level, handlers: Handlers, suffix: string): void {
    if (!b.rescue.length && !b.always.length) {
      this.items(b.items, level, handlers, suffix);
      return;
    }
    const title = b.name || 'Block';
    // A host that fails before a flush in the block is still to run the handlers.
    const ends: { m: MetaForm; flag: string }[] = [];
    const some = (build: () => void) => {
      if (b.rescue.length) ends.push(...this.aside(handlers, build));
      else build();
    };
    const sub = this.subflow(level, `${title}${suffix}`, (inner) =>
      some(() => this.items(b.items, inner, handlers, suffix)),
    );
    const ok: PortRef[] = [{ node: sub.id, port: 'ok_hosts' }];
    let failed: PortRef[] = [{ node: sub.id, port: 'failed_hosts' }];
    if (b.rescue.length) {
      for (const n of walkNodes([sub])) this.rescued.add(n.id);
      level.cursor = failed;
      const first = level.nodes.length;
      const outer = level.caught;
      const caught: PortRef[] = [];
      if (b.always.length) level.caught = caught;
      some(() => this.items(b.rescue, level, handlers, suffix));
      level.caught = outer;
      ok.push(...level.cursor);
      const rescue = level.nodes.slice(first);
      this.failureFacts(rescue);
      // Hosts that fail inside the rescue still run the always steps, then fail. A block in it may
      // have sent its own on already (AFD-562).
      const sent = new Set(
        level.edges.filter((e) => e.from.port === 'failed_hosts').map((e) => e.from.node),
      );
      failed = rescue
        .filter((n) => (n.type === 'task' || n.type === 'subflow') && !sent.has(n.id))
        .map((n) => ({ node: n.id, port: 'failed_hosts' }));
      failed.push(...caught);
    }
    if (ends.length) {
      level.cursor = ok;
      this.endOthers(level, ends);
      ok.splice(0, ok.length, ...level.cursor);
    }
    if (!b.always.length) {
      level.cursor = ok;
      return;
    }
    // AFD-178: one always chain. Hosts on the failure path are marked first, run the same steps,
    // and fail after them; a copy of the chain registered every variable twice.
    // The mark stays with the host, so each block has its own: an outer block may recover a host the
    // inner one marked. Steps that join a flow cannot see its marks: a part of an id tells theirs.
    const joins = this.opts.pasted || this.opts.allInputs;
    const flag = this.own(
      `afd_failed_${groupPart(sub.key)}${joins ? `_${sub.id.slice(-6).toLowerCase()}` : ''}`,
    );
    let marker: FlowNode | undefined;
    if (failed.length) {
      level.cursor = failed;
      marker = this.module(level, {
        title: `Mark the failure of ${title}`,
        intent: `Hosts that failed in ${title} run the always steps, then fail`,
        ref: 'ansible.builtin.set_fact',
        params: { [flag]: true },
      });
    }
    level.cursor = [...ok, ...(marker ? [{ node: marker.id, port: 'ok_hosts' }] : [])];
    this.items(b.always, level, handlers, suffix);
    if (!marker || !level.cursor.length) return;
    const gate: FlowNode = {
      id: this.opts.newId(),
      key: this.key(level, `${title} failed${suffix}`, 'decision'),
      type: 'decision',
      title: `Failed in ${title}?`,
      intent: 'Hosts that failed before the always steps fail here, as in the source',
      condition: `${flag} | default(false) | bool`,
      status: 'implemented',
    };
    this.place(level, gate);
    this.failExit(
      level,
      [{ node: gate.id, port: 'true' }],
      `${title}: failed before the always steps`,
    );
    level.cursor = [{ node: gate.id, port: 'false' }];
  }

  /**
   * AFD-186: a rescue step reads the failure from the host facts every step's rescue keeps, since
   * it runs in a play of its own (ansible_failed_result is gone there).
   */
  private failureFacts(nodes: FlowNode[]): void {
    const fix = (s: string) =>
      s
        .replaceAll(/\bansible_failed_task\.name\b/g, 'afd_failed_task')
        .replaceAll(/\bansible_failed_task\b/g, 'afd_failed_task')
        .replaceAll(/\bansible_failed_result\b/g, 'afd_failed_result');
    for (const n of walkNodes(nodes)) {
      const impl = n.impl;
      if (!impl || !readsFailure(impl)) continue;
      if (impl.params) impl.params = mapStrings(impl.params, fix) as Record<string, unknown>;
      if (impl.keywords) impl.keywords = mapStrings(impl.keywords, fix) as Record<string, unknown>;
      this.notes.push(
        `${n.key}: reads the failure as afd_failed_result and afd_failed_task (the failed step's rescue keeps them; ansible_failed_result is gone in a later play).`,
      );
    }
  }

  private include(inc: IncludeForm, level: Level, handlers: Handlers, suffix: string): void {
    if (!inc.items) {
      if (inc.path || (this.opts.pasted && inc.file)) {
        this.includeStep(inc, level, suffix);
        return;
      }
      const node = this.draft(
        level,
        inc.name || `Include ${inc.file}`,
        `Includes ${inc.file} (not read in: ${inc.dynamic})`,
      );
      this.notes.push(
        `${node.key}: ${inc.file} is not read in because ${inc.dynamic}: a draft step.`,
      );
      return;
    }
    const file = basename(inc.file).replace(/\.ya?ml$/, '');
    // AFD-194: an include without a name is told apart by the plain values it passes.
    const hint = Object.values(inc.vars ?? {})
      .filter((v): v is string => typeof v === 'string' && v.length <= 30 && !v.includes('{'))
      .join(' ');
    const title = inc.name || (hint ? `${file}: ${hint}` : file);
    // AFD-149: include_tasks checks its `when` once, before the file runs: a decision whose
    // false side goes around the file's subflow (import_tasks puts it on each task instead).
    const gate = inc.when?.length ? this.includeGate(level, title, suffix, inc.when) : undefined;
    const first = level.nodes.length;
    const items = inc.items;
    const only = items.length === 1 ? items[0] : undefined;
    const build = () => {
      if (only?.kind === 'task') {
        // AFD-194: a one-task file is a step on this level, titled by the include.
        this.task(only, level, handlers, suffix, undefined, title);
      } else
        this.subflow(level, `${title}${suffix}`, (inner) =>
          this.items(items, inner, handlers, suffix),
        );
    };
    const ends = gate ? this.aside(handlers, build) : [];
    if (!gate) build();
    this.pruneVars(level.nodes.slice(first), Object.keys(inc.vars ?? {}));
    if (gate) level.cursor = [...level.cursor, { node: gate.id, port: 'false' }];
    this.endOthers(level, ends);
  }

  /**
   * AFD-562: end_play ends the play for every host, also for those that did not come by it (an
   * include whose `when` left them out). Where the ways meet again, they are asked whether it did.
   */
  private endOthers(level: Level, ends: readonly { m: MetaForm; flag: string }[]): void {
    for (const { m, flag } of ends)
      this.endMeta(
        {
          ...m,
          name: `${m.name ? cleanTitle(m.name) : `meta ${m.action}`}, for the other hosts`,
          keywords: {
            when: `groups['all'] | map('extract', hostvars) | selectattr('${flag}', 'defined') | selectattr('${flag}') | list | length > 0`,
          },
        },
        level,
        true,
      );
  }

  /**
   * AFD-179: an include the import cannot read in (a loop, a file that includes itself) runs as
   * in the source: a step bound to include_tasks with the include's vars, loop and when.
   */
  private includeStep(inc: IncludeForm, level: Level, suffix: string): void {
    const file = basename(inc.file).replace(/\.ya?ml$/, '');
    const title = cleanTitle(inc.name) || `Run ${file}`;
    const key = this.key(level, `${title}${suffix}`, 'step');
    const pasted = !!this.opts.pasted;
    const keywords = this.scrub(
      pasted ? inc.keywords : localize({}, inc.keywords, [], this.playDir).keywords,
      'keywords',
    ) as Record<string, unknown>;
    const settings: NodeSettings = {};
    if (inc.become) settings.become = true;
    withTimeout(settings, inc.timeout);
    if (inc.tags.length) settings.tags = [...new Set(inc.tags)];
    const node: FlowNode = {
      id: this.opts.newId(),
      key,
      type: 'task',
      title,
      intent: `Runs ${inc.file} as include_tasks${pasted ? '' : ` (${inc.dynamic})`}`,
      status: 'implemented',
      ...(inc.strange ? { disabled: true } : {}),
      impl: {
        kind: 'module',
        ref: 'ansible.builtin.include_tasks',
        params: { file: pasted ? inc.file : fromRoot(inc.path ?? inc.file) },
        ...(Object.keys(keywords).length ? { keywords } : {}),
      },
      ...(Object.keys(settings).length ? { settings } : {}),
      origin: this.origin(inc.origin.path, inc.name || inc.file),
    };
    this.info(node, level);
    this.place(level, node);
    if (inc.dropped?.length) this.notes.push(`${key}: ${noPlace(inc.dropped, true)}.`);
    this.fileNotes(key, inc.files ?? [], inc.origin.path);
    if (pasted) {
      for (const f of inc.files ?? [])
        if (!f.templated) this.relative.push(`${f.written} (${key})`);
      if (!inc.file.startsWith('/')) this.relative.push(`${inc.file} (${key})`);
      return;
    }
    this.notes.push(
      `${key}: ${inc.file} runs as include_tasks because ${inc.dynamic}; its tasks are not steps of the flow.`,
    );
    if (inc.portability?.length)
      this.notes.push(
        `${key}: ${inc.file} ${inc.portability.join(' and ')}, which point at generated/ when the flow runs: write paths in it from {{ afd_repo_root | default(playbook_dir) }}.`,
      );
  }

  /**
   * AFD-187: the vars an include passes reach every task read in; a step keeps those it reads
   * (template and role steps and includes keep all: their files read vars the import cannot see).
   */
  private pruneVars(nodes: FlowNode[], names: string[]): void {
    if (!names.length) return;
    for (const n of walkNodes(nodes)) {
      const impl = n.impl;
      const vars = impl?.keywords?.vars;
      if (impl?.kind !== 'module' || !vars || typeof vars !== 'object') continue;
      if (/(^|\.)(template|include_tasks|import_tasks|include_role|import_role)$/.test(impl.ref))
        continue;
      const { vars: _drop, ...rest } = impl.keywords ?? {};
      const reads = new Set(readsOf({ ...n, impl: { ...impl, keywords: rest } }));
      const kept = Object.fromEntries(
        Object.entries(vars as Record<string, unknown>).filter(
          ([k]) => !names.includes(k) || reads.has(k),
        ),
      );
      impl.keywords = Object.keys(kept).length ? { ...rest, vars: kept } : rest;
      if (!Object.keys(impl.keywords).length) delete impl.keywords;
    }
  }

  /**
   * A decision that lets the hosts for which an include's `when` holds into the include. It gives the
   * answer the `when` gave, also where a decision would read a backslash otherwise (AFD-560).
   */
  private includeGate(
    level: Level,
    title: string,
    suffix: string,
    when: unknown[],
    as?: { title: string; note: string },
  ): FlowNode {
    const parts = when.map((w) =>
      typeof w === 'string' ? whenAsCondition(w.trim()) : JSON.stringify(w),
    );
    const condition =
      parts.length === 1 ? (parts[0] as string) : parts.map((p) => `(${p})`).join(' and ');
    const gate: FlowNode = {
      id: this.opts.newId(),
      key: this.key(level, `${title} when${suffix}`, 'decision'),
      type: 'decision',
      title: as?.title ?? `Run ${title}?`,
      condition,
      status: 'implemented',
    };
    this.place(level, gate);
    level.cursor = [{ node: gate.id, port: 'true' }];
    this.notes.push(
      `${gate.key}: ${as?.note ?? `include_tasks checks its when once, before ${title} runs: a decision (true runs it, false goes around it).`}`,
    );
    return gate;
  }

  private role(r: RoleForm, level: Level, suffix: string): void {
    const settings: NodeSettings = {};
    if (r.become) settings.become = true;
    withTimeout(settings, r.timeout);
    if (r.tags.length) settings.tags = [...new Set(r.tags)];
    const params = this.scrub(r.params, 'params') as Record<string, unknown>;
    const keywords = this.scrub(r.keywords, 'keywords') as Record<string, unknown>;
    const found = !!r.dir || r.onRolesPath;
    const status = found ? 'implemented' : 'draft';
    if (!found)
      this.notes.push(
        `Role ${r.ref} was not found in the repository: add it to roles/, or bind its step to another.`,
      );
    else if (!r.onRolesPath)
      this.notes.push(
        // AFS-210: the two ways on, with the folder named (runs search the project's top roles/).
        `Role ${r.ref} is in ${r.dir}, which runs do not search: move it to roles/ at the top of the project, or add ${(r.dir ?? '').split('/').slice(0, -1).join('/') || '.'} to roles_path in ansible.cfg.`,
      );
    if (r.handlers) this.rolesWithHandlers.add(r.ref);
    if (r.dropped.length) this.notes.push(`Role ${r.ref}: ${noPlace(r.dropped)}.`);
    const binding = (extra: Record<string, unknown>, kw: Record<string, unknown>): ImplBinding => ({
      kind: 'role',
      ref: r.ref,
      ...(Object.keys({ ...params, ...extra }).length ? { params: { ...params, ...extra } } : {}),
      ...(Object.keys(kw).length ? { keywords: kw } : {}),
    });
    if (r.split) {
      const split = r.split;
      const sub = this.subflow(
        level,
        `${r.name}${suffix}`,
        (inner) => {
          split.forEach((step, i) => {
            const node: FlowNode = {
              id: this.opts.newId(),
              key: this.key(inner, step.name, 'step'),
              type: 'task',
              title: step.name,
              intent: `${r.ref}: tasks/${step.tasksFrom}`,
              status,
              ...(r.strange ? { disabled: true } : {}),
              impl: binding({ tasks_from: step.tasksFrom }, mergeKeywords(keywords, step.keywords)),
            };
            const own = withTimeout(step.tags.length ? { tags: step.tags } : {}, r.timeout);
            if (Object.keys(own).length) node.settings = own;
            const info = this.info(node, inner);
            // What the role sets is attributed to its last step.
            if (i === split.length - 1) for (const o of r.outputs) info.produces.set(o, 'fact');
            this.place(inner, node);
          });
        },
        {
          impl: { kind: 'role', ref: r.ref },
          intent: `Runs role ${r.ref}, one step per task file`,
        },
      );
      delete settings.timeout;
      if (Object.keys(settings).length) sub.settings = settings;
      return;
    }
    const node: FlowNode = {
      id: this.opts.newId(),
      key: this.key(level, `${r.name}${suffix}`, 'role'),
      type: 'task',
      title: r.name,
      intent: `Runs role ${r.ref}`,
      status,
      ...(r.strange ? { disabled: true } : {}),
      impl: binding({}, keywords),
      ...(Object.keys(settings).length ? { settings } : {}),
    };
    const info = this.info(node, level);
    for (const o of r.outputs) info.produces.set(o, 'fact');
    this.place(level, node);
    this.fileNotes(node.key, r.files ?? [], r.origin.path);
  }

  private meta(m: MetaForm, level: Level, handlers: Handlers): void {
    if (m.action === 'flush_handlers') {
      this.flush(level, handlers);
      return;
    }
    if (m.action === 'noop') return;
    if (/^end_(play|host|batch)$/.test(m.action)) {
      this.endMeta(m, level);
      return;
    }
    const node = this.draft(level, m.name || `meta ${m.action}`, `meta: ${m.action}`);
    this.notes.push(
      `${node.key}: meta ${m.action} has no flow equivalent: a draft step that lets hosts through.`,
    );
  }

  /**
   * AFD-180: meta end_play / end_host / end_batch ends the hosts it applies to, skipping the
   * always steps: an end node (a decision on its `when` first). A pass-through step would carry a
   * dry run on into the change.
   */
  private endMeta(m: MetaForm, level: Level, others = false): void {
    const when = m.keywords.when;
    const label = m.name ? cleanTitle(m.name) : `meta ${m.action}`;
    let gate: FlowNode | undefined;
    let whens: unknown[] = Array.isArray(when) ? when : [when];
    // AFD-562: Ansible asks one host and ends the play for all of them. Where each host goes its own
    // way that answer has to be the same for all.
    const together = this.onOwnHosts && m.action !== 'end_host';
    if (together && (when !== undefined || this.ends)) {
      const flag = this.own(`afd_ends_${groupPart(keyBase(label, 'play'))}`);
      const parts = (when === undefined ? [true] : whens).map((w) =>
        typeof w === 'string' ? w.trim() : JSON.stringify(w),
      );
      const ask = this.module(level, {
        title: `Ask one host: ${label}`,
        intent: others
          ? `Whether the meta ${m.action} before ended the play for some hosts, and so for all`
          : `meta ${m.action} asks the first host of the play and ends it for all of them`,
        ref: 'ansible.builtin.set_fact',
        params: { [flag]: `{{ ${parts.map((p) => `(${p})`).join(' and ')} }}` },
      });
      if (ask.impl) ask.impl.keywords = { run_once: true };
      whens = [`${flag} | default(false) | bool`];
      if (this.ends && m.action === 'end_batch' && this.batched)
        this.notes.push(
          `${ask.key}: in the flow meta end_batch ends only the hosts that come to it; in the playbook it ends the whole batch, also hosts that go round it. Check the steps after.`,
        );
      else this.ends?.push({ m, flag });
    }
    if (when !== undefined)
      gate = this.includeGate(level, label, '', whens, {
        title: `End here? (${m.action})`,
        note: others
          ? `the hosts that did not come to the meta ${m.action} before stop here when it ended the play, as in the playbook.`
          : together
            ? `meta ${m.action} with when: the first host of the play answers for all of them, as in the playbook, and a decision ends the play or goes on.`
            : `meta ${m.action} with when: a decision; true ends those hosts, false goes on.`,
      });
    const end: FlowNode = {
      id: this.opts.newId(),
      key: this.key(level, `ended ${m.action}`, 'end'),
      type: 'end',
      title: m.name ? cleanTitle(m.name) : `Ended (${m.action})`,
      outcome: 'success',
      intent: `meta ${m.action}: the source ends ${m.action === 'end_host' ? 'the host' : 'the play for these hosts'} here, without the always steps`,
    };
    this.place(level, end);
    if (gate) level.cursor = [{ node: gate.id, port: 'false' }];
    if (others) return;
    if (this.onOwnHosts)
      this.notes.push(
        `${end.key}: meta ${m.action} became an end node${gate ? ' after a decision on its when' : ''}. It ends this play for ${m.action === 'end_host' ? 'the host' : 'its hosts'}; the plays after it still have them, as in the playbook.`,
      );
    else
      this.notes.push(
        `${end.key}: meta ${m.action} became an end node${gate ? ' after a decision on its when' : ''}. In the flow it ends these hosts' run${level.top ? '' : " (they do not return to the subflow's parent)"}${m.action === 'end_play' ? '; the source ends the play for every host at once, the flow decides per host' : ''}.`,
      );
    if (!gate)
      this.notes.push(
        `${end.key}: the steps after an unconditional meta ${m.action} never run; they stay in the flow without a wire into them.`,
      );
  }

  // ---- data --------------------------------------------------------------------------------------

  /**
   * Every variable a step reads that an earlier step registered or set becomes an input of the
   * reader (`from: <producer>.<name>`); the producer gets the output, lifted out of the subflows in
   * between. Flow inputs read directly get `from: flow.<name>`.
   */
  private wireData(top: Level): void {
    const ordered = [...this.steps.values()].sort((a, b) => a.seq - b.seq);
    const latest = new Map<string, StepInfo>();
    for (const step of ordered) {
      const given = this.playVarsOf(step, latest);
      for (const name of new Set([...readsOf(step.node), ...given])) {
        if (MAGIC_VARS.test(name) || step.node.inputs?.[name]) continue;
        const producer = latest.get(name);
        if (producer && producer !== step) this.connect(producer, step, name);
        else if (given.has(name)) this.addInput(step.node, name, undefined, 'any');
        else if (name in this.inputs)
          this.addInput(step.node, name, `flow.${name}`, this.inputs[name]?.type ?? 'any');
        else if (Object.hasOwn(this.opts.pasted?.flowInputs ?? {}, name))
          this.addInput(
            step.node,
            name,
            `flow.${name}`,
            this.opts.pasted?.flowInputs[name]?.type ?? 'any',
          );
        else this.unknownReads.add(name);
      }
      // The play's own value, for a host nothing gave another one.
      for (const name of given) {
        const field = step.node.inputs?.[name];
        if (!field) continue;
        field.default = step.vars[name];
        if (!field.from) field.type = typeOf(step.vars[name]);
      }
      for (const [name] of step.produces) latest.set(name, step);
    }
    void top;
  }

  /**
   * AFD-490: the play vars that are not flow inputs a step needs: those it reads, those the values
   * of these read in turn, and all of them for a step that reads what the import cannot see (a role,
   * a template, a task file, a variable from the inventory or a vars file that may read them).
   */
  private playVarsOf(step: StepInfo, latest: ReadonlyMap<string, StepInfo>): Set<string> {
    const all = Object.keys(step.vars);
    const { type, impl, condition } = step.node;
    if (!all.length || type === 'subflow' || !(impl || condition)) return new Set();
    const reads = allReads(step.node);
    const seen = new Set<string>();
    let hidden = OPAQUE.test(impl?.ref ?? '') || impl?.kind === 'role';
    for (const stack = [...reads]; stack.length; ) {
      const name = stack.pop() as string;
      if (seen.has(name) || MAGIC_VARS.test(name)) continue;
      seen.add(name);
      if (name in step.vars) stack.push(...refsIn(step.vars[name]));
      else if (this.inputs[name]) stack.push(...refsIn(this.inputs[name]?.default));
      else {
        const producer = latest.get(name);
        const plain =
          producer?.produces.get(name) === 'register' ||
          (producer && shortName(producer.node.impl?.ref ?? '') === 'set_fact');
        if (!plain) hidden = true;
      }
    }
    return new Set(hidden ? all : all.filter((n) => seen.has(n)));
  }

  private addInput(
    node: FlowNode,
    name: string,
    from: string | undefined,
    type: ContractType,
  ): void {
    node.inputs = { ...node.inputs, [name]: { type, ...(from ? { from } : {}) } };
  }

  private connect(producer: StepInfo, consumer: StepInfo, name: string): void {
    const kind = producer.produces.get(name);
    const p = producer.node;
    if (!p.outputs?.[name])
      p.outputs = {
        ...p.outputs,
        [name]: kind === 'register' ? { type: 'dict', from: 'impl.register' } : { type: 'any' },
      };
    // The common level: the deepest subflow both are inside.
    const pp = producer.level.parents;
    const cp = consumer.level.parents;
    let k = 0;
    while (k < pp.length && k < cp.length && pp[k]?.id === cp[k]?.id) k++;
    // Lift the output through the producer's subflows below the common level.
    let child = p;
    for (let i = pp.length - 1; i >= k; i--) {
      const sub = pp[i] as FlowNode;
      if (!sub.outputs?.[name])
        sub.outputs = { ...sub.outputs, [name]: { type: 'any', from: `${child.key}.${name}` } };
      child = sub;
    }
    const type = p.outputs[name]?.type ?? 'any';
    // A key on a level between the consumer and the common level would shadow the producer's.
    const shadowed = cp
      .slice(k)
      .some((sub) =>
        (sub.subflow?.nodes ?? []).some((n) => n.key === child.key && n.id !== child.id),
      );
    if (!shadowed) {
      this.addInput(consumer.node, name, `${child.key}.${name}`, type);
      return;
    }
    // Pass it down through the consumer's subflows' inputs instead.
    let from = `${child.key}.${name}`;
    for (let i = k; i < cp.length; i++) {
      const sub = cp[i] as FlowNode;
      if (!sub.inputs?.[name]) this.addInput(sub, name, from, type);
      from = `${sub.key}.${name}`;
    }
    this.addInput(consumer.node, name, from, type);
  }

  private counts(nodes: FlowNode[]): ImportResult['counts'] {
    const counts = { steps: 0, implemented: 0, drafts: 0 };
    for (const n of walkNodes(nodes)) {
      if (n.type === 'subflow' && n.subflow?.nodes?.length) continue;
      if (n.type === 'task' || n.type === 'approval' || n.type === 'subflow') {
        counts.steps++;
        if (n.status === 'implemented') counts.implemented++;
        else counts.drafts++;
      }
    }
    return counts;
  }
}

/** Steps that run a file the import does not look into. */
export const OPAQUE =
  /(^|\.)(win_)?(template|include_tasks|import_tasks|include_role|import_role)$/;

/** Whether a play may read a variable: its name is somewhere in it, or it runs files not seen here. */
function mentions(play: PlayForm, name: string, value: unknown): boolean {
  const hidden = (items: readonly Item[]): boolean =>
    items.some((i) =>
      i.kind === 'block'
        ? [i.items, i.rescue, i.always].some(hidden)
        : i.kind === 'include'
          ? !i.items || hidden(i.items)
          : i.kind === 'role' || (i.kind === 'task' && OPAQUE.test(i.module)),
    );
  const { sets: _sets, roleVars: _roleVars, unread: _unread, ...own } = play;
  // `name | default('x')` where the other plays set x: the same value without the variable.
  const text = JSON.stringify(own).replaceAll(
    /\b(\w+)\s*\|\s*(?:default|d)\('([^'"\\]*)'\)/g,
    (all, read, given) => (read === name && given === value ? '' : all),
  );
  return (
    new RegExp(`\\b${name.replaceAll(/[^A-Za-z0-9_]/g, '.')}\\b`).test(text) ||
    [play.preTasks, play.roles, play.tasks, play.postTasks, play.handlers].some(hidden)
  );
}

/**
 * Every name a step's own text reads, its condition and the settings its play is given with, but
 * the names its keywords define (loop variables, task vars). A set_fact's own names are there: the
 * first pass of `x: "{{ x + [item] }}"` reads the play's `x`.
 */
function allReads(node: FlowNode): string[] {
  const impl = node.impl;
  const s = node.settings ?? {};
  const kw = keywordReads(impl);
  const own = new Set(kw.own);
  return [
    ...(impl ? [...refsIn(impl.params ?? {}), ...exprRefs(bareParams(impl))] : []),
    ...kw.templated,
    ...kw.bare,
    ...refsIn([s.serial, s.retries, s.delay, s.timeout, s.tags]),
    ...(s.until ? exprRefs(s.until) : []),
    ...(node.condition ? exprRefs(node.condition) : []),
  ].filter((n) => !own.has(n));
}

/**
 * Variables a step reads in its params and keywords, without the names it defines itself. AFD-112:
 * and in its Timing given at run time and its until, which read the step's inputs too.
 */
function readsOf(node: FlowNode): string[] {
  const impl = node.impl;
  // A decision reads its values as a step does (AFD-562).
  if (!impl) return node.condition ? exprRefs(node.condition) : [];
  const kw = keywordReads(impl);
  // AFD-183: a set_fact step may read its own facts (a value it builds up over a loop).
  const facts =
    impl.kind === 'module' && shortName(impl.ref) === 'set_fact'
      ? Object.keys(impl.params ?? {}).filter((k) => k !== 'cacheable')
      : [];
  const own = new Set([...kw.own, ...(impl.register ? [impl.register] : []), ...facts]);
  const s = node.settings ?? {};
  const read = [
    ...refsIn(impl.params ?? {}),
    ...exprRefs(bareParams(impl)),
    ...kw.templated,
    ...kw.bare,
    ...exprRefs([s.retries, s.delay, s.timeout].filter((v) => templated(v))),
    ...(s.until ? exprRefs(s.until) : []),
  ];
  return [...new Set(read)].filter((n) => !own.has(n));
}

/** Whether a binding reads the failure Ansible gives a rescue (ansible_failed_result / _task). */
function readsFailure(impl: ImplBinding): boolean {
  return /\bansible_failed_(result|task)\b/.test(JSON.stringify([impl.params, impl.keywords]));
}

const isDone = (n: FlowNode): boolean =>
  n.type === 'subflow'
    ? n.status === 'implemented'
    : n.type === 'task'
      ? n.status === 'implemented'
      : n.type !== 'approval';

const READS_ALL_HOSTS = /\bansible_play_hosts_all\b/;
const BATCHES =
  'The playbook took one batch of hosts through all its steps before the next, and stopped when a batch failed. Here a step that fails no longer keeps the steps before it from the other hosts: run the flow on a few hosts first, then on the rest.';

const withTimeout = (settings: NodeSettings, timeout?: number | string): NodeSettings => {
  if (timeout) settings.timeout = typeof timeout === 'number' ? duration(timeout) : timeout;
  return settings;
};

/** Whether a templated name may come out as one of a handler's names. */
function mayMean(name: string, topics: ReadonlySet<string>): boolean {
  const parts = name.split(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/);
  if (!parts.some((p) => p.trim())) return false;
  const like = new RegExp(`^${parts.map((p) => p.replaceAll(/\W/g, '\\$&')).join('.*')}$`, 's');
  return [...topics].some((t) => like.test(t));
}

/** Plays in source order, imported ones included. */
/** Tasks a list runs: blocks with their rescue and always, read-in includes; a role counts once. */
function taskCount(items: readonly Item[]): number {
  let n = 0;
  for (const i of items)
    if (i.kind === 'block') n += taskCount(i.items) + taskCount(i.rescue) + taskCount(i.always);
    else if (i.kind === 'include') n += i.items ? taskCount(i.items) : 1;
    else n += 1;
  return n;
}

/** The play with the most tasks, the first of equals; named plays only. */
export function mainPlay(plays: readonly PlayForm[]): PlayForm | undefined {
  let best: PlayForm | undefined;
  let most = -1;
  for (const p of plays) {
    if (!p.name) continue;
    const n = taskCount([...p.preTasks, ...p.roles, ...p.tasks, ...p.postTasks]);
    if (n > most) {
      best = p;
      most = n;
    }
  }
  return best;
}

export function flatPlays(book: PlaybookForm): PlayForm[] {
  return book.plays.flatMap((p) =>
    p.kind === 'play' ? [p] : p.playbook ? flatPlays(p.playbook) : [],
  );
}

/** "a and b have no place in a flow" of the keywords left out, each once. */
function noPlace(keywords: string[], left = false): string {
  const names = [...new Set(keywords)];
  const one = names.length === 1;
  return `${names.join(', ')} ${one ? 'has' : 'have'} no place in a flow${left ? ` and ${one ? 'was' : 'were'} left out` : ''}`;
}

/** A playbook (as read by readPlaybook) as a flow. */
export function importPlaybook(
  book: PlaybookForm,
  opts: PlaybookImportOptions,
  readNotes: string[] = [],
): ImportResult {
  return new PlaybookImporter(opts).run(book, readNotes);
}

/** Whether hosts add_host puts in these groups may be hosts of the play. */
function fills(groups: string, play: PlayForm): boolean {
  if (/\{\{|[*~[]/.test(groups + play.hosts)) return true;
  const into = new Set([...groups.split(','), 'all'].map((g) => g.trim()));
  return play.hosts.split(/[,:]/).some((p) => into.has(p.trim()));
}
