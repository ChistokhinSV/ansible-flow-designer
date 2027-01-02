import { create } from 'zustand';
import type { BindKind } from '../core/catalog/draft';
import { computeDrift } from '../core/drift/drift';
import type { CodeScan, DriftReport } from '../core/drift/types';
import type { CanvasMode, CanvasTarget } from '../core/flow/canvasMenu';
import { modelOf, ROOT } from '../core/flow/model';
import type { NodeType, PortRef, Position, Ulid } from '../core/flow/types';
import type { VarIndex } from '../core/inventory/varIndex';
import { lensView } from '../core/lens';
import { type LensFacts, type LensId, type LensView, pickedLens } from '../core/lens/types';
import type {
  CatalogStatus,
  MergeView,
  PastVersion,
  RunView,
  ScenarioHostResult,
  Snapshot,
  ViewerEmbed,
} from '../core/protocol';
import type { LaunchFacts, LaunchPlan } from '../core/run/launch';
import type { PastRun } from '../core/run/pastRuns';
import type { FailureFilters, PausePoint } from '../core/run/step';
import { type NodeRun, runStates } from '../core/run/view';
import type { ScenarioCheck } from '../core/scenario/live';
import type { Forced, ScenarioResult } from '../core/scenario/scenarios';
import { scenarioRun } from '../core/scenario/view';
import type { RepoState } from '../core/view/flowFacts';
import type { HandEdit } from '../core/view/handEdits';
import { markedAround, type OutsideMarks } from '../core/view/outsideChanges';
import type { ServerChange } from '../core/view/serverChange';
import { send } from './bus';
import { closing, HOLDS_POINTER, isOpen } from './overlays';

export interface QuickAddState {
  type: NodeType;
  position?: Position;
  connectFrom?: PortRef;
  /** Insert the new node on this edge (port menu "Insert node on this wire"). */
  insertOn?: Ulid;
  /** AFD-360: nodes that move on to make room for the inserted one (placed levels). */
  makeRoom?: Record<Ulid, Position>;
  /** Prefilled title (port menu suggestions such as "Cleanup task"). */
  title?: string;
}

export interface Selection {
  node?: Ulid;
  edge?: Ulid;
  /** Several nodes (Ctrl/Cmd+click, Shift+drag): Extract into subflow (AFD-7). */
  nodes?: Ulid[];
  /** AFD-65: Notes, Sections and Text, alone or with nodes. */
  annotations?: Ulid[];
}

/** Port menu (04 §3), anchored at a point in the window. */
/** AFD-116: hosts being picked for a forced outcome of a step in a scenario. */
export interface HostPick {
  scenario: string;
  /** The step's key path, as the scenarios file names it. */
  step: string;
  outcome: Forced;
  /** The dialog's title: "Fail for…" on a step, in words. */
  title: string;
}

export interface PortMenuState {
  ref: PortRef;
  x: number;
  y: number;
}

/**
 * Canvas context menu (AFD-18): what was right-clicked, where (window) and the same spot on the
 * canvas, so Paste and Add node land there.
 */
export interface ContextMenuState {
  target: CanvasTarget;
  x: number;
  y: number;
  at?: Position;
}

/** A field to focus (F2 Rename, Extract, Edit reason); the nonce repeats the request. */
export interface FocusRequest {
  field: 'title' | 'extractTitle' | 'exitReason' | 'annotationText';
  nonce: number;
}

/** Hover preview card (D-22), anchored right of the node (or left of it near the window edge). */
export interface PreviewState {
  node: Ulid;
  x: number;
  y: number;
  /** Left edge of the node, for opening the card on the other side. */
  left: number;
  /** AFD-328: bottom edge of the node, for opening the card under it. */
  bottom?: number;
}

/** D-22: about 400 ms of pause on a node before its card opens. */
export const PREVIEW_DELAY = 400;
let openTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let onCard = false;
/** AFD-96: the pointer is on a port, whose label the card would cover (round 2: S1). */
let overPort = false;

/** Tabs of the Details panel (AFD-43); Code and Run modes add their own first. */
export type PropTab = 'general' | 'binding' | 'io' | 'ports' | 'execution' | 'code' | 'run';

/**
 * What the user asked for while a staged binding was not saved (AFD-43): it happens once they
 * choose to save or discard the binding, and not if they keep editing.
 */
export type Leave =
  | { kind: 'select'; selection: Selection }
  | { kind: 'level'; level: string }
  | { kind: 'mode'; mode: Mode }
  | { kind: 'reveal'; node: Ulid }
  | { kind: 'details'; node: Ulid; tab: PropTab; bindKind?: BindKind }
  // AFD-80: hiding the side panel and opening the lens tab unmount the Details too.
  | { kind: 'collapse' }
  | { kind: 'lensTab' };

/** A message over the canvas (AFD-46): what happened, as info, success or error. */
export type ToastLevel = 'info' | 'success' | 'error';
export interface Toast {
  id: number;
  level: ToastLevel;
  text: string;
}
/** How long a toast stays, in ms: errors longer, so they can be read. */
export const TOAST_MS: Record<ToastLevel, number> = { info: 4000, success: 4000, error: 9000 };
let toastId = 0;

/** The side panel's width when not expanded, in px (AFD-43). */
export const PANEL_WIDTH = { min: 260, initial: 340, max: 720 };
/**
 * Where the Binding tab lays Configure, Change Module and About side by side (AFD-80): the
 * container query in 14-node-properties-page.css. Above the docked panel's maximum, so only the
 * expanded panel reaches it, and the tab opens both folds when expanded.
 */
export const THREE_COLUMNS_PX = 760;

/**
 * Design edits the graph; Implementation shows it against the code (M6, mockup 04); Run shows what
 * the last run did per node, wire and host (M7, 04 §10).
 */
export type Mode = CanvasMode;

export interface SyncState {
  state: 'idle' | 'syncing' | 'done' | 'error';
  scan?: CodeScan;
  error?: string;
}

