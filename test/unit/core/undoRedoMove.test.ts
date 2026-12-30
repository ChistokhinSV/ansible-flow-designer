// AFS-203: in Ansible Flow Server's pages, a move after Undo failed with "overlapping edits at …"
// for every node. The server's Undo and Redo merge the flow (mergeFlows(after, current, before))
// and write it back (writeMergedFlow); the next move is planned on that text (planCommand). Undoing
// the first move or Tidy Up left `layout: {}`, and a move of several nodes added each position to
// that empty map in its own edit: the edits overlapped.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { mergeFlows } from '../../../src/core/flow/merge';
import { writeMergedFlow } from '../../../src/core/flow/mergeText';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';

const doc = (text: string) => parseFlow(text).doc as FlowDocument;
const sample = (name: string) => readFileSync(join('samples', `${name}.flow.yaml`), 'utf8');
type Positions = Record<string, { x: number; y: number }>;
const plan = (text: string, kind: 'moveNodes' | 'tidyUp', positions: Positions) =>
  planCommand(text, { kind, positions } as FlowCommand, { newId: () => 'X' }).text;
/** The server's undo (or redo) of an edit that turned `before` into `after`, on `current`. */
const back = (after: string, current: string, before: string) => {
  const merged = mergeFlows(doc(after), doc(current), doc(before));
  expect(merged.conflicts).toEqual([]);
  return writeMergedFlow(current, merged.doc);
};

