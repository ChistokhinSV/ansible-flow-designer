import { ReactFlowProvider } from '@xyflow/react';
import { type CSSProperties, useEffect, useLayoutEffect, useRef } from 'react';
import { LENSES, type LensId, pickedLens } from '../core/lens/types';
import { chooseMode } from './actions';
import { Boundary } from './Boundary';
import { loadState, onHostMessage, onInFlight, saveState, send } from './bus';
import { FlowCanvas } from './canvas/FlowCanvas';
import { copySelection, installClipboard, pasteText } from './clipboard';
import { Details } from './details/Details';
import { deleteSelection } from './editActions';
import { onTabListKeys } from './focus';
import { editPausePointFromHost, reportSelection } from './hostHooks';
import { domSummary } from './inspect';
import { installKeyboard } from './keyboard';
import { CanvasContextMenu } from './menu/CanvasContextMenu';
import { AnnotationPanel } from './panels/AnnotationPanel';
import { Banner, FormatBanner } from './panels/Banner';
import { BoundaryPanel } from './panels/BoundaryPanel';
import { CanvasCaption } from './panels/CanvasCaption';
import { CheatSheet } from './panels/CheatSheet';
import { DecisionDialog } from './panels/DecisionDialog';
import { DriftPanel, IgnoreDialog } from './panels/DriftPanel';
import { FlowDescription } from './panels/FlowDescription';
import { HostPickDialog } from './panels/HostPickDialog';
import { LaunchDialog } from './panels/LaunchDialog';
import { AcceptDialog, LensBrowser, LensPanel } from './panels/LensPanel';
import { MergeNote } from './panels/MergeNote';
import { NotAFlow } from './panels/NotAFlow';
import { OutsideNote } from './panels/OutsideNote';
import { Palette } from './panels/Palette';
import { PausePointDialog } from './panels/PausePointDialog';
import { PickBar } from './panels/PickBar';
import { PortMenu } from './panels/PortMenu';
import { PreviewCard } from './panels/PreviewCard';
import { QuickAdd } from './panels/QuickAdd';
import { RunPanel, WireRunPanel } from './panels/RunPanel';
import { ScenariosPanel } from './panels/ScenariosPanel';
import { SelectionPanel } from './panels/SelectionPanel';
import { ServerNote } from './panels/ServerNote';
import { FailureBar } from './panels/StepBar';
import { TestedDialog } from './panels/TestedDialog';
import { Toasts } from './panels/Toasts';
import { TopBar } from './panels/TopBar';
import { WirePanel } from './panels/WirePanel';
import { svgToPng } from './rasterize';
import { type RightPanel, rightPanelFor, rightPanelLabel } from './rightPanel';
import { type Mode, PANEL_WIDTH, useUi } from './store';
import { applyTheme, themeKindOf } from './theme/tokens';
import { inVsCode } from './transport';
import { installTyped, TypedPart, UnsavedNote } from './typed';
import { enterPast, enterViewer } from './viewer';

