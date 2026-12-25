// AFD-398 (ADR-0041): the runs agents start, in the process that serves their tools: the stdio MCP
// server (headless) or VS Code (Copilot's tools, through the extension's own runner). The registry
// holds the limits (one live run per flow, two per process, a time limit per run, a short one for
// an unanswered pause), the lock across processes, the waits that answer "where did it stop", and
// the stop of every run when the client goes away. Where and how a run starts is the backend's.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentRunSettings,
  blockers,
  checkText,
  inspectText,
  type PartialArg,
  pointSpecs,
  RUN_LIMITS,
  type RunPreflight,
  type RunPreview,
  type RunToolName,
  type RunToolResult,
  type RunTools,
  readCheck,
  readInspect,
  readLaunch,
  readStatus,
  readStep,
  runConfirmation,
  statusText,
  UNCHECKED_TEXT,
} from '../../core/ai/runTools';
import { unknownField } from '../../core/ai/specs';
import type { FlowModel } from '../../core/flow/model';
import type { FlowDocument, Ulid } from '../../core/flow/types';
import type { RunView } from '../../core/protocol';
import { failuresOf } from '../../core/run/debug';
import type { FailureFilters, PointSpec } from '../../core/run/step';
import { stamp } from '../run/ids';
import { lockHolder, takeLock } from '../run/lock';
import type { StepDriver } from '../run/runFlow';

type Input = Record<string, unknown>;

/** A flow read and checked for a tool run; `context` is the backend's own, for `start`. */
export interface PreparedRun {
  preflight: RunPreflight;
  doc: FlowDocument;
  model: FlowModel;
  flowId: string;
  partial?: { node: Ulid; only: boolean };
  context?: unknown;
}

export interface StartRequest {
  id: string;
  debug?: { every: boolean; points: PointSpec[]; failures: FailureFilters };
  /** A pause nobody answers stops the run after this. */
  pauseTimeoutS: number;
  /** Read from the user's file by the registry; never in an answer. */
  vaultPassword?: string;
  /** What the audit log says besides the backend's own header. Never input values. */
  audit: Record<string, unknown>;
  signal: AbortSignal;
}

export interface StartHooks {
  report(run: RunView): void;
  /** The run started: how to stop it, and its driver when it is a debug run. */
  started(stop: () => Promise<void>, driver?: StepDriver): void;
  /** A line of the run's output, secrets already hidden. */
  output?(line: string): void;
}

export interface AgentRunBackend {
  /** Where the tools are served: the audit log's `source`. */
  source: 'mcp' | 'chat';
  /** The storage folder runs are kept in (runs/, audit.jsonl, the debug locks). */
  storage(): string;
  /** The agent's client, for the audit log. */
  client?(): { name: string; version?: string } | undefined;
  settings(): Promise<AgentRunSettings>;
  /** Reads the flow and what a check-mode run would touch; starts nothing. */
  prepare(
    path: string | undefined,
    inputs: Input,
    partial?: PartialArg,
  ): Promise<PreparedRun | { error: string }>;
  /** Starts the run; resolves with its last view when it has ended. Never rejects. */
  start(run: PreparedRun, request: StartRequest, hooks: StartHooks): Promise<RunView>;
  /** Where a run's output is when the backend does not keep it (VS Code: the run's terminal). */
  outputElsewhere?: string;
  /** Called when a run of a flow ends (VS Code: drops its probe; the MCP server: nothing). */
}

interface Entry {
  id: string;
  flowId: string;
  path: string;
  model: FlowModel;
  debug: boolean;
  view: RunView;
  live: boolean;
  driver?: StepDriver;
  stop?: () => Promise<void>;
  abort: AbortController;
  done: Promise<RunView>;
  output: string;
  stoppedBecause?: string;
  /** Stop was sent: the driver's pause is stale until the run ends. */
  stopping?: boolean;
  /** The agent asked for the stop (AFD-405): the end reads "stopped". */
  stopAsked?: boolean;
  timer?: NodeJS.Timeout;
}

