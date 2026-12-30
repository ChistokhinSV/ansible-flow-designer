// Top-down layered layout with ELK, run in the host (5–15 nodes per level: milliseconds, no worker;
// `lighterLevel` keeps a level of hundreds near a second).
import type ELK from 'elkjs/lib/elk.bundled.js';
import { kindOf } from '../core/flow/annotations';
import { annotationSize, nodeSize } from '../core/flow/geometry';
import { portOffsets } from '../core/flow/levelView';
import { buildModel, type FlowModel, type Level } from '../core/flow/model';
import type { PortSide } from '../core/flow/ports';
import type { Edge, FlowDocument, FlowNode, Layout, Position, Ulid } from '../core/flow/types';

// ELK is three quarters of the host code (about 160 ms to load). It loads at the first layout, not
// at activation; the build ships it as dist/elk.js next to the extension (scripts/build.mjs).
let engine: Promise<InstanceType<typeof ELK>> | undefined;
function elk(): Promise<InstanceType<typeof ELK>> {
  engine ??= import('elkjs/lib/elk.bundled.js').then((m) => new m.default());
  return engine;
}

/** Top to bottom (the default) or left to right: the user setting `afd.canvas.direction` (AFD-42). */
export type LayoutDirection = 'TB' | 'LR';

const OPTIONS = {
  'elk.algorithm': 'layered',
  'elk.layered.spacing.nodeNodeBetweenLayers': '56',
  'elk.spacing.nodeNode': '48',
  // AFD-192: room between a wire and a node it passes (ELK's default is 10). A step fed from a
  // right side port lines up beside the wire of the column it leaves; at 10 the wire's label
  // (`failed_hosts`, 80 px) then lay on the column's nodes.
  'elk.spacing.edgeNode': '40',
  'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
  'elk.edgeRouting': 'ORTHOGONAL',
};

/** Room right of a node for a right side port's name, past ELK's spacing between nodes. */
const LABEL_ROOM = 56;

const SIDE: Record<PortSide, string> = {
  top: 'NORTH',
  bottom: 'SOUTH',
  right: 'EAST',
  left: 'WEST',
};

const portId = (node: Ulid, port: string) => `${node}:${port}`;

/**
 * A node for ELK with its ports where the canvas draws them (AFD-192). Without ports ELK invented
 * one bottom port per wire, in wire order: a decision's `true` target could land under the canvas's
 * `false` handle (the two labels then shared one gap), and a step fed by `failed_hosts` (a right
 * side port) could land left of the column it handles, its wires across that column.
 */
function elkNode(n: FlowNode, room: Room = NO_ROOM) {
  const size = nodeSize(n.type);
  const width = size.width + room.left + room.right;
  const height = size.height + room.top + room.bottom;
  const ports = portOffsets(n).map((p) => {
    const across = p.side === 'top' || p.side === 'bottom';
    const along = Math.round((across ? size.width : size.height) * p.offset);
    // On the edge of the box ELK places (the node and its Notes), level with the node's port.
    return {
      id: portId(n.id, p.name),
      x: across ? room.left + along : p.side === 'right' ? width : 0,
      y: across ? (p.side === 'bottom' ? height : 0) : room.top + along,
      width: 0,
      height: 0,
      // AFD-380: the canvas writes a right side port's name right of the node (`failed_hosts`,
      // `unreachable`): as a label here ELK keeps that room clear. A node placed beside it (a
      // Stopped end) had only the 48 px between nodes, and the names ran into its border.
      ...(p.side === 'right' ? { labels: [{ text: p.name, width: LABEL_ROOM, height: 13 }] } : {}),
      layoutOptions: { 'elk.port.side': SIDE[p.side] },
    };
  });
  return {
    id: n.id,
    width,
    height,
    ports,
    layoutOptions: { 'elk.portConstraints': 'FIXED_POS', 'elk.portLabels.placement': 'OUTSIDE' },
  };
}