/** Theme tokens follow VS Code's theme class on <body>. */
function useThemeTokens() {
  useEffect(() => {
    const apply = () => applyTheme(document.documentElement, themeKindOf(document.body));
    apply();
    const obs = new MutationObserver(apply);
    obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);
}

/** Wires host messages into the store; in test mode also reports render timings and DOM. */
function useHost() {
  const received = useRef<{ version: number; at: number } | null>(null);
  const firstDone = useRef(false);
  useEffect(() => {
    const off = onHostMessage((m) => {
      const ui = useUi.getState();
      if (m.type === 'snapshot') {
        received.current = { version: m.snapshot.docVersion, at: performance.now() };
        ui.setSnapshot(m.snapshot);
      } else if (m.type === 'run') {
        ui.setRun(m.run);
      } else if (m.type === 'runs') {
        ui.setPastRuns(m.runs);
      } else if (m.type === 'launch') {
        ui.setLaunch(m.plan, m.notice);
      } else if (m.type === 'launchFacts') {
        ui.setLaunchFacts(m.token, m.facts, m.error, m.vault);
      } else if (m.type === 'scenarios') {
        ui.setScenarios(m.results, m.show, m.label);
      } else if (m.type === 'scenarioResults') {
        ui.setScenarioResults(m.results, m.keys);
      } else if (m.type === 'scenarioCheck') {
        ui.setScenarioCheck(m.check, m.undo);
      } else if (m.type === 'outsideMarks') {
        ui.setOutside(m.marks);
      } else if (m.type === 'mergeConflicts') {
        ui.setMerge(m.merge);
      } else if (m.type === 'serverChange') {
        ui.setServerChange(m.change);
      } else if (m.type === 'repoState') {
        ui.setRepo(m.state, Array.isArray(m.handEdits) ? m.handEdits : []);
      } else if (m.type === 'pausePoints') {
        ui.setPausePoints(m.points, m.settings, m.failures);
      } else if (m.type === 'config') {
        ui.setTestMode(m.testMode);
        ui.setRunner(m.runner === true);
        ui.setStepRuns(m.stepRuns === true);
        ui.setDebugRuns(m.debugRuns === true);
        ui.setHostToolbar(m.hostToolbar === true);
        ui.setSaveToLibrary(m.saveToLibrary === true);
        ui.setHostActions(Array.isArray(m.hostActions) ? m.hostActions : null);
        ui.setScenariosReadonly(m.scenarios === 'readonly');
        ui.setMayCheckScenarios(m.mayCheckScenarios !== false);
        // AFS-369: a page with its own debug toolbar is a web host, which compiles no code either.
        ui.setCodegen(m.codegen !== false && m.hostToolbar !== true);
        restoreView(m.viewer === true || !!m.past || m.hostToolbar === true);
        useUi.setState({
          impliedApprovers: Array.isArray(m.impliedApprovers)
            ? m.impliedApprovers.map(String)
            : null,
        });
        ui.setExpandSubflows(m.expandSubflows === true);
        if (m.expandSubflows === true) restoreExpanded();
        if (m.wireStyle) ui.setWireStyle(m.wireStyle);
        useUi.setState({
          summaryHtml: m.summaryHtml === 'trusted' ? 'trusted' : 'safe',
          runWhere: m.runWhere ?? {},
        });
        if (m.past) enterPast(m.past);
        else if (m.viewer) enterViewer();
        ui.setEmbed(m.embed);
      } else if (m.type === 'wireStyle') {
        ui.setWireStyle(m.style);
      } else if (m.type === 'summaryHtml') {
        useUi.setState({ summaryHtml: m.level === 'trusted' ? 'trusted' : 'safe' });
      } else if (m.type === 'runWhere') {
        useUi.setState({ runWhere: m.where });
      } else if (m.type === 'firstFlow') {
        ui.setFirstFlow({ hidden: m.hidden, done: m.done });
      } else if (m.type === 'reveal' || m.type === 'revealNode') {
        ui.reveal(m.node);
      } else if (m.type === 'editPausePoint') {
        editPausePointFromHost(m.node);
      } else if (m.type === 'highlightHost') {
        ui.setHostMark(typeof m.host === 'string' && m.host ? m.host : null);
      } else if (m.type === 'setMode') {
        ui.setMode(m.mode);
      } else if (m.type === 'openLevel') {
        ui.setLevel(m.level);
      } else if (m.type === 'catalogStatus') {
        ui.setCatalog(m.status);
      } else if (m.type === 'sync') {
        ui.setSync({ state: m.state, scan: m.scan, error: m.error });
      } else if (m.type === 'lensFacts') {
        ui.setLensFacts(m.facts);
      } else if (m.type === 'varIndex') {
        ui.setVarIndex(m.index, m.openFiles === true);
      } else if (m.type === 'originHost') {
        ui.setOriginHost(m.host);
      } else if (m.type === 'setLens') {
        ui.setLens(m.lens);
      } else if (m.type === 'clipboard') {
        if (m.action === 'copy') copySelection();
        else void pasteText(m.text, m.at);
      } else if (m.type === 'notify') {
        ui.notify(m.level, m.text);
      } else if (m.type === 'openDetails') {
        ui.reveal(m.node);
        ui.openDetails(m.node, m.tab);
      } else if (m.type === 'inspect') {
        send({
          type: 'inspectResult',
          reqId: m.reqId,
          result: domSummary(ui.snapshot?.docVersion ?? -1),
        });
      } else if (m.type === 'renderPng') {
        svgToPng(m.svg, m.width, m.height).then(
          (data) => send({ type: 'pngRendered', reqId: m.reqId, data }),
          (e: Error) => send({ type: 'pngRendered', reqId: m.reqId, error: e.message }),
        );
      }
    });
    const onCsp = (e: SecurityPolicyViolationEvent) =>
      send({ type: 'cspViolation', detail: `${e.violatedDirective} ${e.blockedURI}` });
    document.addEventListener('securitypolicyviolation', onCsp);
    const offClipboard = installClipboard((nodes) => void deleteSelection(nodes));
    const offKeyboard = installKeyboard();
    const offInFlight = onInFlight((n) => useUi.setState({ saving: n > 0 }));
    const offSelected = reportSelection();
    const offTyped = installTyped();
    send({ type: 'ready' });
    return () => {
      off();
      offClipboard();
      offKeyboard();
      offInFlight();
      offSelected();
      offTyped();
      document.removeEventListener('securitypolicyviolation', onCsp);
    };
  }, []);

  const snapshot = useUi((s) => s.snapshot);
  const testMode = useUi((s) => s.testMode);
  useLayoutEffect(() => {
    if (!snapshot || !received.current || received.current.version !== snapshot.docVersion) return;
    const { at, version } = received.current;
    // After React committed, the next frame is when the canvas is painted (the perf measure).
    requestAnimationFrame(() => {
      if (!testMode) return;
      const event = firstDone.current ? 'render' : 'firstRender';
      firstDone.current = true;
      send({ type: 'perf', event, ms: performance.now() - at, docVersion: version });
      // AFD-97: React Flow shows a node, and draws the wires to it, only once it has measured it
      // (hidden until then), a frame or more later. Tests wait for "drawn", so they never read a
      // canvas with its nodes and none of their wires.
      let frames = 0;
      const drawn = () => {
        const measuring = document.querySelector('.react-flow__node[style*="visibility: hidden"]');
        if (measuring && frames++ < 60) return requestAnimationFrame(drawn);
        requestAnimationFrame(() =>
          send({ type: 'perf', event: 'drawn', ms: performance.now() - at, docVersion: version }),
        );
      };
      drawn();
    });
  }, [snapshot, testMode]);
}

/** What a panel is about: its step, note or wire, or the flow. */
const ownerOf = (panel: RightPanel) =>
  'id' in panel ? panel.id : 'edge' in panel ? panel.edge : 'flow';
const rightPanelName = (panel: RightPanel) => `${panel.kind}:${ownerOf(panel)}`;

/** The right side's panel (AFD-35: chosen by `rightPanelFor`). */
function RightPanelView({ panel }: { panel: RightPanel }) {
  // AFD-505: what is typed in a panel belongs to its step, note or wire.
  const owner = ownerOf(panel);
  const name = rightPanelName(panel);
  return (
    <TypedPart key={name} name={name} owner={owner}>
      <RightPanelBody panel={panel} />
    </TypedPart>
  );
}

function RightPanelBody({ panel }: { panel: RightPanel }) {
  switch (panel.kind) {
    case 'drift':
      return <DriftPanel />;
    case 'wireRun':
      return <WireRunPanel edge={panel.edge} />;
    case 'run':
      return <RunPanel />;
    case 'selection':
      return <SelectionPanel ids={panel.ids} />;
    case 'details':
      // Keyed by node: a staged binding belongs to the node it was staged on.
      return <Details key={panel.id} id={panel.id} context={panel.context} />;
    case 'boundary':
      return <BoundaryPanel edge={panel.edge} />;
    case 'wire':
      return <WirePanel edge={panel.edge} />;
    case 'annotation':
      return <AnnotationPanel id={panel.id} />;
    case 'flow':
      return <FlowDescription />;
  }
}

interface PanelState {
  panelWidth?: number;
  expanded?: boolean;
  paletteCollapsed?: boolean;
  panelCollapsed?: boolean;
  annotationsHidden?: boolean;
  /** AFD-448: the mode and the lens the flow was left in. */
  mode?: Mode;
  lens?: LensId | null;
  /** AFD-455: the subflows left expanded in place. */
  expandedSubflows?: string[];
}

// Not Run: a flow opened again has no run to show there.
const MODES: readonly Mode[] = ['design', 'code'];
let viewRestored = false;
/**
 * AFD-448: the mode and the lens as the flow was left, once the host has said what this canvas
 * is. Not where the host decides them: a viewer (held in Run), a past version (Design with the
 * Changes lens), a page with its own run toolbar.
 */
export function restoreView(held: boolean): void {
  if (viewRestored) return;
  viewRestored = true;
  const saved = loadState<PanelState>();
  const ui = useUi.getState();
  if (held) return;
  if (saved.mode && MODES.includes(saved.mode) && saved.mode !== ui.mode) chooseMode(saved.mode);
  if (pickedLens(saved.lens) && saved.lens && !ui.lens) {
    ui.setLens(saved.lens);
    send({ type: 'lens', lens: saved.lens });
  }
}
let expansionsRestored = false;
/**
 * AFD-455: the subflows left expanded, once the host says subflows expand here (a host that says
 * no first and yes later would otherwise have cleared them). The reader's own in a viewer too.
 */
function restoreExpanded(): void {
  if (expansionsRestored) return;
  expansionsRestored = true;
  const saved = loadState<PanelState>().expandedSubflows;
  if (Array.isArray(saved) && saved.length > 0)
    useUi.setState({ expandedSubflows: saved.map(String) });
}
/** For tests: a canvas opened again restores again. */
export function forgetViewRestored(): void {
  viewRestored = false;
  expansionsRestored = false;
}

/**
 * AFD-328: below this width (a page at 1024 px holds the designer in about 700) the palette opens
 * folded, and a run shown by its page opens with the side panel folded until a step is selected,
 * so the canvas keeps most of the room. Neither is remembered as the user's choice.
 * AFS-148: in a web page the side panel opens folded so on the flow's page and in its editor too:
 * beside the canvas it left a laptop's flow too narrow to see whole.
 */
export const NARROW_PX = 1000;
/**
 * AFD-360: the palette folds below 1200: a server page at 1024 left the canvas about 240 px
 * between the palette and the side panel. A window made narrower later folds it too (until the
 * user opens it again).
 */
export const PALETTE_NARROW_PX = 1200;

/** The side panel's width and expanded state survive a reload of the designer (AFD-43). */
function usePanelState() {
  useEffect(() => {
    const saved = loadState<PanelState>();
    const ui = useUi.getState();
    if (typeof saved.panelWidth === 'number') ui.setPanelWidth(saved.panelWidth);
    if (saved.expanded) ui.setExpanded(true);
    if (saved.paletteCollapsed) ui.setPaletteCollapsed(true);
    if (saved.panelCollapsed) ui.setPanelCollapsed(true);
    if (saved.annotationsHidden) ui.setAnnotationsHidden(true);
    const isNarrow = () => window.innerWidth > 0 && window.innerWidth < NARROW_PX;
    const paletteNarrow = window.innerWidth > 0 && window.innerWidth < PALETTE_NARROW_PX;
    // Folded for the width, not by the user: stored as it was, until the user changes it.
    let paletteFolded = false;
    let panelFolded = false;
    if (paletteNarrow && !saved.paletteCollapsed) {
      paletteFolded = true;
      ui.setPaletteCollapsed(true);
    }
    const foldForRun = (s: ReturnType<typeof useUi.getState>) => {
      if (
        !isNarrow() ||
        panelFolded ||
        s.panelCollapsed ||
        (!s.embed.runShown && inVsCode()) ||
        s.selection.node
      )
        return;
      panelFolded = true;
      s.setPanelCollapsed(true);
    };
    foldForRun(useUi.getState());
    let wasNarrow = paletteNarrow;
    // AFS-266: a page that narrows the frame later (the server's debug workbench opening beside
    // it) folds the run's side panel too, as if the frame had opened that narrow.
    let wasPanelNarrow = isNarrow();
    const onResize = () => {
      const panelNarrow = isNarrow();
      if (panelNarrow && !wasPanelNarrow) foldForRun(useUi.getState());
      wasPanelNarrow = panelNarrow;
      const now = window.innerWidth > 0 && window.innerWidth < PALETTE_NARROW_PX;
      if (now && !wasNarrow && !useUi.getState().paletteCollapsed) {
        paletteFolded = true;
        useUi.getState().setPaletteCollapsed(true);
      }
      wasNarrow = now;
    };
    window.addEventListener('resize', onResize);
    const off = useUi.subscribe((s, before) => {
      if (s.embed !== before.embed) foldForRun(s);
      // A step selected on a run's page shows what its hosts did there.
      // AFD-404: not a step right-clicked for its menu.
      if (
        panelFolded &&
        s.panelCollapsed &&
        s.selection.node &&
        !before.selection.node &&
        !s.contextMenu
      )
        s.setPanelCollapsed(false);
      if (s.paletteCollapsed !== before.paletteCollapsed && !s.paletteCollapsed)
        paletteFolded = false;
      if (s.panelCollapsed !== before.panelCollapsed && !s.panelCollapsed) panelFolded = false;
      if (
        s.panelWidth === before.panelWidth &&
        s.expanded === before.expanded &&
        s.paletteCollapsed === before.paletteCollapsed &&
        s.panelCollapsed === before.panelCollapsed &&
        s.annotationsHidden === before.annotationsHidden &&
        s.mode === before.mode &&
        s.lens === before.lens &&
        s.expandedSubflows === before.expandedSubflows
      )
        return;
      const kept = loadState<PanelState>();
      saveState({
        ...kept,
        panelWidth: s.panelWidth,
        expanded: s.expanded,
        paletteCollapsed: paletteFolded ? !!kept.paletteCollapsed : s.paletteCollapsed,
        panelCollapsed: panelFolded ? !!kept.panelCollapsed : s.panelCollapsed,
        annotationsHidden: s.annotationsHidden,
        // AFD-448: as the person left them; what a viewer or a past version holds is not theirs.
        ...(s.viewer || s.past || !viewRestored ? {} : { mode: s.mode, lens: s.lens }),
        // AFD-455: not the empty list a host with expanding switched off leaves behind.
        ...(expansionsRestored && s.expandSubflows ? { expandedSubflows: s.expandedSubflows } : {}),
      });
    });
    return () => {
      off();
      window.removeEventListener('resize', onResize);
    };
  }, []);
}

/** The side panel's left edge: drag it, or focus it and use the arrow keys (AFD-43). */
function PanelResizer() {
  const width = useUi((s) => s.panelWidth);
  const expanded = useUi((s) => s.expanded);
  const set = (w: number) => {
    useUi.getState().setExpanded(false);
    useUi.getState().setPanelWidth(w);
  };
  return (
    // biome-ignore lint/a11y/useSemanticElements: a focusable separator is the ARIA pattern for a splitter
    <div
      className="afd-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the side panel"
      aria-valuemin={PANEL_WIDTH.min}
      aria-valuemax={PANEL_WIDTH.max}
      aria-valuenow={width}
      tabIndex={0}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 64 : 16;
        if (e.key === 'ArrowLeft') set(width + step);
        else if (e.key === 'ArrowRight') set(width - step);
        // The window splitter pattern: Enter folds the panel away (AFD-48).
        else if (e.key === 'Enter') useUi.getState().setPanelCollapsed(true);
        else return;
        e.preventDefault();
      }}
      onDoubleClick={() => useUi.getState().setPanelCollapsed(true)}
      onPointerDown={(e) => {
        e.preventDefault();
        const start = e.clientX;
        const handle = e.currentTarget;
        const from = expanded
          ? (handle.parentElement?.getBoundingClientRect().width ?? width)
          : width;
        // AFD-164: the pointer is captured, so a release outside the webview's frame still ends
        // the drag (a pointerup on window was lost there and the panel kept following the mouse).
        // A move with no button down, or a cancelled pointer, ends it too.
        const end = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', end);
          handle.removeEventListener('pointercancel', end);
          handle.removeEventListener('lostpointercapture', end);
          if (handle.hasPointerCapture?.(e.pointerId)) handle.releasePointerCapture(e.pointerId);
        };
        const move = (m: PointerEvent) => {
          if (m.buttons === 0) end();
          else set(from + (start - m.clientX));
        };
        handle.setPointerCapture?.(e.pointerId);
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
        handle.addEventListener('lostpointercapture', end);
      }}
    />
  );
}

