// Messages between the extension host and the flow editor webview (one request/response scheme).

import type { CatalogOption, CatalogPlugin, PluginType, SearchHit } from './catalog/types';
import type { CodeScan, DriftAction } from './drift/types';
import type { FlowCommand } from './flow/commands';
import type { MergeConflict, MergeSide } from './flow/merge';
import type { OpenPort } from './flow/openPorts';
import type { FlowDocument, Position, Ulid } from './flow/types';
import type { Finding } from './flow/validate';
import type { VarIndex } from './inventory/varIndex';
import type { LensFacts, LensId } from './lens/types';
import type { OutputEntry, RunSummary } from './run/events';
import type { LaunchFacts, LaunchPlan } from './run/launch';
import type { PastRun } from './run/pastRuns';
import type { FailureFilters, PausePoint, RunStep, StepCommand } from './run/step';
import type { ScenarioRequest } from './scenario/edit';
import type { ScenarioCheck } from './scenario/live';
import type { ScenarioResult } from './scenario/scenarios';
import type { RepoState } from './view/flowFacts';
import type { HandEdit } from './view/handEdits';
import type { PluginName } from './view/jinjaComplete';
import type { OutsideMarks } from './view/outsideChanges';
import type { ServerChange } from './view/serverChange';
import type { Path } from './yaml/parse';

/** AFD-464: how much HTML a run's summaries may use: safe (the default) or trusted. */
export type SummaryHtml = 'safe' | 'trusted';

/**
 * AFD-465: where the run menu's runs go, in words: `here`, the local Ansible environment
 * (`WSL: Debian`); `server`, the Ansible Flow Server set up (its host). Unset: not said.
 */
export interface RunWhere {
  here?: string;
  server?: string;
}

export interface Snapshot {
  /** TextDocument version this snapshot was built from. */
  docVersion: number;
  /** Last good model; null if the document never parsed. */
  doc: FlowDocument | null;
  /** The current text does not parse; `doc` is the last good model and commands are refused. */
  stale: boolean;
  parseError?: string;
  /** The file has no YAML content yet (empty, or comments only): the page offers a flow (AFD-16). */
  empty?: boolean;
  /** The file's name, for the page shown when it is not a flow. */
  file?: string;
  findings: Finding[];
  openPorts: OpenPort[];
  /** In-memory positions for nodes the layout block does not place (never written, ADR-0002). */
  autoPositions: Record<Ulid, Position>;
  /** Generated play per node (ADR-0009); absent while the flow has errors. */
  plays?: Record<Ulid, string>;
  /**
   * Written by hand (AFD-19): this many IDs are missing or nodes are named by key. `doc` then shows
   * the flow with the gaps filled for display, and edits wait for Complete IDs.
   */
  idGaps?: number;
}

/** A skeleton or real run of the flow and what it did per node (M3; full Run mode is M7). */
/** Why a run did not start or stopped, when a command can fix it (AFD-37). */
/** `environment`: no Ansible environment; the runner offers the setup itself (AFD-71). */
export type RunErrorCode =
  | 'cancelled'
  | 'environment'
  | 'awx-url'
  | 'awx-token'
  | 'awx-template'
  /** AFD-276: Ansible Flow Server: no address, no token, no project or operation. */
  | 'runner-url'
  | 'runner-token'
  | 'runner-project'
  /** AFD-82: the launch dialog's facts are not the inventory's any more. */
  | 'changed'
  /** The run may still go on, unseen: its connection broke, or a stop did not reach it. */
  | 'lost';

export interface RunView {
  id: string;
  mode: 'check' | 'real';
  state: 'running' | 'done' | 'error';
  startedAt: string;
  finishedAt?: string;
  rc?: number;
  error?: string;
  /** What kind of error, so the host offers the fix (AFD-37). */
  errorCode?: RunErrorCode;
  environment?: string;
  summary?: RunSummary;
  /** Where it ran: a local terminal task (M3), an AWX job (M7) or Ansible Flow Server (AFD-276). */
  source?: 'local' | 'awx' | 'scenario' | 'runner';
  /** flow.version the run executed (decision 15: `tested` is per version). */
  flowVersion?: number;
  /** Each node's design fingerprint when the run started (decision 15: `tested` is for what ran). */
  design?: Record<Ulid, string>;
  awx?: AwxRunInfo;
  /** AFD-276: the run on Ansible Flow Server. */
  runner?: RunnerRunInfo;
  /**
   * AFD-273: the run's approvals, per approval node, from whatever runs it (AWX, a server that
   * runs segments). A run that waits for one is still `running`.
   */
  approvals?: Record<Ulid, RunApproval>;
  /** A live local run with no new events for a while (AFD-81): it may wait for input. */
  quiet?: boolean;
  /** AFD-244: the run started at a step, or ran one step alone (skeleton runs only). */
  partial?: { node: Ulid; only: boolean; line: string; stubbed: Ulid[] };
  /** AFD-451: generated files the run used as edited by hand and kept with a reason. */
  keptCode?: string[];
  /** AFD-245: an earlier run shown again from the kept runs. */
  past?: boolean;
  /**
   * AFD-410: the launch was refused before anything ran (the flow is debugged elsewhere, it has
   * no AWX template, a question was cancelled): what was asked for. `error` says why.
   */
  notStarted?: 'run' | 'step' | 'debug' | 'awx';
  /**
   * AFS-147: a run someone stopped: the step it was in when it was stopped (an approval it waited
   * at, too). The canvas marks that step stopped.
   */
  stoppedAt?: Ulid;
  /**
   * Hosts and groups the run was started for that its inventory does not have: nothing ran there,
   * so the run did not go well whatever Ansible's exit code says.
   */
  skippedTargets?: string[];
  /** An earlier run of the folder that nobody follows any more went on when this began, in words. */
  beside?: string;
  /**
   * AFD-346 (ADR-0039): a step-by-step run: where it waits now (still `running`), which hosts wait
   * there, the pause points, and where it was stopped.
   */
  step?: RunStep;
  /**
   * AFS-189: the flow inputs the run was given, as anyone may see them (the host shows a secret
   * one as `***`), for "In this run" on a name the steps read directly. Absent: not known.
   */
  flowInputs?: Record<string, unknown>;
  /** AFD-84: a scenario's result shown like a run: its verdict and each host's expected end. */
  scenario?: {
    name: string;
    passed: boolean;
    error?: string;
    hosts: { host: string; expected: string; actual: string }[];
    /** AFD-105: what the scenario forced, per host and step (key path), and the port it took. */
    forced?: { host: string; step: string; outcome: string; port: string }[];
  };
}

