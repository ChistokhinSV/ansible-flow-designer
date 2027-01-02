// AFD-603: wires of one port name that end on one line say it once, on that line.
import { Position as Side } from '@xyflow/system';
import { describe, expect, it } from 'vitest';
import type { Position } from '../../../src/core/flow/types';
import { laneWires, spreadWires } from '../../../src/core/view/lanes';
import { type Box, labelBox, overlaps, routeWire } from '../../../src/core/view/route';
import { type NamedWire, shareNames } from '../../../src/core/view/sharedNames';
import { type CanvasWire, WireLaneStore } from '../../../src/webview/canvas/wireLanes';

/** Three steps one under another and the end their failures go to, as in the Hello sample. */
const STEPS: Box[] = [0, 132, 264].map((y) => ({ x: 0, y, width: 208, height: 76 }));
const END: Position = { x: 306, y: 396 };
const fail = (n: number, over: Partial<CanvasWire> = {}): CanvasWire => {
  const a = { x: 208, y: (STEPS[n] as Box).y + 20 };
  return {
    id: `w${n}`,
    a,
    b: END,
    from: `s${n}.failed_hosts`,
    to: 'stop.in',
    route: routeWire(a, Side.Right, END, Side.Top, STEPS, 'failed_hosts'),
    label: 'failed_hosts',
    name: 'failed_hosts',
    ...over,
  };
};
const names = (wires: CanvasWire[]) =>
  shareNames(
    laneWires(wires, STEPS).map((w, i) => ({ ...w, ...wires[i], line: w.line }) as NamedWire),
  );

describe('one name for the wires on one line', () => {
  it('three failures into one end: one name, where all three have joined', () => {
    const { shared, quiet } = names([fail(0), fail(1), fail(2)]);
    expect(shared.map((s) => s.name)).toEqual(['failed_hosts']);
    expect([...quiet]).toEqual(['w0', 'w1', 'w2']);
    // The last step joins at y 284; the line then goes down to the end.
    expect(shared[0]?.line[0]).toEqual({ x: 306, y: 284 });
    expect(shared[0]?.line.at(-1)).toEqual(END);
  });

  it('another name, a host count or another end keeps its own', () => {
    const timeout = fail(1, { name: 'timeout', label: 'timeout' });
    const count = fail(2, { name: undefined, label: '3 hosts' });
    expect(names([fail(0), timeout, count]).quiet.size).toBe(0);
    expect(names([fail(0), fail(1, { to: 'other.in' })]).quiet.size).toBe(0);
  });

  it('wires that only meet at the arrow keep theirs: no line there for a name', () => {
    const line = (x: number, y: number): Position[] => [
      { x, y },
      { x: 0, y },
      { x: 0, y: 100 },
    ];
    const at = (id: string, x: number, y: number) => ({
      id,
      to: 'stop.in',
      name: 'failed_hosts',
      line: line(x, y),
    });
    expect(shareNames([at('a', -200, 80), at('b', 200, 80)]).shared).toEqual([]);
    expect(shareNames([at('a', -200, 60), at('b', 200, 60)]).shared).toHaveLength(1);
  });

  it('on the canvas, a wire pointed at says its own too, on the part only it runs', () => {
    const store = new WireLaneStore();
    store.setBoxes(STEPS);
    for (const n of [0, 1, 2]) store.put(fail(n));
    store.run();
    const drawn = () =>
      [0, 1, 2].flatMap((n) => {
        const s = store.get(`w${n}`);
        return [...(s?.quiet ? [] : [s?.route.label]), ...(s?.shared ? [s.shared.at] : [])];
      }) as Position[];
    const [one] = drawn();
    expect(drawn()).toHaveLength(1);
    expect(one?.x).toBe(306);
    expect(one?.y).toBeGreaterThan(284);

    store.put(fail(1, { own: true }));
    store.run();
    const two = drawn();
    expect(two).toHaveLength(2);
    expect(two).toContainEqual(one);
    // Between the step and the line, at the height of its port.
    const own = two.find((p) => p !== one && p.y !== one?.y) as Position;
    expect(own.y).toBe(152);
    expect(overlaps(labelBox('failed_hosts', own), labelBox('failed_hosts', one as Position))).toBe(
      false,
    );
  });

  it('the exports still place a name on every wire', () => {
    const at = [...spreadWires([fail(0), fail(1), fail(2)], STEPS).values()].map((r) => r.label);
    expect(new Set(at.map((p) => `${p.x},${p.y}`)).size).toBe(3);
  });
});
