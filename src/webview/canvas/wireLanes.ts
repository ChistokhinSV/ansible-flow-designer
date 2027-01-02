// AFD-345: the canvas's wires side by side. Each RoutedEdge routes itself (memoised, so a drag
// reroutes only the wires that moved) and puts its route here; once a render has put them all,
// spreadWires runs over the whole level, as the exports and the layout check do, and each edge
// draws its own spread route. It runs in a microtask after the render's layout effects, so the
// spread route is drawn in the same frame, before the browser paints. AFD-603: it also says which
// wires share one name on the line they share (sharedNames.ts).
import { createContext } from 'react';
import type { Position } from '../../core/flow/types';
import { type LaidWire, type LaneWire, laneWires, placeLabels } from '../../core/view/lanes';
import type { Box, Route } from '../../core/view/route';
import { middleOf, type NamedWire, shareNames } from '../../core/view/sharedNames';

/** A wire of the canvas: with the port name it says at rest, and whether it says its own now. */
export type CanvasWire = LaneWire & Pick<NamedWire, 'name' | 'own'>;

/** A wire's route as spread, with the route it was spread from. */
export interface Spread {
  base: Route;
  route: Route;
  /** Its own name is not drawn: a name on the line it shares says it. */
  quiet?: boolean;
  /** The name this wire draws for all that share the line, and where. */
  shared?: { name: string; at: Position };
}

const same = (a: Spread, b: Spread) =>
  a.base === b.base &&
  a.route.path === b.route.path &&
  a.route.label.x === b.route.label.x &&
  a.route.label.y === b.route.label.y &&
  a.quiet === b.quiet &&
  a.shared?.name === b.shared?.name &&
  a.shared?.at.x === b.shared?.at.x &&
  a.shared?.at.y === b.shared?.at.y;

const NOWHERE: Route = { path: '', label: { x: 0, y: 0 } };

export class WireLaneStore {
  private wires = new Map<string, CanvasWire>();
  private boxes: readonly Box[] = [];
  private spread = new Map<string, Spread>();
  private listeners = new Map<string, Set<() => void>>();
  private queued = false;

  put(wire: CanvasWire): void {
    if (this.wires.get(wire.id) === wire) return;
    this.wires.set(wire.id, wire);
    this.schedule();
  }

  drop(id: string): void {
    if (!this.wires.delete(id)) return;
    this.spread.delete(id);
    this.schedule();
  }

  setBoxes(boxes: readonly Box[]): void {
    if (this.boxes === boxes) return;
    this.boxes = boxes;
    this.schedule();
  }

  subscribe(id: string, fn: () => void): () => void {
    const set = this.listeners.get(id) ?? new Set<() => void>();
    this.listeners.set(id, set);
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  get(id: string): Spread | undefined {
    return this.spread.get(id);
  }

  /** Runs the pass now (tests, and the microtask). */
  run(): void {
    this.queued = false;
    const wires = [...this.wires.values()];
    const laid = laneWires(wires, this.boxes);
    const names = shareNames(
      laid.map((w) => {
        const { name, own } = this.wires.get(w.id) ?? {};
        return { id: w.id, to: w.to, line: w.line, name, own };
      }),
    );
    const at = (w: LaidWire, line: readonly Position[]): LaidWire => ({
      ...w,
      route: { ...w.route, label: middleOf(line) },
    });
    // The shared names first: they take the middle of their line, the wires' own names step aside.
    const routes = placeLabels(
      [
        ...names.shared.map((s) =>
          at({ ...s, id: `shared:${s.id}`, label: s.name, route: NOWHERE }, s.line),
        ),
        ...laid.map((w) => {
          const own = names.apart.get(w.id);
          return names.quiet.has(w.id) ? { ...w, label: undefined } : own ? at(w, own) : w;
        }),
      ],
      this.boxes,
    );
    const shared = new Map(names.shared.map((s) => [s.id, s.name]));
    const changed: string[] = [];
    for (const w of wires) {
      const name = shared.get(w.id);
      const now: Spread = {
        base: w.route,
        route: routes.get(w.id) ?? w.route,
        quiet: names.quiet.has(w.id),
        ...(name ? { shared: { name, at: (routes.get(`shared:${w.id}`) ?? NOWHERE).label } } : {}),
      };
      const old = this.spread.get(w.id);
      if (old && same(old, now)) continue;
      this.spread.set(w.id, now);
      changed.push(w.id);
    }
    for (const id of changed) for (const fn of this.listeners.get(id) ?? []) fn();
  }

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      if (this.queued) this.run();
    });
  }
}

/** The canvas's lane store; none outside a canvas, where each wire keeps its own route. */
export const WireLanes = createContext<WireLaneStore | null>(null);