export interface AwxRunInfo {
  jobId: number;
  /** The job's output page in AWX. */
  url: string;
  template: string;
  status: string;
  /** Commit the project update checked out. */
  revision?: string;
  /** AWX ran another commit than the local HEAD (unpushed or uncommitted changes). */
  revisionMismatch?: boolean;
  /** An AWX workflow split at approvals (AFD-11): `jobId` and `url` are the workflow job's. */
  workflow?: boolean;
  /** Per approval node: its AWX approval and where to decide it. */
  approvals?: Record<Ulid, AwxApproval>;
  /** The segment jobs in the order AWX ran them. */
  segments?: { name: string; job: number; status: string }[];
}

/** AFD-276: a run on Ansible Flow Server, as the extension follows it. */
export interface RunnerRunInfo {
  runId: string;
  number: number;
  /** The run's page on the server. */
  url: string;
  /** The server's word for where it is: queued, running, waiting, succeeded, failed, … */
  state: string;
  commit: string;
  /** The operation (the server's launch configuration before AFD-461) it came from. */
  config: string;
  /** The server ran another commit than the local HEAD, or there were uncommitted changes. */
  drift?: string;
  /** AFD-282: a dev run: the local work, sent to the server and run in check mode. */
  dev?: true;
}

/** An approval of a run (AFD-273), whoever runs it. */
export interface RunApproval {
  status: 'waiting' | 'approved' | 'rejected' | 'timed out';
  /** Who decided, when, and what they said. */
  by?: string;
  at?: string;
  comment?: string;
  /** Where to decide it or read it (an AWX approval's page). */
  url?: string;
  /** The person looking may decide it here: the host takes an `approve` message. */
  mayDecide?: boolean;
  /**
   * AFD-439: the approval's summary as the run rendered it (Markdown), when the host has it and
   * the run's own summary (`summary.summaries`) does not: a run that waits has no stats yet.
   */
  summary?: string;
  /** AFD-466: the approval's message as the run rendered it, when the host has it. */
  message?: string;
  /**
   * AFD-359: why the person looking may not decide it, in the host's words (a sentence without
   * its full stop): "You launched this run, so others decide its approvals".
   */
  why?: string;
  /** AFD-329: who may decide it, by name (people and groups), as the host knows them. */
  deciders?: string[];
  /** AFD-329: the hosts waiting at it, while it waits (they have not left it yet). */
  hosts?: string[];
  /**
   * The run's hosts that did not get to it, while it waits: what became of each in the host's words
   * ("unreachable at Precheck"), and why, when the host knows.
   */
  notHere?: { name: string; words: string; reason?: string }[];
  /** AFD-329: the step each decision sends the waiting hosts to, by its title. */
  next?: { approved?: string; rejected?: string; timeout?: string };
  /**
   * AFD-473: what the deciders weigh, as the host keeps it (Ansible Flow Server's gate evidence).
   * The canvas says it in a line and sends its `version` back with a decision.
   */
  evidence?: ApprovalEvidence;
}

/**
 * AFD-473: an approval's evidence: how this run compares with the earlier check of the same
 * operation, kept when the approval started waiting (Ansible Flow Server's `evidence`).
 */
export interface ApprovalEvidence {
  /**
   * `recorded`: kept when it started waiting; `current`: read now (it waited before evidence was
   * kept); `none`: no earlier check; `unverifiable`: it could not be read; `legacy`: not recorded.
   */
  state: 'recorded' | 'current' | 'none' | 'unverifiable' | 'legacy';
  /** Sent back with a decision; the host refuses one made on other evidence. */
  version?: string;
  /** The earlier check it compares with, and each fact compared. */
  checkRun?: {
    number: number;
    sameCommit?: boolean;
    compared?: Record<
      string,
      { is: 'same' | 'differs' | 'not verified'; how?: string } | undefined
    >;
  };
  /** Why there is nothing to compare, in the host's words. */
  why?: string;
}

