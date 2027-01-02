// Design-mode canvas. Nodes come from the snapshot; drags stay local until drop, then become one
// moveNodes command. Node objects are reused while their content is unchanged (07 §6).
// A click on a port opens its menu; dragging from it (beyond a few pixels) draws a wire.
// Inside a subflow (M4, D-23) the level's nodes sit in a boundary frame whose ports carry the entry
// and exit wires; wiring to the frame edits `subflow.boundary`. Double-click or Enter opens a subflow.
// AFD-65: Notes, Sections and Text are nodes without ports, layered by hand (zIndexMode manual):
// Sections behind everything, a Note on a node as that node's child, in front of it.
// AFD-70: wires step round the nodes in their way (RoutedEdge), as in the exports.

import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  type Connection,
  ControlButton,
  Controls,
  type Edge,
  type EdgeChange,
  type FinalConnectionState,
  getNodesBounds,
  MarkerType,
  MiniMap,
  type NodeChange,
  Panel,
  ReactFlow,
  useReactFlow,
  useStore,
  useStoreApi,
  type Viewport,
  ViewportPortal,
} from '@xyflow/react';
import {
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type AnnotationView, sectionContents } from '../../core/flow/annotations';
import { type Box as ArrangeBox, type Guides, guides as guidesFor } from '../../core/flow/arrange';
import type { CanvasTarget } from '../../core/flow/canvasMenu';
import { newerFormat } from '../../core/flow/format';
import { spliceProblem } from '../../core/flow/heal';
import { ROOT } from '../../core/flow/model';
import { handlersNotifiedBy } from '../../core/flow/notify';
import { PATTERN_IDS, type PatternId } from '../../core/flow/patterns';
import { sharedAround } from '../../core/flow/refs';
import type { AnnotationKind, NodeType, Position } from '../../core/flow/types';
import type { GhostNode } from '../../core/lens/types';
import type { RunSummary } from '../../core/run/events';
import { wireHosts } from '../../core/run/view';
import { type Expansion, expandLevel } from '../../core/view/expandView';
import {
  belowNodes,
  CONTROLS_ROOM,
  clearAfterResize,
  FULL_FIT,
  minimapCorner,
  PAGE_FIT_ZOOM,
  panInto,
  READABLE_ZOOM,
  readableViewport,
  sameScreenPlace,
  union,
  wholeViewport,
} from '../../core/view/fit';
import { exitLabelledAtRest, labelledAtRest } from '../../core/view/nodeFace';
import { pickCandidates, stepPick } from '../../core/view/pick';
import type { Box } from '../../core/view/route';
import { gapWords, hasGap, type StatusGap, shownStatus } from '../../core/view/statusGap';
import { addAnnotation, editAnnotation } from '../annotationActions';
import { command, loadState, saveState, send } from '../bus';
import { setPastePlace } from '../clipboard';
import { ANNOTATION_MIME, DRAG_MIME, PATTERN_MIME, TYPE_LABEL } from '../constants';
import { boundaryWire, followWire, rename, upLevel } from '../editActions';
import { useLevelView, useModel } from '../hooks';
import { EmptyLevel, useEmptyLevel } from '../panels/EmptyLevel';
import { FindBar } from '../panels/FindBar';
import { FirstFlow, useFirstFlowShown } from '../panels/FirstFlow';
import { INSERTABLE } from '../panels/QuickAdd';
import { useLevelGaps } from '../paramGaps';
import { completePick, dropPattern, dropWireEnd, insertOnWire, wireOnto } from '../portActions';
import { hasPreview } from '../preview';
import { useUi } from '../store';
import { inVsCode } from '../transport';
import { type BoundaryEdgeView, boundaryView, levelView, type NodeView } from '../viewModel';
import { AnnotationNodeView, type AnnotationRFNode, annotationName } from './AnnotationNode';
import { BoundaryFrame, type FrameRFNode } from './BoundaryFrame';
import { FlowNodeView, type FlowRFNode, innerHandle } from './FlowNodeView';
import { GhostNodeView, type GhostRFNode } from './GhostNode';
import { NodeBoxes, RoutedEdge, WireHover } from './RoutedEdge';
import { WireLaneStore, WireLanes } from './wireLanes';

const nodeTypes = {
  flow: FlowNodeView,
  boundary: BoundaryFrame,
  ghost: GhostNodeView,
  annotation: AnnotationNodeView,
};
type CanvasNode = FlowRFNode | FrameRFNode | GhostRFNode | AnnotationRFNode;
const edgeTypes = { routed: RoutedEdge };

const NO_NOTES: AnnotationView[] = [];
const NO_IDS: string[] = [];
const NO_RECONNECT = () => {};

/** The minimap draws Sections as outlines, Notes as small fills and Text not at all. */
const miniKind = (n: { type?: string; data: unknown }) =>
  n.type === 'annotation' ? (n.data as AnnotationRFNode['data']).view.kind : undefined;

/** Layers (zIndexMode manual): Sections, the subflow frame, wires and Notes, nodes, tied Notes. */
const Z = { section: -2, frame: -1, note: 0, node: 1, tied: 2, innerWire: 2, inner: 3 } as const;

/**
 * A Note, Section or Text as a canvas node. A Note on a node shown here is that node's child: its
 * position is relative, as stored, so it follows the node wherever it goes.
 */
export function toAnnotationNode(
  v: AnnotationView,
  selected: boolean,
  editable: boolean,
  shown: ReadonlySet<string>,
  optimistic: Record<string, Position>,
  mark?: 'added' | 'changed',
): AnnotationRFNode {
  const a = v.annotation;
  const tied = v.on && shown.has(v.on) ? v.on : undefined;
  return {
    id: a.id,
    type: 'annotation',
    position: tied ? (optimistic[a.id] ?? { x: a.x, y: a.y }) : v.position,
    ...(tied ? { parentId: tied } : {}),
    width: v.width,
    height: v.height,
    // AFD-68: React Flow's resizer starts from `measured`, which a new node object lacks until it
    // is measured again (the DOM size does not change, so that can wait); a resize then began at
    // 0 and collapsed. The size is ours, so say it.
    measured: { width: v.width, height: v.height },
    data: { view: v, editable },
    selected,
    zIndex: v.kind === 'section' ? Z.section : tied ? Z.tied : Z.note,
    ...(v.kind === 'section'
      ? { dragHandle: '.afd-annotation-title', style: { pointerEvents: 'none' as const } }
      : {}),
    ariaLabel: annotationName(v),
    // The Changes lens outlines what was added or changed (AFD-66).
    ...(mark ? { className: `afd-mark-${mark}` } : {}),
    draggable: editable,
    deletable: false,
    connectable: false,
  };
}

/**
 * AFD-601: with the place on the screen its canvas started at: a level left in Run and opened in
 * Design, where the palette moves the canvas, shows its steps where they were.
 */
type KeptViewport = Viewport & { left?: number };

interface SavedState {
  /** Top-level viewport (M1–M3 state). */
  viewport?: Viewport;
  /** Viewport per level (M4). */
  viewports?: Record<string, KeptViewport>;
}

/** AFD-601: a mode the host asks for this soon after the flow's first fit is how the flow opens. */
const OPENING_MS = 500;

/**
 * AFD-328: the view each level was left at. VS Code keeps it while the designer is hidden, so a
 * flow opens where it was. In a web page it lasts while the page is open (levels opened and left):
 * each page opens fitted, and a zoom on one run's page does not carry over to the next run or to
 * the flow after Save, as the page's stored state did.
 */
const pageViewports: Record<string, KeptViewport> = {};

function keptViewport(level: string): KeptViewport | undefined {
  if (!inVsCode()) return pageViewports[level];
  const saved = loadState<SavedState>();
  return saved.viewports?.[level] ?? (level === ROOT ? saved.viewport : undefined);
}

function keepViewport(level: string, viewport: KeptViewport): void {
  if (!inVsCode()) {
    pageViewports[level] = viewport;
    return;
  }
  const state = loadState<SavedState>();
  saveState<SavedState>({ ...state, viewports: { ...state.viewports, [level]: viewport } });
}

/**
 * AFD-328: whether the wheel zooms the canvas. A viewer in a web page sits among the page's own
 * content (a run's hosts and output below it): there the wheel scrolls the page until the canvas
 * is clicked or takes the focus, and does again once a click or the focus goes elsewhere. Ctrl+wheel
 * and a pinch zoom at any time. In VS Code and in the editor the wheel always zooms.
 */
function useWheelZoom(wrapper: { current: HTMLDivElement | null }): boolean {
  const embedded = useUi((s) => s.viewer) && !inVsCode();
  const [active, setActive] = useState(false);
  useEffect(() => {
    const el = wrapper.current;
    if (!embedded || !el) return;
    // AFS-148: only a click on the empty canvas (or the focus on the canvas itself) hands it the
    // wheel. Selecting a step, a wire or a note, or a zoom button, leaves the wheel to the page: a
    // run's page stayed stuck, zooming, after a step was clicked to see its hosts.
    const on = (e: Event) => {
      const t = e.target instanceof Element ? e.target : null;
      setActive(!!t && (t === el || t.classList.contains('react-flow__pane')));
    };
    const away = (e: Event) => {
      if (!(e.target instanceof Node) || !el.contains(e.target)) setActive(false);
    };
    const off = () => setActive(false);
    el.addEventListener('pointerdown', on);
    el.addEventListener('focusin', on);
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    window.addEventListener('blur', off);
    return () => {
      el.removeEventListener('pointerdown', on);
      el.removeEventListener('focusin', on);
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
      window.removeEventListener('blur', off);
    };
  }, [embedded, wrapper]);
  return !embedded || active;
}

/**
 * What a screen reader says for a node (AFD-47): type, title, status and open fail ports. AFD-334:
 * a step that would not run as it is (`gap`) is specified, with what it lacks.
 */
