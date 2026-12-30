// Code generation behind an engine interface (ADR-0003): Option A now, an Option B runner later.
import type { FlowDocument, Ulid } from '../flow/types';
import type { Finding } from '../flow/validate';

export interface GenerateOptions {
  /** Flow file name; generated files sit in `generated/` next to it and point at `../<source>`. */
  source: string;
  eol?: '\n' | '\r\n';
  /** Adds `afd_simulate` hooks so runs can send chosen hosts down failure paths (engine tests). */
  simulate?: boolean;
  /**
   * Scenario tests (AFD-58), with `simulate`: every step runs as its stub, so no binding runs, and a
   * decision takes true unless afd_simulate forces false (the steps feeding its condition are stubs).
   */
  stubAll?: boolean;
  /**
   * The repository root relative to `generated/` (forward slashes), for playbook bindings, whose
   * refs are repository paths. Default `../../..`: flows/<key>/generated (decision 8).
   */
  root?: string;
}

export interface GeneratedFile {
  /** File name inside `generated/`. */
  name: string;
  text: string;
  /** Flow level the file compiles (`root` or the subflow node id). */
  level: string;
}

/** Lines of one node's play in its file (0-based, end exclusive). */
export interface PlayRange {
  file: string;
  start: number;
  end: number;
}

/** What a routing group means: the hosts that left `node` through `port`. */
export interface Route {
  node: Ulid;
  port: string;
  /**
   * AFD-353: steps inside subflows whose port leads into this group through the boundary (or by
   * bubbling up), by step: that step's port, then each subflow's on the way (`node` itself not
   * included). Without it the step read "not reached" on the run canvas though its hosts ran it.
   */
  via?: Record<Ulid, Route[]>;
  /**
   * AFD-499: a step that leads into this group through several of its ports (a rollback whose
   * hosts leave the subflow as failed, however it went), by step: each port's way, as in `via`,
   * which holds one of them. The run's events say which a host took.
   */
  ways?: Record<Ulid, Route[][]>;
  /**
   * AFS-208: the outcome play fails the hosts in this group (an open fail port, a failed end), with
   * this message. Ansible can leave such a host out of that play and still end with 0 (an include
   * error that a rescue routed: Ansible keeps the host failed and runs no later play on it): the
   * run summary then fails it itself.
   */
  fails?: string;
}

/** One playbook of an AWX workflow split at top-level approvals (AFD-11, ADR-0016). */
export interface SegmentFile {
  name: string;
  /** File name inside `generated/`. */
  file: string;
  /** The approval that ends it: AWX asks there, then runs `<gate>-approved` or `-rejected`. */
  gate?: Ulid;
  entry?: { approval: Ulid; outcome: 'approved' | 'rejected' };
  parent?: string;
  /**
   * With `gate`: the top-level steps that run after the decision for the hosts that wait, because
   * another branch brings them there too (a join after a parallel). Always there, also when empty:
   * code without it comes from a version that ran such steps too early, twice or not at all.
   */
  held?: Ulid[];
  /** Runs the outcome only, when no host reached a gate. */
  finish?: boolean;
}

export interface GenerateResult {
  ok: boolean;
  /** Level files first (the root playbook is files[0]), then AWX segment files. */
  files: GeneratedFile[];
  /** Present when top-level approvals split the flow for AWX. */
  segments?: SegmentFile[];
  findings: Finding[];
  routes: Record<string, Route>;
  plays: Record<Ulid, PlayRange>;
  /** With `simulate`: the root playbook's plays as a plan the scenario simulator runs (AFD-114). */
  plan?: RunPlan;
}

/**
 * What the root playbook of a simulate build does, play by play in run order (AFD-114, ADR-0032):
 * the scenario simulator runs it over host sets instead of Ansible running the YAML. It is the
 * generator's own routing (wiring, subflow exits, bubbling), so the two cannot disagree on where a
 * port leads; only how a play treats its hosts is the simulator's.
 */
