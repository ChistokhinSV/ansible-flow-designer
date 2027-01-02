// AFD-603: which wire names the canvas draws. Steps whose failures go to one end run into it on one
// line, and each wire wrote its `failed_hosts` on that line: three names on one line, ten on a flow
// of nine steps. Wires of one port name that share their last stretch now say it once, on that
// stretch. A wire pointed at or selected says its own name too, on the part that is only its own.
// What a wire says besides its name (a run's hosts, a lens's words) is never shared, and the
// exports and the layout check keep every wire's name.
import type { Position } from '../flow/types';
import { labelBox } from './route';

export interface NamedWire {
  id: string;
  /** The port it enters, as `node.port`. */
  to: string;
  /** Its corners as drawn, both ends included. */
  line: readonly Position[];
  /** The port name it says at rest; absent: it says none, or something else. */
  name?: string;
  /** Pointed at or selected: it says its own name beside the shared one. */
  own?: boolean;
}

/** One name for several wires, on the stretch they share. */
export interface SharedName {
  /** The wire that draws it: the first of them. */
  id: string;
  to: string;
  name: string;
  line: Position[];
}

export interface WireNames {
  shared: SharedName[];
  /** Wires whose own name is not drawn: the shared one says it. */
  quiet: ReadonlySet<string>;
  /** The part only this wire runs, for its own name while it says it. */
  apart: ReadonlyMap<string, Position[]>;
}

const gap = (p: Position, q: Position) => Math.hypot(q.x - p.x, q.y - p.y);
const along = (p: Position, q: Position, by: number): Position => {
  const t = by / (gap(p, q) || 1);
  return { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
};

/** The last `length` px of a line, and what comes before. */
function cut(line: readonly Position[], length: number): [Position[], Position[]] {
  const tail: Position[] = [line.at(-1) as Position];
  let rest = length;
  for (let i = line.length - 1; i > 0; i--) {
    const [q, p] = [line[i] as Position, line[i - 1] as Position];
    const step = gap(p, q);
    if (step >= rest) {
      const at = along(q, p, rest);
      return [
        [...line.slice(0, i), at],
        [at, ...tail],
      ];
    }
    tail.unshift(p);
    rest -= step;
  }
  return [[], tail];
}

/** How far back from their common end two lines run as one. */
export function sharedTail(a: readonly Position[], b: readonly Position[]): number {
  let [i, j] = [a.length - 1, b.length - 1];
  let at = a[i];
  const end = b[j];
  if (!at || !end || gap(at, end) > 1) return 0;
  let run = 0;
  while (i > 0 && j > 0) {
    const [p, q] = [a[i - 1] as Position, b[j - 1] as Position];
    const [m, n] = [gap(at, p), gap(at, q)];
    const step = Math.min(m, n);
    const next = along(at, p, step);
    if (gap(next, along(at, q, step)) > 1) break;
    run += step;
    at = next;
    if (m - step < 0.01) i--;
    if (n - step < 0.01) j--;
  }
  return run;
}

/** The middle of a line's longest stretch: where a name reads best. */
export function middleOf(line: readonly Position[]): Position {
  let best = { at: line[0] as Position, size: -1 };
  for (let i = 0; i + 1 < line.length; i++) {
    const [p, q] = [line[i] as Position, line[i + 1] as Position];
    const size = gap(p, q);
    if (size > best.size) best = { at: along(p, q, size / 2), size };
  }
  return best.at;
}

/** Room past the name for the arrow head: a shorter shared stretch has no place for it. */
const ARROW = 12;

/** Which names the level draws, and where the shared ones go. */
export function shareNames(wires: readonly NamedWire[]): WireNames {
  const shared: SharedName[] = [];
  const quiet = new Set<string>();
  const apart = new Map<string, Position[]>();
  let left = wires.filter((w) => w.name && w.line.length > 1);
  while (left.length > 1) {
    const first = left[0] as NamedWire;
    const name = first.name as string;
    const [p, q] = first.line.slice(-2) as [Position, Position];
    const box = labelBox(name, q);
    const room = (Math.abs(p.x - q.x) < 1 ? box.height : box.width) + ARROW;
    const group = left.filter(
      (w) =>
        w === first ||
        (w.to === first.to && w.name === name && sharedTail(first.line, w.line) >= room),
    );
    left = left.filter((w) => !group.includes(w));
    if (group.length < 2) continue;
    const tails = group.slice(1).map((w) => sharedTail(first.line, w.line));
    shared.push({
      id: first.id,
      to: first.to,
      name,
      line: cut(first.line, Math.min(...tails))[1],
    });
    for (const w of group) {
      if (!w.own) {
        quiet.add(w.id);
        continue;
      }
      const joins = group.filter((m) => m !== w).map((m) => sharedTail(w.line, m.line));
      const [before] = cut(w.line, Math.max(...joins));
      if (before.length > 1) apart.set(w.id, before);
    }
  }
  return { shared, quiet, apart };
}
