// AFD-242 (ADR-0035): the flow as it runs with its disabled nodes switched off. Before the
// generator reads a flow, each disabled node is taken out the way Delete takes one out
// (core/flow/heal): the wires into it go on to where it went on, its other wires go, a subflow's
// entry and exits are handed on, and a field that read its outputs loses its `from`. The generator
// and the scenario simulator (which runs the generator's plan) then see a flow without it, so its
// tasks are simply not there. The flow file is never changed: this is a view for generation.
import { planCommand } from '../flow/commands';
import { disabledIds } from '../flow/disabled';
import { flowData } from '../flow/document';
import { healPlan } from '../flow/heal';
import { buildModel } from '../flow/model';
import type { Edge, FlowDocument, PortRef, Ulid } from '../flow/types';
import { stringifyAnsible } from '../yaml/ansible';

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

const seen = new WeakMap<FlowDocument, FlowDocument>();

export function withoutDisabled(doc: FlowDocument): FlowDocument {
  const hit = seen.get(doc);
  if (hit) return hit;
  let out = doc;
  try {
    const ids = disabledIds(buildModel(doc));
    if (ids.length > 0) {
      const made = planCommand(
        stringifyAnsible(doc),
        { kind: 'deleteNodes', ids, heal: true },
        {
          // Taking nodes out makes none.
          newId: () => {
            throw new Error('no new ids while bypassing disabled nodes');
          },
        },
      );
      out = flowData(made.text) as FlowDocument;
      for (const p of healPlan(buildModel(doc), ids).passes) passThrough(out, p.subflow, p.port);
    }
  } catch {
    // A flow that cannot be edited (no IDs yet, a broken level) generates as it is; its problems
    // are reported by validation.
    out = doc;
  }
  seen.set(doc, out);
  return out;
}
