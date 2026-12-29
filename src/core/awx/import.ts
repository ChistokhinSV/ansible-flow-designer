// AWX workflow → flow document (M9, D-31, ADR-0015): a one-time copy that starts a design.
// AWX edges are per job, flow ports per host; the mapping keeps what AWX does with each job:
// - success → ok_hosts (approved), failure → failed_hosts (rejected, and timeout when set);
// - always is a failure handler in AWX, so its children hang off both of those ports (the flow's
//   own always port would leave failed_hosts open and raise the banner for a handled failure);
// - several children on one edge → a parallel node; several root nodes → start → parallel;
// - convergence "all" → a join (all) in front of the node; "any" → several wires into `in`;
// - AWX runs a convergence "all" node only when every parent ran: an edge that can never do that
//   (its other parent cannot have run) is left out, so the flow never runs a step AWX would not;
// - a failure no edge handles stays open: AWX fails the workflow there too.
// Values that are encrypted or look secret are imported by name only.
import { patternWords } from '../engine/targets';
import { duration } from '../engine/util';
import { importedFlow, LevelBuilder } from '../flow/builder';
import { type IdFactory, slugify } from '../flow/ids';
import { deadPlaybookPorts } from '../flow/joins';
import { buildModel } from '../flow/model';
import type {
  BoundaryExit,
  Contract,
  ContractField,
  ContractType,
  FlowNode,
  NodeSettings,
  Ulid,
} from '../flow/types';
import { walkNodes } from '../flow/walk';
import { flatPlays, importPlaybook } from '../import/playbook';
import type { ImportResult } from '../import/result';
import { cleanVars, isSecret } from '../import/secrets';
import type { PlaybookForm } from '../import/source';
import { patternTerms } from '../scenario/hostPattern';
import { edgeKey, idleEdges, type Result, runsMore } from './convergence';
import { partWords } from './part';
import type {
  Asks,
  LaunchFields,
  SurveyQuestion,
  WorkflowNodeSource,
  WorkflowSource,
} from './workflow';

export interface ImportOptions {
  key: string;
  newId: IdFactory;
  /** Whether a playbook (a repository path) exists in the target repository. */
  hasPlaybook(ref: string): boolean;
  /** AWX id of the source workflow; left out for an export file. */
  sourceId?: number;
  /**
   * Playbooks read from the repository, by ref (AFD-26): a job node whose playbook is here becomes
   * a subflow of its steps instead of one playbook step.
   */
  playbooks?: Map<string, PlaybookForm>;
  /** What the flow records it was imported from (default: an AWX workflow). */
  kind?: 'awx_workflow' | 'awx_job_template';
}

/**
 * Whether a playbook can be expanded into steps: not one the designer generated (it targets
 * `afd_hosts` and routes hosts itself), so it stays a playbook step.
 */
