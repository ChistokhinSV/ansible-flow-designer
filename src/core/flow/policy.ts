// AFD-440: what a flow asks of its authors. Two settings under `flow.policy`, both optional:
//
// - `fail_ports`: what an unwired fail port of a step means. `handle` (the default) keeps it an
//   open port to wire or accept; `stop` takes Ansible's own behaviour as meant: the host stops
//   there and fails the run, and nothing is reported. Imported playbooks start with `stop`, since
//   that is what each of their tasks did. An approval's ports are always a decision to make.
// - `reasons`: whether accepting something (an open port, a problem, a drift item, a lens
//   finding) must say why. `optional` (the default) or `required`.
import type { FlowDocument, FlowNode } from './types';

type WithPolicy = Pick<FlowDocument, 'flow'> | undefined | null;

/** An unwired fail port of `node` is Ansible's default (the host stops), not an open port. */
export function stopsOnFailure(doc: WithPolicy, node: Pick<FlowNode, 'type'>): boolean {
  return doc?.flow?.policy?.fail_ports === 'stop' && node.type !== 'approval';
}

/** Accepting something in this flow must give a reason. */
export function reasonsRequired(doc: WithPolicy): boolean {
  return doc?.flow?.policy?.reasons === 'required';
}
