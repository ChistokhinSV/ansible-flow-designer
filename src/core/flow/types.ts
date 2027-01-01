// Types of the flow document (schema/flow.schema.json, schema_version 1 plus the additive fields of ADR-0004).

export type Ulid = string;

export const NODE_TYPES = [
  'start',
  'end',
  'task',
  'subflow',
  'decision',
  'approval',
  'parallel',
  'join',
] as const;
export type NodeType = (typeof NODE_TYPES)[number];

export const NODE_STATUSES = ['draft', 'specified', 'implemented', 'tested'] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export type ContractType = 'string' | 'integer' | 'boolean' | 'list' | 'dict' | 'host_list' | 'any';

export interface ContractField {
  type: ContractType;
  required?: boolean;
  default?: unknown;
  /** `node_key.output_name`, `flow.input_name`, or an impl return path. */
  from?: string;
  /** Flow inputs only: this host_list seeds the start node. */
  targets?: boolean;
  /** AFD-95: what the input is for, in words: shown when a run asks for it (round 1: W9). */
  description?: string;
  /** AFD-187: node inputs: may be undefined when the step runs; the step checks it itself. */
  optional?: boolean;
  /**
   * AFD-442: inputs: a secret (true) or not one (false), whatever the name looks like. Absent:
   * guessed from the name (flow/secretInput).
   */
  secret?: boolean;
}

export type Contract = Record<string, ContractField>;

export interface PortRef {
  node: Ulid;
  port: string;
}

export interface Edge {
  id: Ulid;
  from: PortRef;
  to: PortRef;
}

export interface ImplBinding {
  /** AFD-275: `script` runs a repository script (ref: its path) through Ansible; see flow/script.ts. */
  kind: 'module' | 'role' | 'playbook' | 'script';
  ref: string;
  collection_version?: string;
  params?: Record<string, unknown>;
  register?: string;
  /** Ansible task keywords written on the generated task as they are (AFD-26): when, loop, ... */
  keywords?: Record<string, unknown>;
}

export interface NodeSettings {
  max_fail_percentage?: number;
  /** AFD-562: with serial, that share is of each batch, as in a playbook; else of all the hosts. */
  max_fail_per_batch?: boolean;
  serial?: string | number;
  /**
   * Subflows (AFD-55): hosts per batch through every step inside, one batch after another (a
   * number or a percentage); the steps run in one play with this serial.
   */
  rolling?: string | number;
  /** A duration (`30s`); AFD-112: or a template of whole seconds (`{{ drain_limit }}`). */
  timeout?: string;
  /** AFD-112: a number, or a template given at run time (`{{ drain_tries }}`). */
  retries?: number | string;
  /** Seconds between tries (Ansible `delay`, default 5); AFD-112: or a template. */
  delay?: number | string;
  /** Jinja test without braces: retry until it holds; reads the registered result (AFD-21). */
  until?: string;
  become?: boolean;
  /** Format 2 (AFD-52): whom to become; format 1 writes it as a task keyword. */
  become_user?: string;
  credential?: string;
  execution_environment?: string;
  inventory_target?: string;
  /** Pass over the step or subflow when none of its inventory_target is in the run. */
  target_optional?: boolean;
  /** Subflows (AFD-562): the hosts of inventory_target go through it themselves (flow/ownWay). */
  target_mode?: 'play' | 'job' | 'together';
  tags?: string[];
}

export type HandlerKind = 'rollback' | 'notify' | 'retry' | 'exclude';
export type JoinMode = 'all' | 'any';

/**
 * A subflow copied from another flow (AFD-60): where from (`<path>#<key path>`, the path relative to
 * this flow's folder), that flow's version, and the fingerprint of the copy as it was made.
 */
export interface SubflowRef {
  from: string;
  version: number;
  design: string;
  /** AFD-295: a copy from an Ansible Flow Server library: the library's commit it was taken at. */
  commit?: string;
}

/**
 * AFD-293: a subflow expanded from a role step: the role, its folder, how it was expanded (a step
 * per task file, or a copy of each task), the fingerprint of the role's files and of the subflow as
 * it was made, and the step it was, for Collapse to Role Step. AFD-566: or from a playbook step,
 * with the files the playbook was read from.
 */
export type ExpandedFrom = (
  | {
      role: string;
      /** Repository path of the role's folder. */
      dir: string;
      playbook?: undefined;
    }
  | {
      /** Repository path of the playbook. */
      playbook: string;
      /** Repository paths of the files its steps were read from, the playbook first. */
      files: string[];
      role?: undefined;
    }
) & {
  mode: 'files' | 'tasks';
  /** Fingerprint of those files, or of the role's tasks, handlers, defaults and vars. */
  source: string;
  /** Fingerprint of the subflow as it was made: a different one means it was changed here. */
  design: string;
  /** The step's binding and inputs before the expand. */
  step: { impl: ImplBinding; inputs?: Contract };
};