/** The output kept per run for output_tail (the newest characters). */
const OUTPUT_KEPT = 100_000;
/** Ended runs remembered for flow_run_status. */
const ENDED_KEPT = 20;

/** The vault password file of the user setting: its text, or undefined when it cannot be read. */
export async function readVaultFile(path: string | undefined): Promise<string | undefined> {
  if (!path?.trim()) return undefined;
  const file = path.trim().replace(/^~(?=$|[\\/])/, homedir());
  try {
    // As ansible-playbook's --vault-password-file reads it: the first line, its end stripped.
    return (await readFile(file, 'utf8')).split(/\r?\n/)[0]?.trimEnd();
  } catch {
    return undefined;
  }
}

export interface AgentRunsOptions {
  /** Polling for waits, ms (tests make it short). */
  pollMs?: number;
}

export class AgentRuns implements RunTools {
  private readonly runs = new Map<string, Entry>();
  private closing = false;

  constructor(
    private readonly backend: AgentRunBackend,
    private readonly options: AgentRunsOptions = {},
  ) {}

  async call(name: RunToolName, input: Input): Promise<RunToolResult> {
    // AFD-405: a misspelt key is refused, not dropped. Keys that ask for a real run or a password
    // have refusals of their own in the readers; `flow` is the tools' other name for `path`.
    const {
      mode: _m,
      real: _r,
      check: _c,
      check_mode: _cm,
      vault_password: _v,
      password: _p,
      flow: _f,
      ...rest
    } = input ?? {};
    const unknown = unknownField(name, rest);
    if (unknown) return { text: unknown, isError: true };
    switch (name) {
      case 'flow_run_check':
        return this.check(input);
      case 'flow_run_launch':
        return this.launch(input);
      case 'flow_run_status':
        return this.status(input);
      case 'flow_run_step':
        return this.step(input);
      case 'flow_run_inspect':
        return this.inspect(input);
    }
    return { text: `Unknown tool ${name}`, isError: true };
  }

  /** What a launch with these arguments would run, for a confirmation; nothing starts. */
  async preview(input: Input): Promise<RunPreview | undefined> {
    const args = readCheck(input);
    if ('error' in args) return undefined;
    const prepared = await this.backend.prepare(args.path, args.inputs, args.partial);
    if ('error' in prepared) return undefined;
    const p = this.withLock(prepared);
    const settings = await this.backend.settings();
    const vault = settings.vaultFile ? await readVaultFile(settings.vaultFile) : undefined;
    return {
      path: p.path,
      ...(p.environment ? { environment: p.environment } : {}),
      ...(p.facts ? { hosts: p.facts.count } : {}),
      blocked: blockers(p, settings, vault !== undefined).length > 0,
      ...(p.unchecked.length ? { unchecked: p.unchecked } : {}),
    };
  }

  /** VS Code's confirmation of a launch or a step (ADR-0041): what runs, in words. */
  async confirmation(
    name: RunToolName,
    input: Input,
  ): Promise<{ title: string; message: string } | undefined> {
    const preview =
      name === 'flow_run_launch' ? await this.preview(input).catch(() => undefined) : undefined;
    const minutes = await this.backend
      .settings()
      .then((s) => s.runMinutes)
      .catch(() => undefined);
    return runConfirmation(name, input, preview, minutes);
  }

  /** The runs still going (for tests and the stop on close). */
  live(): string[] {
    return [...this.runs.values()].filter((e) => e.live).map((e) => e.id);
  }

  /**
   * Stops every live run and waits for them to end (a few seconds at most): the client went away,
   * so no container, ssh relay or paused run is left behind.
   */
  async stopAll(why = 'The agent’s session ended: the run was stopped.'): Promise<void> {
    this.closing = true;
    const live = [...this.runs.values()].filter((e) => e.live);
    for (const e of live) void this.stopEntry(e, why);
    await Promise.race([
      Promise.all(live.map((e) => e.done)),
      new Promise((r) => setTimeout(r, 5000).unref?.()),
    ]);
  }