/** A drift item whose Ignore reason is being entered. */
export interface IgnoreTarget {
  node: Ulid;
  item: string;
  title: string;
  label: string;
}

/** A lens finding whose "Accept with Reason…" reason is being entered (M8). */
export interface AcceptTarget {
  id: string;
  node?: Ulid;
  title: string;
  /** A problem from the design check (AFD-51, format 2) rather than a lens finding. */
  check?: { code: string; subject?: string };
  /** AFD-451: a generated file kept as edited by hand: the dialog says Keep, not Accept. */
  keep?: boolean;
}

/** Waiting for a node click to finish a port menu action ("Connect to another node…"). */
export interface PickState {
  /** `attach` (AFD-65): the node a Note goes on; `ref.node` is the Note then. */
  mode: 'to' | 'from' | 'rewire' | 'attach';
  ref: PortRef;
  edge?: Ulid;
}

export interface UiState {
  snapshot: Snapshot | null;
  testMode: boolean;
  /** AFD-270: the designer only shows and runs the flow; it stays in Run mode. */
  viewer: boolean;
  /** AFD-320: the flow as a commit left it (History): a viewer in Design mode, with no runs. */
  past: PastVersion | null;
  /** AFD-276: an Ansible Flow Server is set up: the run menu offers Run on Server. */
  runner: boolean;
  /** AFD-346: the host runs flows step by step (VS Code; not a server's pages yet). */
  stepRuns: boolean;
  /** AFD-346: the flow's pause points (the host keeps them, not the flow file). */
  pausePoints: Ulid[];
  /** ADR-0040: the host runs debug runs (Run ▾ › Debug, point settings, Retry). */
  debugRuns: boolean;
  /** ADR-0040 §6: the pause points with settings (a condition, a hit count, a log message). */
  pointSettings: Record<Ulid, PausePoint>;
  /** ADR-0040 §7: which failures pause this flow's debug runs. */
  failureFilters: FailureFilters;
  /** AFS-224: who an approval with no Approvers asks; null where the host does not know. */
  impliedApprovers: string[] | null;
  /** AFD-371: the step whose Edit Pause Point… popover is open. */
  pointEdit: Ulid | null;
  /**
   * AFD-381: the host page has its own debug toolbar: the canvas shows no Step, Continue, Pause,
   * Retry or Stop buttons, and tells the host which node is selected.
   */
  hostToolbar: boolean;
  /**
   * The failure pause whose failed hosts, warning and buttons are all in view in the Run panel:
   * the bar over the canvas then says the reason alone. Null whenever that is not known.
   */
  pauseInPanel: string | null;
  /** AFD-395: the host saves subflows to a library (config.saveToLibrary): Save to Library… shows. */
  saveToLibrary: boolean;
  /** AFD-437: the menu items the host said it handles (config.hostActions); null: all of them. */
  hostActions: string[] | null;
  /**
   * AFD-414: the host checks scenarios itself (config.scenarios 'readonly'): the Scenarios panel
   * only shows them, with the host's latest result per scenario; nothing edits or runs them here.
   */
  scenariosReadonly: boolean;
  /** AFD-416: the person may check scenarios here (config.mayCheckScenarios is not false). */
  mayCheckScenarios: boolean;
  /**
   * AFS-369: the host writes and compiles the generated code (config.codegen is not false and the
   * host has no debug toolbar of its own): Generate Code shows, and Code mode tells how to Re-sync.
   */
  codegen: boolean;
  /** AFD-414: the host's latest result per scenario, and each scenario's key now (by name). */
  scenarioResults: ScenarioHostResult[] | null;
  scenarioKeys: Record<string, string> | null;
  /** AFD-414: where the `scenarios` results come from, "at a1b2c3d, Ansible". */
  scenariosLabel: string | null;
  setScenariosReadonly(on: boolean): void;
  setMayCheckScenarios(on: boolean): void;
  setCodegen(on: boolean): void;
  setScenarioResults(results: ScenarioHostResult[], keys?: Record<string, string>): void;
  /**
   * AFD-414: scenarios asked of the host (`runScenarios`) whose results have not come yet: a
   * read-only panel shows them as being checked until the next `scenarioResults`. `true`: all.
   */
  scenariosAsked: string[] | true | null;
  /** Asks the host to run these scenarios (all when none are named). */
  runScenarios(names?: string[]): void;
  /** AFD-381: the host picked on the host page; the canvas marks the steps it ran or waits at. */
  hostMark: string | null;
  setStepRuns(on: boolean): void;
  setDebugRuns(on: boolean): void;
  setHostToolbar(on: boolean): void;
  setSaveToLibrary(on: boolean): void;
  setHostActions(actions: string[] | null): void;
  setHostMark(host: string | null): void;
  setPausePoints(points: Ulid[], settings?: PausePoint[], failures?: FailureFilters): void;
  setPointEdit(node: Ulid | null): void;
  /** AFD-314: what the page around a viewer shows and allows. */
  embed: Required<ViewerEmbed>;
  /** AFD-243 (`afd.canvas.expandSubflows`, on by default): subflows can be expanded in place. */
  expandSubflows: boolean;
  /** AFD-294 (`afd.canvas.wireStyle`): wires stepped (right angles) or curved. */
  wireStyle: 'stepped' | 'curved';
  /** AFD-464 (`afd.run.summaryHtml`): how much HTML the run's summaries may use. */
  summaryHtml: 'safe' | 'trusted';
  /** AFD-465: where the run menu's runs go, in words (unset: not said). */
  runWhere: { here?: string; server?: string };
  setWireStyle(style: 'stepped' | 'curved'): void;
  /** The subflows expanded in place: a view, never stored. */
  expandedSubflows: Ulid[];
  /** AFD-73: the user's first-flow progress from the host; null until it says. */
  firstFlow: { hidden: boolean; done: string[] } | null;
  selection: Selection;
  quickAdd: QuickAddState | null;
  portMenu: PortMenuState | null;
  contextMenu: ContextMenuState | null;
  focusRequest: FocusRequest | null;
  /** AFD-237: the node whose title is edited on the canvas. */
  renaming: Ulid | null;
  /** AFD-238: a count that asks the canvas to bring the selection into view. */
  zoomNonce: number;
  /** AFD-328: a count that asks the canvas to show all of the level once Tidy Up has laid it out. */
  tidyNonce: number;
  /** AFD-328: a node just added, which the canvas brings into view once it is drawn. */
  bringIntoView: Ulid | null;
  /** The keyboard shortcuts sheet (`?`). */
  cheatSheet: boolean;
  /** The find bar (AFD-48): what is typed in it, and a count that moves the focus back into it. */
  find: boolean;
  findQuery: string;
  findNonce: number;
  /** A node to bring into view once its level shows (find, the failed steps, Show). */
  centerOn: Ulid | null;
  pick: PickState | null;
  /** The node Enter would choose while picking with the keyboard (AFD-47). */
  pickAt: Ulid | null;
  /** Port whose open-on-purpose reason is being entered. */
  decide: PortRef | null;
  /** Banner hidden by the user for this count of open ports. */
  bannerDismissedAt: number | null;
  /** The format banner was closed in this panel (AFD-49). */
  formatDismissed: boolean;
  /** Positions dragged locally and not yet confirmed by a snapshot. */
  optimistic: Record<Ulid, Position>;
  /** Messages over the canvas, oldest first (AFD-46). */
  toasts: Toast[];
  /** Commands sent and not answered yet: the top bar says "Saving…" (AFD-46). */
  saving: boolean;
  /** Last skeleton or real run of this flow, from the host. */
  run: RunView | null;
  /** AFD-245: the runs kept of this flow, the newest first. */
  pastRuns: PastRun[];
  /** AFD-335: the host said which runs there are (an empty list then means none yet). */
  pastRunsKnown: boolean;
  /** The designer asked for a run (AFD-81): when it starts, the canvas switches to Run mode. */
  runAsked: boolean;
  /**
   * AFD-82: the open launch dialog's plan, and why it opened again. Never a secret: those stay in
   * the dialog's own state.
   */
  launch: LaunchPlan | null;
  launchNotice?: string;
  /** How many times the host answered with the dialog's hosts. */
  launchAnswers: number;
  /** AFD-84: the flow's last scenario results, the one shown on the canvas, and the run it hides. */
  scenarios: ScenarioResult[] | null;
  /** AFD-115: the live check of the flow's scenarios (simulated), with the last Ansible verdicts. */
  scenarioCheck: ScenarioCheck | null;
  /** AFD-116: how many scenario changes from the designer can be taken back. */
  scenarioUndo: number;
  /** AFD-116: the Scenarios tab is on the right side (opened from the chip), and whether it shows. */
  scenariosOpen: boolean;
  scenariosTab: boolean;
  /** AFD-116: the scenario shown on the canvas from the live check, the one what-if edits change. */
  scenarioEditing: string | null;
  hostPick: HostPick | null;
  scenarioShown: string | null;
  runBeforeScenario: RunView | null;
  /** AFD-85: what changed outside the designer since it opened, and the subflows around it. */
  outside: OutsideMarks | null;
  outsideAround: Ulid[];
  /** AFD-283: a merge of this flow waiting for choices. */
  merge: MergeView | null;
  /** AFD-284: the flow changed on Ansible Flow Server's branch. */
  serverChange: ServerChange | null;
  /** AFD-93: the workspace's flows at a glance (the host's index). */
  repo: RepoState | null;
  /** AFD-450: this flow's generated files edited by hand (none from a host that sends none). */
  handEdits: HandEdit[];
  /** Run mode read-out per node for the current document and run (computed, never stored). */
  runNodes: Record<Ulid, NodeRun> | null;
  /** Level on the canvas: ROOT or the subflow node whose inner graph is open (D-23). */
  level: string;
  preview: PreviewState | null;
  /** The Details panel's tab, kept from node to node (AFD-43). */
  detailsTab: PropTab;
  /** A kind to bind first (drift "Bind role"), for one node. */
  bindKind: { node: Ulid; kind: BindKind } | null;
  /** The node whose staged binding is not saved: leaving it asks first. */
  pendingBinding: Ulid | null;
  leave: Leave | null;
  /** The side panel: its width, and expanded for the catalog docs. */
  panelWidth: number;
  expanded: boolean;
  /** The palette shows icons only; the side panel folds to a strip (AFD-48). */
  paletteCollapsed: boolean;
  panelCollapsed: boolean;
  /** AFD-601: how much of the canvas's top the caption lying over it covers, in px. */
  captionHeight: number;
  /** AFD-65: Notes, Sections and Text hidden from the canvas (this viewer only). */
  annotationsHidden: boolean;
  /** The annotation whose text is being edited on the canvas. */
  editingAnnotation: Ulid | null;
  /** The environment's module catalog (M5). */
  catalog: CatalogStatus;
  mode: Mode;
  sync: SyncState;
  /** Design vs code for the current document and the last scan (computed, never stored). */
  drift: DriftReport | null;
  ignore: IgnoreTarget | null;
  /** The lens across the canvas (D-18, M8), independent of mode. */
  lens: LensId | null;
  /** The right panel shows the lens's tab (its browser and findings) rather than the mode's panel. */
  lensTab: boolean;
  /** AFD-87: where the lens tab was scrolled, put back when it shows again (round 1: W14). */
  lensScroll: number;
  lensFacts: LensFacts;
  /** AFD-340: the host opens a repository file at a line (a definition is then a link). */
  openFiles: boolean;
  /** AFD-340: the host picked for where a value comes from (Details, or the host's own view). */
  originHost: string | null;
  /** The active lens for the current document, facts and run (computed, never stored). */
  lensView: LensView | null;
  /** Nodes a hovered lens panel item matches; the rest dims (04 §7). */
  highlight: Ulid[] | null;
  accept: AcceptTarget | null;
  /** A node being marked tested by hand: its reason is being entered (AFD-44). */
  testedReason: Ulid | null;
  setSnapshot(s: Snapshot): void;
  setTestMode(on: boolean): void;
  setRunner(on: boolean): void;
  setEmbed(embed: ViewerEmbed | undefined): void;
  /** AFD-270: turns the viewer on; there is no way back. */
  setViewer(): void;
  /** AFD-320: turns the past version on; there is no way back. */
  setPast(past: PastVersion): void;
  setExpandSubflows(on: boolean): void;
  toggleExpanded(subflow: Ulid): void;
  setFirstFlow(state: { hidden: boolean; done: string[] }): void;
  select(s: Selection): void;
  setAnnotationsHidden(hidden: boolean): void;
  editAnnotation(id: Ulid | null): void;
  openQuickAdd(q: QuickAddState | null): void;
  openPortMenu(m: PortMenuState | null): void;
  openContextMenu(m: ContextMenuState | null): void;
  requestFocus(field: FocusRequest['field']): void;
  setRenaming(node: Ulid | null): void;
  zoomToSelection(): void;
  /** AFD-328: Tidy Up of the level, then all of it in view. */
  tidyUp(level: string): void;
  showCheatSheet(on: boolean): void;
  setPick(p: PickState | null): void;
  setPickAt(id: Ulid | null): void;
  setDecide(p: PortRef | null): void;
  dismissBanner(count: number | null): void;
  setOptimistic(p: Record<Ulid, Position>): void;
  /**
   * AFD-156: a move the host did not make: its positions go, so the canvas shows the file again and
   * a later paste, align or arrange cannot write them. One a later move set since is kept.
   */
  dropOptimistic(p: Record<Ulid, Position>): void;
  /** An error toast (a refused change, a failed action); null does nothing. */
  setError(e: string | null): void;
  notify(level: ToastLevel, text: string): void;
  dismissToast(id: number): void;
  setRun(r: RunView | null): void;
  setPastRuns(runs: PastRun[]): void;
  setRunAsked(on: boolean): void;
  setScenarios(results: ScenarioResult[], show?: string, label?: string): void;
  setScenarioCheck(check: ScenarioCheck, undo?: number): void;
  /** AFD-116: the Scenarios tab, opened and shown (false: back to the panel). */
  openScenarios(): void;
  showScenariosTab(on: boolean): void;
  closeScenarios(): void;
  /** AFD-116: shows a scenario's simulation on the canvas to edit it; null goes back. */
  editScenario(name: string | null): void;
  setHostPick(p: HostPick | null): void;
  setOutside(marks: OutsideMarks | null): void;
  setMerge(merge: MergeView | null): void;
  setServerChange(change: ServerChange | null): void;
  setRepo(state: RepoState | null, handEdits?: HandEdit[]): void;
  /** Shows a scenario on the canvas in Run mode; null goes back to the last run. */
  showScenario(name: string | null): void;
  setLaunch(plan: LaunchPlan | null, notice?: string): void;
  /** The facts for the dialog's current targets, if it is still the dialog of that token. */
  setLaunchFacts(token: string, facts?: LaunchFacts, error?: string, vault?: boolean): void;
  /** Opens a level; selection, menus and picks belong to the level being left. */
  setLevel(level: string): void;
  /** Shows a node: opens its level and selects it. */
  reveal(node: Ulid): void;
  setPreview(p: PreviewState | null): void;
  /** AFD-96: the pointer entered or left a port: no step card over its label. */
  portHover(on: boolean): void;
  /** Pointer entered a node with a card (with its box) or left it (null). */
  hoverNode(
    node: Ulid | null,
    box?: { left: number; right: number; top: number; bottom?: number },
  ): void;
  /** Pointer on the card keeps it open. */
  holdPreview(on: boolean): void;
  /** Selects a node and shows a tab of its Details. */
  openDetails(node: Ulid, tab?: PropTab, bindKind?: BindKind): void;
  setDetailsTab(tab: PropTab): void;
  setPendingBinding(node: Ulid | null): void;
  /** `go` does what was asked (the binding was saved or discarded); `stay` keeps editing. */
  resolveLeave(choice: 'go' | 'stay'): void;
  setPanelWidth(width: number): void;
  setExpanded(on: boolean): void;
  setPaletteCollapsed(on: boolean): void;
  setPanelCollapsed(on: boolean): void;
  openFind(open: boolean): void;
  setFindQuery(query: string): void;
  setCatalog(status: CatalogStatus): void;
  setMode(mode: Mode): void;
  setSync(sync: SyncState): void;
  setIgnore(target: IgnoreTarget | null): void;
  setLens(lens: LensId | null): void;
  /** Which tab the right panel shows while a lens is on (AFD-45). */
  showLensTab(on: boolean): void;
  /** Merges facts from the host (each message carries the kinds it updates). */
  setLensFacts(facts: LensFacts): void;
  /** AFD-340: the repository's variables from the host, and whether it opens files at a line. */
  setVarIndex(index: VarIndex | null, openFiles: boolean): void;
  setOriginHost(host: string | null): void;
  setHighlight(nodes: Ulid[] | null): void;
  setAccept(target: AcceptTarget | null): void;
  setTestedReason(node: Ulid | null): void;
}