export interface AwxApproval {
  status: 'waiting' | 'approved' | 'denied' | 'timed out';
  /** The approval in the AWX UI. */
  url: string;
}

/** The environment's catalog as the properties view shows it (M5). */
export interface CatalogStatus {
  state: 'idle' | 'loading' | 'ready' | 'error';
  /** What is happening while loading ("Reading plugin docs…"), or the error. */
  message?: string;
  /** The environment label (`docker: ee-network:1.4`). */
  environment?: string;
  core?: string;
  plugins?: number;
  modules?: number;
  collections?: number;
  /** Collections whose docs could not be read. */
  failed?: string[];
  /** Search context: platform collections of the inventory, collections in use. */
  platforms?: string[];
  used?: string[];
}

/** A repository role and its entry points (meta/argument_specs.yml). */
export interface RoleInfo {
  name: string;
  path: string;
  entry_points: Record<
    string,
    { short_description: string; description: string; options: Record<string, CatalogOption> }
  >;
  tasks: string[];
  /** AFD-151: task file → the task files it includes by a literal name (probe 0.3.1+). */
  includes?: Record<string, string[]>;
  /**
   * AFD-427: set for a role of a collection (`name` is then `namespace.collection.role`): the
   * collection and its version. `path` is inside the repository only for a collection kept there.
   */
  collection?: string;
  version?: string;
  /**
   * AFD-432: for a role without an argument spec for `main`: the variables of its defaults as
   * optional parameters (type guessed from the value, the comment above as the description, no
   * default for a secret-looking name), and the names its vars set (which cannot be passed).
   */
  defaults?: Record<string, CatalogOption>;
  vars?: string[];
}

/** Plugin docs plus the indexed version of its collection (stored as collection_version). */
export type CatalogDoc = CatalogPlugin & { collection_version?: string };

/** A repository playbook and its plays (a playbook binding imports it, ADR-0011). */
export interface PlaybookInfo {
  path: string;
  plays: { name?: string; hosts?: string }[];
}

/**
 * AFD-458: a repository script's text, from which the canvas reads what the script takes
 * (flow/scriptFields). Null when the host cannot read the file, or it is larger than
 * SCRIPT_READ_LIMIT. The host only hands the text over: the reading stays in one place.
 */
export interface ScriptInfo {
  path: string;
  text: string;
}

export type CatalogRequest =
  | { op: 'search'; query: string; types?: PluginType[] }
  | { op: 'doc'; fqcn: string; type?: PluginType }
  | { op: 'roles' }
  | { op: 'playbooks' }
  /** AFD-458: a host that does not know it answers `ok: false`; the tab then offers nothing. */
  | { op: 'script'; path: string }
  | { op: 'rebuild' }
  /** AFD-225: the filters, tests or lookups the environment has, for the Jinja completion list. */
  | { op: 'names'; type: 'filter' | 'test' | 'lookup' };

/** What each request answers. */
export interface CatalogResults {
  search: SearchHit[];
  doc: CatalogDoc | null;
  roles: RoleInfo[];
  playbooks: PlaybookInfo[];
  script: ScriptInfo | null;
  rebuild: CatalogStatus;
  names: PluginName[];
}

export type NoticeLevel = 'info' | 'success' | 'error';
/** What an action came to, in a sentence: a message in the designer, a notification elsewhere. */
export interface Notice {
  level: NoticeLevel;
  text: string;
}

/**
 * AFD-320: a flow as one commit left it, shown read-only in the Changes lens against the version
 * before that commit (History).
 */
export interface PastVersion {
  hash: string;
  author: string;
  /** ISO 8601 author date. */
  date: string;
  subject: string;
  /** The flow file's path in the repository. */
  path: string;
}

/** AFD-314: what the page around a viewer shows and allows (each part defaults to the canvas's own). */
export interface ViewerEmbed {
  /**
   * The page shows the run itself (its state, hosts, outputs, approvals, Stop and Run again): the
   * canvas has no run status, run buttons or run summary; a step still shows its hosts.
   */
  runShown?: boolean;
  /** Whether the person may launch the flow (default true). */
  mayRun?: boolean;
  /** Whether the person may stop a run (default true). */
  mayStop?: boolean;
  /**
   * AFS-153: whose words the canvas tells a run in. `server`: check run, went well, failed,
   * stopped and times with their zone, as the host's pages say; default: the designer's own
   * (skeleton run, exit codes), as in VS Code.
   */
  words?: 'designer' | 'server';
  /**
   * AFD-354: the page shows the past version's commit itself (who, when, its message, the way
   * back): the canvas has no banner of its own for it.
   */
  pastShown?: boolean;
  /**
   * AFD-602: the host can check-run the draft as it is now, unsaved: the Run tab offers it
   * (`checkDraft`) while editing where `mayRun` is false.
   */
  mayCheckDraft?: boolean;
  /** Why it cannot, in words for the person, where they should know. */
  whyNoDraftCheck?: string;
}

/**
 * AFD-414 (server ADR-0041 D3): one scenario's latest result from a host's own checks (Ansible Flow
 * Server checks each commit), for the read-only Scenarios panel (config.scenarios 'readonly').
 */
