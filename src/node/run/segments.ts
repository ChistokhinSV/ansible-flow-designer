// Runs of a flow with top-level approvals outside AWX (AFD-272, ADR-0016). The flow's code comes
// in segments (engine/optionA): `start` runs until the hosts reach an approval and carries the
// host sets in set_stats; after a decision `<gate>-approved` or `<gate>-rejected` restores them
// and goes on; `finish` runs the outcome when no host reached the gate. AWX chains them as a
// workflow; here they are chained step by step:
//
// - `segmentOutcome` reads what a segment's run ended with (its events): the host sets it
//   carried, and whether hosts wait at its gate.
// - `nextSegment` names the segment to run after a decision (or after an empty gate).
// - `segmentInputs` are the next segment's inputs: the run's, the carried sets, the decision.
// - `segmentsSummary` is the run as one: every segment's events, summarized with the flow's routes.
//
// A host that waits for a decision longer than a process should (a server that may restart)
// keeps the carried sets itself and calls these between processes. `runSegments` chains them in
// one call, with a `decide` that waits for each gate's decision.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SegmentFile } from '../../core/engine/types';
import type { Ulid } from '../../core/flow/types';
import type { RunApproval, RunView } from '../../core/protocol';
import { vetCarried } from '../../core/run/carry';
import { type RunSummary, summarizeRun } from '../../core/run/events';
import { parseExact } from '../../core/run/exactNumbers';
import type { StepControl } from '../../core/run/step';
import { withoutBookkeeping } from '../awx/awxWorkflow';
import { runsDir } from './pastRuns';
import { type RunFlowHooks, type RunFlowRequest, runFlow, type StepDriver } from './runFlow';

/** How a gate was decided. `timeout` takes the approval's timeout port (else rejected's). */
export type GateDecision = 'approved' | 'rejected' | 'timeout';

/** What a segment's run left for the next one. */
export interface SegmentOutcome {
  /** The set_stats data the segment carried (`afd_hostsets`, `afd_gate_empty`); empty if none. */
  carried: Record<string, unknown>;
  /** Hosts wait at the segment's gate: a decision is needed. */
  waiting: boolean;
  /** The gate had no host: the flow goes on with `finish`. */
  empty: boolean;
  /**
   * AFD-460: an end stopped the run before the gate (`afd_stopped_all`): nobody is asked, also
   * when hosts wait there, and the flow only finishes. `empty` is true too, so a runner that
   * does not know this word still goes to `finish`.
   */
  stopped: boolean;
}

/** The carried data of a segment's run, from its events (the last stats event's `custom`). */
export function segmentOutcome(segment: SegmentFile, events: string): SegmentOutcome {
  let carried: Record<string, unknown> = {};
  for (const line of events.split('\n')) {
    if (!line.includes('"stats"')) continue;
    try {
      // AFD-560: 17.0 and an ID of 18 digits must reach the next part as they are.
      const e = parseExact(line) as { event?: string; custom?: Record<string, unknown> };
      if (e.event === 'stats' && e.custom) carried = e.custom;
    } catch {}
  }
  const yes = (v: unknown) => String(v).toLowerCase() === 'true';
  const stopped = yes(carried.afd_stopped_all);
  const empty = yes(carried.afd_gate_empty) || stopped;
  return {
    carried,
    waiting: !!segment.gate && !empty && 'afd_hostsets' in carried,
    empty,
    stopped,
  };
}

/**
 * The segment after `from`: its approved or rejected continuation for a decision (a timeout runs
 * the rejected one, which then takes the timeout port), `finish` when nobody reached its gate.
 * Undefined when there is none: the run has ended.
 */
export function nextSegment(
  segments: SegmentFile[],
  from: string,
  decision: GateDecision | 'empty',
): SegmentFile | undefined {
  if (decision === 'empty') return segments.find((s) => s.finish);
  const outcome = decision === 'approved' ? 'approved' : 'rejected';
  return segments.find((s) => s.parent === from && s.entry?.outcome === outcome);
}