export function expandable(ref: string, book: PlaybookForm): boolean {
  if (/^\.?\/?flows\/[^/]+\/generated\//.test(ref)) return false;
  return !flatPlays(book).some((p) => p.hosts.includes('afd_hosts'));
}

export type { ImportResult };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KIND_LABEL: Record<string, string> = {
  project_update: 'AWX project sync',
  inventory_update: 'AWX inventory sync',
  system_job: 'AWX system job',
};

export { duration };

function typeOf(v: unknown): ContractType {
  if (typeof v === 'string') return 'string';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'any';
  if (Array.isArray(v)) return 'list';
  if (v && typeof v === 'object') return 'dict';
  return 'any';
}

const SURVEY_TYPE: Record<string, ContractType> = {
  text: 'string',
  textarea: 'string',
  password: 'string',
  multiplechoice: 'string',
  multiselect: 'list',
  integer: 'integer',
  float: 'any',
};

/** What the workflow a node is in gives it: that workflow's own, or what it took (CR-D18, R6T8-1). */
interface Above extends Omit<LaunchFields, 'limit'> {
  /** Names the flow's inputs hold: the outer workflow's variables win over those of its jobs. */
  inputs: string[];
  /** Variables of nested workflows, which win over those of the jobs in them. */
  vars: Record<string, unknown>;
  /** Its limit; several when the source does not say which of them holds. */
  limits: string[];
}

const SIMPLE = /^[\w.-]+$/;

/**
 * What a template runs with: what it is given, in place of its own, when it asks for it. When the
 * source does not say whether it does, `sure` tells which of the two to take it for.
 */
const taken = <T>(own: T, given: T | undefined, ask: boolean | undefined, sure = false): T =>
  (ask ?? !sure) ? (given ?? own) : own;

const uniq = (xs: string[]) => [...new Set(xs)];

class Importer {
  readonly notes: string[] = [];
  private readonly hidden = new Set<string>();
  private readonly playbookInputs: Contract = {};
  private steps = 0;
  private implemented = 0;
  private drafts = 0;
  /** The limit the flow's hosts come from, and the steps it holds for. */
  private top: string[] = [];
  private readonly limited: FlowNode[] = [];
  private inventory: string | undefined;
  /** Steps of which one thing is to be said, by what that is. */
  private readonly said = new Map<string, string[]>();

  constructor(private readonly opts: ImportOptions) {}

  run(src: WorkflowSource): ImportResult {
    // Without one of its own, the first a job has is the one the flow is most likely run on.
    this.inventory = src.inventory ?? src.nodes.find((n) => n.job?.inventory)?.job?.inventory;
    this.top = src.limit ? [src.limit] : [];
    const { level } = this.level(src, true, {
      inputs: [...Object.keys(src.extraVars ?? {}), ...(src.survey ?? []).map((q) => q.variable)],
      vars: {},
      limits: this.top,
      inventory: src.inventory,
      branch: src.branch,
      part: src.part,
    });
    if (src.limit) this.limitPlays(this.limited, src.limit);
    for (const [what, steps] of this.said) this.notes.push(what.replace('%', steps.join(', ')));
    const inputs = this.inputs(src);
    // Variables of expanded playbooks join the flow inputs; AWX extra vars and surveys win.
    for (const [k, f] of Object.entries(this.playbookInputs)) if (!(k in inputs)) inputs[k] = f;
    const doc = importedFlow(
      this.opts.newId(),
      {
        key: this.opts.key,
        name: src.name,
        goal: src.description,
        imported_from: {
          kind: this.opts.kind ?? 'awx_workflow',
          template: src.name,
          ...(this.opts.sourceId !== undefined ? { id: this.opts.sourceId } : {}),
          ...(this.opts.kind === 'awx_job_template' && src.nodes[0]?.job?.playbook
            ? { path: src.nodes[0].job.playbook }
            : {}),
        },
        inputs,
      },
      level,
    );
    // R2T7-2: AWX runs these after a failed job; Ansible takes the failed hosts out of the run.
    for (const { node, port, behind } of deadPlaybookPorts(buildModel(doc)))
      if (behind)
        this.notes.push(
          `"${node.key}" · ${port} leads to "${behind.key}", which AWX runs after a failure. Here the step runs a whole playbook, and a host that fails inside it stops there, so "${behind.key}" never runs for it (Problems warns about it). With the playbook in this repository, import again to get its steps, whose failures can be routed; or take the wire off and run it apart.`,
        );
    if (this.hidden.size)
      this.notes.push(
        `Imported by name only (encrypted or secret-looking): ${[...this.hidden].sort().join(', ')}.`,
      );
    return {
      doc,
      notes: this.notes,
      counts: { steps: this.steps, implemented: this.implemented, drafts: this.drafts },
    };
  }

  private say(what: string, step: string): void {
    this.said.set(what, [...(this.said.get(what) ?? []), step]);
  }

  /** R4T5-2: a template's limit holds for every play, also for those on hosts of their own. */
  private limitPlays(nodes: FlowNode[], limit: string): void {
    const job = this.opts.kind === 'awx_job_template';
    const own: FlowNode[] = [];
    // Inside a job with a target, only hosts of that target run.
    const find = (list: FlowNode[]) => {
      for (const n of list)
        if (n.settings?.inventory_target) own.push(n);
        else find(n.subflow?.nodes ?? []);
    };
    find(nodes);
    if (!own.length) return;
    const of = job ? 'template' : 'workflow';
    const names = own.map((n) => `${n.title} (${n.settings?.inventory_target})`).join(', ');
    if (!SIMPLE.test(limit)) {
      this.notes.push(
        `The limit of the ${of} (${limit}) picks the hosts the flow starts on, and is not on the plays on hosts of their own: ${names}. AWX limits those too: narrow their Inventory target, or give the run the limit.`,
      );
      return;
    }
    for (const { settings } of own) {
      const hosts = settings?.inventory_target ?? '';
      if (settings && hosts !== limit)
        settings.inventory_target = `${hosts}${hosts.includes(',') ? ',' : ':'}&${limit}`;
    }
    this.notes.push(
      `The limit of the ${of} (${limit}) also holds for the plays on hosts of their own, as in AWX: ${names}. Another choice of hosts for the run does not change that: change their Inventory target.`,
    );
  }

  /** Copy without encrypted or secret-looking entries (their names go to the notes). */
  private clean(m: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    return cleanVars(m, this.hidden);
  }

  private inputs(src: WorkflowSource): Contract {
    const taken = new Set([
      ...(src.survey ?? []).map((q) => q.variable),
      ...Object.keys(src.extraVars ?? {}),
    ]);
    const targets = ['devices', 'targets', 'hosts'].find((n) => !taken.has(n)) ?? 'flow_targets';
    const inputs: Contract = {
      [targets]: {
        type: 'host_list',
        required: true,
        targets: true,
        // A plain list of groups or hosts; other patterns (`edge:&prod`) stay one entry.
        ...(src.limit
          ? {
              default: /^[\w.-]+([,:][\w.-]+)*$/.test(src.limit)
                ? patternTerms(src.limit)
                : // "web db" is two names to AWX; kept as one item it would be one device.
                  !src.limit.includes(',') && /\s/.test(src.limit)
                  ? patternWords(src.limit)
                  : [src.limit],
            }
          : {}),
      },
    };
    for (const q of src.survey ?? []) if (q?.variable) inputs[q.variable] = this.question(q);
    const vars = this.clean(src.extraVars) ?? {};
    for (const [k, v] of Object.entries(src.extraVars ?? {}))
      if (!(k in inputs)) inputs[k] = { type: typeOf(v), ...(k in vars ? { default: v } : {}) };
    return inputs;
  }

  private question(q: SurveyQuestion): ContractField {
    const field: ContractField = { type: SURVEY_TYPE[q.type] ?? 'any' };
    if (q.required) field.required = true;
    let value = q.default;
    if (q.type === 'multiselect' && typeof value === 'string')
      value = value.split('\n').filter(Boolean);
    const secret = q.type === 'password' || isSecret(q.variable, value);
    if (secret) {
      if (value !== undefined && value !== '') this.hidden.add(q.variable);
    } else if (value !== undefined && value !== '' && !(Array.isArray(value) && !value.length))
      field.default = value;
    return field;
  }

  private level(
    src: WorkflowSource,
    top: boolean,
    above: Above,
  ): {
    level: LevelBuilder;
    entry?: Ulid;
    outputs?: Record<string, BoundaryExit[]>;
  } {
    const newId = this.opts.newId;
    const level = new LevelBuilder(newId, top ? ['start', 'done'] : []);
    const { nodes } = level;
    const edge = (from: FlowNode, port: string, to: FlowNode) =>
      level.wire({ node: from.id, port }, to.id);
    const start = top ? level.start() : undefined;

    const mapped = new Map<string, FlowNode>();
    for (const n of src.nodes) {
      const f = this.node(n, level, above);
      mapped.set(n.identifier, f);
      nodes.push(f);
    }
    const incoming = new Map<string, { node: FlowNode; port: string }[]>();
    const arrive = (target: string, node: FlowNode, port: string): void => {
      incoming.set(target, [...(incoming.get(target) ?? []), { node, port }]);
    };
    const parallel = (title: string, base: string, count: number): FlowNode => {
      const key = level.key(slugify(base, 'parallel'));
      const p: FlowNode = { id: newId(), key, type: 'parallel', title, branches: count };
      nodes.push(p);
      return p;
    };
    /** Wires `ports` of `from` to the targets (through a parallel node for several); false if none. */
    const fanOut = (from: FlowNode, ports: string[], targets: string[]): boolean => {
      const known = targets.filter((t) => mapped.has(t));
      if (known.length === 0) return false;
      if (known.length === 1) {
        for (const port of ports) arrive(known[0] as string, from, port);
        return true;
      }
      const p = parallel(`After ${from.title}`, `after-${from.key}`, known.length);
      for (const port of ports) edge(from, port, p);
      for (const [i, t] of known.entries()) arrive(t, p, `branch_${i + 1}`);
      return true;
    };

    const children = new Set(src.nodes.flatMap((n) => [...n.success, ...n.failure, ...n.always]));
    const roots = src.nodes.filter((n) => !children.has(n.identifier)).map((n) => n.identifier);
    const openOk: { node: FlowNode; port: string }[] = [];
    const openFail: { node: FlowNode; port: string }[] = [];
    let entry: Ulid | undefined;
    if (start) {
      if (!fanOut(start, ['ok_hosts'], roots)) openOk.push({ node: start, port: 'ok_hosts' });
    } else if (roots.length === 1) {
      entry = mapped.get(roots[0] as string)?.id;
    } else if (roots.length > 1) {
      const p = parallel('Start in parallel', 'start-in-parallel', roots.length);
      entry = p.id;
      for (const [i, r] of roots.entries()) arrive(r, p, `branch_${i + 1}`);
    }

    const idle = idleEdges(src.nodes);
    const titleOf = (id: string) => mapped.get(id)?.title ?? id;
    const dropped = new Map<string, string[]>();
    for (const at of idle.edges) {
      const [from, result, child] = JSON.parse(at) as [string, Result, string];
      if (idle.never.has(child)) continue;
      const when = `"${titleOf(from)}" ${result === 'ok' ? 'went well' : 'failed'}`;
      dropped.set(child, [...(dropped.get(child) ?? []), when]);
    }
    for (const [child, when] of dropped)
      this.notes.push(
        `"${titleOf(child)}" waits for all its parents in AWX, and never runs when ${when.join(' or ')}, because another parent does not run then: no wire leads there. A failure with no other path stays open here, so its hosts fail, where AWX counts it as handled.`,
      );
    for (const id of idle.never)
      this.notes.push(
        `AWX never runs "${titleOf(id)}": it waits for all its parents, and they never all run. Nothing leads to it here. If it should run, wire it by hand.`,
      );
    const leads = (from: WorkflowNodeSource, result: Result, targets: string[]) =>
      targets.filter((t) => !idle.edges.has(edgeKey(from.identifier, result, t)));

    for (const n of src.nodes) {
      const f = mapped.get(n.identifier) as FlowNode;
      const approval = f.type === 'approval';
      const okPort = approval ? 'approved' : 'ok_hosts';
      if (!fanOut(f, [okPort], leads(n, 'ok', uniq([...n.success, ...n.always]))))
        openOk.push({ node: f, port: okPort });
      const failPorts = approval
        ? ['rejected', ...(f.ports?.includes('timeout') ? ['timeout'] : [])]
        : ['failed_hosts'];
      if (!fanOut(f, failPorts, leads(n, 'fail', uniq([...n.failure, ...n.always]))))
        openFail.push(...failPorts.map((port) => ({ node: f, port })));
    }

    for (const n of src.nodes) {
      const f = mapped.get(n.identifier) as FlowNode;
      const from = incoming.get(n.identifier) ?? [];
      if (n.converge && new Set(from.map((i) => i.node.id)).size >= 2) {
        const key = level.key(slugify(`join ${f.key}`, 'join'));
        const j: FlowNode = {
          id: newId(),
          key,
          type: 'join',
          title: `Join for ${f.title}`,
          join_mode: 'all',
        };
        nodes.push(j);
        for (const i of from) edge(i.node, i.port, j);
        edge(j, 'ok_hosts', f);
      } else for (const i of from) edge(i.node, i.port, f);
    }
    for (let tries = src.nodes.length; tries > 0; tries--) {
      const more = runsMore(src.nodes, mapped, level, top ? undefined : entry);
      if (!more) break;
      if (more === 'unknown') {
        this.notes.push(
          'Whether every node with convergence "all" runs only where AWX runs it could not be told: check the joins before a real run.',
        );
        break;
      }
      // What a join asks (every branch the host took) is less than AWX asks here (every parent).
      const f = mapped.get(more) as FlowNode;
      for (let i = level.edges.length - 1; i >= 0; i--)
        if (level.edges[i]?.to.node === f.id) level.edges.splice(i, 1);
      this.notes.push(
        `"${f.title}" runs in AWX only when all its parents ran, and some paths here reach it without one of them: nothing leads to it. Check when it should run, and wire it by hand.`,
      );
    }

    if (top) {
      if (openOk.length) {
        const done: FlowNode = {
          id: newId(),
          key: 'done',
          type: 'end',
          title: 'Done',
          outcome: 'success',
        };
        nodes.push(done);
        for (const o of openOk) edge(o.node, o.port, done);
      }
      // Open fail ports stay open: the banner shows the failures AWX does not handle either.
      return { level };
    }
    // Inside a subflow, outcomes leave through the parent's ok_hosts; failed_hosts bubbles up by
    // itself (decision 10), approval problems need an explicit exit.
    const outputs: Record<string, BoundaryExit[]> = {};
    if (openOk.length) outputs.ok_hosts = openOk.map((o) => ({ node: o.node.id, port: o.port }));
    const exits = openFail.filter((o) => o.port !== 'failed_hosts');
    if (exits.length) outputs.failed_hosts = exits.map((o) => ({ node: o.node.id, port: o.port }));
    return { level, entry, outputs };
  }

  /** The limits a template runs with: `own`, or the ones it is given. */
  private limits(
    own: string | undefined,
    n: WorkflowNodeSource,
    above: Above,
    ask: boolean | undefined,
    label: string,
  ): string[] {
    const mine = own ? [own] : [];
    const given = above.limits.length ? above.limits : n.limit ? [n.limit] : mine;
    if (given.join() === own) return mine;
    if (ask === false) {
      if (given.length)
        this.say(
          'AWX gives a limit only to a template that asks for one at launch, and these do not: %. Where no limit is named, AWX runs on the whole inventory, and here the step runs on the hosts of the flow.',
          `${label} (${own ?? 'no limit'}, not ${given.join(', ')})`,
        );
      return mine;
    }
    // Which of the two holds is not known: only the hosts in both.
    if (ask === undefined && own) {
      this.say(
        'The source does not say whether these templates ask for a limit at launch (ask_limit_on_launch), so whether AWX gives them that of the workflow or node. They run only on hosts in all the limits: %.',
        label,
      );
      return uniq([own, ...given]);
    }
    return given;
  }

  /** The variables a template takes of those its node and its workflow give it. */
  private takes(
    t: { asks?: Asks; survey?: SurveyQuestion[] },
    names: string[],
    label: string,
    inputs: string[] = [],
  ): (name: string) => boolean {
    const asked = new Set((t.survey ?? []).map((q) => q?.variable));
    const ok = (name: string) => t.asks?.variables !== false || asked.has(name);
    const not = names.filter((name) => !ok(name));
    if (not.length)
      this.notes.push(
        `${label} does not take ${not.join(', ')} in AWX: its template does not ask for variables at launch.${not.some((name) => inputs.includes(name)) ? ' Here the inputs of the flow reach its steps all the same.' : ''}`,
      );
    return ok;
  }

  /** What the jobs of a nested workflow get from it, and from the node that runs it. */
  private within(n: WorkflowNodeSource, w: WorkflowSource, above: Above, label: string): Above {
    const asks = w.asks ?? {};
    const given = { ...n.extraData, ...above.vars };
    const ok = this.takes(w, uniq([...Object.keys(given), ...above.inputs]), label, above.inputs);
    return {
      inputs: above.inputs.filter(ok),
      vars: {
        ...w.extraVars,
        ...this.answers(w.survey),
        ...Object.fromEntries(Object.entries(given).filter(([name]) => ok(name))),
      },
      limits: this.limits(w.limit, n, above, asks.limit, label),
      inventory: taken(w.inventory, above.inventory ?? n.inventory, asks.inventory),
      branch: taken(w.branch, above.branch ?? n.branch, asks.scm_branch),
      // A workflow has no job type to give, nor a task to start at.
      part: {
        tags: taken(w.part?.tags, above.part?.tags ?? n.part?.tags, asks.tags),
        skipTags: taken(w.part?.skipTags, above.part?.skipTags ?? n.part?.skipTags, asks.skip_tags),
      },
    };
  }

  /** The survey's own answers: what a job gets for a question nobody answers. */
  private answers(survey: SurveyQuestion[] | undefined): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const q of survey ?? []) {
      if (!q?.variable) continue;
      const { default: value } = this.question(q);
      if (value !== undefined) out[q.variable] = value;
    }
    return out;
  }

  /**
   * A job as AWX runs it: with what its template takes of its node and of the workflows it is in;
   * and, as `off`, what a step here cannot do.
   */
  private asRun(
    n: WorkflowNodeSource,
    above: Above,
    label: string,
  ): { node: WorkflowNodeSource; off: string[]; limited: boolean } {
    const jt = n.job;
    // A template that is a flow of its own: its limit is the flow's.
    const asks: Asks =
      this.opts.kind === 'awx_job_template' ? { ...jt?.asks, limit: true } : (jt?.asks ?? {});
    const ok = this.takes({ ...jt, asks }, Object.keys(n.extraData ?? {}), label);
    const vars: Record<string, unknown> = {
      ...jt?.extraVars,
      ...this.answers(jt?.survey),
      ...Object.fromEntries(Object.entries(n.extraData ?? {}).filter(([name]) => ok(name))),
      // These it gets in any case.
      ...above.vars,
    };
    for (const name of above.inputs) delete vars[name];

    const own = jt?.part;
    const words = (sure: boolean) =>
      partWords({
        check: taken(own?.check, n.part?.check, asks.job_type, sure),
        tags: taken(own?.tags, above.part?.tags ?? n.part?.tags, asks.tags, sure),
        skipTags: taken(
          own?.skipTags,
          above.part?.skipTags ?? n.part?.skipTags,
          asks.skip_tags,
          sure,
        ),
        startAt: own?.startAt,
      });
    const [known, maybe] = [words(true), words(false)];
    const off = uniq([...known, ...maybe]).map((w) =>
      known.includes(w) && maybe.includes(w)
        ? w
        : `${w} (or not: the source does not say what its template asks for at launch)`,
    );

    const limits = this.limits(jt?.limit, n, above, asks.limit, label);
    const limited = limits === this.top;
    if (limits.length > 1 && !limits.every((l) => SIMPLE.test(l)))
      off.push(`on the hosts of one of several limits (${limits.join('; ')})`);
    const limit = limited || !limits.length ? undefined : limits.join(':&');
    if (limits === above.limits && limits.length && (!limited || jt?.limit))
      this.notes.push(`${label} runs on ${limits.join(':&')}: the limit of the workflow it is in.`);

    const inventory = taken(jt?.inventory, above.inventory ?? n.inventory, asks.inventory);
    if (inventory && this.inventory && inventory !== this.inventory)
      this.say(
        'AWX runs these on another inventory than the flow: %. Here they run on the one of the flow, where the same names may be other devices: check their hosts.',
        `${label} (${inventory})`,
      );
    const branch = taken(jt?.branch, above.branch ?? n.branch, asks.scm_branch);
    if (branch)
      this.say(
        'AWX runs these from a branch of their own: %. Here they run what is in this repository.',
        `${label} (${branch})`,
      );
    return {
      node: {
        ...n,
        extraData: Object.keys(vars).length ? vars : undefined,
        limit,
        credentials: asks.credential === false ? undefined : n.credentials,
      },
      off,
      limited,
    };
  }

  private node(n: WorkflowNodeSource, level: LevelBuilder, above: Above): FlowNode {
    const title = n.name || 'Missing template';
    const key = level.key(
      slugify(n.identifier && !UUID.test(n.identifier) ? n.identifier : title, 'step'),
    );
    const id = this.opts.newId();
    const label = `"${key}"`;
    if (n.kind === 'approval') {
      this.steps++;
      this.drafts++;
      const timed = (n.timeout ?? 0) > 0 && n.failure.length + n.always.length > 0;
      return {
        id,
        key,
        type: 'approval',
        title,
        ...(n.description ? { intent: n.description } : {}),
        ...(timed ? { ports: ['timeout'] } : {}),
        ...((n.timeout ?? 0) > 0 ? { settings: { timeout: duration(n.timeout as number) } } : {}),
      };
    }
    if (n.kind === 'workflow') {
      const node: FlowNode = {
        id,
        key,
        type: 'subflow',
        title,
        ...(n.description ? { intent: n.description } : {}),
      };
      if (n.workflow?.nodes.length) {
        const inner = this.level(n.workflow, false, this.within(n, n.workflow, above, label));
        node.subflow = {
          nodes: inner.level.nodes,
          edges: inner.level.edges,
          boundary: {
            ...(inner.entry ? { in: inner.entry } : {}),
            ...(inner.outputs && Object.keys(inner.outputs).length
              ? { outputs: inner.outputs }
              : {}),
          },
        };
      } else {
        // A subflow without inner steps is a step of its own.
        this.steps++;
        this.drafts++;
        if (n.unresolved)
          this.notes.push(`${label} nests "${title}", but ${n.unresolved}: no inner steps.`);
      }
      return node;
    }
    if (n.kind === 'job' && n.job) {
      const { node: job, off, limited } = this.asRun(n, above, label);
      const made = this.switchedOff(() => this.job(job, { id, key, title, label }), off, label);
      if (limited) this.limited.push(made);
      return made;
    }
    this.steps++;
    if (n.kind !== 'job') {
      this.drafts++;
      const intent =
        n.kind === 'missing'
          ? 'The AWX node has no template (deleted, or not visible to this token); AWX treats it as failed'
          : `${KIND_LABEL[n.kind]}: ${title}`;
      if (n.kind === 'missing') this.notes.push(`${label} has no template in AWX: a draft task.`);
      return { id, key, type: 'task', title, intent, status: 'draft' };
    }
    this.notes.push(`${label}: the job template "${title}" is not in the source, so no binding.`);
    this.drafts++;
    return {
      id,
      key,
      type: 'task',
      title,
      ...(n.description ? { intent: n.description } : {}),
      status: 'draft',
    };
  }

  /**
   * CR-D18: a job AWX runs as a check, or in part, is switched off here: a step runs the whole
   * playbook for real. Its content stays, for the person who decides what becomes of it.
   */
  private switchedOff(make: () => FlowNode, off: string[], label: string): FlowNode {
    const ready = this.implemented;
    const node = make();
    if (!off.length) return node;
    this.drafts += this.implemented - ready;
    this.implemented = ready;
    const how = off.join(', ');
    this.notes.push(
      `${label} is switched off: AWX runs it ${how}, and here it would run all of its playbook for real. Take out what must not run, then switch it on.`,
    );
    node.disabled = true;
    node.intent = `Switched off by the import: AWX runs it ${how}; here it would run all of it for real.${node.intent ? ` ${node.intent}` : ''}`;
    return node;
  }

  private job(
    n: WorkflowNodeSource,
    at: { id: Ulid; key: string; title: string; label: string },
  ): FlowNode {
    const { id, key, title, label } = at;
    const jt = n.job;
    const book = jt?.playbook ? this.opts.playbooks?.get(jt.playbook) : undefined;
    if (book && jt?.playbook && expandable(jt.playbook, book)) return this.expand(n, book, at);
    this.steps++;
    const node: FlowNode = {
      id,
      key,
      type: 'task',
      title,
      ...(n.description || jt?.description ? { intent: n.description ?? jt?.description } : {}),
      status: 'draft',
    };
    if (jt?.playbook) {
      const params = this.clean(n.extraData);
      node.impl = { kind: 'playbook', ref: jt.playbook, ...(params ? { params } : {}) };
      if (this.opts.hasPlaybook(jt.playbook)) node.status = 'implemented';
      else
        this.notes.push(
          `${label}: ${jt.playbook}${jt.project ? ` (project ${jt.project}${jt.scmUrl ? `, ${jt.scmUrl}` : ''})` : ''} is not in this repository: draft; its play cannot load until the playbook is added or the binding changes. With the project checked out here, import again to get its steps.`,
        );
    }
    if (node.status === 'implemented') this.implemented++;
    else this.drafts++;
    const settings = this.settings(n);
    if (settings) node.settings = settings;
    return node;
  }

  /**
   * A job template node as a subflow of its playbook's steps (AFD-26): the playbook imported as is,
   * its start and ends replaced by the subflow's entry and exits. The node's credential, EE, limit
   * stay on the subflow; become, timeout and the node's extra vars reach every step.
   */
  private expand(
    n: WorkflowNodeSource,
    book: PlaybookForm,
    at: { id: Ulid; key: string; title: string; label: string },
  ): FlowNode {
    const given = this.clean(n.extraData);
    const sub = importPlaybook(book, {
      key: this.opts.key,
      newId: this.opts.newId,
      generatedDir: `flows/${this.opts.key}/generated`,
      // AFD-490: one flow input would give every job the first playbook's value of a play var.
      others: [...new Set(this.opts.playbooks?.values() ?? [])].filter((b) => b !== book),
      ...(given ? { given: { names: Object.keys(given), by: `extra vars of ${at.label}` } } : {}),
    });
    const doc = sub.doc;
    const ends = new Map(
      doc.nodes.filter((x) => x.type === 'start' || x.type === 'end').map((x) => [x.id, x]),
    );
    const start = doc.nodes.find((x) => x.type === 'start');
    const entry = doc.edges.find((e) => e.from.node === start?.id)?.to.node;
    const outputs: Record<string, BoundaryExit[]> = {};
    for (const e of doc.edges) {
      const end = ends.get(e.to.node);
      if (!end || ends.has(e.from.node)) continue;
      const failed = end.outcome === 'failed';
      const exit = failed ? 'failed_hosts' : 'ok_hosts';
      outputs[exit] = [
        ...(outputs[exit] ?? []),
        { ...e.from, ...(failed && end.intent ? { reason: end.intent } : {}) },
      ];
    }
    const nodes = doc.nodes.filter((x) => !ends.has(x.id));
    const edges = doc.edges.filter((e) => !ends.has(e.from.node) && !ends.has(e.to.node));
    const jt = n.job;
    const extra = given;
    for (const x of walkNodes(nodes)) {
      if (x.type !== 'task') continue;
      const s: NodeSettings = { ...x.settings };
      if (jt?.become) s.become = true;
      if (jt?.timeout && !s.timeout) s.timeout = duration(jt.timeout);
      if (Object.keys(s).length) x.settings = s;
      // The node's extra vars outrank everything in AWX: task vars (role vars for roles).
      if (extra && x.impl?.kind === 'role') x.impl.params = { ...x.impl.params, ...extra };
      else if (extra && x.impl)
        x.impl.keywords = {
          ...x.impl.keywords,
          vars: { ...(x.impl.keywords?.vars as Record<string, unknown> | undefined), ...extra },
        };
    }
    for (const [k, f] of Object.entries(doc.flow.inputs ?? {}))
      if (!f.targets && !(k in this.playbookInputs)) this.playbookInputs[k] = f;
    this.notes.push(...sub.notes.map((note) => `${at.label} (${jt?.playbook}): ${note}`));
    this.steps += sub.counts.steps;
    this.implemented += sub.counts.implemented;
    this.drafts += sub.counts.drafts;
    const { timeout: _t, become: _b, ...settings } = this.settings(n) ?? {};
    // R4T5-2: the hosts of a limit go through its steps each their own way, as in the job.
    if (settings.inventory_target) settings.target_mode = 'job';
    return {
      id: at.id,
      key: at.key,
      type: 'subflow',
      title: at.title,
      intent: n.description ?? jt?.description ?? `Runs ${jt?.playbook} (job template ${at.title})`,
      status: sub.counts.drafts === 0 ? 'implemented' : 'draft',
      ...(Object.keys(settings).length ? { settings } : {}),
      subflow: {
        nodes,
        edges,
        boundary: {
          ...(entry ? { in: entry } : {}),
          ...(Object.keys(outputs).length ? { outputs } : {}),
        },
      },
    };
  }

  private settings(n: WorkflowNodeSource): NodeSettings | undefined {
    const jt = n.job;
    const s: NodeSettings = {};
    if (jt?.timeout) s.timeout = duration(jt.timeout);
    if (jt?.become) s.become = true;
    const machine = jt?.credentials.find((c) => c.kind === 'ssh' || c.kind === 'net');
    const credential =
      n.credentials?.[0] ??
      machine?.name ??
      jt?.credentials.find((c) => c.kind !== 'vault' && !c.kind?.startsWith('cloud'))?.name;
    if (credential) s.credential = credential;
    if (jt?.executionEnvironment) s.execution_environment = jt.executionEnvironment;
    if (n.limit) s.inventory_target = n.limit;
    return Object.keys(s).length ? s : undefined;
  }
}

export function importWorkflow(src: WorkflowSource, opts: ImportOptions): ImportResult {
  return new Importer(opts).run(src);
}