function runOf(snapshot: Snapshot | null, run: RunView | null): Record<Ulid, NodeRun> | null {
  return snapshot?.doc && run?.summary ? runStates(snapshot.doc, run.summary) : null;
}

function lensOf(
  snapshot: Snapshot | null,
  lens: LensId | null,
  facts: LensFacts,
  run: RunView | null,
): LensView | null {
  return snapshot?.doc && lens ? lensView(lens, snapshot.doc, facts, run) : null;
}

function driftOf(snapshot: Snapshot | null, scan: CodeScan | undefined): DriftReport | null {
  return snapshot?.doc && scan ? computeDrift(snapshot.doc, scan) : null;
}

/**
 * The scenario result Show on Canvas puts on the canvas. AFD-414: the host's latest result first
 * (its run), then the `scenarios` results, and in a read-only panel the simulation; VS Code sends
 * no host results and edits rather than shows simulations, so it reads `scenarios` as before.
 */
function scenarioToShow(
  s: Pick<UiState, 'scenarios' | 'scenarioResults' | 'scenariosReadonly' | 'scenarioCheck'>,
  name: string,
): ScenarioResult | undefined {
  const host = s.scenarioResults?.find((r) => r.name === name)?.result;
  if (host?.summary) return host;
  const given = s.scenarios?.find((r) => r.name === name);
  if (given) return given;
  if (!s.scenariosReadonly || !s.scenarioCheck) return undefined;
  const i = s.scenarioCheck.names.indexOf(name);
  return i >= 0 ? s.scenarioCheck.results[i] : undefined;
}

