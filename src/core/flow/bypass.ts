// AFD-242 (ADR-0035): the flow as it runs with its disabled nodes switched off. Before the
// generator reads a flow, each disabled node is taken out the way Delete takes one out
// (core/flow/heal): the wires into it go on to where it went on, its other wires go, a subflow's
// entry and exits are handed on, and a field that read its outputs loses its `from`. The generator
// and the scenario simulator (which runs the generator's plan) then see a flow without it, so its
// tasks are simply not there. The flow file is never changed: this is a view for generation.

import { stringifyAnsible } from '../yaml/ansible';
import { planCommand } from './commands';
import { disabledIds } from './disabled';
import { flowData } from './document';
import { healPlan } from './heal';
import { buildModel } from './model';
import type { Edge, FlowDocument, FlowNode, PortRef, Ulid } from './types';

/**
 * A subflow whose hosts went from its disabled entry straight out: nothing inside it runs for them
 * (a failure handler of the disabled step stays behind), so it is one step that says so and
 * passes them on by ok_hosts. Where they left by another port, its wire is the one they take.
 */
function passThrough(doc: FlowDocument, subflow: Ulid, port: string): void {
  const model = buildModel(doc);
  const entry = model.nodes.get(subflow);
  if (!entry?.node.subflow) return;
  delete entry.node.subflow;
  entry.node.type = 'task';
  entry.node.status = 'implemented';
  entry.node.impl = {
    kind: 'module',
    ref: 'ansible.builtin.debug',
    params: { msg: 'Nothing to run here: the step it starts with is disabled' },
  };
  if (port === 'ok_hosts') return;
  const level = model.levels.get(entry.level);
  const taken = (from: PortRef | undefined) => from?.node === subflow && from.port === 'ok_hosts';
  const swap = (from: PortRef | undefined) => {
    if (from?.node === subflow && from.port === port) from.port = 'ok_hosts';
  };
  const edges = level?.edges as Edge[];
  edges.splice(0, edges.length, ...edges.filter((e) => !taken(e?.from)));
  for (const e of edges) swap(e?.from);
  const outputs = model.nodes.get(level?.parent ?? '')?.node.subflow?.boundary?.outputs ?? {};
  for (const [name, refs] of Object.entries(outputs)) {
    outputs[name] = (refs ?? []).filter((r) => !taken(r));
    outputs[name].forEach(swap);
  }
}

/** A disabled step that cannot be taken out of the flow: nothing may be generated then. */
export class DisabledStepError extends Error {
  constructor(
    readonly node: Pick<FlowNode, 'id' | 'key' | 'title'>,
    why: string,
  ) {
    super(
      `"${node.title ?? node.key}" is disabled, and the flow cannot be generated without it (${why}). Fix that, enable the step or delete it`,
    );
  }
}

/** Every node written as disabled, also those the model leaves out (no ID, an ID used twice). */
function disabledNodes(nodes: FlowDocument['nodes'] | undefined): FlowNode[] {
  return (Array.isArray(nodes) ? nodes : []).flatMap((n) =>
    n && typeof n === 'object'
      ? [...(n.disabled === true ? [n] : []), ...disabledNodes(n.subflow?.nodes)]
      : [],
  );
}

const NO_ID = 'it has no ID of its own';

const seen = new WeakMap<FlowDocument, FlowDocument | DisabledStepError>();

/** Throws a DisabledStepError rather than give a flow in which a disabled step would run. */
export function withoutDisabled(doc: FlowDocument): FlowDocument {
  let out = seen.get(doc);
  if (!out) {
    out = bypass(doc);
    seen.set(doc, out);
  }
  if (out instanceof DisabledStepError) throw out;
  return out;
}

function bypass(doc: FlowDocument): FlowDocument | DisabledStepError {
  const off = disabledNodes(doc.nodes);
  const first = off[0];
  if (!first) return doc;
  try {
    const model = buildModel(doc);
    const ids = disabledIds(model);
    if (!ids.length) return new DisabledStepError(first, NO_ID);
    const made = planCommand(
      // Aliases written out: an edit of a part that others share is refused, and here nothing is
      // shared any more.
      stringifyAnsible(doc, { aliases: false }),
      { kind: 'deleteNodes', ids, heal: true },
      {
        // Taking nodes out makes none.
        newId: () => {
          throw new Error('no new ids while bypassing disabled nodes');
        },
      },
    );
    const out = flowData(made.text) as FlowDocument;
    for (const p of healPlan(model, ids).passes) passThrough(out, p.subflow, p.port);
    const left = disabledNodes(out.nodes)[0];
    return left ? new DisabledStepError(left, NO_ID) : out;
  } catch (e) {
    return new DisabledStepError(first, e instanceof Error ? e.message : String(e));
  }
}