/** Room a node's tied Notes take round it, past each of its edges. */
interface Room {
  left: number;
  right: number;
  top: number;
  bottom: number;
}
const NO_ROOM: Room = { left: 0, right: 0, top: 0, bottom: 0 };

/**
 * AFD-351: Notes tied to a node keep their offset from it, so Tidy Up lays out the node and its
 * Notes as one box. Laid out as the node alone, a Note left or right of it landed on the next
 * step of the layer (a Note on Start and on the Pre-checks title).
 */
function noteRoom(level: Pick<Level, 'annotations'>, nodes: readonly FlowNode[]): Map<Ulid, Room> {
  const sizes = new Map(nodes.map((n) => [n.id, nodeSize(n.type)]));
  const out = new Map<Ulid, Room>();
  for (const a of level.annotations ?? []) {
    if (!a || typeof a !== 'object' || kindOf(a) !== 'note' || !a.on) continue;
    const size = sizes.get(a.on);
    if (!size) continue;
    const x = Number(a.x) || 0;
    const y = Number(a.y) || 0;
    const note = annotationSize(a);
    const room = out.get(a.on) ?? { ...NO_ROOM };
    room.left = Math.max(room.left, -x);
    room.top = Math.max(room.top, -y);
    room.right = Math.max(room.right, x + note.width - size.width);
    room.bottom = Math.max(room.bottom, y + note.height - size.height);
    out.set(a.on, room);
  }
  return out;
}

/** Layers all wires of a level may cross together: about a second of layout. */
const MAX_CROSSED = 1000;

/**
 * A level as it is laid out. ELK's time grows with how many layers the wires cross: 120 steps in a
 * row, each with its failure wire to one end, took it 6 s and 230 steps 20 s, where 230 steps
 * without those wires took half a second. So a level whose wires cross many layers is laid out
 * without its longest ones; the canvas draws every wire all the same. It goes by the flow alone,
 * never by the clock: the same flow is laid out the same way each time.
 */
export function lighterLevel(level: Level): Level {
  const ids = new Set(level.nodes.filter((n) => n?.id).map((n) => n.id));
  const edges = level.edges.filter(
    (e) => e && ids.has(e.from?.node) && ids.has(e.to?.node) && e.from.node !== e.to.node,
  );
  const out = new Map<Ulid, Edge[]>();
  const into = new Map<Ulid, number>();
  for (const e of edges) {
    const from = out.get(e.from.node);
    if (from) from.push(e);
    else out.set(e.from.node, [e]);
    into.set(e.to.node, (into.get(e.to.node) ?? 0) + 1);
  }
  // Each step a layer below the lowest one that leads to it.
  const layer = new Map<Ulid, number>();
  const waits = new Map(into);
  const ready = [...ids].filter((id) => !into.has(id));
  for (const id of ready) layer.set(id, 0);
  for (const id of ready)
    for (const e of out.get(id) ?? []) {
      const to = e.to.node;
      layer.set(to, Math.max(layer.get(to) ?? 0, (layer.get(id) ?? 0) + 1));
      const left = (waits.get(to) ?? 0) - 1;
      waits.set(to, left);
      if (left === 0) ready.push(to);
    }
  const crossed = (e: Edge) =>
    Math.max(1, (layer.get(e.to.node) ?? 0) - (layer.get(e.from.node) ?? 0));
  let sum = edges.reduce((n, e) => n + crossed(e), 0);
  if (sum <= MAX_CROSSED) return level;
  const dropped = new Set<Edge>();
  for (const e of [...edges].sort((a, b) => crossed(b) - crossed(a))) {
    if (sum <= MAX_CROSSED || crossed(e) === 1) break;
    // Every step keeps its shortest wire: it stands below what leads to it.
    const left = into.get(e.to.node) ?? 0;
    if (left < 2) continue;
    into.set(e.to.node, left - 1);
    dropped.add(e);
    sum -= crossed(e);
  }
  return { ...level, edges: level.edges.filter((e) => !dropped.has(e)) };
}

