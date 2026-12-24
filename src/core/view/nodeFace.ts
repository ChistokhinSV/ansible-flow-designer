// What the canvas writes on nodes and wires at rest (AFD-42): the sub-line under a node's title,
// and which wires carry their port name without being hovered or selected.
import { NODE_TYPE_LABEL } from '../export/details';
import { purposeOf } from '../flow/format';
import { keywordDetail, keywordHint } from '../flow/keywords';
import { scriptLabel } from '../flow/script';
import type { FlowNode } from '../flow/types';

/** The normal path carries no label at rest: hosts that went on as planned. */
const QUIET_PORTS: ReadonlySet<string> = new Set(['ok_hosts', 'approved', 'in']);

/**
 * A wire leaving by this port is labelled at rest: a failure, a branch, a decision's answer, a
 * timeout, `always` or `unchanged`. The others show their label on hover or selection.
 */
export function labelledAtRest(port: string): boolean {
  return !QUIET_PORTS.has(port);
}

/** A subflow exit wire is labelled at rest when it gives a reason or leaves by a labelled port. */
export function exitLabelledAtRest(e: {
  kind: string;
  exit?: { port: string; reason?: string };
}): boolean {
  return e.kind === 'exit' && (!!e.exit?.reason || labelledAtRest(e.exit?.port ?? 'ok_hosts'));
}

/** AFD-456: the sub line's hover: the line, then the condition and the loop it only names. */
export function subLineTitle(node: FlowNode): string {
  const detail = node.disabled || node.type === 'decision' ? [] : keywordDetail(node.impl);
  return [subLine(node), ...detail].join('\n');
}

/** Under the title: the bound module or role, else what kind of node it is; a decision's test. */
export function subLine(node: FlowNode): string {
  // AFD-242: a disabled step says so first: what it would run is beside the point.
  if (node.disabled) return 'Disabled · hosts pass through';
  if (node.type === 'decision') return node.condition ? `if ${node.condition}` : 'Decision';
  // AFD-86: a task without a binding says so (round 1: "Task" told the participant nothing, P12).
  const what =
    // AFD-275: a script says it is one, and where it runs when not on the hosts.
    (node.impl?.kind === 'script' && node.impl.ref ? scriptLabel(node.impl) : node.impl?.ref) ??
    (node.type === 'task'
      ? `${NODE_TYPE_LABEL.task} · not implemented yet`
      : NODE_TYPE_LABEL[node.type]);
  const shared = node.ref ? `shared v${node.ref.version}` : undefined;
  // AFD-459: what a host that ends here came to, and a step that checks a host after a rollback.
  const result = node.type === 'end' ? node.result?.trim() : undefined;
  // AFD-460: said in words wherever the node's line is read (the canvas marks it itself).
  const stops = node.type === 'end' && node.stops_run ? 'stops all' : undefined;
  const verifies = node.verifies_recovery ? 'verifies recovery' : undefined;
  // AFD-476: a step that checks the device after a change.
  const checks = node.verifies_change ? 'verifies change' : undefined;
  return [what, stops, result, shared, purposeOf(node), verifies, checks, keywordHint(node.impl)]
    .filter(Boolean)
    .join(' · ');
}