  private async check(input: Input): Promise<RunToolResult> {
    const args = readCheck(input);
    if ('error' in args) return { text: args.error, isError: true };
    const prepared = await this.backend.prepare(args.path, args.inputs, args.partial);
    if ('error' in prepared) return { text: prepared.error, isError: true };
    const settings = await this.backend.settings();
    const vault = settings.vaultFile ? await readVaultFile(settings.vaultFile) : undefined;
    return { text: checkText(this.withLock(prepared), settings, vault !== undefined) };
  }

  /** AFD-405: the check names a debug run that holds the flow (VS Code, another agent). */
  private withLock(prepared: PreparedRun): RunPreflight {
    const locked = lockHolder(this.backend.storage(), prepared.flowId);
    return locked ? { ...prepared.preflight, locked } : prepared.preflight;
  }

  private async launch(input: Input): Promise<RunToolResult> {
    if (this.closing) return { text: 'The server is closing; nothing ran.', isError: true };
    const args = readLaunch(input);
    if ('error' in args) return { text: args.error, isError: true };
    const prepared = await this.backend.prepare(args.path, args.inputs, args.partial);
    if ('error' in prepared) return { text: prepared.error, isError: true };
    const { preflight, model, flowId } = prepared;
    const settings = await this.backend.settings();
    const vault = settings.vaultFile ? await readVaultFile(settings.vaultFile) : undefined;
    const stop = blockers(preflight, settings, vault !== undefined);
    if (stop.length)
      return {
        text: `Not run:\n${stop.map((s) => `- ${s}`).join('\n')}\nflow_run_check shows the whole check.`,
        isError: true,
      };
    let points: PointSpec[] = [];
    if (args.points.length) {
      const p = pointSpecs(model, args.points);
      if ('error' in p) return { text: p.error, isError: true };
      points = p.points;
    }
    // One run per flow, two per process (ADR-0041).
    const same = [...this.runs.values()].find((e) => e.live && e.flowId === flowId);
    if (same)
      return {
        text: `Run ${same.id} of ${same.path} is still going: one run per flow. flow_run_status shows it; flow_run_step with stop ends it.`,
        isError: true,
      };
    const live = this.live();
    if (live.length >= RUN_LIMITS.perProcess)
      return {
        text: `${live.length} runs are going (${live.join(', ')}): at most ${RUN_LIMITS.perProcess} at a time. Wait for one to end, or stop one with flow_run_step.`,
        isError: true,
      };
    // Two launches in one second get the same stamp: the second one a suffix.
    const base = stamp();
    let id = base;
    for (let n = 2; this.runs.has(id); n++) id = `${base}${n}`;
    const lock = await takeLock(
      this.backend.storage(),
      flowId,
      { what: `an agent's run (${this.backend.source})`, run: id },
      // AFD-405: a person chose Stop It where this lock refused their run.
      () => {
        const e = this.runs.get(id);
        if (e) void this.stopEntry(e, 'Stopped from VS Code: a person asked for the flow.');
      },
    );
    if ('held' in lock) return { text: lock.held, isError: true };

    const client = this.backend.client?.();
    const abort = new AbortController();
    const entry: Entry = {
      id,
      flowId,
      path: preflight.path,
      model,
      debug: args.debug,
      view: { id, mode: 'check', state: 'running', startedAt: new Date().toISOString() },
      live: true,
      abort,
      output: '',
      done: Promise.resolve(undefined as unknown as RunView),
    };
    this.runs.set(id, entry);
    entry.timer = setTimeout(
      () =>
        void this.stopEntry(
          entry,
          `Stopped after ${settings.runMinutes} minutes: the limit of a run from the tools (afd.ai.runTimeout).`,
        ),
      settings.runMinutes * 60_000,
    );
    entry.timer.unref?.();
    entry.done = this.backend
      .start(
        prepared,
        {
          id,
          ...(args.debug
            ? {
                debug: {
                  every: args.stopOnEntry,
                  points,
                  failures: failuresOf(args.failures),
                },
              }
            : {}),
          pauseTimeoutS: RUN_LIMITS.pauseS,
          ...(vault !== undefined ? { vaultPassword: vault } : {}),
          audit: {
            source: this.backend.source,
            ...(client ? { client: { name: client.name, version: client.version } } : {}),
            debug: args.debug,
          },
          signal: abort.signal,
        },
        {
          report: (run) => {
            entry.view = { ...run, id };
          },
          started: (stopRun, driver) => {
            entry.stop = stopRun;
            entry.driver = driver;
          },
          output: (line) => {
            entry.output = `${entry.output}${line}\n`.slice(-OUTPUT_KEPT);
          },
        },
      )
      .catch(
        (e: unknown): RunView => ({
          id,
          mode: 'check',
          state: 'error',
          startedAt: entry.view.startedAt,
          error: e instanceof Error ? e.message : String(e),
        }),
      )
      .then((run) => {
        entry.view = { ...run, id };
        entry.live = false;
        entry.driver = undefined;
        if (entry.timer) clearTimeout(entry.timer);
        lock.release();
        this.forgetOld();
        return entry.view;
      });
    await this.wait(entry, args.waitS);
    return {
      text: `Started run ${id} in check mode${args.debug ? ' as a debug run' : ''}.\n${preflight.unchecked.length ? `${UNCHECKED_TEXT}: ${preflight.unchecked.join(', ')}\n` : ''}${this.statusOf(entry)}`,
    };
  }