export interface ScenarioHostResult {
  /** The scenario's name in the scenarios file. */
  name: string;
  /**
   * `scenarioKey` of a file holding this scenario alone, as it was checked. With the message's
   * `keys` (each scenario's key now), a result made on another key reads as stale.
   */
  key?: string;
  /** Where the check stands: `queued` and `running` have no result yet. */
  state: 'passed' | 'failed' | 'error' | 'queued' | 'running';
  /** The result: each host's expected and actual end; `summary` lets it show on the canvas. */
  result?: ScenarioResult;
  /** Words the host puts on it, shown as they are: "at a1b2c3d, Ansible". */
  label?: string;
  /** The commit it was checked at (shown short when there is no `label`). */
  commit?: string;
  /** When it ended (ISO), shown as "5 min ago". */
  at?: string;
  /** The host says it no longer holds (the flow or the scenario changed since). */
  stale?: boolean;
}

export type HostMessage =
  | { type: 'snapshot'; snapshot: Snapshot }
  /**
   * AFD-340 (ADR-0038): the repository's variables for this flow, as the host read them; null:
   * none (the designer answers from the flow alone). `openFiles`: the host opens a file at a line
   * (`openCode`), so a definition is a link; without it the designer shows file:line.
   */
  | { type: 'varIndex'; index: VarIndex | null; openFiles?: boolean }
  /** AFD-340: the host picked in the host's own view (VS Code's Inventory view); null: none. */
  | { type: 'originHost'; host: string | null }
  | { type: 'run'; run: RunView | null }
  /** AFD-245: the runs kept of this flow, the newest first. */
  | { type: 'runs'; runs: PastRun[] }
  | {
      type: 'ack';
      reqId: number;
      ok: boolean;
      error?: string;
      created?: Ulid;
      /** Every node a paste created (AFD-17). */
      pasted?: Ulid[];
    }
  | { type: 'reveal'; node: Ulid }
  /**
   * AFD-381: a page that holds the canvas (config.hostToolbar) shows a node: selects it and scrolls
   * it into view, opening the level that holds it.
   */
  | { type: 'revealNode'; node: Ulid }
  /**
   * AFD-381: a page that holds the canvas picked a host of the run shown (null: none): the canvas
   * marks the steps that host ran and the one it is paused at.
   */
  | { type: 'highlightHost'; host: string | null }
  /**
   * AFD-387: a page that holds the canvas (config.hostToolbar) opens the canvas's Edit Pause Point…
   * dialog for a step (its id), as the step's menu does. Ignored where pause point settings cannot
   * be set, and for a node that cannot hold a pause point.
   */
  | { type: 'editPausePoint'; node: Ulid }
  /** Opens a level on the canvas: `root` or a subflow node id (M4; tests and commands). */
  | { type: 'openLevel'; level: string }
  /** Switches the canvas mode (tests and commands, M7). */
  | { type: 'setMode'; mode: 'design' | 'code' | 'run' }
  /** `expandSubflows` (AFD-243, `afd.canvas.expandSubflows`): subflows can be expanded in place. */
  /** `viewer` (AFD-270): the designer only shows and runs the flow (core/viewer.ts). */
  | {
      type: 'config';
      testMode: boolean;
      expandSubflows?: boolean;
      viewer?: boolean;
      /**
       * AFD-314: a page that holds the viewer says what it shows itself and what the person may
       * do, so the canvas does not repeat the page or offer what the host would refuse.
       */
      embed?: ViewerEmbed;
      /** AFD-320: the flow at a commit, read-only, in the Changes lens (a viewer without runs). */
      past?: PastVersion;
      /** AFD-276: an Ansible Flow Server is set up: the run menu offers Run on Server. */
      runner?: boolean;
      /** AFD-294 (`afd.canvas.wireStyle`): how the canvas draws wires. */
      wireStyle?: 'stepped' | 'curved';
      /**
       * AFD-464 (`afd.run.summaryHtml`): how much HTML the run's summaries may use. Unset: safe
       * (text marks, lists, tables, links); trusted also keeps styles and pictures. The host's
       * page must allow style attributes and https pictures for trusted to show them.
       */
      summaryHtml?: SummaryHtml;
      /** AFD-465: where Run and Run on Server go, named in the run menu. */
      runWhere?: RunWhere;
      /**
       * AFD-346: the host runs flows step by step (VS Code): Run Step by Step, Step, Continue,
       * Pause and pause points show. A server's pages do not set it yet (AFS-177).
       */
      stepRuns?: boolean;
      /**
       * ADR-0040 (AFD-369, AFD-371, AFD-372): the host runs debug runs: Run ▾ › Debug, a pause
       * point's settings (Edit Pause Point…), the failure filters, and Retry at a failure pause.
       */
      debugRuns?: boolean;
      /**
       * AFS-224: who an approval with no Approvers asks (people and groups who may approve this
       * flow by default), from a host that knows them (Ansible Flow Server); [] means only an
       * administrator. Absent: not known (VS Code), and the Approvers field says nothing more.
       */
      impliedApprovers?: string[];
      /**
       * AFD-381: the page around the canvas has its own debug toolbar (Ansible Flow Server's debug
       * workbench): no Step, Continue, Pause, Retry and Stop buttons, and (AFD-382) no failure
       * bar, pause pill or Run panel step bar while the run goes; a pause opens nothing by itself;
       * node badges stay. The canvas says which node is selected (`nodeSelected`). Off by default
       * (VS Code).
       */
      hostToolbar?: boolean;
      /**
       * AFD-395 (server ADR-0040 D6): the host saves subflows to a library: a subflow's menu and
       * Details offer Save to Library…, which sends `saveToLibrary`. Off by default (VS Code).
       */
      saveToLibrary?: boolean;
      /**
       * AFD-414 (server ADR-0041 D3): `readonly`: the Scenarios panel shows the flow's scenarios
       * (from `scenarioCheck`), each host's expected end and the latest result per scenario
       * (`scenarioResults`), and runs them through the host (`runScenarios`, also from a viewer).
       * No New Scenario, edits, Undo or Open File; a viewer shows the top bar's Scenarios chip.
       * Off by default (VS Code).
       */
      scenarios?: 'readonly';
      /**
       * AFD-416: `false`: the person cannot check scenarios here (the host would refuse), so the
       * canvas offers no Verify in Ansible, Verify All in Ansible or Run Scenarios. Absent: offered
       * (older hosts, VS Code).
       */
      mayCheckScenarios?: boolean;
      /**
       * AFS-369: `false`: the host neither writes the generated code nor compiles it (Ansible Flow
       * Server's pages): no Generate Code button, and Code mode does not offer Re-sync as the way
       * to compile. `hostToolbar` implies it. Absent: it does (VS Code).
       */
      codegen?: boolean;
      /**
       * AFD-437: the canvas menu items this host carries out, by the message each sends
       * (`HOST_ACTIONS` in flow/canvasMenu: expandRole, insertShared, openRole, openText,
       * peekCode, requestPaste, runPartial). An item not listed is left out of the menu. Absent: all of
       * them are offered (VS Code, older hosts); names it does not know are ignored.
       */
      hostActions?: string[];
    }
  /**
   * AFD-346: the flow's pause points (kept by the host, not in the flow file). ADR-0040: `settings`
   * the points with a condition, a hit count or a log message; `failures` which failures pause a
   * debug run (a host failed: on unless turned off).
   */
  | { type: 'pausePoints'; points: Ulid[]; settings?: PausePoint[]; failures?: FailureFilters }
  /** AFD-294: the wire style setting changed. */
  | { type: 'wireStyle'; style: 'stepped' | 'curved' }
  /** AFD-464: the summary HTML setting changed. */
  | { type: 'summaryHtml'; level: SummaryHtml }
  /** AFD-465: the local environment or the server set up changed. */
  | { type: 'runWhere'; where: RunWhere }
  /** AFD-73: the user's first-flow progress (tour keys reached) and whether the checklist is hidden. */
  | { type: 'firstFlow'; hidden: boolean; done: string[] }
  /** Test mode: asks the webview for a summary of its DOM. */
  | { type: 'inspect'; reqId: number }
  | { type: 'catalogStatus'; status: CatalogStatus }
  /** What a designer action came to, as a message over its canvas (AFD-46). */
  | ({ type: 'notify' } & Notice)
  /** Shows a node's Details on a tab (tests and commands, AFD-43). */
  | {
      type: 'openDetails';
      node: Ulid;
      tab?: 'general' | 'binding' | 'io' | 'ports' | 'execution';
    }
  | { type: 'catalogReply'; reqId: number; ok: boolean; result?: unknown; error?: string }
  /** AFD-81: a host's output in one node of the last run, for its Output disclosure. */
  | { type: 'runOutputReply'; reqId: number; entries?: OutputEntry[]; error?: string }
  /** AFD-82: opens the launch dialog with a run's plan, or closes it (null); `notice` says why. */
  | { type: 'launch'; plan: LaunchPlan | null; notice?: string }
  /** AFD-82: the facts for the dialog's current targets. */
  | {
      type: 'launchFacts';
      token: string;
      facts?: LaunchFacts;
      error?: string;
      /** AFD-379: whether the dialog asks for the vault password, for these facts. */
      vault?: boolean;
    }
  /** AFD-84: the flow's scenario results; `show` puts that one on the canvas in Run mode. */
  | {
      type: 'scenarios';
      results: ScenarioResult[];
      show?: string;
      /** AFD-414 (ADR-0041 D3): where the results come from, "at a1b2c3d, Ansible". */
      label?: string;
    }
  /**
   * AFD-414: the latest result of each scenario from the host's own checks, for the read-only
   * Scenarios panel (config.scenarios 'readonly'); each message replaces the last. `keys`: each
   * scenario's `scenarioKey` now, by name, so a result made on another key reads as stale.
   */
  | { type: 'scenarioResults'; results: ScenarioHostResult[]; keys?: Record<string, string> }
  /**
   * AFD-115: the live check of the flow's scenarios (simulated), with the last Ansible verdicts.
   * AFD-116: `undo`, how many scenario changes from the designer can be taken back.
   */
  | { type: 'scenarioCheck'; check: ScenarioCheck; undo: number }
  /** AFD-85: what changed outside the designer since it opened; null when cleared. */
  | { type: 'outsideMarks'; marks: OutsideMarks | null }
  /** AFD-283: a merge of this flow waiting for choices (git left it to the designer); null: none. */
  | { type: 'mergeConflicts'; merge: MergeView | null }
  /** AFD-284: the flow changed on Ansible Flow Server's branch; null clears it. */
  | { type: 'serverChange'; change: ServerChange | null }
  /** AFD-93: the workspace's flows at a glance, for the flow panel's line. */
  /** `handEdits` (AFD-450): this flow's generated files edited by hand; absent from older hosts. */
  | { type: 'repoState'; state: RepoState; handEdits?: HandEdit[] }
  /** Code sync (M6): the last scan of the working tree, or where a re-sync stands. */
  | { type: 'sync'; state: 'syncing' | 'done' | 'error'; scan?: CodeScan; error?: string }
  /** Lens facts (M8): inventory, catalog view of the bindings, run history; merged into the store. */
  | { type: 'lensFacts'; facts: LensFacts }
  /** Switches the lens (tests and commands, M8). */
  | { type: 'setLens'; lens: LensId | null }
  /** AFD-17 palette commands: copy the selected nodes, or paste text the host read. */
  | { type: 'clipboard'; action: 'copy' }
  /** `at`: the spot on the canvas where the context menu's Paste here was chosen (AFD-18). */
  | { type: 'clipboard'; action: 'paste'; text: string; at?: Position }
  /** AFD-25 PNG export: draw this SVG (light, `width` x `height` px) on a canvas and send the PNG. */
  | { type: 'renderPng'; reqId: number; svg: string; width: number; height: number };

