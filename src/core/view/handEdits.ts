// AFD-450: generated files of a flow that were edited by hand, with the steps whose plays are in
// each. A save leaves such a file alone (ADR-0009), so the design and the code drift apart without
// a word on the canvas; the Flows view and Problems said it, away from where the flow is drawn.
import type { WritePlan } from '../engine/writePlan';
import type { Ulid } from '../flow/types';

export interface HandEdit {
  /** The file's name inside `generated/`. */
  name: string;
  /** The steps whose plays the file holds, as the generator writes them now. */
  nodes: Ulid[];
}

export function handEdits(plan: Pick<WritePlan, 'kept' | 'result'>): HandEdit[] {
  const plays = Object.entries(plan.result?.plays ?? {});
  return plan.kept.map((name) => ({
    name,
    nodes: plays.filter(([, range]) => range.file === name).map(([node]) => node),
  }));
}

/** The files a step's play is in that were edited by hand (one, unless the list is stale). */
export function handEditOf(edits: readonly HandEdit[], node: Ulid): HandEdit | undefined {
  return edits.find((e) => e.nodes.includes(node));
}
