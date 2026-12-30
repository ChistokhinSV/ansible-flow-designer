// max_fail_percentage (and any_errors_fatal, a limit of 0) means "this change has failed for all of
// them". Where the step's failure leads on to other steps, a rollback above all, every host of the
// step takes that way, as in Ansible, whose rescue and always run on all hosts after an
// any_errors_fatal. Where it leads nowhere the run stops at the step. The generator and the
// validator ask here which of the two a step has.
import { hasPort } from './bubbling';
import type { FlowModel } from './model';
import { FAIL_PORTS, isFailPort, portsFor } from './ports';
import type { FlowNode, Ulid } from './types';

/** The nodes a port leads to: by its wires, or by the ports of the subflows around it. */
export function portLeadsTo(model: FlowModel, id: Ulid, port: string): FlowNode[] {
  const at = model.nodes.get(id);
  const level = at && model.levels.get(at.level);
  if (!level || !hasPort(at.node, port)) return [];
  const wires = level.edges.filter((e) => e?.from?.node === id && e.from.port === port);
  if (wires.length) return wires.flatMap((e) => model.nodes.get(e.to?.node)?.node ?? []);
  const parent = level.parent ? model.nodes.get(level.parent)?.node : undefined;
  if (!parent) return [];
  const exits = Object.entries(parent.subflow?.boundary?.outputs ?? {}).flatMap(([out, refs]) =>
    (refs ?? []).some((r) => r?.node === id && r.port === port) ? [out] : [],
  );
  if (!exits.length && isFailPort(port)) exits.push(port);
  return exits.flatMap((out) => portLeadsTo(model, parent.id, out));
}

/** AFD-562: its share is of each batch, as Ansible counts it, and not of all hosts of the step. */
export const limitPerBatch = (node: FlowNode): boolean =>
  node.settings?.max_fail_per_batch === true && node.settings.serial !== undefined;

/** The step has a limit on failures, and past it its hosts go on to steps that handle it. */
export function limitIsHandled(model: FlowModel, node: FlowNode): boolean {
  const limit = node.settings?.max_fail_percentage;
  if (typeof limit !== 'number' || limit >= 100) return false;
  return ['always', ...FAIL_PORTS].some((port) =>
    portLeadsTo(model, node.id, port).some((n) => n.type !== 'end'),
  );
}

/**
 * The first step that the failed_hosts of a step leads to and that its ok_hosts leads to while all
 * goes well: a rollback that a later step's failure takes too is no way back (AFD-558).
 */
export function comesBack(model: FlowModel, id: Ulid): FlowNode | undefined {
  const after = (port: string, well: boolean) => {
    const seen = new Set<FlowNode>(portLeadsTo(model, id, port));
    for (const n of seen)
      for (const p of portsFor(n))
        if (p.direction === 'out' && !(well && (isFailPort(p.name) || p.name === 'rejected')))
          for (const to of portLeadsTo(model, n.id, p.name)) seen.add(to);
    return seen;
  };
  const ok = after('ok_hosts', true);
  return [...after('failed_hosts', false)].find((n) => n.type !== 'end' && ok.has(n));
}