/** The inputs of the segment after a decision: the run's, the carried host sets, the decision. */
export function segmentInputs(
  inputs: Record<string, unknown>,
  carried: Record<string, unknown>,
  decision?: GateDecision,
): Record<string, unknown> {
  // Shown to people, or said to the runner: no part of the run reads them.
  const { afd_outputs, afd_summaries, afd_messages, afd_held, ...data } = carried;
  return { ...inputs, ...data, ...(decision ? { afd_gate_outcome: decision } : {}) };
}

/** The run as one: the events of its segments in order, summarized with the flow's routes. */
export function segmentsSummary(
  events: string[],
  routes: Parameters<typeof summarizeRun>[1],
): RunSummary {
  // The plays that restore and carry host sets run on localhost outside any node.
  return withoutBookkeeping(summarizeRun(events.filter(Boolean).join('\n'), routes));
}

export interface SegmentsHooks extends RunFlowHooks {
  /**
   * The decision for the approval `gate`, when hosts wait there. Called with the run as it is
   * then (state `running`, the gate's approval `waiting`). Rejects to stop the run.
   */
  decide(gate: Ulid, run: RunView): Promise<{ decision: GateDecision } & Partial<RunApproval>>;
}

/**
 * Runs a flow with approval gates segment by segment in one call: each segment is a `runFlow` of
 * its playbook (folder `<id>-<n>`), each gate waits for `decide`. Reports the run as one (id
 * `request.id`), with its approvals; resolves with the finished run. Never rejects.
 */
export async function runSegments(
  request: RunFlowRequest,
  segments: SegmentFile[],
  hooks: SegmentsHooks,
): Promise<RunView> {
  const generated = request.playbook.slice(0, request.playbook.lastIndexOf('/') + 1);
  const approvals: Record<Ulid, RunApproval> = {};
  const events: string[] = [];
  let segment = segments.find((s) => s.name === 'start');
  let inputs = request.inputs;
  let last: RunView | undefined;
  // AFD-346: a step-by-step run's driver of the segment going, and the control it ended with.
  let driver: StepDriver | undefined;
  let stepControl: StepControl | undefined;
  let inside: Ulid | undefined;
  /** The run as one, with what the segments that ended did. */
  const view = (run: RunView): RunView => ({
    ...run,
    id: request.id,
    summary: segmentsSummary(events, request.code.routes),
    ...(Object.keys(approvals).length ? { approvals: { ...approvals } } : {}),
  });
  for (let k = 0; segment; k++) {
    const current = segment;
    const id = `${request.id}-${k}`;
    const run = await runFlow(
      {
        ...request,
        id,
        playbook: `${generated}${current.file}`,
        inputs,
        // AFD-346: each segment process reads the control the one before ended with; after a
        // decision it starts inside the approval step, which paused in the segment before.
        ...(request.step
          ? {
              step: {
                ...request.step,
                ...(stepControl ? { control: stepControl } : {}),
                ...(inside ? { inside } : {}),
              },
            }
          : {}),
      },
      {
        ...hooks,
        started: (stop, step) => {
          driver = step;
          return hooks.started?.(stop, step);
        },
        // While a segment runs: what the ones before did, and what this one does so far.
        report: (r) =>
          hooks.report({
            ...r,
            id: request.id,
            ...(r.summary ? { summary: mergeLive(events, r.summary, request.code.routes) } : {}),
            ...(Object.keys(approvals).length ? { approvals: { ...approvals } } : {}),
          }),
      },
    );
    last = run;
    stepControl = driver?.control() ?? stepControl;
    driver = undefined;
    const text = await readFile(
      join(runsDir(request.storage, request.doc.flow.id), id, 'events.jsonl'),
      'utf8',
    ).catch(() => '');
    events.push(text);
    // Stopped, ended from outside, lost: nothing is asked or started after it.
    if (run.state === 'error') break;
    const outcome = segmentOutcome(current, text);
    if (!current.gate) break;
    if (outcome.empty || outcome.waiting) {
      // Before anybody is asked: a value a later step reads cannot be kept while the run waits.
      const vetted = vetCarried(request.doc, current.name, outcome.carried, outcome.empty);
      if (vetted.stop) {
        const stopped: RunView = view({
          ...run,
          state: 'error',
          error: vetted.stop,
          finishedAt: new Date().toISOString(),
        });
        hooks.report(stopped);
        return stopped;
      }
      outcome.carried = vetted.carried;
    }
    if (outcome.empty) {
      segment = nextSegment(segments, current.name, 'empty');
      inside = undefined;
      inputs = segmentInputs(request.inputs, outcome.carried);
      continue;
    }
    if (!outcome.waiting) break;
    approvals[current.gate] = { status: 'waiting' };
    const waiting = view({ ...run, state: 'running' });
    hooks.report(waiting);
    let decided: { decision: GateDecision } & Partial<RunApproval>;
    try {
      decided = await hooks.decide(current.gate, waiting);
    } catch {
      approvals[current.gate] = { status: 'waiting' };
      const stopped: RunView = view({
        ...run,
        state: 'error',
        error: 'Stopped while waiting for approval',
        errorCode: 'cancelled',
        finishedAt: new Date().toISOString(),
      });
      hooks.report(stopped);
      return stopped;
    }
    const { decision, ...said } = decided;
    approvals[current.gate] = {
      ...said,
      status:
        decision === 'approved' ? 'approved' : decision === 'timeout' ? 'timed out' : 'rejected',
    };
    segment = nextSegment(segments, current.name, decision);
    inside = current.gate;
    inputs = segmentInputs(request.inputs, outcome.carried, decision);
  }
  const done = view(
    last ?? {
      id: request.id,
      mode: request.mode,
      state: 'error',
      startedAt: request.startedAt,
      error: 'The flow has no start segment',
    },
  );
  hooks.report(done);
  return done;
}

