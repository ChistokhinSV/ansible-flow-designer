// One run of a flow's generated code (AFD-271): what the extension's local run and a server's run
// have in common. The caller has generated the code, resolved the environment, collected the
// inputs and asked whatever it asks; from there this writes the run's folder, starts
// ansible-playbook, follows its events into a view of the run, redacts and keeps the result.
//
// What differs between hosts is given as hooks: how the process is started (a VS Code terminal
// task, or a plain child process), who is told that the run went quiet, what is cleaned up.
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GenerateResult } from '../../core/engine/types';
import { modelOf } from '../../core/flow/model';
import { flowInputSecret } from '../../core/flow/secretInput';
import { nodeDesigns } from '../../core/flow/semantic';
import type { FlowDocument, Ulid } from '../../core/flow/types';
import type { RunErrorCode, RunView } from '../../core/protocol';
import {
  type ProcessSpec,
  type RepositoryConfig,
  runProcess,
  splitInputs,
} from '../../core/run/command';
import type { Environment } from '../../core/run/environment';
import { createSummarizer, type RunSummary, summarizeRun } from '../../core/run/events';
import { inventorySaid, unreadWords, WANTED_FILE } from '../../core/run/inventoryCheck';
import { targetsOf } from '../../core/run/launch';
import { launchVarsJson, launchVarsProblem } from '../../core/run/launchVars';
import { reasonOf } from '../../core/run/reason';
import { redactLine, redactPlain, redactText, secretValues } from '../../core/run/redact';
import { inCopy, remotePaths } from '../../core/run/ssh';
import {
  answer,
  type FailureFilters,
  hasSettings,
  type InspectAnswer,
  type InspectArgs,
  type InspectOp,
  inspectRequest,
  normalPoints,
  type PointSpec,
  pauseRefusal,
  pointNode,
  type RunStep,
  STEP_CONTROL,
  type StepCommand,
  type StepControl,
  type StepPause,
  startControl,
  stepEvent,
  stepState,
  stoppedLine,
} from '../../core/run/step';
import type { Fate } from '../ssh/hostCopy';
import { followRunFile, putRunFile, removeRunDir } from '../ssh/remote';
import { appendAudit } from './audit';
import { brokenOff, hasStats } from './ended';
import { type Execution, startProcess } from './exec';
import { type Inspector, localInspector, sshInspector } from './inspect';
import { dropFollowed, goingBeside, keepFollowed } from './leftRuns';
import { keepRun, runsDir } from './pastRuns';
import { writeControl } from './stepChannel';
import { stopStarted } from './stop';
import { dropVars, KEEP_RUNS, pruneRuns } from './storage';
import { tailFile } from './tail';

/** How often a live run updates its view, at most (AFD-81). */
export const LIVE_MS = 500;
/** No new events for this long: the run may wait for input. */
export const STALL_MS = 20_000;

