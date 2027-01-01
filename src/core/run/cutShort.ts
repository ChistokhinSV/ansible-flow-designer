// AFD-566: what Ansible can leave undone in a run of this flow: it ends the whole run when a playbook
// step or a batch loses all its hosts, and a host that fails inside a playbook never gets to the
// recovery wired behind it. Problems says so while the flow is made; whoever starts a run may never
// have seen them, so every host asks before a real run. One accepted with a reason is not asked about.
import { deadPlaybookPorts } from '../flow/joins';
import { endsTheRun } from '../flow/lastHosts';
import type { FlowModel } from '../flow/model';
import type { Ulid } from '../flow/types';
import type { Finding } from '../flow/validate';

export interface CutShort {
  node: Ulid;
  title: string;
  /** What is left undone, as a sentence that follows the step's title. */
  text: string;
}

export const CUT_SHORT_TITLE = 'This run can be cut short, with work left undone:';

/** The steps to ask about. `findings` are the flow's problems without the accepted ones. */
export function cutShort(model: FlowModel, findings: readonly Finding[]): CutShort[] {
  const out: CutShort[] = [];
  const dead = findings.some((f) => f.code === 'playbook-port-unroutable')
    ? deadPlaybookPorts(model)
    : [];
  for (const f of findings) {
    const node = f.node ? model.nodes.get(f.node)?.node : undefined;
    if (!node) continue;
    const say = (text: string) => out.push({ node: node.id, title: node.title, text });
    if (f.code === 'step-can-end-run')
      say(
        endsTheRun(model, node) === 'batches'
          ? 'if a whole batch becomes unreachable, Ansible ends the run. Later batches and hosts of other branches get no further step, not even a rollback.'
          : 'if all its hosts fail in this playbook, Ansible ends the run. Hosts of other branches get no further step, not even a rollback.',
      );
    if (
      f.code === 'playbook-port-unroutable' &&
      /^(failed_hosts|unreachable)$/.test(f.port ?? '')
    ) {
      const behind = dead.find((d) => d.node.id === node.id && d.port === f.port)?.behind;
      if (behind)
        say(`a host that fails in this playbook stops there. "${behind.title}" never runs for it.`);
    }
  }
  return out;
}

/** The same as plain lines, for a native question. */
export const cutShortLines = (steps: readonly CutShort[]): string[] =>
  steps.length ? [CUT_SHORT_TITLE, ...steps.map((s) => `"${s.title}": ${s.text}`)] : [];