/** With a lens on, the right panel has two tabs: the mode's panel and the lens (AFD-45). */
function RightTabs({ label, lensTab }: { label: string; lensTab: boolean }) {
  const lens = useUi((s) => s.lens);
  const findings = useUi((s) => s.lensView?.findings.length ?? 0);
  const showLens = useUi((s) => s.showLensTab);
  // AFD-116: the Scenarios tab, once opened from the top bar's chip.
  const scenarios = useUi((s) => s.scenariosOpen);
  const scenariosTab = useUi((s) => s.scenariosTab);
  const showScenarios = useUi((s) => s.showScenariosTab);
  // AFD-414: a read-only panel counts the host's failed checks when it sent any.
  const failing = useUi((s) =>
    s.scenariosReadonly && s.scenarioResults?.length
      ? s.scenarioResults.filter((r) => r.state === 'failed' || r.state === 'error').length
      : (s.scenarioCheck?.results.filter((r) => !r.passed).length ?? 0),
  );
  const show = (on: boolean) => {
    showScenarios(false);
    showLens(on);
  };
  const panel = !lensTab && !scenariosTab;
  const name = LENSES.find((l) => l.id === lens)?.label ?? lens;
  return (
    <div
      className="afd-props-tabs afd-right-tabs"
      role="tablist"
      aria-label="Side panel"
      onKeyDown={onTabListKeys}
    >
      <button
        type="button"
        role="tab"
        aria-selected={panel}
        tabIndex={panel ? 0 : -1}
        className={panel ? 'active' : ''}
        onClick={() => show(false)}
      >
        {label}
      </button>
      {lens ? (
        <button
          type="button"
          role="tab"
          aria-selected={lensTab}
          tabIndex={lensTab ? 0 : -1}
          className={lensTab ? 'active' : ''}
          onClick={() => show(true)}
        >
          Lens: {name} {findings ? <span className="afd-chip">{findings}</span> : null}
        </button>
      ) : null}
      {scenarios ? (
        <button
          type="button"
          role="tab"
          aria-selected={scenariosTab}
          tabIndex={scenariosTab ? 0 : -1}
          className={scenariosTab ? 'active' : ''}
          data-tab="scenarios"
          onClick={() => showScenarios(true)}
        >
          Scenarios {failing ? <span className="afd-chip">{failing}</span> : null}
        </button>
      ) : null}
    </div>
  );
}