  private pick(run: string | undefined): Entry | RunToolResult {
    if (run) {
      const e = this.runs.get(run);
      return (
        e ?? {
          text: `No run ${run} here: a run is known to the process that started it, while it goes and a while after.${this.runs.size ? ` Runs here: ${[...this.runs.keys()].join(', ')}` : ''}`,
          isError: true,
        }
      );
    }
    const all = [...this.runs.values()];
    const live = all.filter((e) => e.live);
    const one =
      live.length === 1 ? live[0] : live.length === 0 && all.length ? all.at(-1) : undefined;
    return (
      one ?? {
        text: all.length
          ? `Name the run: ${all.map((e) => `${e.id} (${e.path}${e.live ? ', going' : ''})`).join(', ')}`
          : 'No runs here yet: flow_run_launch starts one.',
        isError: true,
      }
    );
  }

  private statusOf(entry: Entry, outputTail = 0): string {
    const paused = entry.live && !entry.stopping ? entry.driver?.paused() : undefined;
    return statusText(entry.view, {
      run: entry.id,
      path: entry.path,
      model: entry.model,
      debug: entry.debug,
      ...(paused ? { paused } : {}),
      ...(entry.stopping && entry.live ? { stopping: true } : {}),
      ...(entry.stopAsked ? { stopAsked: true } : {}),
      ...(entry.stoppedBecause ? { stoppedBecause: entry.stoppedBecause } : {}),
      ...(outputTail > 0
        ? this.backend.outputElsewhere
          ? { outputElsewhere: this.backend.outputElsewhere }
          : { output: entry.output.slice(-outputTail) }
        : {}),
    });
  }

  private async status(input: Input): Promise<RunToolResult> {
    const args = readStatus(input);
    if ('error' in args) return { text: args.error, isError: true };
    const entry = this.pick(args.run);
    if (!('model' in entry)) return entry;
    return { text: this.statusOf(entry, args.outputTail) };
  }