export const useUi = create<UiState>((set, get) => ({
  snapshot: null,
  testMode: false,
  viewer: false,
  past: null,
  runner: false,
  stepRuns: false,
  pausePoints: [],
  debugRuns: false,
  hostToolbar: false,
  pauseInPanel: null,
  saveToLibrary: false,
  hostActions: null,
  scenariosReadonly: false,
  mayCheckScenarios: true,
  codegen: true,
  scenarioResults: null,
  scenarioKeys: null,
  scenariosLabel: null,
  scenariosAsked: null,
  hostMark: null,
  pointSettings: {},
  failureFilters: {},
  pointEdit: null,
  impliedApprovers: null,
  embed: {
    runShown: false,
    mayRun: true,
    mayStop: true,
    words: 'designer',
    pastShown: false,
    mayCheckDraft: false,
    whyNoDraftCheck: '',
  },
  expandSubflows: false,
  wireStyle: 'stepped',
  summaryHtml: 'safe',
  runWhere: {},
  expandedSubflows: [],
  firstFlow: null,
  selection: {},
  quickAdd: null,
  portMenu: null,
  contextMenu: null,
  focusRequest: null,
  renaming: null,
  zoomNonce: 0,
  tidyNonce: 0,
  bringIntoView: null,
  cheatSheet: false,
  find: false,
  findQuery: '',
  findNonce: 0,
  centerOn: null,
  pick: null,
  pickAt: null,
  decide: null,
  bannerDismissedAt: null,
  formatDismissed: false,
  optimistic: {},
  toasts: [],
  saving: false,
  run: null,
  runAsked: false,
  pastRuns: [],
  pastRunsKnown: false,
  launch: null,
  launchAnswers: 0,
  scenarios: null,
  scenarioCheck: null,
  scenarioUndo: 0,
  scenariosOpen: false,
  scenariosTab: false,
  scenarioEditing: null,
  hostPick: null,
  scenarioShown: null,
  runBeforeScenario: null,
  outside: null,
  merge: null,
  serverChange: null,
  outsideAround: [],
  repo: null,
  handEdits: [],
  runNodes: null,
  level: ROOT,
  preview: null,
  detailsTab: 'general',
  bindKind: null,
  pendingBinding: null,
  leave: null,
  panelWidth: PANEL_WIDTH.initial,
  expanded: false,
  paletteCollapsed: false,
  panelCollapsed: false,
  captionHeight: 0,
  annotationsHidden: false,
  editingAnnotation: null,
  catalog: { state: 'idle' },
  mode: 'design',
  sync: { state: 'idle' },
  drift: null,
  ignore: null,
  lens: null,
  lensTab: false,
  lensScroll: 0,
  lensFacts: {},
  openFiles: false,
  originHost: null,
  lensView: null,
  highlight: null,
  accept: null,
  testedReason: null,
  setSnapshot(snapshot) {
    const current = get().snapshot;
    if (current && snapshot.docVersion < current.docVersion) return;
    // Drop optimistic positions the document now confirms; a failed move drops its own (AFD-156).
    const layout = snapshot.doc?.layout ?? {};
    const optimistic = Object.fromEntries(
      Object.entries(get().optimistic).filter(([id, p]) => {
        const stored = layout[id];
        return !(stored && stored.x === Math.round(p.x) && stored.y === Math.round(p.y));
      }),
    );
    const model = snapshot.doc ? modelOf(snapshot.doc) : undefined;
    // Annotations confirmed where they were moved (AFD-65) drop their optimistic place too.
    for (const [id, p] of Object.entries(optimistic)) {
      const a = model?.annotations.get(id)?.annotation;
      if (a && a.x === Math.round(p.x) && a.y === Math.round(p.y)) delete optimistic[id];
    }
    const ids = new Set(model ? model.nodes.keys() : []);
    const notes = new Set(model ? model.annotations.keys() : []);
    // The open subflow may be gone (deleted, or the text was edited): fall back to the top level.
    // A subflow without inner steps has no level in the model yet, but it can be open.
    const open = get().level;
    const level =
      model?.levels.has(open) || model?.nodes.get(open)?.node.type === 'subflow' ? open : ROOT;
    const sel = get().selection;
    // AFD-351: a Note just added is selected and edited when the host answers; a snapshot without
    // it yet (one sent before the host's answer arrived) does not drop it, nor its text field.
    const editing = get().editingAnnotation;
    const selection =
      (sel.node && !ids.has(sel.node)) ||
      sel.nodes?.some((id) => !ids.has(id)) ||
      sel.annotations?.some((id) => !notes.has(id) && id !== editing)
        ? {}
        : sel;
    const gone = (ref: PortRef | undefined) => ref !== undefined && !ids.has(ref.node);
    const target = get().contextMenu?.target;
    const lost =
      (target?.kind === 'node' && !ids.has(target.id)) ||
      (target?.kind === 'nodes' && target.ids.some((id) => !ids.has(id))) ||
      (target?.kind === 'edge' && !model?.edges.has(target.id));
    set({
      snapshot,
      optimistic,
      selection: level === get().level ? selection : {},
      level,
      ...(gone(get().portMenu?.ref) ? { portMenu: null } : {}),
      ...(lost ? { contextMenu: null } : {}),
      ...(gone(get().pick?.ref) ? { pick: null } : {}),
      ...(get().preview && !ids.has(get().preview?.node ?? '') ? { preview: null } : {}),
      drift: driftOf(snapshot, get().sync.scan),
      runNodes: runOf(snapshot, get().run),
      lensView: lensOf(snapshot, get().lens, get().lensFacts, get().run),
    });
  },
  setTestMode: (testMode) => set({ testMode }),
  setRunner: (runner) => set({ runner }),
  setStepRuns: (stepRuns) => set({ stepRuns }),
  setDebugRuns: (debugRuns) => set({ debugRuns }),
  setHostToolbar: (hostToolbar) => set({ hostToolbar }),
  setSaveToLibrary: (saveToLibrary) => set({ saveToLibrary }),
  setHostActions: (hostActions) => set({ hostActions }),
  setScenariosReadonly(on) {
    // Read-only takes back a scenario opened for editing: its what-if planting writes the file.
    if (on && get().scenarioEditing) get().editScenario(null);
    set({ scenariosReadonly: on });
  },
  setMayCheckScenarios: (mayCheckScenarios) => set({ mayCheckScenarios }),
  setCodegen: (codegen) => set({ codegen }),
  setScenarioResults(results, keys) {
    set({
      scenarioResults: Array.isArray(results) ? results : [],
      scenarioKeys: keys && typeof keys === 'object' ? keys : null,
      // The host's answer says where each check stands now (queued, running, or a result).
      scenariosAsked: null,
    });
  },
  runScenarios(names) {
    send(names?.length ? { type: 'runScenarios', names } : { type: 'runScenarios' });
    if (get().scenariosReadonly) set({ scenariosAsked: names?.length ? names : true });
  },
  setHostMark: (hostMark) => set({ hostMark }),
  setPausePoints: (pausePoints, settings, failures) =>
    set((s) => ({
      pausePoints,
      // A host that sends no settings (1.1) has none: every point pauses always.
      pointSettings: Object.fromEntries(
        (settings ?? []).filter((p) => pausePoints.includes(p.node)).map((p) => [p.node, p]),
      ),
      failureFilters: failures ?? s.failureFilters,
    })),
  setPointEdit: (pointEdit) => set({ pointEdit }),
  setEmbed: (embed) =>
    set({
      embed: {
        runShown: embed?.runShown === true,
        mayRun: embed?.mayRun !== false,
        mayStop: embed?.mayStop !== false,
        words: embed?.words === 'server' ? 'server' : 'designer',
        pastShown: embed?.pastShown === true,
        mayCheckDraft: embed?.mayCheckDraft === true,
        whyNoDraftCheck: typeof embed?.whyNoDraftCheck === 'string' ? embed.whyNoDraftCheck : '',
      },
    }),
  setViewer() {
    if (get().viewer) return;
    get().setMode('run');
    // setMode asks first while a binding is half made; a viewer has no such question to wait for.
    set({ viewer: true, mode: 'run', detailsTab: 'run', leave: null });
  },
  setPast(past) {
    if (get().viewer) return;
    // Design mode, where the Changes lens shows its chips and ghosts; the viewer flag hides every
    // edit, and the run is nobody's to start from here.
    set({
      viewer: true,
      past,
      mode: 'design',
      leave: null,
      embed: {
        runShown: true,
        mayRun: false,
        mayStop: false,
        words: get().embed.words,
        pastShown: get().embed.pastShown,
        mayCheckDraft: false,
        whyNoDraftCheck: '',
      },
    });
  },
  setWireStyle: (wireStyle) => set({ wireStyle }),
  setExpandSubflows: (expandSubflows) =>
    set({ expandSubflows, ...(expandSubflows ? {} : { expandedSubflows: [] }) }),
  toggleExpanded: (id) => {
    const now = get().expandedSubflows;
    set({ expandedSubflows: now.includes(id) ? now.filter((x) => x !== id) : [...now, id] });
  },
  setFirstFlow: (firstFlow) => set({ firstFlow }),
  select(selection) {
    const pending = get().pendingBinding;
    if (pending && selection.node !== pending)
      return void set({ leave: { kind: 'select', selection } });
    // Selecting shows what was selected: the mode's panel, not the lens's tab.
    const chosen = !!(
      selection.node ||
      selection.nodes?.length ||
      selection.edge ||
      selection.annotations?.length
    );
    const editing = get().editingAnnotation;
    set({
      selection,
      ...(chosen ? { lensTab: false } : {}),
      ...(editing && !selection.annotations?.includes(editing) ? { editingAnnotation: null } : {}),
    });
  },
  setAnnotationsHidden: (annotationsHidden) => set({ annotationsHidden }),
  editAnnotation: (editingAnnotation) => set({ editingAnnotation }),
  openQuickAdd: (quickAdd) => set({ quickAdd }),
  openPortMenu: (portMenu) => set({ portMenu, ...closing('portMenu') }),
  openContextMenu: (contextMenu) => {
    clearTimeout(openTimer);
    set({ contextMenu, ...closing('contextMenu') });
  },
  requestFocus: (field) => set({ focusRequest: { field, nonce: Date.now() } }),
  setRenaming: (renaming) => set({ renaming }),
  zoomToSelection: () => set({ zoomNonce: get().zoomNonce + 1 }),
  tidyUp(level) {
    send({ type: 'tidyUp', level });
    set({ tidyNonce: get().tidyNonce + 1 });
  },
  showCheatSheet: (cheatSheet) => set({ cheatSheet, ...closing('cheatSheet') }),
  setPick: (pick) => set({ pick, pickAt: null, ...closing('pick') }),
  setPickAt: (pickAt) => set({ pickAt }),
  setDecide: (decide) => set({ decide, ...closing('decide') }),
  dismissBanner: (bannerDismissedAt) => set({ bannerDismissedAt }),
  setOptimistic: (p) => set({ optimistic: { ...get().optimistic, ...p } }),
  dropOptimistic: (p) => {
    const optimistic = { ...get().optimistic };
    for (const [id, at] of Object.entries(p)) {
      const now = optimistic[id];
      if (now && now.x === at.x && now.y === at.y) delete optimistic[id];
    }
    set({ optimistic });
  },
  setError(error) {
    if (error) get().notify('error', error);
  },
  notify(level, text) {
    const id = ++toastId;
    // The same message again replaces the one shown; at most four stay.
    const others = get().toasts.filter((t) => t.text !== text);
    set({ toasts: [...others, { id, level, text }].slice(-4) });
    setTimeout(() => get().dismissToast(id), TOAST_MS[level]);
  },
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
  setRun(run) {
    const asked = get().runAsked && !!run;
    // AFD-379: a designer that learns of a paused run it has not shown (opened at the pause from a
    // launch.json debug, or a run started outside it) shows it in Run mode, with the ring on the
    // paused step; Design mode showed nothing of the pause.
    const before = get().run;
    // AFD-382: a page with its own debug toolbar decides what opens at a pause.
    const pausedNew =
      !get().hostToolbar &&
      run?.state === 'running' &&
      !run.past &&
      !!run.step?.paused &&
      before?.id !== run.id;
    // A run from the host replaces a scenario on the canvas.
    if (get().scenarioShown || get().scenarioEditing)
      set({ scenarioShown: null, scenarioEditing: null, runBeforeScenario: null });
    set({
      run,
      runNodes: runOf(get().snapshot, run),
      lensView: lensOf(get().snapshot, get().lens, get().lensFacts, run),
      ...(asked ? { runAsked: false } : {}),
    });
    // A run the designer started shows where it is on the canvas (AFD-81, round 1: P5).
    if ((asked && run?.state === 'running') || pausedNew) get().setMode('run');
  },
  setRunAsked: (runAsked) => set({ runAsked }),
  setPastRuns: (pastRuns) => set({ pastRuns, pastRunsKnown: true }),
  setRepo: (repo, handEdits) => set({ repo, handEdits: handEdits ?? [] }),
  setMerge(merge) {
    set({ merge });
  },
  setServerChange(serverChange) {
    set({ serverChange });
  },
  setOutside(outside) {
    const doc = get().snapshot?.doc;
    set({ outside, outsideAround: outside && doc ? markedAround(outside, doc) : [] });
  },
  setScenarioCheck(scenarioCheck, undo = 0) {
    set({ scenarioCheck, scenarioUndo: undo });
    // The scenario on the canvas follows the check: every change shows at once.
    const editing = get().scenarioEditing;
    if (editing) get().editScenario(scenarioCheck.names.includes(editing) ? editing : null);
  },
  openScenarios() {
    set({ scenariosOpen: true, scenariosTab: true, lensTab: false, panelCollapsed: false });
  },
  showScenariosTab(scenariosTab) {
    set({ scenariosTab, ...(scenariosTab ? { lensTab: false } : {}) });
  },
  closeScenarios() {
    if (get().scenarioEditing) get().editScenario(null);
    set({ scenariosOpen: false, scenariosTab: false });
  },
  editScenario(name) {
    // AFD-414: a read-only panel never edits; it shows the scenario as a run instead.
    if (name && get().scenariosReadonly) return get().showScenario(name);
    const { scenarioCheck, scenarioEditing, scenarioShown, snapshot, lens, lensFacts } = get();
    const i = name ? (scenarioCheck?.names.indexOf(name) ?? -1) : -1;
    const result = i >= 0 ? scenarioCheck?.results[i] : undefined;
    const showing = scenarioEditing !== null || scenarioShown !== null;
    const run = result ? scenarioRun(result, new Date().toISOString()) : get().runBeforeScenario;
    if (!result && !showing) return;
    set({
      ...(result && !showing ? { runBeforeScenario: get().run } : {}),
      ...(result ? {} : { runBeforeScenario: null }),
      scenarioEditing: result ? result.name : null,
      scenarioShown: null,
      run,
      runNodes: runOf(snapshot, run),
      lensView: lensOf(snapshot, lens, lensFacts, run),
    });
    if (result && !scenarioEditing) get().setMode('run');
  },
  setHostPick: (hostPick) => set({ hostPick }),
  setScenarios(scenarios, show, label) {
    set({ scenarios, scenariosLabel: typeof label === 'string' && label ? label : null });
    if (show) get().showScenario(show);
  },
  showScenario(name) {
    const { scenarioShown, scenarioEditing, snapshot, lens, lensFacts } = get();
    const result = name ? scenarioToShow(get(), name) : undefined;
    // AFD-116: a scenario being edited on the canvas hides the last run the same way.
    const showing = scenarioShown !== null || scenarioEditing !== null;
    const run = result
      ? scenarioRun(result, new Date().toISOString())
      : showing
        ? get().runBeforeScenario
        : get().run;
    set({
      ...(result && !showing ? { runBeforeScenario: get().run } : {}),
      ...(result ? {} : { runBeforeScenario: null }),
      scenarioShown: result ? result.name : null,
      scenarioEditing: null,
      run,
      runNodes: runOf(snapshot, run),
      lensView: lensOf(snapshot, lens, lensFacts, run),
    });
    if (result) get().setMode('run');
  },
  setLaunch: (launch, launchNotice) => set({ launch, launchNotice }),
  setLaunchFacts(token, facts, error, vault) {
    const plan = get().launch;
    if (plan?.token !== token) return;
    // AFD-379: the hosts now known may hold vaulted values: the Vault password field follows.
    // AFD-406: both ways: targets with no vaulted values take the field (and its check) away.
    set({
      launchAnswers: get().launchAnswers + 1,
      launch: {
        ...plan,
        facts,
        factsError: facts ? undefined : error,
        ...(vault !== undefined ? { vault } : {}),
      },
    });
  },
  setLens(asked) {
    // AFD-449: an id that is no lens of the picker (`code`, from older state or a host) is none.
    const lens = pickedLens(asked);
    set({
      lens,
      // A lens opens on its tab; the mode's panel stays one click away (AFD-45). With a binding
      // not saved, the Details stay and the lens shows on the canvas (AFD-80).
      lensTab: lens !== null && !get().pendingBinding,
      highlight: null,
      lensView: lensOf(get().snapshot, lens, get().lensFacts, get().run),
    });
  },
  showLensTab(lensTab) {
    if (lensTab && get().pendingBinding) return void set({ leave: { kind: 'lensTab' } });
    set({ lensTab, ...(lensTab ? { scenariosTab: false } : {}) });
  },
  setLensFacts(facts) {
    const lensFacts = { ...get().lensFacts, ...facts };
    set({ lensFacts, lensView: lensOf(get().snapshot, get().lens, lensFacts, get().run) });
  },
  setVarIndex(index, openFiles) {
    get().setLensFacts({ vars: index ?? undefined });
    const host = get().originHost;
    // A host the repository no longer names is dropped, unless the run shown has it (AFD-341).
    const ran = host
      ? Object.values(get().run?.summary?.inputs ?? {}).some((h) => host in h)
      : false;
    set({
      openFiles,
      ...(host && !ran && !index?.hosts.includes(host) ? { originHost: null } : {}),
    });
  },
  setOriginHost: (originHost) => set({ originHost }),
  setHighlight: (highlight) => set({ highlight }),
  setAccept: (accept) => set({ accept }),
  setTestedReason: (testedReason) => set({ testedReason, ...closing('testedReason') }),
  setLevel(level) {
    if (level === get().level) return;
    if (get().pendingBinding) return void set({ leave: { kind: 'level', level } });
    clearTimeout(openTimer);
    set({ level, selection: {}, ...closing('level') });
  },
  setPreview(preview) {
    clearTimeout(openTimer);
    clearTimeout(closeTimer);
    onCard = false;
    set({ preview });
  },
  hoverNode(node, box) {
    clearTimeout(openTimer);
    if (!node || !box) {
      clearTimeout(closeTimer);
      closeTimer = setTimeout(() => {
        if (!onCard) set({ preview: null });
      }, 200);
      return;
    }
    clearTimeout(closeTimer);
    if (get().preview?.node === node) return;
    openTimer = setTimeout(() => {
      const s = get();
      // Menus, picks and dialogs own the pointer; no card on top of them.
      if (HOLDS_POINTER.some((o) => isOpen(s, o))) return;
      if (overPort) return;
      set({
        preview: { node, x: box.right + 12, y: box.top, left: box.left, bottom: box.bottom },
      });
    }, PREVIEW_DELAY);
  },
  portHover(on) {
    overPort = on;
    if (!on) return;
    clearTimeout(openTimer);
    if (!onCard) set({ preview: null });
  },
  holdPreview(on) {
    onCard = on;
    if (on) clearTimeout(closeTimer);
    else get().hoverNode(null);
  },
  openDetails(node, tab = 'general', bindKind) {
    clearTimeout(openTimer);
    const pending = get().pendingBinding;
    if (pending && pending !== node)
      return void set({ leave: { kind: 'details', node, tab, bindKind } });
    set({
      selection: { node },
      detailsTab: tab,
      bindKind: bindKind ? { node, kind: bindKind } : null,
      ...closing('details'),
    });
  },
  setDetailsTab: (detailsTab) => set({ detailsTab }),
  setPendingBinding: (pendingBinding) => set({ pendingBinding }),
  resolveLeave(choice) {
    const leave = get().leave;
    set({ leave: null });
    if (!leave || choice === 'stay') return;
    set({ pendingBinding: null });
    if (leave.kind === 'select') get().select(leave.selection);
    else if (leave.kind === 'level') get().setLevel(leave.level);
    else if (leave.kind === 'mode') get().setMode(leave.mode);
    else if (leave.kind === 'reveal') get().reveal(leave.node);
    else if (leave.kind === 'collapse') get().setPanelCollapsed(true);
    else if (leave.kind === 'lensTab') get().showLensTab(true);
    else get().openDetails(leave.node, leave.tab, leave.bindKind);
  },
  setPanelWidth: (width) =>
    set({ panelWidth: Math.round(Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, width))) }),
  setExpanded: (expanded) => set({ expanded }),
  setPaletteCollapsed: (paletteCollapsed) => set({ paletteCollapsed }),
  setPanelCollapsed(panelCollapsed) {
    if (panelCollapsed && get().pendingBinding) return void set({ leave: { kind: 'collapse' } });
    set({ panelCollapsed });
  },
  openFind: (open) =>
    set(
      open ? { find: true, findNonce: get().findNonce + 1, ...closing('find') } : { find: false },
    ),
  setFindQuery: (findQuery) => set({ findQuery }),
  setMode(mode) {
    if (mode === get().mode) return;
    // AFD-270: a viewer reads the flow and its runs; Design and Code change it.
    if (get().viewer) return;
    if (get().pendingBinding) return void set({ leave: { kind: 'mode', mode } });
    // Code and Run modes open their own tab of the Details; Design leaves theirs.
    const tab = get().detailsTab;
    const detailsTab =
      mode === 'code'
        ? 'code'
        : mode === 'run'
          ? 'run'
          : tab === 'code' || tab === 'run'
            ? 'general'
            : tab;
    set({ mode, detailsTab, ...closing('mode') });
  },
  setSync(sync) {
    set({ sync, drift: driftOf(get().snapshot, sync.scan) });
  },
  setIgnore: (ignore) => set({ ignore }),
  setCatalog: (catalog) => set({ catalog }),
  reveal(node) {
    const pending = get().pendingBinding;
    if (pending && pending !== node) return void set({ leave: { kind: 'reveal', node } });
    const doc = get().snapshot?.doc;
    const model = doc ? modelOf(doc) : undefined;
    // AFD-65: a Note, Section or Text found shows on its level, selected.
    const note = model?.annotations.get(node);
    if (note) {
      get().setLevel(note.level);
      set({ selection: { annotations: [node] }, centerOn: node, annotationsHidden: false });
      return;
    }
    const entry = model?.nodes.get(node);
    if (!entry) return;
    get().setLevel(entry.level);
    set({ selection: { node }, centerOn: node });
  },
}));