/** AFD-505: a field with text typed that the flow does not hold yet. */
export interface UnsavedText {
  /** The field's name as the person reads it. */
  field: string;
  /** The step it belongs to; none for the flow's own fields, notes and wires. */
  node?: Ulid;
  /**
   * `typed`: not sent yet (also a text held back because the value changed elsewhere meanwhile);
   * `saving`: sent, not answered; `refused`: the host refused it, or did not answer.
   */
  state: 'typed' | 'saving' | 'refused';
}

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'command'; reqId: number; command: FlowCommand }
  | { type: 'openText'; path?: Path }
  /** AFD-320: the commits that changed this flow (History), to open one. */
  | { type: 'flowHistory' }
  /** AFD-16: fill an empty file with the New Flow template. */
  | { type: 'initFlow' }
  /** AFD-19: real IDs for a flow written by hand, in one edit. */
  | { type: 'completeIds' }
  | { type: 'validate' }
  /** AFD-22: a page of the user guide (docs/guide), README.md when none. */
  | { type: 'openGuide'; page?: string }
  /** AFD-201: the feedback form, from the designer's menu. */
  | { type: 'sendFeedback' }
  /** The empty-flow card (AFD-48): an import or a sample instead of the first step; or the tour. */
  | { type: 'startFrom'; what: 'playbooks' | 'awx' | 'sample' | 'tour' }
  /** AFD-73: the first-flow checklist hidden for good, or shown again. */
  | { type: 'firstFlow'; hidden: boolean }
  | { type: 'tidyUp'; level?: string }
  /** AFD-294: the canvas's wire toggle: keep this style as the user's setting. */
  | { type: 'setWireStyle'; style: 'stepped' | 'curved' }
  /**
   * `step` (AFD-346): the launch dialog opens with Step by step chosen. `debug` (ADR-0040): Run ▾ ›
   * Debug, a debug run (where the host offers it, config.debugRuns).
   */
  | { type: 'run'; mode: 'check' | 'real'; step?: boolean; debug?: boolean }
  /**
   * AFD-346: Step, Continue, Pause or Stop for the step-by-step run going. ADR-0040: Retry at a
   * failure pause of a debug run (the host answers a refusal with its words).
   */
  /** `pause`: the pause on the canvas (`step.paused.id`) that Step, Continue or Retry answers. */
  | { type: 'stepRun'; command: StepCommand; pause?: string; reqId?: number }
  /**
   * AFD-381: the node selected on the canvas (null: none, or not one node), sent where the host has
   * its own toolbar (config.hostToolbar).
   */
  | { type: 'nodeSelected'; node: Ulid | null }
  /**
   * AFD-505: the fields that hold text the flow does not (never the text itself), sent to a web host
   * each time the list changes; an empty list: all is saved.
   */
  | { type: 'unsavedText'; texts: UnsavedText[] }
  /** AFD-346: a pause point on a step, set or taken away. */
  | { type: 'togglePausePoint'; node: Ulid }
  /**
   * AFD-395: Save to Library… on a subflow (its id), where the host offers it
   * (config.saveToLibrary). The host opens its own dialog; the canvas changes nothing.
   */
  | { type: 'saveToLibrary'; node: Ulid }
  /**
   * ADR-0040 §6 (AFD-371): a pause point's settings from Edit Pause Point… (a bare id or no
   * settings: always pause); null takes the point away.
   */
  | { type: 'setPausePoint'; node: Ulid; point: PausePoint | null }
  /** ADR-0040 §7 (AFD-372): which failures pause this flow's debug runs. */
  | { type: 'setFailureFilters'; failures: FailureFilters }
  /** AFD-244: a skeleton run from a top-level step on, or of that step alone. */
  | { type: 'runPartial'; node: Ulid; only: boolean }
  /** AFD-245: show a kept run again (an id from `runs`). */
  | { type: 'showRun'; id: string }
  | { type: 'generate' }
  /**
   * AFD-450: a generated file edited by hand: show what Generate Code would write against it, or
   * overwrite that one file (the host asks first).
   */
  | { type: 'handEdit'; action: 'diff' | 'overwrite'; file: string }
  /** The run's output; with `approval`, that approval node's page in AWX (AFD-11). */
  | { type: 'showRunOutput'; approval?: Ulid }
  /** AFD-81: what one host did in one node of the last local run, read from its events. */
  | { type: 'runOutput'; reqId: number; node: Ulid; host: string }
  /** AFD-82: the facts for these inputs (no secret inputs: they do not pick hosts). */
  | { type: 'launchCheck'; token: string; inputs: Record<string, unknown> }
  /** AFD-82: Run in the launch dialog; the token is single-use and the host's own. */
  | {
      type: 'launchRun';
      token: string;
      inputs: Record<string, unknown>;
      vaultPassword?: string;
      /** AFD-346: run step by step (offered when the plan has `steps`). */
      step?: boolean;
      /** ADR-0040: a debug run (the plan's `steps.debug`). */
      debug?: boolean;
    }
  | { type: 'launchCancel'; token: string }
  /**
   * AFD-438: Check My Work on Server in the launch dialog (only when the plan has `server`): the
   * working copy runs on Ansible Flow Server in check mode, with these inputs.
   */
  | { type: 'launchServer'; token: string; inputs: Record<string, unknown> }
  /**
   * AFD-300: Save as Operation (Save as Launch Configuration before AFD-461) in the launch dialog (only when the plan's `canSave`):
   * the inputs as typed, secret ones left out. The dialog stays open.
   */
  | { type: 'launchSave'; token: string; inputs: Record<string, unknown> }
  /**
   * AFD-257: Change beside the environment or the inventory in the launch dialog. The host opens
   * that switch, then the dialog again with what the new one answers.
   */
  | {
      type: 'launchSwitch';
      token: string;
      mode: 'check' | 'real';
      what: 'environment' | 'inventory';
      /** The tick of the dialog, so it opens again as it was (a Debug dialog stays one). */
      step?: boolean;
      /** ADR-0040: the dialog was a Debug dialog. */
      debug?: boolean;
      /** The fields as typed (never a secret one): the dialog opens again with them. */
      texts?: Record<string, string>;
    }
  /** AFD-85: Clear on the outside-edit note. */
  | { type: 'clearOutside' }
  /** AFD-283: a side chosen for one conflict of the waiting merge. */
  | { type: 'mergeChoose'; id: string; side: MergeSide }
  /** AFD-283: the waiting merge is done: the file is taken as merged. */
  | { type: 'mergeFinish' }
  /** AFD-284: Update (pull); with `show`, the Changes lens against the version shown before. */
  | { type: 'serverUpdate'; show: boolean }
  /** AFD-284: the server notice put away until the branch moves on. */
  | { type: 'serverDismiss' }
  /** AFD-65: a link in an annotation; the host opens web links this flow's annotations hold. */
  | { type: 'openLink'; url: string }
  /** Opens the node's generated play (a subflow: its level file) in a text editor (D-22). */
  | { type: 'peekCode'; node: Ulid }
  /** AFD-89: the Flows view, from the flow panel (round 1: P16). */
  | { type: 'showFlows' }
  | { type: 'inspectResult'; reqId: number; result: DomSummary }
  | {
      type: 'perf';
      /** `drawn` (AFD-97, test mode): the nodes are measured and their wires drawn. */
      event: 'firstRender' | 'render' | 'roundTrip' | 'drawn';
      ms: number;
      docVersion: number;
    }
  | { type: 'cspViolation'; detail: string }
  | { type: 'catalog'; reqId: number; request: CatalogRequest }
  /** Re-sync from git (M6). */
  | { type: 'sync' }
  /** Launch the flow's AWX job template (M7). */
  | { type: 'launchAwx' }
  /** AFD-276: run the flow on Ansible Flow Server. */
  | { type: 'launchRunner' }
  /** AFD-446: debug the flow on Ansible Flow Server (hosts with `runner` and `debugRuns`). */
  | { type: 'debugRunner' }
  /** AFD-39: stop the run going (terminal task or AWX job). */
  /**
   * `reqId` (AFD-585, VS Code only): answered by `ack` at once, when there is somebody to stop the
   * run; the run itself says how it ended.
   */
  | { type: 'stopRun'; reqId?: number }
  /**
   * AFD-273: decide an approval of the run shown, with a comment. Only a host that can decide
   * (it marks approvals `mayDecide`) is sent it: Ansible Flow Server, not VS Code.
   */
  | {
      type: 'approve';
      /**
       * Answered by an `ack` (`ok: false` with `error` when the decision was not taken), so the
       * card asks again. A host that does not answer in 2 minutes counts as not having taken it.
       */
      reqId?: number;
      /** The run the card showed (`RunView.id`): refuse when another one is shown by now. */
      run?: string;
      node: Ulid;
      decision: 'approved' | 'rejected';
      comment?: string;
      /** AFD-473: the version of the evidence the card showed (`RunApproval.evidence.version`). */
      evidenceVersion?: string;
    }
  /** Opens a repository file at a line (drift "Open code"). */
  | { type: 'openCode'; path: string; line?: number }
  /** Drift actions the host carries out (stubs, specs, re-sync), answered by `ack`. */
  | { type: 'driftAction'; reqId: number; action: DriftAction }
  /** A lens was picked (M8): the host gathers its facts; `refresh` reads the inventory again. */
  | { type: 'lens'; lens: LensId | null; refresh?: boolean }
  /** Canvas menu › Insert Shared Subflow… (AFD-60): the host picks the subflow. */
  | { type: 'insertShared'; level: string; at?: Position }
  /** AFD-293: Expand into Subflow (or Update Expanded Role): the host reads the role. */
  | { type: 'expandRole'; node: Ulid }
  /** AFD-447: Edit Role as Flow on a role step: the host opens the role it runs as a flow. */
  | { type: 'openRole'; node: Ulid }
  /**
   * Run ▾ › Run Scenarios (AFD-58): the flow's scenario tests in the run environment. AFD-116:
   * `names` runs only those (Verify in Ansible).
   */
  | { type: 'runScenarios'; names?: string[] }
  /** AFD-602: check-run the draft as it is now (only with the config's `embed.mayCheckDraft`). */
  | { type: 'checkDraft' }
  /** AFD-116: a change to the flow's scenarios file, answered by `ack`. */
  | { type: 'scenarioEdit'; reqId: number; request: ScenarioRequest }
  /** AFD-116: the last scenario change made from the designer, taken back; answered by `ack`. */
  | { type: 'scenarioUndo'; reqId: number }
  /** AFD-116: the scenarios file in the text editor. */
  | { type: 'openScenarios' }
  /** The Changes lens's base picker (AFD-57): HEAD, a branch or a commit. */
  | { type: 'compareWith'; ref: string }
  /** Asks for the flow targets the Inventory lens counts (remembered with the run inputs). */
  | { type: 'setTargets' }
  /** AFD-17: nodes as text for the system clipboard (Copy buttons, the palette command). */
  | { type: 'copyText'; text: string; count: number }
  /** AFD-18: Paste here in the context menu; the host reads the clipboard and answers this panel. */
  | { type: 'requestPaste'; at?: Position }
  /** AFD-25: the "…" menu's exports; images cover the level open on the canvas. */
  | { type: 'export'; format: 'drawio' | 'image'; level: string }
  /** AFD-25: the PNG drawn for `renderPng`, base64. */
  | { type: 'pngRendered'; reqId: number; data?: string; error?: string };