/** A live segment's summary added to what the segments before it did. */
function mergeLive(
  before: string[],
  live: RunSummary,
  routes: Parameters<typeof summarizeRun>[1],
): RunSummary {
  if (before.length === 0) return withoutBookkeeping(live);
  const earlier = segmentsSummary(before, routes);
  const merged = (a: RunSummary['nodes'] = {}, b: RunSummary['nodes'] = {}) => {
    const nodes: RunSummary['nodes'] = structuredClone(a);
    for (const [node, ports] of Object.entries(b))
      for (const [port, hosts] of Object.entries(ports)) {
        nodes[node] ??= {};
        const into = nodes[node] as Record<string, string[]>;
        into[port] = [...new Set([...(into[port] ?? []), ...hosts])];
      }
    return nodes;
  };
  return withoutBookkeeping({
    ...live,
    nodes: merged(earlier.nodes, live.nodes),
    // AFD-353: the steps that led out of their subflow, in the segments before and in this one.
    ...(earlier.exits || live.exits ? { exits: merged(earlier.exits, live.exits) } : {}),
    hosts: [...new Set([...earlier.hosts, ...live.hosts])],
    failures: [...earlier.failures, ...live.failures],
    outcome: { ...earlier.outcome, ...live.outcome },
    unreachable: [...new Set([...earlier.unreachable, ...live.unreachable])],
    // AFD-341: the input values the segments before recorded, and this one's so far.
    ...(earlier.inputs || live.inputs ? { inputs: mergeInputs(earlier.inputs, live.inputs) } : {}),
    // AFD-460: an end that stopped the run in a segment before this one.
    ...((earlier.stoppedAll ?? live.stoppedAll)
      ? { stoppedAll: earlier.stoppedAll ?? live.stoppedAll }
      : {}),
  });
}

function mergeInputs(a: RunSummary['inputs'], b: RunSummary['inputs']): RunSummary['inputs'] {
  const out: NonNullable<RunSummary['inputs']> = { ...(a ?? {}) };
  for (const [node, byHost] of Object.entries(b ?? {})) out[node] = { ...out[node], ...byHost };
  return out;
}