export interface RunFlowRequest {
  /** The run's id (`stamp()`), which names its folder. */
  id: string;
  startedAt: string;
  mode: 'check' | 'real';
  doc: FlowDocument;
  /**
   * AFD-577: this process can end before the run does (a window that is reloaded): the run is then
   * found again in `storage`, asked about before the next one, and listed with how it ended.
   */
  leaves?: boolean;
  /** The code that runs: its routes map the events back to nodes. */
  code: GenerateResult;
  env: Environment;
  /** The environment's name for people ("afd-ee:2.19 (docker)"). */
  environment: string;
  /** Repository root on this machine. */
  root: string;
  /** Folder with afd_probe/ and callback_plugins/afd_events.py. */
  probeDir: string;
  /** The playbook to run, relative to `root`, with forward slashes. */
  playbook: string;
  inventory?: string;
  /** Where runs are kept: `<storage>/runs/<flow id>/<run id>/`, and the audit log. */
  storage: string;
  /** How many runs of the flow to keep (default `KEEP_RUNS`). */
  keepRuns?: number;
  /**
   * Flow input values. Secret ones never reach a file. AFD-502: Ansible gets them as data, so
   * template text in one is passed as it is; only the flow's own default of an input is rendered.
   */
  inputs: Record<string, unknown>;
  vaultPassword?: string;
  /** The repository's own callbacks, kept running beside the run's (`repositoryCallbacks`). */
  callbacks?: RepositoryConfig;
  /** AFD-341: record each step's input values (default); false turns it off for this run. */
  recordInputs?: boolean;
  /**
   * The hosts and groups the run is started for (default: its targets input's): those the
   * inventory does not have are named in the result, which is then no success.
   */
  wanted?: string[];
  /** AFD-244: the run is of a part of the flow; its code is in a folder of its own. */
  partial?: RunView['partial'];
  /** AFD-451: generated files the run uses as edited by hand and kept with a reason. */
  keptCode?: string[];
  /** AFD-247: paths the SSH copy needs that Git does not list (a partial run's folder). */
  syncAlso?: string[];
  /**
   * AFD-413 (server ADR-0041 D4): the commit `root` holds, when it is a snapshot of a repository
   * (`git archive`, a worker's unpacked job) rather than a checkout. Nothing of Git is read then:
   * an SSH host gets every file of the folder. The audit log's launch names the commit.
   */
  commit?: string;
  /** What the audit log says about the launch, besides the run's id. Never input values. */
  audit?: Record<string, unknown>;
  /** Stops the run when it aborts. */
  signal?: AbortSignal;
  /**
   * AFD-346 (ADR-0039): run step by step: pause before every step (`every`) or only at `points`;
   * a pause nobody answers for `timeoutS` stops the run. `control` is the control to start with
   * (a later approval segment: the one the segment before had); `inside` the step it starts in.
   * ADR-0040: `debug` makes it a debug run (AFD_DEBUG=1): points with settings, inspect requests,
   * and a pause on failure as `failures` says (a host failed: on by default).
   */
  step?: {
    every: boolean;
    points: PointSpec[];
    timeoutS: number;
    control?: StepControl;
    inside?: Ulid;
    debug?: boolean;
    failures?: FailureFilters;
  };
}

/** AFD-346: how the host drives a step-by-step run while it goes. */
export interface StepDriver {
  /**
   * Step, Continue, Pause, Stop or (at a failure pause of a debug run) Retry; resolves with why
   * it could not be sent, if it could not. `pause`: the pause it is meant for (pauseRefusal): the
   * canvas, the debug toolbar and an agent can drive one run, and each sees it a moment later.
   */
  send(command: StepCommand, pause?: string): Promise<string | undefined>;
  /** New pause points (bare ids, or with settings in a debug run), for the next step boundary. */
  setPoints(points: PointSpec[]): Promise<string | undefined>;
  /** ADR-0040: which failures pause a debug run, from the next step on. */
  setFailures(failures: FailureFilters): Promise<string | undefined>;
  /** The pause the run waits at now. */
  paused(): StepPause | undefined;
  /** The control last written, with the hit counts so far (a later segment starts with it). */
  control(): StepControl;
  /**
   * ADR-0040 §2: a request about the pause the run waits at now (variables, evaluate, watch);
   * resolves with the run's answer, `{gone: true}` when no pause waits. Never rejects.
   */
  inspect(op: InspectOp, args?: InspectArgs): Promise<InspectAnswer>;
}

export interface RunFlowHooks {
  /** The run's view: when it starts, as it goes (at most every `LIVE_MS`), and when it ends. */
  report(run: RunView): void;
  /**
   * Starts the process. Default: a child process whose output goes to `log`. `stopping` says the
   * run is being stopped, for a host whose process may end without an exit code then.
   */
  execute?(
    spec: ProcessSpec,
    env: Record<string, string>,
    stopping: () => boolean,
  ): Execution | Promise<Execution>;
  /** The default process's output, line by line. */
  log?(line: string): void;
  /**
   * The run started; `stop` ends it, `step` drives a step-by-step run. Returns what to call when
   * the run has ended.
   */
  started?(stop: () => Promise<void>, step?: StepDriver): (() => void) | undefined;
  /** Whether to watch for a run gone quiet (no event for `STALL_MS`). */
  watchQuiet?: boolean;
  /**
   * An earlier run of the folder that is not followed here still goes on (`words` say so): whether
   * to start this one all the same. Without it the run starts, and its view says it.
   */
  beside?(words: string): Promise<boolean>;
  /** The run went quiet. */
  quiet?(): void;
  /** The process ended; before its events are read. */
  ended?(): Promise<void>;
  /** How the run ended, before it is kept and reported. */
  finished?(end: {
    stopped: boolean;
    rc: number | undefined;
    events: boolean;
    summary: RunSummary;
  }): void;
}