describe('moves after undo and redo (AFS-203)', () => {
  it('undoing the first Tidy Up leaves no layout, and the next one writes several positions', () => {
    const t0 = sample('hello');
    const [a, b, c] = doc(t0).nodes.map((n) => n.id) as [string, string, string];
    const tidied = plan(t0, 'tidyUp', { [a]: { x: 10, y: 20 }, [b]: { x: 30, y: 40 } });
    const undone = back(tidied, tidied, t0);
    expect(doc(undone).layout).toBeUndefined();
    expect(undone).toBe(t0);
    const again = plan(undone, 'tidyUp', {
      [a]: { x: 1, y: 2 },
      [b]: { x: 3, y: 4 },
      [c]: { x: 5, y: 6 },
    });
    expect(doc(again).layout).toEqual({
      [a]: { x: 1, y: 2 },
      [b]: { x: 3, y: 4 },
      [c]: { x: 5, y: 6 },
    });
  });

  it('a move of several nodes into an empty layout map is one edit', () => {
    const t0 = sample('hello');
    const [a, b] = doc(t0).nodes.map((n) => n.id) as [string, string];
    const empty = t0.replace(/\nnodes:/, '\nlayout: {}\nnodes:');
    expect(doc(empty).layout).toEqual({});
    const moved = plan(empty, 'moveNodes', { [a]: { x: 7, y: 8 }, [b]: { x: 9, y: 10 } });
    expect(doc(moved).layout).toEqual({ [a]: { x: 7, y: 8 }, [b]: { x: 9, y: 10 } });
  });

  it('an edit taken back leaves the file as it was written (AFD-508)', () => {
    // Kept as JSON: putting a step back wrote its list on one line, and Save stayed enabled.
    const json = `${JSON.stringify(doc(sample('hello')), null, 2)}\n`;
    const commented = sample('hello').replace(/( *- id: .*)/g, '$1 # kept');
    for (const t0 of [json, commented]) {
      const step = doc(t0).nodes.find((n) => n.type === 'task')?.id as string;
      const t1 = planCommand(t0, { kind: 'deleteNodes', ids: [step] }, { newId: () => 'X' }).text;
      const merged = mergeFlows(doc(t1), doc(t1), doc(t0));
      expect(writeMergedFlow(t1, merged.doc, [t0])).toBe(t0);
      // Something else changed since: that stays, and the known text is not the answer.
      const id = doc(t0).nodes[0]?.id as string;
      const moved = plan(t1, 'moveNodes', { [id]: { x: 1, y: 2 } });
      const both = mergeFlows(doc(t1), doc(moved), doc(t0));
      const text = writeMergedFlow(moved, both.doc, [t0]);
      expect(doc(text).layout).toMatchObject({ [id]: { x: 1, y: 2 } });
      expect(doc(text).nodes).toHaveLength(doc(t0).nodes.length);
    }
  });

  it('grouping steps twice is undone twice, and redone as it was (AFD-558)', () => {
    const newId = createIdFactory();
    const group = (text: string, keys: string[]) => {
      const nodes = doc(text).nodes.filter((n) => keys.includes(n.key));
      const cmd = {
        kind: 'extractSubflow',
        nodes: nodes.map((n) => n.id),
        title: 'Group',
        position: { x: 5, y: 6 },
      };
      return planCommand(text, cmd as FlowCommand, { newId }).text;
    };
    // As the server's drafts do: the text before the edit is offered as the known answer.
    const step = (after: string, current: string, before: string) => {
      const merged = mergeFlows(doc(after), doc(current), doc(before));
      expect(merged.conflicts).toEqual([]);
      return writeMergedFlow(current, merged.doc, [before]);
    };
    const start = sample('edge-baseline');
    const all = Object.fromEntries(doc(start).nodes.map((n, i) => [n.id, { x: i * 100, y: i }]));
    const t0 = plan(start, 'moveNodes', all);
    const [a, b, c] = doc(t0).nodes.filter((n) => n.type === 'task') as FlowNode[];
    const t1 = group(t0, [a?.key as string, b?.key as string]);
    const t2 = group(t1, [c?.key as string]);
    const u1 = step(t2, t2, t1);
    expect(doc(u1)).toEqual(doc(t1));
    const u2 = step(t1, u1, t0);
    expect(doc(u2)).toEqual(doc(t0));
    const r1 = step(u2, u2, u1);
    expect(doc(r1)).toEqual(doc(t1));
    expect(doc(step(u1, r1, t2))).toEqual(doc(t2));
  });

  it('undo with another change since keeps the positions of steps inside subflows (AFD-558)', () => {
    const t0 = sample('edge-baseline');
    const steps = doc(t0).nodes.filter((n) => n.type === 'task');
    const inside = steps[0]?.id as string;
    const placed = plan(t0, 'moveNodes', { [inside]: { x: 11, y: 12 } });
    const grouped = planCommand(
      placed,
      { kind: 'extractSubflow', nodes: [inside], title: 'Group' } as FlowCommand,
      { newId: createIdFactory() },
    ).text;
    const other = steps[2]?.id as string;
    const moved = plan(grouped, 'moveNodes', { [other]: { x: 7, y: 8 } });
    const third = plan(moved, 'moveNodes', { [steps[3]?.id ?? other]: { x: 1, y: 1 } });
    const undone = back(moved, third, grouped);
    expect(doc(undone).layout?.[inside]).toEqual(doc(third).layout?.[inside]);
    expect(doc(third).layout?.[inside]).toBeDefined();
  });

  it('a move undone and redone comes back, and the next move works', () => {
    const t0 = sample('firewall-upgrade');
    const [a, b] = doc(t0).nodes.map((n) => n.id) as [string, string];
    const t1 = plan(t0, 'moveNodes', { [a]: { x: 100, y: 200 } });
    const undone = back(t1, t1, t0);
    const redone = back(undone, undone, t1);
    expect(doc(redone).layout?.[a]).toEqual({ x: 100, y: 200 });
    const t3 = plan(redone, 'moveNodes', { [a]: { x: 140, y: 260 }, [b]: { x: 300, y: 90 } });
    expect(doc(t3).layout).toMatchObject({ [a]: { x: 140, y: 260 }, [b]: { x: 300, y: 90 } });
  });

  // Random moves, Tidy Ups, undos and redos as the server's drafts do them (a new edit ends redo).
  function session(text0: string, seed: number, steps = 30): string {
    let s = seed;
    const r = () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
    const ids = doc(text0).nodes.map((n) => n.id);
    const log: {
      kind: 'edit' | 'undo' | 'redo';
      before: string;
      after: string;
      undone: boolean;
    }[] = [];
    let text = text0;
    const replay = (e: (typeof log)[number], kind: 'undo' | 'redo') => {
      const merged = mergeFlows(doc(e.after), doc(text), doc(e.before));
      if (merged.conflicts.length) return;
      const after = writeMergedFlow(text, merged.doc);
      log.push({ kind, before: text, after, undone: false });
      e.undone = true;
      text = after;
    };
    for (let i = 0; i < steps; i++) {
      const p = r();
      if (p < 0.5) {
        const positions: Positions = {};
        for (let k = 0, n = 1 + Math.floor(r() * 3); k < n; k++)
          positions[ids[Math.floor(r() * ids.length)] as string] = {
            x: Math.round(r() * 900),
            y: Math.round(r() * 900),
          };
        const after = plan(text, r() < 0.2 ? 'tidyUp' : 'moveNodes', positions);
        for (const e of log) if (e.kind === 'undo') e.undone = true;
        log.push({ kind: 'edit', before: text, after, undone: false });
        text = after;
      } else if (p < 0.75) {
        const last = [...log].reverse().find((e) => !e.undone && e.kind !== 'undo');
        if (last) replay(last, 'undo');
      } else {
        const last = [...log].reverse().find((e) => !e.undone && e.kind === 'undo');
        if (last) replay(last, 'redo');
      }
    }
    return text;
  }
  for (const name of ['hello', 'edge-baseline', 'firewall-upgrade'])
    it(`${name}: random moves, Tidy Ups, undos and redos never break the next move`, () => {
      for (let seed = 1; seed <= 10; seed++)
        expect(() => parseFlow(session(sample(name), seed))).not.toThrow();
    }, 60_000);
});