export function App() {
  useThemeTokens();
  useHost();
  const snapshot = useUi((s) => s.snapshot);
  const selected = useUi((s) => s.selection.node);
  const wire = useUi((s) => s.selection.edge);
  const many = useUi((s) => s.selection.nodes);
  const notes = useUi((s) => s.selection.annotations);
  const level = useUi((s) => s.level);
  const panelWidth = useUi((s) => s.panelWidth);
  const lensTab = useUi((s) => s.lens !== null && s.lensTab);
  const scenariosOpen = useUi((s) => s.scenariosOpen);
  const scenariosTab = useUi((s) => s.scenariosOpen && s.scenariosTab);
  // AFD-87: the lens tab keeps its place while a step's Details are checked (round 1: W14).
  const right = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new selection is what moves it.
  useLayoutEffect(() => {
    // The step's Details start at their top, for each step selected (AFD-310: another step's
    // shorter Details were left scrolled past their end, the panel looking empty).
    if (right.current) right.current.scrollTop = lensTab ? useUi.getState().lensScroll : 0;
  }, [lensTab, selected, wire]);
  const expanded = useUi((s) => s.expanded);
  const panelCollapsed = useUi((s) => s.panelCollapsed);
  const paletteCollapsed = useUi((s) => s.paletteCollapsed);
  usePanelState();
  const mode = useUi((s) => s.mode);
  // AFD-349: a past version is read-only: no palette to add nodes from, as in Code and Run.
  const past = useUi((s) => s.past !== null);
  const palette = mode === 'design' && !past;
  const lens = useUi((s) => s.lens);
  const panel = rightPanelFor({
    lens,
    mode,
    selection: { node: selected, edge: wire, nodes: many, annotations: notes },
    level,
  });

  if (!snapshot) return <div className="afd-loading">Loading flow…</div>;
  if (!snapshot.doc) return <NotAFlow snapshot={snapshot} />;
  return (
    // A fresh React Flow store per level: each level keeps its own viewport (D-23).
    <ReactFlowProvider key={level}>
      <div
        className="afd-shell"
        style={
          {
            '--afd-right-width': panelCollapsed
              ? 'var(--afd-collapsed-width)'
              : expanded
                ? 'min(1100px, 80vw)'
                : palette
                  ? // AFD-328: never more than 40% of a narrow designer: the canvas keeps the room.
                    `min(${panelWidth}px, 40vw)`
                  : // AFS-188: without the palette (Code, Run, a past version: the server's run
                    // page) the canvas has more room, and the panel may take up to 360px of it.
                    `min(${panelWidth}px, max(40vw, min(360px, 50vw)))`,
            // Code and Run modes and a past version read the graph: no palette (AFD-45, AFD-349).
            ...(!palette
              ? { '--afd-left-width': '0px' }
              : paletteCollapsed
                ? { '--afd-left-width': 'var(--afd-collapsed-width)' }
                : {}),
          } as CSSProperties
        }
      >
        <TopBar />
        {palette ? <Palette /> : null}
        <main className="afd-center">
          <Banner />
          <FormatBanner />
          <PickBar />
          <UnsavedNote />
          <OutsideNote />
          <MergeNote />
          <ServerNote />
          <FailureBar />
          <CanvasCaption />
          <FlowCanvas />
          <Toasts />
        </main>
        {panelCollapsed ? (
          <aside className="afd-right collapsed" aria-label="Side panel, hidden">
            {/* AFD-343: a label beside the icon: a lone icon on a narrow frame's edge said nothing. */}
            <button
              type="button"
              className="afd-unfold"
              aria-label="Show Side Panel"
              title="Show the side panel"
              onClick={() => useUi.getState().setPanelCollapsed(false)}
            >
              <span className="codicon codicon-layout-sidebar-right" aria-hidden="true" />
              <span className="afd-unfold-label" aria-hidden="true">
                Side panel
              </span>
            </button>
          </aside>
        ) : (
          <aside
            ref={right}
            className="afd-right"
            aria-label={lensTab ? 'Lens' : scenariosTab ? 'Scenarios' : rightPanelLabel(panel)}
            onScroll={(e) => {
              // The resizer follows the scroll, so it spans the panel's whole visible edge (round
              // 3: R11; it scrolled away with the content and was left on the top part).
              e.currentTarget.style.setProperty(
                '--afd-right-scroll',
                `${e.currentTarget.scrollTop}px`,
              );
              if (lensTab) useUi.setState({ lensScroll: e.currentTarget.scrollTop });
            }}
          >
            <PanelResizer />
            {lens || scenariosOpen ? (
              <RightTabs label={rightPanelLabel(panel)} lensTab={lensTab} />
            ) : null}
            {/* AFD-538: another panel is another try. */}
            <Boundary
              panel
              key={lensTab ? 'lens' : scenariosTab ? 'scenarios' : rightPanelName(panel)}
            >
              {lensTab ? (
                <>
                  <LensBrowser />
                  <LensPanel />
                </>
              ) : scenariosTab ? (
                <ScenariosPanel />
              ) : (
                <RightPanelView panel={panel} />
              )}
            </Boundary>
          </aside>
        )}
        <QuickAdd />
        <DecisionDialog />
        <IgnoreDialog />
        <AcceptDialog />
        <TestedDialog />
        <HostPickDialog />
        <PortMenu />
        <CanvasContextMenu />
        <CheatSheet />
        <LaunchDialog />
        <PausePointDialog />
        <PreviewCard />
      </div>
    </ReactFlowProvider>
  );
}