type WithoutStep<T> = T extends unknown ? Omit<T, 'design' | 'step'> : never;
/** What a host read: the command adds the step it was and the fingerprint of the subflow. */
export type Expansion = WithoutStep<ExpandedFrom>;

/** What it was expanded from, in words: `role web`, `playbook playbooks/site.yml`. */
export const expandedFromWords = (was: ExpandedFrom | Expansion): string =>
  was.playbook !== undefined ? `playbook ${was.playbook}` : `role ${was.role}`;

export const ANNOTATION_KINDS = ['note', 'section', 'text'] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];
export const ANNOTATION_COLORS = ['yellow', 'blue', 'green', 'pink', 'purple', 'gray'] as const;
export type AnnotationColor = (typeof ANNOTATION_COLORS)[number];
export const TEXT_SIZES = ['s', 'm', 'l'] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

/**
 * Something on a level that explains the flow and never runs (AFD-64): a Note (on a node when `on`
 * is set; then `x`, `y` are relative to that node), a Section (a titled region) or Text. Not design:
 * it moves no version and drops no `tested`.
 */
export interface Annotation {
  id: Ulid;
  key: string;
  kind?: AnnotationKind;
  x: number;
  y: number;
  width?: number;
  height?: number;
  color?: AnnotationColor;
  on?: Ulid;
  size?: TextSize;
  /** Markdown (a Section's title, Text's words). */
  text: string;
}

export interface SubflowBody {
  nodes?: FlowNode[];
  edges?: Edge[];
  /** Format 2: Notes, Sections and Text on this level (AFD-64). */
  annotations?: Annotation[];
  layout?: Layout;
  boundary?: {
    in?: Ulid;
    outputs?: Record<string, BoundaryExit[]>;
  };
}

/** An inner port that leaves the subflow through the parent's port of the same `outputs` key. */
export interface BoundaryExit extends PortRef {
  /** Why hosts leave here (mockup 10 "SSH timeout"), shown on the exit wire (ADR-0010). */
  reason?: string;
}

/**
 * The evidence for `tested` (format 2, AFD-50): a passing run of a flow version, or a reason
 * given by hand, with who gave it and when.
 */
export interface TestedRecord {
  run?: string;
  flow_version?: number;
  commit?: string;
  reason?: string;
  by?: string;
  at?: string;
}

/**
 * Who decides an approval (AFD-273), for runners that wait for a person: names of users or groups
 * as the runner knows them (Ansible Flow Server). AWX ignores them: its approvers are set in AWX.
 */
/** AFD-292: a handler step: it runs only for hosts a step that notifies it changed. */
export interface NotifiedFields {
  /** Topics it listens to besides its key (Ansible's `listen`). */
  listen?: string[];
}

export interface ApprovalFields {
  /** Users or groups who may decide; empty or absent: whoever the runner lets approve. */
  approvers?: string[];
  /** Users or groups told that the approval waits, beside the approvers. */
  notify?: string[];
  /** What the approvers read: what to check before deciding. */
  message?: string;
}