/**
 * Positions for every node of a level. Wires run port to port. Model order
 * (`considerModelOrder`) and straightness priority on main outputs were tried for AFD-192: both
 * gave more crossings on the fixtures, so ELK orders the layers by crossings alone.
 */
export async function layoutLevel(
  given: Level,
  direction: LayoutDirection = 'TB',
): Promise<Record<Ulid, Position>> {
  const level = lighterLevel(given);
  const nodes = level.nodes.filter((n) => n?.id);
  const rooms = noteRoom(level, nodes);
  const children = nodes.map((n) => elkNode(n, rooms.get(n.id)));
  const ports = new Set(children.flatMap((c) => c.ports.map((p) => p.id)));
  const ids = new Set(nodes.map((n) => n.id));
  // A wire on a port the node does not have (the validator reports it) ends at the node itself.
  const end = (r: { node: Ulid; port: string }) =>
    ports.has(portId(r.node, r.port)) ? portId(r.node, r.port) : r.node;
  const graph = await (await elk()).layout({
    id: level.id,
    layoutOptions: { ...OPTIONS, 'elk.direction': direction === 'LR' ? 'RIGHT' : 'DOWN' },
    children,
    edges: level.edges
      .filter((e) => e && ids.has(e.from?.node) && ids.has(e.to?.node))
      .map((e) => ({ id: e.id, sources: [end(e.from)], targets: [end(e.to)] })),
  });
  const out: Record<Ulid, Position> = {};
  for (const c of graph.children ?? []) {
    const room = rooms.get(c.id) ?? NO_ROOM;
    out[c.id] = { x: Math.round((c.x ?? 0) + room.left), y: Math.round((c.y ?? 0) + room.top) };
  }
  return out;
}

/** ELK positions for every level of a new document, in the one flat layout map (ADR-0002). */
export async function layoutAll(doc: FlowDocument): Promise<void> {
  const layout: Layout = {};
  for (const level of buildModel(doc).levels.values())
    Object.assign(layout, await layoutLevel(level));
  doc.layout = layout;
}

/**
 * In-memory positions for nodes the layout block does not place (ADR-0002). With no stored
 * positions at all the level gets a full ELK layout. Otherwise (AFD-23) the missing nodes keep
 * ELK's shape around the placed ones: each goes where ELK puts it relative to a placed neighbour
 * (its predecessor first), else by the placed nodes' median shift, and moves right while it would
 * overlap a node. Before, each missing node went straight below its predecessor, so a flow with
 * only Start and Done placed (the New Flow template) and everything else added by an AI agent
 * stood in one column, siblings on top of each other.
 */