  private async step(input: Input): Promise<RunToolResult> {
    const args = readStep(input);
    if ('error' in args) return { text: args.error, isError: true };
    const entry = this.pick(args.run);
    if (!('model' in entry)) return entry;
    if (!entry.live) return { text: `The run has ended.\n${this.statusOf(entry)}`, isError: true };
    if (entry.stopping && args.command !== 'stop')
      return { text: `The run is stopping.\n${this.statusOf(entry)}`, isError: true };
    const paused = entry.driver?.paused();
    if (args.command === 'stop') {
      entry.stopAsked = true;
      // Asked again while stopping: the stop already went out; only the wait is left.
      if (!entry.stopping) {
        if (paused && entry.driver) {
          const why = await entry.driver.send('stop');
          if (why) await this.stopEntry(entry);
        } else await this.stopEntry(entry);
      }
      // AFD-402: the pause stays in the driver until the run goes on, so stop waits for the end
      // itself, not for a pause, and never answers with the pause it ended.
      if (entry.live) entry.stopping = true;
      await this.wait(entry, args.waitS, undefined, true);
      return { text: this.statusOf(entry) };
    }
    if (!entry.driver)
      return {
        text: `${args.command} needs a debug run (flow_run_launch with debug: true); this run goes to its end. flow_run_step with stop ends it.`,
        isError: true,
      };
    if (args.command === 'pause' && paused) return { text: this.statusOf(entry) };
    if (args.command !== 'pause' && !paused)
      return {
        text: `The run is not paused: ${args.command} answers a pause. flow_run_step with pause pauses it before the next step.\n${this.statusOf(entry)}`,
        isError: true,
      };
    const why = await entry.driver.send(args.command);
    if (why) return { text: `${why}\n${this.statusOf(entry)}`, isError: true };
    await this.wait(entry, args.waitS, paused?.id);
    return { text: this.statusOf(entry) };
  }

  private async inspect(input: Input): Promise<RunToolResult> {
    const args = readInspect(input);
    if ('error' in args) return { text: args.error, isError: true };
    const entry = this.pick(args.run);
    if (!('model' in entry)) return entry;
    if (!entry.live)
      return { text: 'The run has ended: there is nothing to look into.', isError: true };
    if (!entry.driver || !entry.debug)
      return {
        text: 'Variables need a debug run (flow_run_launch with debug: true), paused at a step.',
        isError: true,
      };
    return inspectText(await entry.driver.inspect(args.op, args.args));
  }

  /** Stops a run: at its pause when it waits at one (stats written), else its process. */
  private async stopEntry(entry: Entry, because?: string): Promise<void> {
    if (!entry.live) return;
    if (because) entry.stoppedBecause = because;
    const driver = entry.driver;
    if (driver?.paused() && !(await driver.send('stop'))) return;
    entry.abort.abort();
    await entry.stop?.();
  }

  /** Waits for the next pause (not `past`; none with `end`), the end, or `waitS` seconds. */
  private wait(entry: Entry, waitS: number, past?: string, end = false): Promise<void> {
    const settled = () => {
      if (!entry.live) return true;
      if (end) return false;
      const p = entry.driver?.paused();
      return !!p && p.id !== past;
    };
    if (settled() || waitS <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const end = Date.now() + waitS * 1000;
      const timer = setInterval(() => {
        if (settled() || Date.now() >= end) {
          clearInterval(timer);
          resolve();
        }
      }, this.options.pollMs ?? 200);
      void entry.done.then(() => {
        clearInterval(timer);
        resolve();
      });
    });
  }

  private forgetOld(): void {
    const ended = [...this.runs.values()].filter((e) => !e.live);
    for (const e of ended.slice(0, Math.max(0, ended.length - ENDED_KEPT))) this.runs.delete(e.id);
  }
}

/** Where the MCP server keeps runs: the extension's storage it was installed in (…/mcp/..). */
export function mcpStorage(serverDir: string, env: NodeJS.ProcessEnv, tmp: string): string {
  if (env.AFD_MCP_STORAGE?.trim()) return env.AFD_MCP_STORAGE.trim();
  const parts = serverDir.split(/[\\/]/);
  if (parts.at(-1) === 'mcp') return join(serverDir, '..');
  return join(tmp, 'afd-mcp-storage');
}