export interface RunPlan {
  /** The flow input the start pattern reads (the targets input). */
  start?: string;
  steps: PlanStep[];
  /** The outcome play's entries in order: a host fails at the first whose groups hold it. */
  outcome: { groups: string[]; name: string; msg: string }[];
}

/** A pattern part of a play's `hosts`: a routing group, or the hosts the run starts on. */
export type HostTerm = { group: string } | { start: true };

interface StepBase {
  node: Ulid;
  /** The node run events are recorded on (a rolling subflow's steps: the subflow, AFD-55). */
  attribute: Ulid;
  /** Key path (`sub/step`) the scenario's `force` and `approvals` name it by. */
  key: string;
  /** `[key] title`, as the task names in the generated code read. */
  label: string;
  hosts: HostTerm[];
  /** Each output port the play routes into, with the group it routes to (resolved). */
  ports: Record<string, string>;
  /** `serial` set on the play (batches). */
  serial: boolean;
  /**
   * AFD-460: the ports that lead to an end that stops the run, with that end: a host that takes
   * one stops the run for every host.
   */
  stops?: Record<string, Ulid>;
}

/**
 * AFD-504: a step whose binding runs once for all its hosts: an outcome forced on one of them is
 * every host's, as the one result is in a run. `failure`: the failure too (no ignore_errors).
 */
export interface RunOnce {
  failure: boolean;
}

export type PlanStep =
  | (StepBase & {
      kind: 'task';
      /** The stub's message, `TODO: intent`, recorded on a failed host. */
      todo: string;
      /**
       * max_fail_percentage: the limit, against the hosts this step fails (AFD-144). `handled`: past
       * it every host takes the step's failure route; without it the run stops there.
       */
      maxFail?: {
        limit: number;
        handled?: true;
        /** The batches of the play; `perBatch`: the limit is a share of each (AFD-562). */
        serial?: string | number;
        perBatch?: true;
      };
      /** AFD-560: a playbook step: a host it fails is out of the run, and only ok_hosts goes on. */
      playbook?: true;
      once?: RunOnce;
    })
  | (StepBase & { kind: 'decision' })
  | (StepBase & { kind: 'approval' })
  | (StepBase & { kind: 'parallel' })
  | (StepBase & {
      kind: 'join';
      mode: 'all' | 'any';
      /** The groups the join's wires fill (sources other than start). */
      members: string[];
      /**
       * AFD-489: what `all` asks of a host: one of the groups in `any`, for each entry. An entry
       * with `took` asks only the hosts in one of those groups (they went through that fork).
       */
      needs: { took?: string[]; any: string[] }[];
    })
  | (StepBase & {
      /** AFD-562: the hosts go on by `ports` when none of the pattern's hosts is in the run. */
      kind: 'gate';
      pattern: string;
      /** The group of the hosts that go in. */
      inside: string;
    })
  | (StepBase & {
      /** AFD-562: a subflow's own hosts go in; by `empty` the hosts that arrive when it has none. */
      kind: 'enter';
      pattern: string;
      optional: boolean;
      /** The groups of the hosts that wait, of those that go in, and set when some failed before. */
      arriving: string;
      inside: string;
      short: string;
      /** The groups of the hosts that failed before. */
      before: string[];
      /** The group with all the hosts there are (a job with a limit around it). */
      within?: string;
    })
  | (StepBase & {
      /** The hosts that waited go on, by what became of those inside (`bad`: the failed ones). */
      kind: 'leave';
      mode: 'play' | 'job';
      arriving: string;
      inside: string;
      short: string;
      bad: string[];
      failed: string;
    })
  | (StepBase & {
      kind: 'target';
      /** The inventory_target pattern the work runs on (AFD-14). */
      pattern: string;
      todo: string;
      maxFail?: number;
      playbook?: true;
      once?: RunOnce;
    });

export interface Engine {
  readonly id: string;
  generate(doc: FlowDocument, options: GenerateOptions): GenerateResult;
}