/** What the canvas actually rendered (test mode). */
export interface DomSummary {
  docVersion: number;
  /** Level on the canvas: `root` or the open subflow's node id (M4). */
  level: string;
  /** Per node: every port of its type, the enabled ones, and those shown at rest (D-14). */
  nodes: { id: string; legal: string[]; ports: string[]; rest: string[] }[];
  edges: number;
  /** AFD-70: each wire's path as drawn (`d`), by ID. */
  wires?: Record<string, string>;
  /** AFD-65: Notes, Sections and Text drawn on the level. */
  annotations?: number;
  banner: number | null;
  /** AFD-19: items the written-by-hand banner says need IDs (null: no banner). */
  idGaps: number | null;
  /** AFD-284: the server note's words (null: no note). */
  server?: string | null;
  /** AFD-320: the past version's banner (History; null: none). */
  past?: string | null;
  /** AFD-283: conflicts the Merge note lists (null: no note). */
  merge?: number | null;
  /** Inside a subflow: frame ports shown (enabled ones) and boundary wires drawn. */
  frame: { ports: string[]; wires: number } | null;
  /** Run mode (M7): each node's run state and each wire's label as drawn. */
  run?: {
    nodes: Record<string, string>;
    wires: Record<string, string>;
    /** AFD-346: where a step-by-step run waits, and how many hosts wait there. */
    paused?: { node: string; hosts: number };
  };
  /** Lens (M8): chips per node, finding ids, data wires, highlighted nodes, the open card's rows. */
  lens?: {
    lens: string;
    chips: Record<string, string[]>;
    findings: string[];
    dataWires: number;
    highlighted: string[];
    card: string[];
  };
}

/**
 * AFD-283: a merge git left to the designer: its conflicts with what is chosen for each (nothing
 * yet: AFD-561).
 */
export interface MergeView {
  /** The file's path in the repository. */
  file: string;
  /** The side this person wrote; absent where git cannot tell. */
  mine?: MergeSide;
  /** Where each side comes from: a short name (a commit, a stash entry), its author and subject. */
  names?: Record<MergeSide, { id: string; says: string }>;
  conflicts: (MergeConflict & { chosen?: MergeSide })[];
  /** Rules the merged flow breaks that neither side broke. */
  broken: string[];
  /** AFD-582: what a side changed that the flow does not have, in words: Finish merge asks. */
  missing?: string[];
  /** Why Finish did not finish it just now. */
  unfinished?: string;
}