export function nodeName(
  { node, ports }: Pick<NodeView, 'node' | 'ports'>,
  gap?: StatusGap,
): string {
  const shown = shownStatus(node.status ?? 'draft', gap);
  const lacks = hasGap(gap) && gap ? ` (${gapWords(gap).toLowerCase()})` : '';
  const status = node.type === 'start' || node.type === 'end' ? '' : `, ${shown}${lacks}`;
  const open = ports.filter((p) => p.state === 'open-fail').length;
  const ports_ = open ? `, ${open} open fail port${open === 1 ? '' : 's'}` : '';
  return `${TYPE_LABEL[node.type]} ${node.title}${status}${ports_}`;
}

/**
 * Ghosts where the compared version stored them; one without a stored place goes in a column to the
 * right of the level, so it never covers a node.
 */
function ghostNodes(ghosts: GhostNode[], nodes: NodeView[]): GhostRFNode[] {
  const right = Math.max(0, ...nodes.map((n) => n.position.x + n.width)) + 80;
  const top = Math.min(...nodes.map((n) => n.position.y), 0);
  let row = 0;
  return ghosts.map((g) => ({
    id: `ghost:${g.id}`,
    type: 'ghost',
    position: g.position ?? { x: right, y: top + 90 * row++ },
    data: { ghost: g },
    selectable: false,
    draggable: false,
    connectable: false,
    deletable: false,
    focusable: false,
  }));
}

function toRfNode(
  view: NodeView,
  selected: boolean,
  role?: 'inner' | 'frame',
  gap?: StatusGap,
): FlowRFNode {
  return {
    id: view.node.id,
    type: 'flow',
    position: view.position,
    width: view.width,
    height: view.height,
    data: { view, ...(role ? { role } : {}) },
    ariaLabel: nodeName(view, gap),
    selected,
    deletable: !role,
    // AFD-243: a subflow expanded in place stays where it is, and its inner steps are placed by
    // their own level: neither is dragged here.
    ...(role ? { draggable: false, connectable: false } : {}),
    zIndex: role === 'inner' ? Z.inner : Z.node,
  };
}

const NO_EXPANSION: Pick<Expansion, 'shift' | 'inner' | 'frames'> = {
  shift: {},
  inner: {},
  frames: new Set(),
};

/**
 * `cull` skips off-screen nodes (07 §6); tests turn it off since jsdom has no layout. In test mode
 * (VS Code's integration tests, the harness) every node is drawn: levels now open at a readable
 * zoom with part of a large level off screen (AFD-42), and the checks read every node and port.
 */
const hostCount = (n: number) => `${n} host${n === 1 ? '' : 's'}`;