/** Runs the flow's code and resolves with the finished run (also reported). Never rejects. */
export async function runFlow(request: RunFlowRequest, hooks: RunFlowHooks): Promise<RunView> {
  const copy: { release: () => void } = { release: () => undefined };
  try {
    return await runInCopy(request, hooks, copy);
  } finally {
    copy.release();
  }
}

/** A run nobody sees any more, and where it says how it ends. */
export function lostWords(env: Environment, dir: string | undefined, stopped: boolean): string {
  const where = env.kind === 'ssh' ? env.host : env.kind === 'wsl' ? 'WSL' : 'this machine';
  const said = stopped ? 'Stop did not get through' : 'Connection lost';
  const look = dir
    ? `. Look on ${env.kind === 'ssh' ? env.host : ''} in ${dir.replace('$HOME', '~')}: the file exit appears there when it has ended (0: all went well), events.jsonl has its steps`
    : '';
  return `${said}: the run may still go on on ${where}${look}`;
}

/** The links a run goes without, in one line: names can hold line breaks. */
const leftWords = (left: string[]) =>
  `Links that lead out of this folder, not there for this run: ${left.join(', ')}`.replace(
    /\p{Cc}/gu,
    '?',
  );

async function runInCopy(
  request: RunFlowRequest,
  hooks: RunFlowHooks,
  /** Set once the run has a copy of its own on an SSH host. */
  copy: { release: () => void },
): Promise<RunView> {
  const { id, mode, doc, code, startedAt, vaultPassword, partial, keptCode } = request;
  const fail = (error: string, errorCode?: RunErrorCode): RunView => {
    const run: RunView = {
      id,
      mode,
      state: 'error',
      startedAt,
      error,
      ...(errorCode ? { errorCode } : {}),
    };
    hooks.report(run);
    return run;
  };

  // AFD-502: the values reach Ansible as data, never as templates.
  const refused = launchVarsProblem(doc, request.inputs);
  if (refused) return fail(refused);
  const runDir = join(runsDir(request.storage, doc.flow.id), id);
  await mkdir(runDir, { recursive: true });
  // Secret inputs travel in an environment variable only; vars.json goes when the run ends.
  const { plain, secret } = splitInputs(request.inputs, (name) => flowInputSecret(doc, name));
  const secrets = Object.keys(secret).length > 0;
  const vars = launchVarsJson(doc, plain, 2);
  await writeFile(join(runDir, 'vars.json'), vars, 'utf8');
  const wanted = JSON.stringify(request.wanted ?? targetsOf(doc, request.inputs));
  await writeFile(join(runDir, WANTED_FILE), wanted, 'utf8');
  await pruneRuns(request.storage, doc.flow.id, request.keepRuns ?? KEEP_RUNS).catch(
    () => undefined,
  );
  // AFD-247: an SSH host runs a copy of the repository: brought up to date now, with the code just
  // generated, and the inputs.
  let remote = request.env.kind === 'ssh' ? request.env : undefined;
  let callbacks = request.callbacks;
  let beside: string | undefined;
  let left: string[] = [];
  const reads = { doc, playbook: request.playbook, inventory: request.inventory };
  const askBeside = async (words: string) => {
    beside = words;
    hooks.log?.(words);
    return !hooks.beside || (await hooks.beside(words));
  };
  if (!remote && request.leaves && mode === 'real') {
    const words = await goingBeside(request.storage, request.root);
    if (words && !(await askBeside(words))) return fail('Cancelled', 'cancelled');
  }
  if (remote) {
    // AFD-564: a copy of its own: what the probe or another run syncs meanwhile is not this run's.
    const paths = { root: request.root, probe: request.probeDir };
    const { copyForRun } = await import('../ssh/hostCopy');
    const own = await copyForRun(remote, paths, request.syncAlso ?? [], !!request.commit, reads);
    if ('error' in own) return fail(own.error);
    copy.release = own.release;
    left = own.left;
    callbacks =
      callbacks &&
      inCopy(
        callbacks,
        remotePaths(remote, undefined, paths).root,
        remotePaths(own.env, undefined, paths).root,
      );
    if (own.beside) {
      const words = `An earlier run of this folder still goes on on ${remote.host}, and nobody follows it here`;
      if (!(await askBeside(words))) return fail('Cancelled', 'cancelled');
    }
    remote = own.env;
    const failed =
      (await putRunFile(remote, runDir, 'vars.json', vars)) ??
      (await putRunFile(remote, runDir, WANTED_FILE, wanted));
    if (failed) return fail(failed);
  }
  if (request.env.kind === 'container') {
    const { missingInMount } = await import('../ssh/hostCopy');
    const links = await missingInMount(request.env, request.root, !!request.commit, reads);
    if (links.error) return fail(links.error);
    left = links.left;
    // AFD-577: an image's own user may have another number than this account, and writes the
    // events here: the run would change its hosts and then say that it did not finish.
    if (process.platform !== 'win32') await chmod(runDir, 0o1777).catch(() => undefined);
  }
  // AFD-346: the control the run reads at its first step boundary, there before the process is.
  // ADR-0040: a debug run's failure filters go with every control written.
  const debug = !!request.step?.debug;
  let failures: FailureFilters | undefined = debug
    ? (request.step?.control?.failures ?? request.step?.failures ?? { failed: true })
    : undefined;
  let control: StepControl | undefined = request.step
    ? {
        ...(request.step.control ??
          startControl(request.step.every, normalPoints(request.step.points))),
        ...(failures ? { failures } : {}),
      }
    : undefined;
  const writeStep = async (c: StepControl): Promise<string | undefined> => {
    try {
      if (remote) return await putRunFile(remote, runDir, STEP_CONTROL, JSON.stringify(c), true);
      await writeControl(runDir, c);
      return undefined;
    } catch (e) {
      return `Could not write ${STEP_CONTROL}: ${e instanceof Error ? e.message : String(e)}`;
    }
  };
  if (control) {
    const failed = await writeStep(control);
    if (failed) return fail(failed);
  }
  const spec = runProcess(
    remote ?? request.env,
    { root: request.root, probe: request.probeDir },
    {
      playbook: request.playbook,
      inventory: request.inventory,
      check: mode === 'check',
      runDir,
      vault: vaultPassword !== undefined,
      secrets,
      hasConfig: existsSync(join(request.root, 'ansible.cfg')),
      callbacks,
      wanted: WANTED_FILE,
      ...(left.length ? { note: leftWords(left) } : {}),
      ...(request.recordInputs === false ? { recordInputs: false } : {}),
      ...(request.step
        ? {
            step: {
              timeoutS: request.step.timeoutS,
              ...(request.step.inside ? { inside: request.step.inside } : {}),
              ...(debug ? { debug: true } : {}),
            },
          }
        : {}),
    },
    `afd-run-${id.toLowerCase()}`,
  );

  if (request.audit)
    await appendAudit(request.storage, {
      event: 'launch',
      run: id,
      ...(request.commit ? { commit: request.commit } : {}),
      ...request.audit,
    });
  const running: RunView = {
    id,
    mode,
    state: 'running',
    startedAt,
    environment: request.environment,
    source: 'local',
    flowVersion: doc.flow.version,
    design: nodeDesigns(doc),
    ...(partial ? { partial } : {}),
    ...(keptCode?.length ? { keptCode } : {}),
    ...(beside ? { beside } : {}),
  };
  // AFD-577: found again by a later session, when this one ends before the run.
  if (request.leaves)
    await keepFollowed(runDir, {
      root: request.root,
      env: remote ?? request.env,
      ...(spec.look ? { look: spec.look } : {}),
      ...(spec.marks ? { marks: spec.marks } : {}),
      ...(request.step
        ? {
            step: {
              timeoutS: request.step.timeoutS,
              titles: Object.fromEntries(
                [...modelOf(doc).nodes].map(([n, e]) => [n, e.node.title ?? n]),
              ),
            },
          }
        : {}),
      audit: !!request.audit,
      routes: code.routes,
      view: running,
    });
  hooks.report(running);

  const env: Record<string, string> = { ...spec.env };
  // AFD-75: names WSL should take from Windows join the ones already set, if any.
  if (spec.env.WSLENV && process.env.WSLENV)
    env.WSLENV = `${process.env.WSLENV}:${spec.env.WSLENV}`;
  if (vaultPassword !== undefined) env.AFD_VAULT_PASSWORD = vaultPassword;
  if (secrets) env.AFD_SECRET_VARS = launchVarsJson(doc, secret);

  const t0 = Date.now();
  // The events as they come: a partial summary at most every LIVE_MS, secrets out.
  // AFD-138: the vault password too, if a task prints it.
  const hidden = secretValues(vaultPassword ? { ...secret, '': vaultPassword } : secret);
  const live = createSummarizer(code.routes);
  const eventsFile = join(runDir, 'events.jsonl');
  // AFD-247: the events are written on the host; they are followed into the file here.
  const following = remote ? followRunFile(remote, runDir, 'events.jsonl', eventsFile) : undefined;
  let lastEvent = Date.now();
  let changed = false;
  let quiet = false;
  // AFD-346: the step events so far, and what they say (paused where, stopped where).
  const stepEvents: Record<string, unknown>[] = [];
  let points = normalPoints(request.step?.points ?? []);
  const pointsView = () => {
    const settings = points.filter(hasSettings);
    return {
      points: points.map(pointNode),
      ...(settings.length ? { settings } : {}),
      ...(debug ? { debug: true } : {}),
    };
  };
  const stepView = (): RunStep | undefined =>
    request.step
      ? { ...stepState(stepEvents), every: request.step.every, ...pointsView() }
      : undefined;
  const tail = tailFile(eventsFile, (lines) => {
    // AFD-405: a new pause is reported at once, with the summary of the steps before it. A driver
    // reads the pause before the next tick: its answer listed the steps of the tick before.
    let paused = false;
    for (const line of lines) {
      live.push(redactLine(line, hidden));
      const e = request.step ? stepEvent(line) : undefined;
      if (e) stepEvents.push(e);
      paused ||= e?.event === 'pause';
    }
    lastEvent = Date.now();
    changed = true;
    quiet = false;
    if (paused) tick();
  });
  let restUntil = 0;
  const tick = () => {
    const step = stepView();
    // A run paused for its driver is not quiet: it waits for Step, Continue or Stop.
    if (step?.paused) lastEvent = Date.now();
    if (hooks.watchQuiet && !quiet && Date.now() - lastEvent > STALL_MS) {
      quiet = true;
      changed = true;
      hooks.quiet?.();
    }
    // AFD-559: a slow summary (thousands of hosts) leaves most of the time to everything else here.
    if (!changed || (!step?.paused && Date.now() < restUntil)) return;
    changed = false;
    const began = Date.now();
    hooks.report({
      ...running,
      summary: live.summary({ partial: true }),
      ...(quiet ? { quiet } : {}),
      ...(step ? { step } : {}),
    });
    restUntil = Date.now() + 4 * (Date.now() - began);
  };
  const ticker = setInterval(tick, LIVE_MS);
  // ADR-0040: how the run goes on after a Retry (as the driver went before it).
  let going: 'step' | 'continue' =
    (control?.command === 'retry' ? control.after : control?.command) === 'continue'
      ? 'continue'
      : 'step';
  const withRun = (c: StepControl): StepControl => {
    const hits = stepState(stepEvents).hits ?? request.step?.control?.hits;
    return {
      ...c,
      ...(failures ? { failures } : {}),
      ...(hits && Object.keys(hits).length ? { hits: { ...hits } } : {}),
    };
  };
  let inspector: Inspector | undefined;
  let asked = 0;
  const driver: StepDriver | undefined = request.step
    ? {
        send: async (command, pause) => {
          const paused = stepState(stepEvents).paused;
          const refused = pauseRefusal(command, pause, paused);
          if (refused) return refused;
          // Pause is for a run that goes; a paused one waits already.
          if (command === 'pause' && paused) return undefined;
          if (command === 'retry') {
            if (paused?.kind !== 'failure')
              return 'Retry is offered only where hosts failed a step.';
            if (paused.retryRefused) return paused.retryRefused;
            control = withRun({ ...answer('retry', points, paused.id), after: going });
            return writeStep(control);
          }
          if (command === 'step' || command === 'continue') going = command;
          control = withRun(answer(command, points, paused?.id));
          return writeStep(control);
        },
        setPoints: async (next) => {
          points = normalPoints(next);
          changed = true;
          control = withRun({ ...(control ?? startControl(false)), points });
          return writeStep(control);
        },
        setFailures: async (next) => {
          if (!debug) return 'Pause on failure needs a debug run';
          failures = { ...next };
          control = withRun({ ...(control ?? startControl(false)), points });
          return writeStep(control);
        },
        paused: () => stepState(stepEvents).paused,
        control: () => withRun(control ?? startControl(false, points)),
        inspect: async (op, args = {}) => {
          const paused = stepState(stepEvents).paused;
          if (!debug) return { error: 'Variables and evaluate need a debug run' };
          if (!paused) return { gone: true };
          if (paused.debug === false) return { error: paused.why ?? 'The run cannot be debugged' };
          inspector ??= remote ? sshInspector(remote, runDir) : localInspector(runDir);
          asked += 1;
          return inspector.ask(asked, inspectRequest(asked, paused.id, op, args));
        },
      }
    : undefined;

  // Stopping ends the process; the run then ends as stopped, not as an error.
  let stopped = false;
  const why = reasonOf();
  const execute =
    hooks.execute ??
    ((s, e) =>
      startProcess(s, e, (line) => {
        why.take(line);
        hooks.log?.(line);
      }));
  let execution: Execution;
  // AFD-564: stopped while it was prepared (the copy to a host takes a while): nothing starts.
  const early = !!request.signal?.aborted;
  if (early) stopped = true;
  try {
    if (early) throw new Error('stopped');
    execution = await execute(spec, env, () => stopped);
  } catch (e) {
    // The reason is nowhere else: whoever starts the process may have said it only by throwing.
    if (!early) why.take(e instanceof Error ? e.message : String(e));
    execution = { exit: Promise.resolve(undefined), terminate: () => undefined };
  }
  let stopping: Promise<number | undefined> | undefined;
  let stopDone = false;
  const stop = async () => {
    stopped = true;
    // AFD-131: the container first, so the playbook stops changing hosts and writing events
    // before the redaction pass below reads them; the process then ends by itself.
    stopping = stopStarted(spec);
    await stopping;
    stopDone = true;
    execution.terminate();
  };
  const onAbort = () => void stop();
  if (request.signal?.aborted && !early) onAbort();
  else request.signal?.addEventListener('abort', onAbort, { once: true });
  const release = hooks.started?.(stop, driver);
  let rc = await execution.exit;
  // A connection that broke (ssh: 255), a client that was killed (1 on Windows): the exit code may
  // not be the run's, which may still go on. So it is asked itself. (125 to 127: nothing started.)
  let fate: Fate | undefined;
  const halted = await stopping;
  const own = rc;
  // AFD-564: 0 as well, when Ansible's last event is not here (VS Code says 0 of a killed shell).
  let cut = rc !== 0;
  if (!early && !stopped && !cut) {
    await following?.stop();
    cut = !hasStats(await readFile(eventsFile, 'utf8').catch(() => ''));
  }
  if (!early && (stopped ? halted !== 0 : cut && !/^12[567]$/.test(`${rc}`))) {
    const { settle } = await import('../ssh/hostCopy');
    fate = await settle(spec, {
      ...(remote ? { events: { env: remote, runDir, file: eventsFile } } : {}),
      giveUp: () => stopDone,
      log: hooks.log,
    });
    if (fate.is === 'ended') rc = fate.rc;
  }
  const lost = fate?.is === 'lost';
  inspector?.close();
  release?.();
  request.signal?.removeEventListener('abort', onAbort);
  clearInterval(ticker);
  if (lost) following?.end();
  // Read whole just now, when nothing was asked after it.
  else if (cut || stopped) await following?.stop();
  await tail.stop();
  // A run that may still go on keeps its folder: it writes how it ends there.
  if (remote && !lost) await removeRunDir(remote, runDir);

  await dropVars(runDir).catch(() => undefined);
  await hooks.ended?.();
  let text = '';
  try {
    text = await readFile(eventsFile, 'utf8');
    // The kept events hold no secret input value either (the output now comes with them).
    if (hidden.length > 0) {
      text = redactText(text, hidden);
      await writeFile(eventsFile, text, 'utf8');
    }
  } catch {}
  const summary = summarizeRun(text, code.routes);
  // AFD-346: the whole file read again: a stopped event the tail had not reached counts too.
  const step: RunStep | undefined = request.step
    ? {
        ...stepState(
          text
            .split('\n')
            .map(stepEvent)
            .filter((e): e is Record<string, unknown> => !!e),
        ),
        every: request.step.every,
        ...pointsView(),
      }
    : undefined;
  // A step-by-step run stopped at a step boundary exits 2: it was stopped, it did not fail.
  const stepStopped = step?.stopped;
  // AFD-418: a run the user stopped was stopped in the step that was running then.
  const stoppedAt =
    stepStopped?.node ?? (stopped ? live.summary({ partial: true }).running : undefined);
  const titleOf = (id?: Ulid) => (id ? (modelOf(doc).nodes.get(id)?.node.title ?? id) : '');
  const title = titleOf(stoppedAt);
  if (step) delete step.paused;
  hooks.finished?.({ stopped: stopped || !!stepStopped, rc, events: !!text.trim(), summary });
  const reason = redactPlain(why.reason(), hidden);
  const { unread, missing } = inventorySaid(text);
  const broken = stepStopped || unread.length ? undefined : brokenOff(rc, text, fate, stopped, own);
  const { running: at, ...known } = live.summary({ partial: true });
  const seen = lost || broken ? titleOf(at) : '';
  const last = seen ? `. The last step seen: "${seen}"` : '';
  const done: RunView = {
    ...running,
    // Without one event an exit 0 shows nothing either.
    state:
      rc === undefined || stopped || stepStopped || unread.length || broken || (rc === 0 && !text)
        ? 'error'
        : 'done',
    finishedAt: new Date().toISOString(),
    rc: lost ? undefined : rc,
    // Nothing of the flow ran: there is no result to show.
    // Of a run that may still go on, what was seen: a failure may still be handled.
    ...(unread.length ? {} : { summary: lost ? known : summary }),
    ...(missing.length ? { skippedTargets: missing } : {}),
    error: stepStopped
      ? stoppedLine(stepStopped, title, request.step?.timeoutS ?? 0)
      : lost
        ? `${lostWords(request.env, remote && remotePaths(remote, runDir).run, stopped)}${last}`
        : stopped
          ? `Stopped by the user${halted === 3 ? '. What its step ran as another user (become) may still go on' : ''}`
          : unread.length
            ? `Not started: ${unreadWords(unread)}`
            : rc === undefined
              ? // With events it did start: its last line is no reason for that.
                text
                ? 'The run ended without saying how, and its step may be half done'
                : `The run could not be started${reason ? `: ${reason}` : ''}`
              : broken
                ? `${broken}${last}`
                : text
                  ? rc !== 0 && summary.hosts.length === 0
                    ? `Nothing ran: Ansible stopped before the first step (exit ${rc})${reason ? `: ${reason}` : ''}. ${vaultPassword === undefined ? '' : 'The vault password may be wrong: check it and run again. '}The output says why`
                    : undefined
                  : `The run produced no events${reason ? `: ${reason}` : ''}`,
    ...(lost
      ? { errorCode: 'lost' as const }
      : stopped || stepStopped
        ? { errorCode: 'cancelled' as const }
        : {}),
    ...(stoppedAt ? { stoppedAt } : {}),
    ...(step ? { step } : {}),
  };
  if (request.audit)
    await appendAudit(request.storage, {
      event: 'finish',
      run: id,
      rc,
      ms: Date.now() - t0,
      hosts: summary.hosts.length,
      failed: Object.keys(summary.outcome).length + summary.failures.length,
      // AFD-419: a stopped run read as a clean finish: it says it was stopped, by whom and where.
      ...(stopped || stepStopped
        ? {
            stopped: stepStopped?.reason === 'timeout' ? 'timeout' : 'user',
            ...(stepStopped?.reason !== 'timeout' && request.audit.user
              ? { by: request.audit.user }
              : {}),
            ...(stoppedAt ? { at: stoppedAt } : {}),
          }
        : {}),
      ...(lost ? { lost } : {}),
      ...(done.error ? { error: done.error } : {}),
    });
  // AFD-245: kept with its events, so the run can be shown again later.
  await keepRun(runDir, done);
  if (request.leaves) await dropFollowed(runDir);
  hooks.report(done);
  return done;
}