export async function autoPositions(
  level: Level,
  layout: Layout | undefined,
  direction: LayoutDirection = 'TB',
): Promise<Record<Ulid, Position>> {
  const placed = new Map<Ulid, Position>();
  for (const n of level.nodes) {
    const p = n && layout?.[n.id];
    if (p && typeof p.x === 'number' && typeof p.y === 'number') placed.set(n.id, p);
  }
  const missing = level.nodes.filter((n) => n?.id && !placed.has(n.id));
  if (missing.length === 0) return {};
  const elkAt = await layoutLevel(level, direction);
  if (placed.size === 0) return elkAt;

  const out: Record<Ulid, Position> = {};
  const known = (id: Ulid) => placed.get(id) ?? out[id];
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;
  const shifts = [...placed].flatMap(([id, p]) => {
    const e = elkAt[id];
    return e ? [{ x: p.x - e.x, y: p.y - e.y }] : [];
  });
  const shift = { x: median(shifts.map((s) => s.x)), y: median(shifts.map((s) => s.y)) };
  const type = new Map(level.nodes.filter((n) => n?.id).map((n) => [n.id, n.type]));
  const boxes = [...placed].map(([id, p]) => ({ ...p, ...nodeSize(type.get(id) ?? 'task') }));
  const overlaps = (p: Position, size: { width: number; height: number }) =>
    boxes.some(
      (b) =>
        p.x < b.x + b.width + GAP &&
        p.x + size.width + GAP > b.x &&
        p.y < b.y + b.height + GAP &&
        p.y + size.height + GAP > b.y,
    );
  // Top-down in ELK's order, so a predecessor is placed before the nodes below it.
  const order = [...missing].sort(
    (a, b) =>
      (elkAt[a.id]?.y ?? 0) - (elkAt[b.id]?.y ?? 0) ||
      (elkAt[a.id]?.x ?? 0) - (elkAt[b.id]?.x ?? 0),
  );
  for (const n of order) {
    const e = elkAt[n.id] ?? { x: 0, y: 0 };
    const anchor =
      level.edges.find((w) => w?.to?.node === n.id && known(w.from?.node))?.from.node ??
      level.edges.find((w) => w?.from?.node === n.id && known(w.to?.node))?.to.node;
    const a = anchor ? known(anchor) : undefined;
    const ea = anchor ? elkAt[anchor] : undefined;
    const size = nodeSize(n.type);
    const p =
      a && ea
        ? { x: a.x + e.x - ea.x, y: a.y + e.y - ea.y }
        : { x: e.x + shift.x, y: e.y + shift.y };
    for (let i = 0; i < 40 && overlaps(p, size); i++) p.x += size.width + GAP * 2;
    const at = { x: Math.round(p.x), y: Math.round(p.y) };
    out[n.id] = at;
    boxes.push({ ...at, ...size });
  }
  return out;
}

/** Room kept between an auto-placed node and its neighbours. */
const GAP = 24;

/** Where the New Flow template put Start and Done until AFD-23. */
const TEMPLATE: Partial<Record<string, Position>> = {
  start: { x: 0, y: 0 },
  end: { x: 36, y: 160 },
};

/**
 * The layout the canvas shows (AFD-23): the stored one, except that a level whose only positions
 * are the New Flow template's (Start at 0,0 and Done at 36,160), while it has other nodes, is shown
 * with a full auto-layout. Flows made before AFD-23 and then filled by an AI agent look like that.
 * The shown positions are written on the first move or Tidy up, like any auto position.
 */
export function shownLayout(model: FlowModel): Layout | undefined {
  const layout = model.doc.layout;
  if (!layout) return layout;
  let out: Layout | undefined;
  for (const level of model.levels.values()) {
    const nodes = level.nodes.filter((n) => n?.id);
    const placed = nodes.filter((n) => layout[n.id]);
    if (nodes.length <= 2 || placed.length !== 2) continue;
    const template = placed.every((n) => {
      const t = TEMPLATE[n.type];
      const p = layout[n.id];
      return !!t && p?.x === t.x && p?.y === t.y;
    });
    if (!template || placed[0]?.type === placed[1]?.type) continue;
    out ??= { ...layout };
    for (const n of placed) delete out[n.id];
  }
  return out ?? layout;
}

/**
 * Where the canvas shows every node (AFD-24), for the AI tools: `stored` positions (the old
 * template's dropped, as in the view) and `auto` positions for the rest, on every level. Pass the
 * canvas direction (`afd.canvas.direction`) so the layout check sees what the canvas shows (AFD-192).
 */
export async function shownPositions(
  model: FlowModel,
  direction: LayoutDirection = 'TB',
): Promise<{ stored: Layout; auto: Record<Ulid, Position> }> {
  const stored = shownLayout(model) ?? {};
  const auto: Record<Ulid, Position> = {};
  for (const level of model.levels.values())
    Object.assign(auto, await autoPositions(level, stored, direction));
  return { stored, auto };
}