export interface FlowNode {
  id: Ulid;
  key: string;
  type: NodeType;
  title: string;
  intent?: string;
  status?: NodeStatus;
  /** AFD-242: switched off: its hosts pass through and its tasks are not generated. */
  disabled?: boolean;
  /** Format 2: why the node counts as tested (AFD-50); format 1 has no such field. */
  tested?: TestedRecord;
  inputs?: Contract;
  outputs?: Contract;
  /** Optional ports enabled beyond the type defaults. */
  ports?: string[];
  impl?: ImplBinding | null;
  undo?: ImplBinding | null;
  condition?: string;
  outcome?: 'success' | 'failed';
  /**
   * AFD-460: an end with outcome failed: a host that reaches it stops the run for every host.
   * Steps that have not started are not started for anybody; a task already running finishes.
   * The default (absent) is as ever: the host ends failed here and the others go on.
   */
  stops_run?: boolean;
  /**
   * AFD-459: end nodes of the flow: a few words for what a host that ends here came to
   * ("upgraded", "skipped"). A run counts its hosts by the end they reached and shows this word.
   */
  result?: string;
  /**
   * AFD-459: task and subflow nodes: the step checks that a host is sound again after a rollback.
   * Only a host that passed one after its rollback reads "recovery verified".
   */
  verifies_recovery?: boolean;
  /**
   * AFD-476: task and subflow nodes: the step checks that a host is as the flow meant it to be
   * after a change. A host whose real changes all came before a step like this that it passed
   * reads "effect verified" after a run.
   */
  verifies_change?: boolean;
  /**
   * AFD-439: approval and end nodes: a Jinja template (Markdown, HTML allowed) rendered once per
   * run with the values of the hosts that reached the step, and shown to the person: what an
   * approver decides on, what a finished run says.
   */
  summary?: string;
  settings?: NodeSettings;
  /** AFD-273: approval nodes: who may decide, who is told, what they read. */
  approval?: ApprovalFields;
  /** AFD-292: the handlers (by key) or topics this step notifies when it changes something. */
  notify?: string[];
  /** AFD-292: a handler: it runs only for hosts that a step notifying it changed. */
  notified?: NotifiedFields;
  join_mode?: JoinMode;
  branches?: number;
  /** Format 1 name of `purpose`, which reads like an Ansible handler (AFD-52). */
  handler?: HandlerKind;
  /** Format 2: what the node is for when it handles failures (rollback, notify, retry, exclude). */
  purpose?: HandlerKind;
  /** Format 2: this subflow is a copy of one in another flow (AFD-60). */
  ref?: SubflowRef;
  /** AFD-293: this subflow was expanded from a role step. */
  expanded_from?: ExpandedFrom;
  /**
   * Where an import took this step from (AFD-61): the source task (`<file>#<name>#<n>`), the
   * fingerprint of the step as imported, and whether the task is gone from the source since.
   */
  origin?: { task: string; design: string; gone?: boolean };
  subflow?: SubflowBody;
}

export interface Position {
  x: number;
  y: number;
}

export type Layout = Record<Ulid, Position>;

export type Decision =
  | { node: Ulid; port: string; kind: 'open_on_purpose'; reason?: string; by?: string }
  /** A drift item kept as it is (M6, D-29: drift is never auto-resolved, so ignoring is explicit). */
  | { node: Ulid; kind: 'drift_ignored'; item: string; port?: never; reason?: string; by?: string }
  /** A lens finding reviewed and kept as expected (M8); `finding` is its stable id. */
  | {
      kind: 'finding_accepted';
      finding: string;
      node?: Ulid;
      port?: never;
      item?: never;
      reason?: string;
      by?: string;
    }
  /**
   * Format 2 (AFD-51): the one kind. `finding` says what is accepted: `port:<port>`,
   * `drift:<item>`, `lens:<finding id>` or `check:<code>[:<subject>]` (core/flow/decisions.ts).
   */
  | {
      kind: 'accepted';
      finding: string;
      node?: Ulid;
      port?: never;
      item?: never;
      reason?: string;
      by?: string;
      at?: string;
    };

export interface FlowHeader {
  id: Ulid;
  key: string;
  name: string;
  version: number;
  goal?: string;
  owner?: string;
  runtime?: {
    kind?: 'awx_workflow' | 'awx_job' | 'ansible_playbook';
    template?: string;
    /** Format 2 (AFD-52): the AWX template's credentials and execution environment, by name. */
    credentials?: string[];
    execution_environment?: string;
  };
  /** Where an imported flow came from (M9, AFD-26): a one-time copy, kept for reference only. */
  imported_from?: {
    kind: 'awx_workflow' | 'awx_job_template' | 'playbook';
    template?: string;
    id?: number;
    path?: string;
  };
  /** Longest time the flow may take (`4h`, `2h30m`), checked by the Timing lens (M8). */
  maintenance_window?: string;
  inputs?: Contract;
  /**
   * AFD-309: what a run gives back to whoever launched it: name -> a top-level step's output
   * (`from: <key>.<output>[.path]`), recorded per host at the end of the run.
   */
  outputs?: Contract;
  /** AFD-185: variables set outside the flow at run time (AWX/Kestra extra vars): name -> where. */
  external_vars?: Record<string, string>;
  /** AFD-440: what the flow asks of its authors (flow/policy.ts). */
  policy?: {
    /** An unwired fail port of a step: `handle` (wire or accept it, the default) or `stop`. */
    fail_ports?: 'handle' | 'stop';
    /** Accepting something must say why: `optional` (the default) or `required`. */
    reasons?: 'optional' | 'required';
  };
}

export interface FlowDocument {
  /** 1 or 2; Upgrade Flow Format moves a 1 to 2 (AFD-49, ADR-0025). */
  schema_version: 1 | 2;
  flow: FlowHeader;
  nodes: FlowNode[];
  edges: Edge[];
  /** Format 2: Notes, Sections and Text on the top level (AFD-64). */
  annotations?: Annotation[];
  layout?: Layout;
  decisions?: Decision[];
}
