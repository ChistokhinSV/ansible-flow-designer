// AWX job events → the afd_events stream (M7, ADR-0013). AWX already records what our callback
// writes for local runs: play starts, per-host results with group_by's `add_group`, timestamps.
// Converting keeps one summarizer (core/run/events) for local and AWX runs.
import { RECORD_TASK_NAME } from '../engine/recordInputs';
import { buildModel } from '../flow/model';
import type { FlowDocument, Ulid } from '../flow/types';
import type { AwxJobEvent } from './types';

const STATUS: Record<string, string> = {
  runner_on_ok: 'ok',
  runner_item_on_ok: 'ok',
  runner_on_failed: 'failed',
  runner_item_on_failed: 'failed',
  runner_on_unreachable: 'unreachable',
  runner_on_skipped: 'skipped',
  runner_item_on_skipped: 'skipped',
};

const oneLine = (s: string) => s.replaceAll(/\s+/g, ' ').trim();

/** The entry of `playNodes` for a step inside a rolling subflow's play (no play has such a name). */
const innerStep = (subflow: Ulid, key: string) => `${subflow}/[${key}]`;

/** Generated play names (`[key] Title`, ADR-0009) → node, for plays whose events carry no vars. */
export function playNodes(doc: FlowDocument): Map<string, Ulid> {
  const out = new Map<string, Ulid>();
  for (const { node } of buildModel(doc).nodes.values()) {
    const name = `[${node.key}] ${oneLine(node.title)}`;
    if (!out.has(name)) out.set(name, node.id);
    // AFD-484: a rolling subflow is one play; its tasks name the step inside by its key.
    if (node.settings?.rolling !== undefined)
      for (const inner of node.subflow?.nodes ?? [])
        if (inner) out.set(innerStep(node.id, inner.key), inner.id);
  }
  return out;
}

/**
 * The node of a play name: `[key] Title`, or one of the extra plays of a node, such as the
 * arriving-hosts and route plays of a node with an inventory_target (AFD-14), or the one play of a
 * rolling subflow (AFD-484: its hosts were at no step).
 */
export function playNode(plays: Map<string, Ulid>, name: string): Ulid | null {
  const exact = plays.get(name);
  if (exact) return exact;
  const m =
    /^(.*): (arriving hosts|are its hosts in the run|its own hosts|route|target done|hosts its code ended|rolling, .* at a time)$/.exec(
      name,
    );
  return (m && plays.get(m[1] as string)) || null;
}

/** The events as afd_events JSON lines, in counter order. */
export function awxEventsToLines(events: AwxJobEvent[], plays: Map<string, Ulid>): string {
  const lines: string[] = [];
  let node: Ulid | null = null;
  /** AFD-484: the step of a rolling subflow's play its tasks are of; they run in its order. */
  let step: Ulid | undefined;
  /** AFD-484: the plays since the last step's that name none: a playbook step's own. */
  let unnamed: { at: number; name: string }[] = [];
  let started = new Set<string>();
  for (const e of [...events].sort((a, b) => a.counter - b.counter)) {
    const ts = Math.round(Date.parse(e.created) / 10) / 100;
    const data = e.event_data ?? {};
    if (e.event === 'playbook_on_play_start') {
      const name = data.play ?? e.play ?? '';
      node = playNode(plays, name);
      step = undefined;
      started = new Set();
      // A playbook step is its playbook's plays, then the play that routes its hosts on.
      if (node && !plays.has(name) && /: (route|target done)$/.test(name))
        for (const p of unnamed)
          lines[p.at] = JSON.stringify({ ...JSON.parse(lines[p.at] as string), steps: [node] });
      if (node) unnamed = [];
      else unnamed.push({ at: lines.length, name });
      lines.push(JSON.stringify({ event: 'play', name, node, ts }));
      continue;
    }
    if (e.event === 'playbook_on_stats') {
      lines.push(JSON.stringify({ event: 'stats', ts }));
      continue;
    }
    const inside = /^(\[[^\]]+\]) /.exec(String(data.task ?? e.task ?? ''))?.[1];
    if (node && inside) step = plays.get(`${node}/${inside}`);
    // AFD-483: a host that started a step is in it until its results say otherwise.
    if (e.event === 'runner_on_start') {
      const host = data.host ?? e.host_name;
      const at = `${step ?? ''} ${host}`;
      if (node && host && !started.has(at)) {
        started.add(at);
        lines.push(JSON.stringify({ event: 'host', host, node, ...(step ? { step } : {}), ts }));
      }
      continue;
    }
    const status = STATUS[e.event];
    if (!status) continue;
    // AFD-341: the task that records a step's input values is no result of the step; AWX runs
    // have no afd_events callback, so they record no values.
    if (RECORD_TASK_NAME.test(String(data.task ?? e.task ?? ''))) continue;
    const res = (data.res ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {
      event: 'result',
      status,
      host: data.host ?? e.host_name,
      task: data.task ?? e.task,
      action: data.task_action,
      node,
      ...(step ? { step } : {}),
      ts,
    };
    if (typeof res.add_group === 'string') out.group = res.add_group;
    // AFD-509: what a delegated task did, it did there.
    const on = (res._ansible_delegated_vars as { ansible_delegated_host?: unknown } | undefined)
      ?.ansible_delegated_host;
    if (typeof on === 'string' && on && on !== out.host) out.on = on;
    // AFD-509: a wait_for with nothing to wait for looked at nothing.
    if (/(^|\.)wait_for$/.test(String(data.task_action ?? '')) && !res.port && !res.path)
      out.waits = true;
    const added = res.add_host as { host_name?: string; groups?: string[] | string } | undefined;
    if (added && typeof added === 'object')
      out.added = { host: added.host_name, groups: added.groups };
    // AFD-483: a task left running in the background, and the job an async_status saw end.
    const job = typeof res.ansible_job_id === 'string' ? res.ansible_job_id : '';
    if (job && /(^|\.)async_status$/.test(String(data.task_action ?? ''))) {
      if (res.finished) out.ended = job;
    } else if (job && res.started && !res.finished) out.going = job;
    // AFD-513: Ansible gave up on it at its timeout, and the device may go on with it.
    if (res.timedout) out.going = true;
    const msg = res.msg ?? res.reason;
    if ((status === 'failed' || status === 'unreachable') && msg)
      out.msg = String(msg).slice(0, 500);
    if (status === 'failed' && data.ignore_errors) out.ignored = true;
    lines.push(JSON.stringify(out));
  }
  return lines.join('\n');
}