export function FlowCanvas({ cull = true }: { cull?: boolean }) {
  const snapshot = useUi((s) => s.snapshot);
  const _optimistic = useUi((s) => s.optimistic);
  const selection = useUi((s) => s.selection);
  const select = useUi((s) => s.select);
  const setOptimistic = useUi((s) => s.setOptimistic);
  const openQuickAdd = useUi((s) => s.openQuickAdd);
  const setError = useUi((s) => s.setError);
  const picking = useUi((s) => s.pick !== null);
  const setPick = useUi((s) => s.setPick);
  const openPortMenu = useUi((s) => s.openPortMenu);
  const openContextMenu = useUi((s) => s.openContextMenu);
  const level = useUi((s) => s.level);
  const setLevel = useUi((s) => s.setLevel);
  const [connecting, setConnecting] = useState(false);
  // AFD-233: the end of a wire being dragged to another port ('source': its start).
  const [reconnecting, setReconnecting] = useState<'source' | 'target' | null>(null);
  const reconnect = useRef(false);
  const testMode = useUi((s) => s.testMode);
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  // AFD-231: the hover outlives the pointer's trip from the wire to its +.
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoverWire = useCallback((id: string | null) => {
    clearTimeout(hoverTimer.current);
    if (id) setHoverEdge(id);
    else hoverTimer.current = setTimeout(() => setHoverEdge(null), 250);
  }, []);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  // The wire under a palette step being dragged: it lights, and the drop inserts the step there.
  const dropWire = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  // AFD-360: the selected step names its own ports beside them; the labels of the wires it sends
  // there step back, else "timeout" sat on its "failed_hosts" wire label.
  const shows = useCallback(
    (id: string, port: string, source: string) =>
      (labelledAtRest(port) && source !== selection.node) ||
      id === hoverEdge ||
      id === selection.edge,
    [hoverEdge, selection.edge, selection.node],
  );
  // AFD-603: the name a wire says at rest, which wires on one line say once, and whether it says
  // its own now as well: pointed at or selected.
  const named = useCallback(
    (id: string, name: string | undefined) =>
      name ? { name, own: id === hoverEdge || id === selection.edge } : {},
    [hoverEdge, selection.edge],
  );
  const { screenToFlowPosition, setViewport, fitView, getViewport, setCenter, getInternalNode } =
    useReactFlow();
  const flowStore = useStoreApi();
  const centerOn = useUi((s) => s.centerOn);
  const model = useModel();
  const pickAt = useUi((s) => (s.pick ? s.pickAt : null));
  const paneWidth = useStore((s) => s.width);
  const paneHeight = useStore((s) => s.height);
  // Run mode (04 §10): wires show how many hosts took them; the graph is read-only there.
  // Code and Run modes show the graph read-only (AFD-45); Run mode also labels wires with hosts.
  // A shared subflow's level (AFD-60) is edited in its source flow.
  const readOnly = useUi(
    (s) => s.mode !== 'design' || (!!s.snapshot?.doc && !!sharedAround(s.snapshot.doc, s.level)),
  );
  // Written by hand without IDs (AFD-19): shown, not edited, until Complete IDs. A file of a newer
  // format (AFD-494) too: the banner says so.
  const handWritten = useUi(
    (s) => !!s.snapshot?.idGaps || (!!s.snapshot?.doc && !!newerFormat(s.snapshot.doc)),
  );
  const ran = useUi((s) => (s.mode === 'run' ? s.run?.summary : undefined));
  // Under a lens or in Run mode the flow speaks; annotations step back (AFD-65).
  // AFS-148: notes step back only while a run is shown: a flow's page with no run read them dim.
  const dimNotes = useUi((s) => s.lens !== null || (s.mode === 'run' && !!s.run));
  // Lenses (M8): Inventory labels wires with last-run host counts, Data adds derived data wires.
  const lensWires = useUi((s) => s.lensView?.wires);
  const dataWires = useUi((s) => s.lensView?.dataWires);
  const dataLens = useUi((s) => s.lens === 'data');
  // Changes lens (AFD-57): nodes the compared version had on this level, drawn as ghosts.
  const allGhosts = useUi((s) => (s.lens === 'changes' ? s.lensView?.ghosts : undefined));
  const ghosts = useMemo(
    () => (allGhosts ?? []).filter((g) => g.level === level),
    [allGhosts, level],
  );

  // AFD-243: subflows expanded in place are drawn as frames holding their steps.
  const levelOnly = useLevelView();
  const expandedIds = useUi((s) => (s.expandSubflows ? s.expandedSubflows : NO_IDS));
  const expansion = useMemo(
    () =>
      expandedIds.length > 0 && snapshot
        ? expandLevel(levelOnly, (id) => levelView(snapshot, _optimistic, id), expandedIds)
        : { ...NO_EXPANSION, view: levelOnly },
    [levelOnly, expandedIds, snapshot, _optimistic],
  );
  const view = expansion.view;
  const drawn = useRef(expansion);
  drawn.current = expansion;
  // AFD-65: annotations, unless this viewer hid them; edited in Design mode only.
  const hidden = useUi((s) => s.annotationsHidden);
  const optimistic = useUi((s) => s.optimistic);
  const editable = !readOnly && !handWritten;
  const wireStyle = useUi((s) => s.wireStyle);
  const marks = useUi((s) => (s.lens === 'changes' ? s.lensView?.annotations : undefined));
  // A stable empty list: a new one per render would rebuild the nodes, and render again.
  const notes = hidden ? NO_NOTES : view.annotations;
  // AFD-42: the minimap shows while part of the level is out of view.
  const contentBounds = useMemo(() => {
    const boxes = [
      ...view.nodes.map((v) => toRfNode(v, false)),
      ...notes.map((a) => ({ position: a.position, width: a.width, height: a.height })),
    ];
    return boxes.length ? getNodesBounds(boxes as never) : null;
  }, [view.nodes, notes]);
  // A level with only Start and End shows how to begin, under them (AFD-48).
  const empty = useEmptyLevel();
  const cardAt = useMemo(
    () => (empty ? belowNodes(contentBounds ?? { x: 0, y: 0, width: 0, height: 0 }) : null),
    [empty, contentBounds],
  );
  // AFD-72: the minimap never covers a node; when both left corners would, a button shows it.
  const checklist = useFirstFlowShown();
  const captionHeight = useUi((s) => s.captionHeight);
  const caption = useRef(0);
  caption.current = captionHeight;
  const lastCorner = useRef<'bottom-left' | 'top-left' | null>(null);
  const corner = useStore((s) => {
    const [x, y, zoom] = s.transform;
    const boxes = view.nodes.map((n) => ({
      x: n.position.x * zoom + x,
      y: n.position.y * zoom + y,
      width: n.width * zoom,
      height: n.height * zoom,
    }));
    return minimapCorner(
      boxes,
      { width: s.width, height: s.height },
      checklist,
      undefined,
      lastCorner.current,
      captionHeight,
    );
  });
  lastCorner.current = corner;
  // AFD-455: kept with the panel state, so a reload does not hide the map a person asked for.
  const [miniAsked, setMiniAsked] = useState(
    () => loadState<{ miniMap?: boolean }>().miniMap === true,
  );
  const askMini = (miniMap: boolean) => {
    setMiniAsked(miniMap);
    saveState({ ...loadState<Record<string, unknown>>(), miniMap });
  };
  const partly = useStore((s) => {
    if (!contentBounds || s.width <= 0) return false;
    const [x, y, zoom] = s.transform;
    const left = contentBounds.x * zoom + x;
    const top = contentBounds.y * zoom + y;
    return (
      left < 0 ||
      top < 0 ||
      left + contentBounds.width * zoom > s.width ||
      top + contentBounds.height * zoom > s.height
    );
  });
  const boundary = useMemo(
    () => (snapshot ? boundaryView(snapshot, view, level) : undefined),
    [snapshot, view, level],
  );
  const frameKey = boundary
    ? JSON.stringify([boundary.frame, boundary.ports, view.nodes.length, empty])
    : '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: the frame object changes only with frameKey
  const frame = useMemo<FrameRFNode | undefined>(
    () =>
      boundary
        ? {
            id: boundary.id,
            type: 'boundary',
            position: { x: boundary.frame.x, y: boundary.frame.y },
            width: boundary.frame.width,
            height: boundary.frame.height,
            // AFD-71: the empty-level card says how to begin; the frame only when it is not shown.
            data: { boundary, empty: view.nodes.length === 0 && !empty },
            draggable: false,
            selectable: false,
            deletable: false,
            focusable: false,
            zIndex: Z.frame,
            style: { pointerEvents: 'none' },
          }
        : undefined,
    [frameKey],
  );

  // Structural sharing: keep the previous node object when its content did not change.
  const cache = useRef(new Map<string, { key: string; node: FlowRFNode }>());
  const gaps = useLevelGaps(useMemo(() => view.nodes.map((v) => v.node), [view.nodes]));
  const annotationCache = useRef(new Map<string, { key: string; node: AnnotationRFNode }>());
  const derived = useMemo(() => {
    const next = new Map<string, { key: string; node: FlowRFNode }>();
    const nextNotes = new Map<string, { key: string; node: AnnotationRFNode }>();
    const nodes = view.nodes.map((v) => {
      const sel = selection.node === v.node.id || !!selection.nodes?.includes(v.node.id);
      const role = expansion.inner[v.node.id]
        ? ('inner' as const)
        : expansion.frames.has(v.node.id)
          ? ('frame' as const)
          : undefined;
      const gap = gaps[v.node.id];
      const key = JSON.stringify([v, sel, role, gap]);
      const hit = cache.current.get(v.node.id);
      const entry = hit && hit.key === key ? hit : { key, node: toRfNode(v, sel, role, gap) };
      next.set(v.node.id, entry);
      return entry.node;
    });
    cache.current = next;
    // Annotations after the nodes: a child follows its parent, and Tab reaches the steps first.
    const shownIds = new Set(view.nodes.map((v) => v.node.id));
    const picked = new Set(selection.annotations ?? []);
    const annotated = notes.map((v) => {
      const sel = picked.has(v.annotation.id);
      const mark = marks?.[v.annotation.id];
      const key = JSON.stringify([v, sel, editable, optimistic[v.annotation.id], mark]);
      const hit = annotationCache.current.get(v.annotation.id);
      const entry =
        hit && hit.key === key
          ? hit
          : { key, node: toAnnotationNode(v, sel, editable, shownIds, optimistic, mark) };
      nextNotes.set(v.annotation.id, entry);
      return entry.node;
    });
    annotationCache.current = nextNotes;
    const all: CanvasNode[] = frame ? [frame, ...nodes, ...annotated] : [...nodes, ...annotated];
    return ghosts.length > 0 ? [...all, ...ghostNodes(ghosts, view.nodes)] : all;
  }, [
    view.nodes,
    gaps,
    expansion,
    selection.node,
    selection.nodes,
    selection.annotations,
    frame,
    ghosts,
    notes,
    editable,
    optimistic,
    marks,
  ]);

  const [nodes, setNodes] = useState<CanvasNode[]>(derived);
  useEffect(() => setNodes(derived), [derived]);
  const latest = useRef(nodes);
  latest.current = nodes;
  // Where the steps are drawn now (a drag included): what wires step round. Notes, Sections, the
  // frame and ghosts are not in the way.
  // A frame is not in a wire's way: the wires of its inner steps run inside it.
  const flowNodes = nodes.filter((n) => n.type === 'flow' && n.data.role !== 'frame');
  const boxKey = flowNodes
    .map((n) => `${n.position.x},${n.position.y},${n.width},${n.height}`)
    .join(';');
  // biome-ignore lint/correctness/useExhaustiveDependencies: the boxes change only with boxKey
  const boxes = useMemo<Box[]>(
    () =>
      flowNodes.map((n) => ({
        x: n.position.x,
        y: n.position.y,
        width: n.width ?? 0,
        height: n.height ?? 0,
      })),
    [boxKey],
  );
  // AFD-345: wires that share a line run side by side; the pass sees every wire of the level.
  const [lanes] = useState(() => new WireLaneStore());
  useLayoutEffect(() => lanes.setBoxes(boxes), [lanes, boxes]);

  // AFD-85: wires added outside the designer.
  const outsideEdges = useUi((s) => s.outside?.edges);
  // A start node has no play: its wire carries every host of the run.
  const hostsOn = useMemo(() => {
    const starts = new Set(view.nodes.filter((v) => v.node.type === 'start').map((v) => v.node.id));
    return (s: RunSummary, e: { source: string; sourcePort: string }) =>
      starts.has(e.source) ? s.hosts : wireHosts(s, e.source, e.sourcePort);
  }, [view.nodes]);
  // AFD-328: a wire is read out by the steps and ports it joins, never by IDs.
  const titled = useMemo(() => {
    const titles = new Map(view.nodes.map((v) => [v.node.id, v.node.title] as const));
    return (source: string, port: string, target: string, into?: string) =>
      `Wire from ${titles.get(source) ?? 'the subflow'} ${port} to ${titles.get(target) ?? 'the subflow'}${
        into && into !== 'in' ? ` ${into}` : ''
      }`;
  }, [view.nodes]);
  const edges = useMemo<Edge[]>(() => {
    const all: Edge[] = view.edges.map((e) => ({
      id: e.id,
      source: e.source,
      sourceHandle: e.sourcePort,
      target: e.target,
      targetHandle: e.targetPort,
      type: 'routed',
      // AFS-148: a wire no host took has no label (its dim dashes say so): "0 hosts" sat on the
      // dashed fail wires and on the ports they lead to.
      label: ran
        ? hostsOn(ran, e).length > 0
          ? hostCount(hostsOn(ran, e).length)
          : undefined
        : (lensWires?.[e.id] ?? (shows(e.id, e.sourcePort, e.source) ? e.sourcePort : undefined)),
      className: `afd-edge tone-${e.tone}${e.problem ? ' problem' : ''}${
        ran ? (hostsOn(ran, e).length > 0 ? ' run-taken' : ' run-idle') : ''
      }${dataLens ? ' lens-control' : ''}${outsideEdges?.includes(e.id) ? ' outside-mark' : ''}${
        dropTarget === e.id ? ' drop-target' : ''
      }`,
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: `var(--afd-${e.tone === 'neutral' ? 'neutral' : e.tone})`,
      },
      selected: selection.edge === e.id,
      deletable: !readOnly && !e.inner,
      reconnectable: editable && !e.inner,
      data: {
        plus: editable && !e.inner && (hoverEdge === e.id || selection.edge === e.id),
        // A run's hosts and a lens's words belong to the one wire: no name to share then.
        ...(ran || lensWires?.[e.id]
          ? {}
          : named(e.id, labelledAtRest(e.sourcePort) ? e.sourcePort : undefined)),
      },
      ariaLabel: titled(e.source, e.sourcePort, e.target, e.targetPort),
      // AFD-328: Tab walks the steps, not the wires React Flow draws before them: only the wires
      // of the selected step (Shift+Tab from it) and the selected wire take the focus.
      focusable:
        selection.edge === e.id || selection.node === e.source || selection.node === e.target,
      // AFD-243: the wires of a subflow expanded in place are drawn over its frame, and read.
      ...(e.inner ? { selectable: false, focusable: false, zIndex: Z.innerWire } : {}),
    }));
    // AFD-328: a wire that shows its port's name is drawn after those that do not, so another wire
    // running beside it never covers its label.
    return [...all.filter((e) => !e.label), ...all.filter((e) => e.label)];
  }, [
    view.edges,
    selection.edge,
    selection.node,
    titled,
    ran,
    readOnly,
    editable,
    hoverEdge,
    hostsOn,
    lensWires,
    dataLens,
    shows,
    named,
    outsideEdges,
    dropTarget,
  ]);
  const dataEdges = useMemo<Edge[]>(() => {
    if (!dataLens || !dataWires) return [];
    const here = new Set(view.nodes.map((v) => v.node.id));
    const named = new Map(view.nodes.map((v) => [v.node.id, v.node.title] as const));
    const titles = (id: string) => named.get(id) ?? id;
    return dataWires
      .filter((w) => here.has(w.from) && here.has(w.to))
      .map((w) => ({
        id: w.id,
        source: w.from,
        sourceHandle: '__data_out',
        target: w.to,
        targetHandle: '__data_in',
        type: 'default',
        label: w.label,
        className: w.undeclared ? 'afd-edge afd-data-edge undeclared' : 'afd-edge afd-data-edge',
        ariaLabel: `Data ${w.label} from ${titles(w.from)} to ${titles(w.to)}`,
        data: { title: w.title },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: w.undeclared
            ? 'var(--vscode-editorWarning-foreground, var(--afd-unreachable))'
            : 'var(--afd-lens-data)',
        },
        selectable: false,
        deletable: false,
        focusable: false,
        reconnectable: false,
      }));
  }, [dataLens, dataWires, view.nodes]);
  // AFD-292: notify links, dashed, from a step to the handlers it notifies (never wires).
  const notifyEdges = useMemo<Edge[]>(() => {
    const here = view.nodes.map((v) => v.node);
    return here.flatMap((n) =>
      handlersNotifiedBy(n, here).map((h) => ({
        id: `notify:${n.id}:${h.id}`,
        source: n.id,
        sourceHandle: '__notify_out',
        target: h.id,
        targetHandle: '__notify_in',
        type: 'default',
        label: 'notifies',
        ariaLabel: `${n.title} notifies ${h.title}`,
        className: 'afd-edge afd-notify-edge',
        markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--afd-notify)' },
        selectable: false,
        deletable: false,
        focusable: false,
        reconnectable: false,
      })),
    );
  }, [view.nodes]);
  // AFD-243: a subflow expanded in place shows how its steps join its ports: the entry wire from
  // inside its `in`, and each exit into the port it leaves through, as the open subflow does.
  const inlineEdges = useMemo<Edge[]>(() => {
    if (!snapshot || expansion.frames.size === 0) return [];
    const out: Edge[] = [];
    for (const sub of expansion.frames) {
      const inside = boundaryView(snapshot, levelView(snapshot, _optimistic, sub), sub);
      for (const e of inside?.edges ?? []) {
        const entry = e.kind === 'entry';
        out.push({
          id: `inline:${e.id}`,
          source: entry ? sub : e.source,
          sourceHandle: entry ? innerHandle(e.sourcePort) : e.sourcePort,
          target: entry ? e.target : sub,
          targetHandle: entry ? e.targetPort : innerHandle(e.targetPort),
          type: 'routed',
          className: `afd-edge afd-boundary-edge afd-inline-edge tone-${e.tone}${e.problem ? ' problem' : ''}`,
          ariaLabel: titled(
            entry ? sub : e.source,
            e.sourcePort,
            entry ? e.target : sub,
            e.targetPort,
          ),
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: `var(--afd-${e.tone === 'neutral' ? 'neutral' : e.tone})`,
          },
          selectable: false,
          focusable: false,
          deletable: false,
          reconnectable: false,
          zIndex: Z.innerWire,
        });
      }
    }
    return out;
  }, [snapshot, expansion.frames, _optimistic, titled]);
  const allEdges = useMemo<Edge[]>(
    () =>
      [
        ...edges,
        ...dataEdges,
        ...notifyEdges,
        ...inlineEdges,
        ...(boundary?.edges ?? []).map((e: BoundaryEdgeView) => ({
          id: e.id,
          source: e.source,
          sourceHandle: e.sourcePort,
          target: e.target,
          targetHandle: e.targetPort,
          type: 'routed',
          label: exitLabelledAtRest(e) || shows(e.id, 'in', e.source) ? e.label : undefined,
          className: `afd-edge afd-boundary-edge tone-${e.tone}${e.problem ? ' problem' : ''}`,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: `var(--afd-${e.tone === 'neutral' ? 'neutral' : e.tone})`,
          },
          data: named(e.id, exitLabelledAtRest(e) ? e.label : undefined),
          selected: selection.edge === e.id,
          deletable: true,
          reconnectable: false,
          ariaLabel: titled(e.source, e.sourcePort, e.target, e.targetPort),
          focusable:
            selection.edge === e.id || selection.node === e.source || selection.node === e.target,
        })),
      ]
        // AFD-378: a label drawn over the wires takes its wire's classes (tone, lens, data).
        .map((e: Edge) =>
          (e.label || e.data?.name) && e.type === 'routed'
            ? { ...e, data: { ...(e.data ?? {}), labelClass: e.className ?? '' } }
            : e,
        ),
    [
      edges,
      dataEdges,
      notifyEdges,
      inlineEdges,
      boundary,
      selection.edge,
      selection.node,
      shows,
      named,
      titled,
    ],
  );

  // Selection follows the user's select changes only. React Flow reports onSelectionChange one
  // commit late, so syncing from it fights a selection set from code (a node just created) and
  // loops; the select changes below are emitted for user actions only, never for prop updates.
  const onNodesChange = useCallback(
    (changes: NodeChange<CanvasNode>[]) => {
      const picked = changes.filter((c) => c.type === 'select');
      if (picked.length > 0) {
        // Several nodes (Ctrl/Cmd+click, Shift+drag) select as a group (AFD-7); annotations
        // picked with them come along (AFD-65).
        const after = applyNodeChanges(picked, latest.current).filter((n) => n.selected);
        const chosen = after.filter((n) => n.type === 'flow').map((n) => n.id);
        const notes = after.filter((n) => n.type === 'annotation').map((n) => n.id);
        const current = useUi.getState().selection;
        const also = notes.length ? { annotations: notes } : {};
        const same = (a: string[] | undefined, b: string[]) =>
          (a ?? []).length === b.length && b.every((id) => a?.includes(id));
        if (chosen.length > 1) select({ nodes: chosen, ...also });
        else if (chosen.length === 1) {
          if (current.node !== chosen[0] || !same(current.annotations, notes))
            select({ node: chosen[0], ...also });
        } else if (notes.length) {
          if (current.node || current.nodes || !same(current.annotations, notes)) select(also);
        } else if (current.node || current.nodes || current.annotations?.length) select({});
      }
      setNodes((ns) =>
        applyNodeChanges(
          changes.filter((c) => c.type !== 'remove'),
          ns,
        ),
      );
    },
    [select],
  );

  // AFD-234: a free step dragged over a wire goes into it on release.
  const spliceable = useRef(false);
  const saveMoves = useCallback(
    (moved: CanvasNode[], into?: { node: string; edge: string }) => {
      if (moved.length === 0) return;
      const positions: Record<string, Position> = {};
      const annotations: Record<string, Position> = {};
      const round = (p: Position) => ({ x: Math.round(p.x), y: Math.round(p.y) });
      // An annotation's position is in its stored form: relative to its node for a tied Note.
      // AFD-243: steps pushed aside by an expanded subflow are saved where they stand without it;
      // the inner steps drawn here belong to their own level.
      const { shift, inner } = drawn.current;
      const stand = (n: CanvasNode) =>
        round({
          x: n.position.x - (shift[n.id]?.x ?? 0),
          y: n.position.y - (shift[n.id]?.y ?? 0),
        });
      for (const n of moved)
        if (n.type === 'annotation') annotations[n.id] = round(n.position);
        else if (n.type === 'flow' && !inner[n.id]) positions[n.id] = stand(n);
      // Nodes still shown at in-memory auto positions are written too, so the first move freezes
      // the layout the user sees instead of letting the other nodes jump (ADR-0002).
      const stored = useUi.getState().snapshot?.doc?.layout ?? {};
      for (const n of latest.current)
        if (n.type === 'flow' && !inner[n.id] && !stored[n.id] && !positions[n.id])
          positions[n.id] = stand(n);
      const shown = { ...positions, ...annotations };
      setOptimistic(shown);
      void command(
        into
          ? { kind: 'spliceNode', ...into, positions }
          : {
              kind: 'moveNodes',
              positions,
              ...(Object.keys(annotations).length ? { annotations } : {}),
            },
      ).then((ack) => {
        if (ack.ok) return;
        // AFD-156: back to where the file has them.
        useUi.getState().dropOptimistic(shown);
        setError(ack.error ?? 'Move failed');
      });
    },
    [setOptimistic, setError],
  );
  // A Section carries the nodes and annotations wholly inside it (AFD-65): they are found when
  // the drag starts, follow by the same distance, and are saved with it in one move.
  const carry = useRef<{ id: string; from: Position; items: Map<string, Position> } | null>(null);
  const onNodeDragStart = useCallback(
    (_e: unknown, n: CanvasNode) => {
      useUi.getState().setPreview(null);
      carry.current = null;
      spliceable.current = n.type === 'flow' && editable && !!model && !spliceProblem(model, n.id);
      if (n.type !== 'annotation' || n.data.view.kind !== 'section') return;
      const inside = sectionContents(view, n.id);
      const items = new Map<string, Position>();
      for (const m of latest.current)
        if (inside.nodes.includes(m.id) || inside.annotations.includes(m.id))
          items.set(m.id, m.position);
      carry.current = { id: n.id, from: n.position, items };
    },
    [view, editable, model],
  );
  // AFD-88: guide lines while one step is dragged: a shared edge or centre (it snaps there on
  // release) and even gaps (round 1: T10, three steps lined up by eye).
  const [guide, setGuide] = useState<(Guides & { box: ArrangeBox }) | null>(null);
  const snapTo = useRef<{ id: string; at: Position } | null>(null);
  const onNodeDrag = useCallback(
    (e: unknown, n: CanvasNode, dragged: CanvasNode[] = [n]) => {
      const c = carry.current;
      if (!c || c.id !== n.id) {
        if (n.type !== 'flow' || dragged.length !== 1) return;
        // The wire under the pointer, through the dragged step: screen space, so any zoom.
        const at = e as { clientX?: number; clientY?: number };
        let wire: string | null = null;
        if (spliceable.current && model && at.clientX !== undefined && at.clientY !== undefined)
          for (const el of document.elementsFromPoint?.(at.clientX, at.clientY) ?? []) {
            const id = el.closest<HTMLElement>('.react-flow__edge')?.dataset.id;
            if (id && !spliceProblem(model, n.id, id)) {
              wire = id;
              break;
            }
          }
        if (wire !== dropWire.current) {
          dropWire.current = wire;
          setDropTarget(wire);
        }
        const boxOf = (m: FlowRFNode): ArrangeBox => ({
          id: m.id,
          x: m.position.x,
          y: m.position.y,
          width: m.data.view.width,
          height: m.data.view.height,
        });
        const others = latest.current
          .filter((m): m is FlowRFNode => m.type === 'flow' && m.id !== n.id)
          .map(boxOf);
        const g = guidesFor(boxOf(n), others);
        const lined = g.xs.length > 0 || g.ys.length > 0;
        snapTo.current = lined ? { id: n.id, at: g.snap } : null;
        setGuide(lined || g.even ? { ...g, box: { ...boxOf(n), ...g.snap } } : null);
        return;
      }
      if (dropWire.current) {
        dropWire.current = null;
        setDropTarget(null);
      }
      const dx = n.position.x - c.from.x;
      const dy = n.position.y - c.from.y;
      setNodes((ns) =>
        ns.map((m) => {
          const at = c.items.get(m.id);
          return at ? { ...m, position: { x: at.x + dx, y: at.y + dy } } : m;
        }),
      );
    },
    [model],
  );
  const onNodeDragStop = useCallback(
    (_e: unknown, _n: CanvasNode, dragged: CanvasNode[]) => {
      const c = carry.current;
      carry.current = null;
      const snap = snapTo.current;
      snapTo.current = null;
      setGuide(null);
      const moved = snap
        ? dragged.map((d) => (d.id === snap.id ? { ...d, position: snap.at } : d))
        : dragged;
      const extra = c ? latest.current.filter((m) => c.items.has(m.id)) : [];
      const wire = dropWire.current;
      dropWire.current = null;
      setDropTarget(null);
      const one = dragged.length === 1 && dragged[0]?.type === 'flow' ? dragged[0].id : undefined;
      saveMoves(
        [...moved, ...extra.filter((m) => !moved.some((d) => d.id === m.id))],
        wire && one && spliceable.current ? { node: one, edge: wire } : undefined,
      );
    },
    [saveMoves],
  );

  // Arrow keys move the focused node (React Flow); the move is saved once the keys rest (AFD-18).
  const nudge = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(nudge.current), []);
  const onNudge = useCallback(
    (e: ReactKeyboardEvent) => {
      if (!e.key.startsWith('Arrow') || e.altKey || e.ctrlKey || e.metaKey || readOnly) return;
      if (!(e.target as Element).closest?.('.react-flow__node, .react-flow__nodesselection'))
        return;
      clearTimeout(nudge.current);
      nudge.current = setTimeout(
        () =>
          saveMoves(
            latest.current.filter(
              (n) => (n.type === 'flow' || n.type === 'annotation') && n.selected,
            ),
          ),
        500,
      );
    },
    [saveMoves, readOnly],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      if (!c.sourceHandle || !c.targetHandle) return;
      const subflow = boundary?.subflow.id;
      // Wires from the frame's `in` set the entry; wires into a frame port are exits (D-23).
      if (subflow && c.source === boundary.id) {
        void command({ kind: 'setBoundaryIn', subflow, node: c.target }).then((ack) => {
          if (!ack.ok) setError(ack.error ?? 'Could not set the entry');
        });
        return;
      }
      if (subflow && c.target === boundary.id) {
        void command({
          kind: 'connectBoundary',
          subflow,
          from: { node: c.source, port: c.sourceHandle },
          port: c.targetHandle,
        }).then((ack) => {
          if (!ack.ok) setError(ack.error ?? 'Could not add the exit');
        });
        return;
      }
      void command({
        kind: 'connect',
        from: { node: c.source, port: c.sourceHandle },
        to: { node: c.target, port: c.targetHandle },
      }).then((ack) => {
        if (!ack.ok) setError(ack.error ?? 'Could not connect');
      });
    },
    [setError, boundary],
  );

  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      setConnecting(false);
      // AFD-233: a wire's end let go belongs to onReconnectEnd, which follows.
      if (reconnect.current) return;
      if (
        state.isValid ||
        !state.fromNode ||
        state.fromNode.type !== 'flow' ||
        state.fromHandle?.type !== 'source' ||
        !state.fromHandle.id
      )
        return;
      const point = 'changedTouches' in event ? event.changedTouches[0] : event;
      if (!point) return;
      // Let go on a step, not on its small port: wired to it, as a wire's dragged end is.
      const hit = document.elementFromPoint?.(point.clientX, point.clientY);
      const onto = hit?.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId;
      if (onto && onto !== state.fromNode.id) {
        void wireOnto({ node: state.fromNode.id, port: state.fromHandle.id }, onto);
        return;
      }
      openQuickAdd({
        type: 'task',
        position: screenToFlowPosition({ x: point.clientX, y: point.clientY }),
        connectFrom: { node: state.fromNode.id, port: state.fromHandle.id },
      });
    },
    [openQuickAdd, screenToFlowPosition],
  );

  // Right-clicks open our menu instead of VS Code's (AFD-18); on a port, the port menu.
  const openMenu = useCallback(
    (e: ReactMouseEvent | MouseEvent, target: CanvasTarget) => {
      e.preventDefault();
      // The Menu key or Shift+F10 on a focused node or wire may come without a position.
      let { clientX: x, clientY: y } = e;
      if (x === 0 && y === 0 && e.target instanceof Element) {
        const r = e.target.getBoundingClientRect();
        x = r.left + 12;
        y = r.bottom;
      }
      const at = screenToFlowPosition({ x, y });
      openContextMenu({
        target,
        x,
        y,
        at: { x: Math.round(at.x), y: Math.round(at.y) },
      });
    },
    [openContextMenu, screenToFlowPosition],
  );

  useEffect(() => {
    const clear = () => {
      dropWire.current = null;
      setDropTarget(null);
    };
    window.addEventListener('dragend', clear);
    return () => window.removeEventListener('dragend', clear);
  }, []);
  const onDrop = useCallback(
    (e: DragEvent) => {
      const pattern = e.dataTransfer.getData(PATTERN_MIME) as PatternId;
      if ((PATTERN_IDS as readonly string[]).includes(pattern)) {
        e.preventDefault();
        // D-16: dropped onto a port, or onto a node (its first open port the pattern fits).
        const hit = document.elementFromPoint(e.clientX, e.clientY);
        const port = hit?.closest<HTMLElement>('[data-port]')?.dataset.port;
        const node = hit?.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId;
        if (node) void dropPattern(pattern, node, port);
        else setError('Drop a failure pattern onto an open fail port');
        return;
      }
      const note = e.dataTransfer.getData(ANNOTATION_MIME) as AnnotationKind;
      if (note) {
        e.preventDefault();
        // A Note dropped on a node goes on that node.
        const hit = document.elementFromPoint(e.clientX, e.clientY);
        const on = hit?.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId;
        const at = screenToFlowPosition({ x: e.clientX, y: e.clientY });
        if (note === 'note' && on) void addAnnotation('note', undefined, on);
        else void addAnnotation(note, { x: Math.round(at.x), y: Math.round(at.y) });
        return;
      }
      const type = e.dataTransfer.getData(DRAG_MIME) as NodeType;
      const wire = dropWire.current;
      dropWire.current = null;
      setDropTarget(null);
      if (!type) return;
      e.preventDefault();
      // AFD-88: a step dropped on a wire goes into it (round 1: P1, W1); AFD-306: as the wire's +
      // puts it there, so the steps after it make room.
      if (wire && INSERTABLE.includes(type)) {
        insertOnWire(wire, type);
        return;
      }
      openQuickAdd({ type, position: screenToFlowPosition({ x: e.clientX, y: e.clientY }) });
    },
    [openQuickAdd, screenToFlowPosition, setError],
  );

  // Where Ctrl+V pastes (AFD-17): the pointer on the canvas, else the last click on it (Edit menu,
  // palette), else the middle of the view. The context menu's Paste here carries its own spot.
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const clickedAt = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    setPastePlace(() => {
      const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
      const middle =
        pane && pane.width > 0
          ? { x: pane.left + pane.width / 2, y: pane.top + pane.height / 2 }
          : undefined;
      const at = pointer.current ?? clickedAt.current ?? middle;
      if (!at) return undefined;
      const p = screenToFlowPosition(at);
      return { x: Math.round(p.x), y: Math.round(p.y) };
    });
    return () => setPastePlace(() => undefined);
  }, [screenToFlowPosition]);

  // The level's provider is keyed by level, so this is read once per level shown.
  // biome-ignore lint/correctness/useExhaustiveDependencies: read once, when the level opens
  const savedViewport = useMemo(() => keptViewport(level), []);

  // AFD-42: a level opens readable (core/view/fit) when its nodes and the measured pane are known;
  // a viewport the user left there wins. Fit View and the zoom controls still show all.
  // AFD-328: until the user moves the view, it is fitted again whenever the pane changes size (the
  // side panel's width read back, a banner shown or closed, a run's panel coming in), so the level
  // is never left half under a panel; Fit View hands the view back to this.
  const touched = useRef(!!savedViewport);
  const fitted = useRef('');
  const fittedAt = useRef(0);
  /** The pane a level is fitted in: what the caption over its top leaves free (AFD-601). */
  const clearPane = useCallback(
    () => ({ width: paneWidth, height: Math.max(1, paneHeight - caption.current) }),
    [paneWidth, paneHeight],
  );
  const belowCaption = useCallback(
    (v: Viewport): Viewport => ({ ...v, y: v.y + caption.current }),
    [],
  );
  /** Fit View (Shift+1, the menus): all of the level, and fitted again as the pane changes. */
  const refit = useCallback(() => {
    touched.current = false;
    fitted.current = `${paneWidth}x${paneHeight}`;
    // AFD-351: the level's own bounds (tied Notes where they show) in the whole pane.
    if (!contentBounds || paneWidth <= 0 || paneHeight <= 0) return void fitView(FULL_FIT);
    void setViewport(belowCaption(wholeViewport(contentBounds, clearPane())));
  }, [fitView, setViewport, contentBounds, paneWidth, paneHeight, clearPane, belowCaption]);
  const wrapper = useRef<HTMLDivElement>(null);
  // AFD-343: a note above the canvas closed (an import's or a sample's): the pane grows upwards,
  // and the steps stay where they were on screen instead of jumping up or being fitted again.
  // The same as a failure's bar goes between its reason alone and the whole of it, both ways.
  const paneAt = useRef<{
    top: number;
    width: number;
    height: number;
    bar?: DOMStringMap;
  } | null>(null);
  useLayoutEffect(() => {
    const top = wrapper.current?.getBoundingClientRect().top;
    if (top === undefined || paneWidth <= 0 || paneHeight <= 0) return;
    const before = paneAt.current;
    const shownBar = document.querySelector<HTMLElement>('[data-failure-bar]');
    const bar = shownBar ? { ...shownBar.dataset } : undefined;
    paneAt.current = { top, width: paneWidth, height: paneHeight, bar };
    if (!before) return;
    const up = before.top - top;
    const barResized =
      !!bar &&
      bar.failureBar === before.bar?.failureBar &&
      bar.failureSize !== before.bar?.failureSize;
    if (before.width !== paneWidth && !barResized) return;
    if (up === 0 || (up < 0 && !barResized)) return;
    if (Math.abs(paneHeight - before.height - up) > 1) return;
    const vp = getViewport();
    let y = vp.y + up;
    // The step just clicked is not left under the bar that comes back for it.
    const picked = up < 0 ? getInternalNode(useUi.getState().selection.node ?? '') : undefined;
    if (picked) {
      const at = picked.internals.positionAbsolute.y * vp.zoom;
      if (at + vp.y >= 0) y = Math.max(y, 8 - at);
    }
    // The steps stay where they are on screen, so the selected one needs no other move for this.
    if (barResized && before.width === paneWidth)
      paneSize.current = { width: paneWidth, height: paneHeight };
    void setViewport({ ...vp, y });
    if (before.width === paneWidth && fitted.current === `${before.width}x${before.height}`)
      fitted.current = `${paneWidth}x${paneHeight}`;
  }, [paneWidth, paneHeight, getViewport, setViewport, getInternalNode]);
  // AFD-601: Design has the palette beside the canvas, Code and Run do not: the canvas starts at
  // another place on the screen, and the steps stay where they were, there and back. Measured
  // just before the mode changes and corrected before the browser paints, so nothing jumps.
  const paneSize = useRef<{ width: number; height: number } | null>(null);
  const mode = useUi((s) => s.mode);
  const modeFrom = useRef<{ left: number; top: number } | null>(null);
  useLayoutEffect(
    () =>
      useUi.subscribe((s, before) => {
        if (s.mode !== before.mode)
          modeFrom.current ??= wrapper.current?.getBoundingClientRect() ?? null;
      }),
    [],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the mode is what moves the canvas
  useLayoutEffect(() => {
    const from = modeFrom.current;
    modeFrom.current = null;
    const el = wrapper.current;
    if (!from || !el || !paneAt.current) return;
    // A flow opening into a mode (a run opened from outside) is still being fitted.
    if (!touched.current && performance.now() - fittedAt.current < OPENING_MS) return;
    const to = el.getBoundingClientRect();
    const size = { width: el.offsetWidth, height: el.offsetHeight };
    // The other effects see the new size as the one the view is at: none fits or moves it again.
    paneAt.current = { ...paneAt.current, top: to.top, ...size };
    paneSize.current = size;
    fitted.current = `${size.width}x${size.height}`;
    if (from.left !== to.left || from.top !== to.top)
      void setViewport(sameScreenPlace(getViewport(), from, to));
  }, [mode, getViewport, setViewport]);
  // A level's kept view, from where its canvas started then to where it starts now.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the level opens
  useEffect(() => {
    const now = wrapper.current?.getBoundingClientRect();
    const left = savedViewport?.left;
    if (!savedViewport || !now || left === undefined || left === now.left) return;
    void setViewport(sameScreenPlace(savedViewport, { left, top: 0 }, { left: now.left, top: 0 }));
  }, []);
  /** React Flow has not measured the pane's new size yet: what needs it runs again once it has. */
  const paneStale = useCallback(() => {
    const el = wrapper.current;
    return !!el?.offsetWidth && (el.offsetWidth !== paneWidth || el.offsetHeight !== paneHeight);
  }, [paneWidth, paneHeight]);
  // AFS-148: the steps the view was fitted to. Another flow in their place (a sample opened, a
  // template started from) is fitted again, as a flow just opened.
  const fittedSteps = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (nodes.length === 0 || paneWidth <= 0 || paneHeight <= 0) return;
    const flowNodes = nodes.filter((n) => n.type === 'flow');
    const steps = new Set(flowNodes.map((n) => n.id));
    const kept = fittedSteps.current;
    const another = kept.size > 0 && ![...steps].some((id) => kept.has(id));
    fittedSteps.current = steps;
    if (another) {
      touched.current = false;
      fitted.current = '';
    }
    if (touched.current || paneStale()) return;
    const key = `${paneWidth}x${paneHeight}`;
    if (fitted.current === key) return;
    fitted.current = key;
    fittedAt.current ||= performance.now();
    const top = flowNodes.reduce<CanvasNode | undefined>(
      (a, n) => (!a || n.position.y < a.position.y ? n : a),
      undefined,
    );
    // AFS-148: a Note on a step is placed relative to it: React Flow's bounds of the nodes as given
    // would put it near the origin. The level's own bounds have every annotation where it shows.
    const loose = getNodesBounds(nodes.filter((n) => !n.parentId));
    const bounds = contentBounds ? union(loose, contentBounds) : loose;
    // An empty level opens with its card in view too (AFD-48).
    const shown = cardAt ? union(bounds, cardAt) : bounds;
    // AFD-351: in a web page a level opens whole as Fit View shows it, while that is legible.
    const whole = inVsCode() ? undefined : wholeViewport(shown, clearPane());
    void setViewport(
      belowCaption(
        whole && whole.zoom >= PAGE_FIT_ZOOM
          ? whole
          : readableViewport(
              shown,
              // AFD-328: clear of the zoom controls at the right.
              { width: Math.max(1, paneWidth - CONTROLS_ROOM), height: clearPane().height },
              top ? top.position.x + (top.width ?? 0) / 2 : undefined,
              inVsCode() ? READABLE_ZOOM : PAGE_FIT_ZOOM,
            ),
      ),
    );
  }, [
    nodes,
    paneWidth,
    paneHeight,
    setViewport,
    cardAt,
    contentBounds,
    clearPane,
    belowCaption,
    paneStale,
  ]);

  // AFD-328: Tidy Up lays the level out again; the view then shows all of it.
  const tidied = useUi((s) => s.tidyNonce);
  const tidiedSeen = useRef(tidied);
  // The level's bounds when Tidy Up was asked for: the new layout arrives as other bounds.
  const tidyFrom = useRef<string | null>(null);
  const tidyBounds = contentBounds ? JSON.stringify(contentBounds) : '';
  useEffect(() => {
    if (tidiedSeen.current === tidied) return;
    tidiedSeen.current = tidied;
    tidyFrom.current = tidyBounds;
  }, [tidied, tidyBounds]);
  useEffect(() => {
    if (tidyFrom.current === null || tidyFrom.current === tidyBounds) return;
    // After React Flow has the new positions (its nodes follow ours one render later).
    const t = setTimeout(() => {
      tidyFrom.current = null;
      refit();
    }, 50);
    return () => clearTimeout(t);
  }, [tidyBounds, refit]);

  // AFD-328: a node just added comes into view, clear of the zoom controls, at the zoom it is at.
  const shown = useUi((s) => s.bringIntoView);
  useEffect(() => {
    // AFS-148: a Note just added too (it was left under the side panel).
    const v = shown
      ? (view.nodes.find((n) => n.node.id === shown) ??
        view.annotations.find((a) => a.annotation.id === shown))
      : undefined;
    if (!v || paneWidth <= 0 || paneHeight <= 0) return;
    useUi.setState({ bringIntoView: null });
    const vp = getViewport();
    const to = panInto({ x: v.position.x, y: v.position.y, width: v.width, height: v.height }, vp, {
      width: paneWidth - CONTROLS_ROOM,
      height: paneHeight,
    });
    if (to) {
      touched.current = true;
      void setViewport(to, { duration: 200 });
    }
  }, [shown, view.nodes, view.annotations, paneWidth, paneHeight, getViewport, setViewport]);

  // AFD-360 (b8.15): a moved view is not fitted again when the pane changes size; the selected
  // step, in view before, is kept clear of the zoom controls (the side panel opening narrows the
  // pane under it).
  useEffect(() => {
    const before = paneSize.current;
    if (paneWidth <= 0 || paneHeight <= 0 || paneStale()) return;
    paneSize.current = { width: paneWidth, height: paneHeight };
    if (!before || (before.width === paneWidth && before.height === paneHeight)) return;
    if (!touched.current || !selection.node) return;
    const v = view.nodes.find((n) => n.node.id === selection.node);
    if (!v) return;
    const to = clearAfterResize(
      { x: v.position.x, y: v.position.y, width: v.width, height: v.height },
      getViewport(),
      before,
      { width: paneWidth, height: paneHeight },
    );
    if (to) void setViewport(to, { duration: 200 });
  }, [paneWidth, paneHeight, selection.node, view.nodes, getViewport, setViewport, paneStale]);

  // A node shown from elsewhere (find, the failed steps, the banner's Show; AFD-48) comes to the
  // middle once its level is drawn, after the opening fit, at 100% or closer.
  useEffect(() => {
    if (!centerOn || paneWidth <= 0 || paneHeight <= 0) return;
    const v =
      view.nodes.find((n) => n.node.id === centerOn) ??
      view.annotations.find((a) => a.annotation.id === centerOn);
    if (!v) return;
    useUi.setState({ centerOn: null });
    touched.current = true;
    void setCenter(v.position.x + v.width / 2, v.position.y + v.height / 2, {
      zoom: Math.max(getViewport().zoom, 1),
    });
  }, [centerOn, view.nodes, view.annotations, paneWidth, paneHeight, setCenter, getViewport]);

  // Keys that need the level's geometry (AFD-47), unless a field, menu or dialog has the focus:
  // Enter opens a selected subflow (04 §8) or moves into a node's Details, Shift+1 fits the level.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      // A chip field is contenteditable: Shift+1 there types `!` (AFD-222).
      if (
        t?.closest(
          'input, textarea, select, button, [contenteditable="true"], [role="menu"], [role="dialog"]',
        )
      )
        return;
      if (e.key === 'Enter' && !e.shiftKey) {
        const sel = useUi.getState().selection;
        const note = !sel.node && sel.annotations?.length === 1 ? sel.annotations[0] : undefined;
        if (note && editable) {
          e.preventDefault();
          editAnnotation(note);
          return;
        }
        const n = view.nodes.find((v) => v.node.id === sel.node)?.node;
        if (!n) return;
        e.preventDefault();
        if (n.type === 'subflow') setLevel(n.id);
        // After the panel shows the node: its open tab takes the focus, Tab goes on to the fields.
        else
          setTimeout(() =>
            document
              .querySelector<HTMLElement>(
                '[role="tablist"][aria-label="Details"] [aria-selected="true"]',
              )
              ?.focus(),
          );
      } else if (e.shiftKey && e.code === 'Digit1') {
        e.preventDefault();
        refit();
      } else if (e.shiftKey && e.code === 'Digit2') {
        e.preventDefault();
        useUi.getState().zoomToSelection();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view.nodes, setLevel, refit, editable]);

  // AFD-238: Zoom to Selection (Shift+2, the menus): the selected steps and annotations fill the
  // view, no closer than 150%.
  const zoomNonce = useUi((s) => s.zoomNonce);
  const zoomed = useRef(zoomNonce);
  useEffect(() => {
    if (zoomed.current === zoomNonce) return;
    zoomed.current = zoomNonce;
    const sel = useUi.getState().selection;
    const ids = [...(sel.nodes ?? (sel.node ? [sel.node] : [])), ...(sel.annotations ?? [])];
    if (ids.length === 0) return;
    touched.current = true;
    void fitView({ nodes: ids.map((id) => ({ id })), padding: 0.25, maxZoom: 1.5, duration: 200 });
  }, [zoomNonce, fitView]);

  // Picking a node with the keyboard (AFD-47): Tab or the arrow keys walk the nodes the pick can
  // choose, Enter or Space wires the one shown. Captured before React Flow, which would otherwise
  // move a focused node with the arrows. Fields, menus and dialogs keep their keys.
  const candidates = useMemo(() => {
    const pick = useUi.getState().pick;
    return picking && pick && model
      ? pickCandidates(model, view.nodes, { mode: pick.mode, node: pick.ref.node })
      : [];
  }, [picking, model, view.nodes]);
  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (
        t?.closest(
          'input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"]',
        )
      )
        return;
      const ui = useUi.getState();
      const back = (e.key === 'Tab' && e.shiftKey) || e.key === 'ArrowUp' || e.key === 'ArrowLeft';
      const on =
        (e.key === 'Tab' && !e.shiftKey) || e.key === 'ArrowDown' || e.key === 'ArrowRight';
      if (back || on) {
        const next = stepPick(candidates, ui.pickAt, back ? -1 : 1);
        if (!next) return;
        e.preventDefault();
        e.stopPropagation();
        ui.setPickAt(next);
      } else if ((e.key === 'Enter' || e.key === ' ') && ui.pickAt) {
        e.preventDefault();
        e.stopPropagation();
        void completePick(ui.pickAt);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [picking, candidates]);
  // The node a keyboard pick shows comes into view when it is outside.
  useEffect(() => {
    const v = pickAt ? view.nodes.find((n) => n.node.id === pickAt) : undefined;
    if (!v || paneWidth <= 0) return;
    const { x, y, zoom } = getViewport();
    const left = v.position.x * zoom + x;
    const top = v.position.y * zoom + y;
    if (
      left >= 0 &&
      top >= 0 &&
      left + v.width * zoom <= paneWidth &&
      top + v.height * zoom <= paneHeight
    )
      return;
    touched.current = true;
    void setCenter(v.position.x + v.width / 2, v.position.y + v.height / 2, { zoom });
  }, [pickAt, view.nodes, paneWidth, paneHeight, getViewport, setCenter]);

  // The one whose title or text is being typed stays drawn out of view (React Flow does not cull a
  // node marked as dragged): culled, it took the typing with it, and the next keys were the canvas's.
  const typing = useUi((s) => s.renaming ?? s.editingAnnotation);
  const kept = useMemo(
    () => (typing ? nodes.map((n) => (n.id === typing ? { ...n, dragging: true } : n)) : nodes),
    [nodes, typing],
  );
  const wheelZooms = useWheelZoom(wrapper);
  const canvas = (
    <ReactFlow<CanvasNode>
      ref={wrapper}
      nodes={kept}
      edges={allEdges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      onNodesChange={onNodesChange}
      onEdgesChange={(changes: EdgeChange[]) => {
        const picked = changes.filter((c) => c.type === 'select');
        // A box drawn with Shift takes the wires of its steps too, after the steps: one of them
        // selected here would take the place of the steps.
        const boxed = flowStore.getState().userSelectionActive;
        const on = boxed ? undefined : picked.findLast((c) => c.selected);
        const current = useUi.getState().selection;
        if (on) {
          if (current.edge !== on.id) select({ edge: on.id });
        } else if (current.edge && picked.some((c) => c.id === current.edge)) {
          select({});
        }
      }}
      onEdgeMouseEnter={(_e, edge) => hoverWire(edge.id)}
      onEdgeMouseLeave={() => hoverWire(null)}
      onNodeDragStart={onNodeDragStart}
      onNodeDrag={onNodeDrag}
      onNodeDragStop={onNodeDragStop}
      onConnect={onConnect}
      onConnectStart={() => {
        setConnecting(true);
        useUi.getState().setPreview(null);
      }}
      onConnectEnd={onConnectEnd}
      // AFD-233: a wire's end drags to another port. The drop is read here, not by React Flow,
      // whose own check refuses an output as the place a wire can be let go.
      onReconnect={NO_RECONNECT}
      onReconnectStart={(_e, _edge, fixed) => {
        reconnect.current = true;
        setReconnecting(fixed === 'target' ? 'source' : 'target');
      }}
      onReconnectEnd={(e, edge, fixed) => {
        reconnect.current = false;
        setReconnecting(null);
        const point = 'changedTouches' in e ? e.changedTouches[0] : e;
        if (!point) return;
        const hit = document.elementFromPoint(point.clientX, point.clientY);
        // Let go outside the canvas, or on the subflow's frame: the wire stays as it was.
        if (!hit?.closest('.react-flow') || hit.closest('.react-flow__node-boundary')) return;
        if (hit.closest('.react-flow__panel, .react-flow__minimap, .react-flow__controls')) return;
        // A slip of a few pixels ends on the wire itself: not a disconnect.
        if (hit.closest<HTMLElement>('.react-flow__edge')?.dataset.id === edge.id) return;
        const node = hit.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId;
        const port = hit.closest<HTMLElement>('[data-port]')?.dataset.port;
        void dropWireEnd(
          edge.id,
          fixed === 'target' ? 'source' : 'target',
          node ? { node, ...(port ? { port } : {}) } : null,
        );
      }}
      reconnectRadius={9}
      connectOnClick={false}
      connectionDragThreshold={4}
      onNodeClick={(_e, n) => {
        if (picking && n.type === 'flow') void completePick(n.id);
      }}
      onNodeMouseEnter={(e, n) => {
        if (n.type !== 'flow' || !hasPreview(n.data.view.node)) return;
        const r = (e.currentTarget as Element).getBoundingClientRect();
        useUi
          .getState()
          .hoverNode(n.id, { left: r.left, right: r.right, top: r.top, bottom: r.bottom });
      }}
      onNodeMouseLeave={() => useUi.getState().hoverNode(null)}
      onNodeDoubleClick={(e, n) => {
        // AFD-237: a double-click on the title renames; elsewhere on a subflow it opens it.
        if (n.type === 'flow' && editable && (e.target as Element).closest?.('.afd-node-title'))
          rename(n.id);
        else if (n.type === 'flow' && n.data.view.node.type === 'subflow') setLevel(n.id);
        if (n.type === 'annotation' && editable) editAnnotation(n.id);
      }}
      zoomOnDoubleClick={false}
      // AFD-232: a double-click on empty canvas adds a node there.
      onDoubleClick={(e) => {
        if (!editable || !(e.target as Element).classList?.contains('react-flow__pane')) return;
        openQuickAdd({
          type: 'task',
          position: screenToFlowPosition({ x: e.clientX, y: e.clientY }),
        });
      }}
      onPaneClick={(e) => {
        clickedAt.current = { x: e.clientX, y: e.clientY };
        if (picking) setPick(null);
      }}
      // A right-click selects the node under it, unless that node is part of the selected group;
      // the menu acts on what is selected. On a port, the port menu opens instead.
      onNodeContextMenu={(e, n) => {
        if (n.type === 'annotation') {
          const current = useUi.getState().selection;
          if (!current.annotations?.includes(n.id)) select({ annotations: [n.id] });
          openMenu(e, { kind: 'annotation', id: n.id });
          return;
        }
        if (n.type !== 'flow') {
          openMenu(e, { kind: 'pane' });
          return;
        }
        const port = (e.target as Element).closest?.<HTMLElement>('[data-port]')?.dataset.port;
        if (port && !readOnly) {
          e.preventDefault();
          openPortMenu({ ref: { node: n.id, port }, x: e.clientX, y: e.clientY });
          return;
        }
        const current = useUi.getState().selection;
        if (current.nodes?.includes(n.id) && current.nodes.length > 1) {
          openMenu(e, { kind: 'nodes', ids: current.nodes });
          return;
        }
        // AFD-404: the menu first, so selecting for it does not unfold a side panel folded for a
        // narrow page (that is for a step clicked to see it).
        openMenu(e, { kind: 'node', id: n.id });
        if (current.node !== n.id) select({ node: n.id });
      }}
      onSelectionContextMenu={(e, picked) => {
        const ids = picked.filter((n) => n.type === 'flow').map((n) => n.id);
        const notes = picked.filter((n) => n.type === 'annotation').map((n) => n.id);
        const one = ids[0];
        openMenu(
          e,
          ids.length > 1 || (one && notes.length)
            ? { kind: 'nodes', ids, ...(notes.length ? { annotations: notes } : {}) }
            : one
              ? { kind: 'node', id: one }
              : notes.length > 1
                ? { kind: 'annotations', ids: notes }
                : notes[0]
                  ? { kind: 'annotation', id: notes[0] }
                  : { kind: 'pane' },
        );
      }}
      onEdgeContextMenu={(e, edge) => {
        if (edge.className?.includes('afd-data-edge')) {
          openMenu(e, { kind: 'pane' });
          return;
        }
        if (useUi.getState().selection.edge !== edge.id) select({ edge: edge.id });
        openMenu(e, boundaryWire(edge.id) ?? { kind: 'edge', id: edge.id });
      }}
      onPaneContextMenu={(e) => openMenu(e, { kind: 'pane' })}
      onKeyDownCapture={(e) => {
        // Alt+Arrow and Ctrl/Cmd+Arrow belong to the designer (Alt+Up: parent level; AFD-238:
        // along a wire), not to React Flow's nudge.
        if (!e.key.startsWith('Arrow') || !(e.altKey || e.ctrlKey || e.metaKey)) return;
        if ((e.target as Element).closest?.('input, textarea, [contenteditable="true"]')) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.altKey) {
          if (e.key === 'ArrowUp') upLevel();
        } else followWire(e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? 'up' : 'down');
      }}
      onKeyDown={onNudge}
      onMoveStart={(e) => {
        // A pan or zoom of the user's own (code moves have no event): the view is theirs now.
        useUi.getState().setPreview(null);
        // AFD-387: a code move keeps the menus. In a web page the right-click's selection unfolds
        // the side panel, and the fit that follows closed the menu it had just opened.
        if (!e) return;
        touched.current = true;
        openPortMenu(null);
        useUi.getState().openContextMenu(null);
      }}
      className={[
        connecting && reconnecting !== 'source' ? 'afd-connecting' : '',
        reconnecting === 'source' ? 'afd-reconnect-source' : '',
        picking ? 'afd-picking' : '',
        dimNotes ? 'afd-dim-annotations' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      zIndexMode="manual"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(DRAG_MIME) && !readOnly) {
          const hit = document.elementFromPoint(e.clientX, e.clientY);
          const id = hit?.closest<HTMLElement>('.react-flow__edge')?.dataset.id ?? null;
          const wire = id && view.edges.some((w) => w.id === id) ? id : null;
          if (wire !== dropWire.current) {
            dropWire.current = wire;
            setDropTarget(wire);
          }
        }
        if (
          e.dataTransfer.types.includes(DRAG_MIME) ||
          e.dataTransfer.types.includes(PATTERN_MIME) ||
          e.dataTransfer.types.includes(ANNOTATION_MIME)
        )
          e.preventDefault();
      }}
      onDrop={onDrop}
      onMouseMove={(e) => {
        pointer.current = { x: e.clientX, y: e.clientY };
      }}
      onMouseLeave={() => {
        pointer.current = null;
      }}
      onMoveEnd={(_e, viewport) =>
        keepViewport(level, {
          ...viewport,
          left: wrapper.current?.getBoundingClientRect().left,
        })
      }
      isValidConnection={(c) => c.source !== c.target}
      nodesConnectable={!readOnly && !handWritten}
      nodesDraggable={!readOnly && !handWritten}
      // Delete and Backspace are the designer's (keyboard.ts): the selection in one command.
      deleteKeyCode={null}
      onlyRenderVisibleElements={cull && !testMode}
      defaultViewport={savedViewport}
      // AFD-328: in a viewer inside a web page the wheel scrolls the page, as the page's own
      // content does, until the canvas is clicked or focused; Ctrl+wheel (and a pinch) zooms.
      zoomOnScroll={wheelZooms}
      preventScrolling={wheelZooms}
      style={{ '--afd-caption-height': `${captionHeight}px` } as CSSProperties}
      fitViewOptions={FULL_FIT}
      minZoom={0.2}
      maxZoom={2}
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={16} size={1} />
      {/* A first flow grows down from the top: the bottom left is where it leaves room. */}
      <Panel position="bottom-left">
        <FirstFlow />
      </Panel>
      <Panel position="top-right">
        <FindBar />
      </Panel>
      {cardAt ? (
        <ViewportPortal>
          <EmptyLevel at={cardAt} />
        </ViewportPortal>
      ) : null}
      {guide ? (
        <ViewportPortal>
          <DragGuides guide={guide} />
        </ViewportPortal>
      ) : null}
      <Controls
        showInteractive={false}
        position="bottom-right"
        fitViewOptions={FULL_FIT}
        // AFD-351: after React Flow's own fit, the level as large as the pane allows (refit).
        onFitView={refit}
      >
        {/* AFD-294: Tidy Up at hand, where the level can be changed. */}
        {editable ? (
          <ControlButton
            onClick={() => useUi.getState().tidyUp(level)}
            aria-label="Tidy Up"
            title="Tidy Up: lay out the whole level again"
          >
            <span className="codicon codicon-layout" aria-hidden="true" />
          </ControlButton>
        ) : null}
        {/* AFD-294: stepped or curved wires; kept as the user's setting. */}
        <ControlButton
          onClick={() => {
            const next = wireStyle === 'curved' ? 'stepped' : 'curved';
            useUi.getState().setWireStyle(next);
            send({ type: 'setWireStyle', style: next });
          }}
          aria-label={wireStyle === 'curved' ? 'Stepped Wires' : 'Curved Wires'}
          title={
            wireStyle === 'curved'
              ? 'Stepped wires: right angles, as before'
              : 'Curved wires: round curves from port to port'
          }
        >
          <span
            className={`codicon ${wireStyle === 'curved' ? 'codicon-symbol-structure' : 'codicon-pulse'}`}
            aria-hidden="true"
          />
        </ControlButton>
        {partly && !corner ? (
          <ControlButton
            onClick={() => askMini(!miniAsked)}
            aria-label={miniAsked ? 'Hide Mini Map' : 'Show Mini Map'}
            title={miniAsked ? 'Hide Mini Map' : 'Show Mini Map: it would cover something here'}
          >
            <span className="codicon codicon-map" aria-hidden="true" />
          </ControlButton>
        ) : null}
      </Controls>
      {partly && (corner || miniAsked) ? (
        <MiniMap
          position={corner ?? (checklist ? 'top-right' : 'bottom-left')}
          pannable
          zoomable
          ariaLabel="Mini map of the level"
          className="afd-minimap"
          style={{ width: 160, height: 110 }}
          bgColor="var(--afd-minimap-bg)"
          maskColor="var(--afd-minimap-mask)"
          nodeColor={(n) => {
            const kind = miniKind(n);
            return n.type === 'boundary' || (kind && kind !== 'note')
              ? 'transparent'
              : kind
                ? 'var(--afd-note-yellow)'
                : 'var(--afd-minimap-node)';
          }}
          nodeStrokeColor={(n) =>
            n.type === 'boundary' || miniKind(n) === 'section'
              ? 'var(--afd-neutral)'
              : 'transparent'
          }
          nodeBorderRadius={4}
        />
      ) : null}
    </ReactFlow>
  );
  return (
    <WireHover.Provider value={hoverWire}>
      <NodeBoxes.Provider value={boxes}>
        <WireLanes.Provider value={lanes}>{canvas}</WireLanes.Provider>
      </NodeBoxes.Provider>
    </WireHover.Provider>
  );
}

/** AFD-88: the lines a dragged step shares with others, and a mark when its gaps are even. */
function DragGuides({ guide }: { guide: Guides & { box: ArrangeBox } }) {
  const { box } = guide;
  const reach = 2000;
  return (
    <div className="afd-guides" aria-hidden="true" data-guides={guide.xs.length + guide.ys.length}>
      {guide.xs.map((x) => (
        <div
          key={`x${x}`}
          className="afd-guide v"
          style={{ left: x, top: box.y - reach, height: 2 * reach }}
        />
      ))}
      {guide.ys.map((y) => (
        <div
          key={`y${y}`}
          className="afd-guide h"
          style={{ top: y, left: box.x - reach, width: 2 * reach }}
        />
      ))}
      {guide.even ? (
        <div
          className="afd-guide-even"
          data-even={guide.even}
          style={
            guide.even === 'vertical'
              ? { left: box.x + box.width + 8, top: box.y + box.height / 2 - 9 }
              : { left: box.x + box.width / 2 - 30, top: box.y + box.height + 6 }
          }
        >
          even gaps
        </div>
      ) : null}
    </div>
  );
}
