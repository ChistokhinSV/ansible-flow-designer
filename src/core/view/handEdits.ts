// AFD-450: generated files of a flow that were edited by hand, with the steps whose plays are in
// each. A save leaves such a file alone (ADR-0009), so the design and the code drift apart without
// a word on the canvas; the Flows view and Problems said it, away from where the flow is drawn.
// AFD-451: one kept with a reason carries that decision; it no longer warns or stops a run.
import type { KeptFile, WritePlan } from '../engine/writePlan';
import type { Ulid } from '../flow/types';

/** A generated file edited by hand, as the canvas shows it. */
export type HandEdit = Pick<KeptFile, 'name' | 'nodes'> & Partial<Omit<KeptFile, 'name' | 'nodes'>>;

export function handEdits(plan: Pick<WritePlan, 'edits'>): HandEdit[] {
  return plan.edits;
}

/** The edited files nobody decided to keep: what still needs a look. */
export const openHandEdits = (edits: readonly HandEdit[]) => edits.filter((e) => !e.accepted);

/** The file a step's play is in that was edited by hand. */
export function handEditOf(edits: readonly HandEdit[], node: Ulid): HandEdit | undefined {
  return edits.find((e) => e.nodes.includes(node));
}
