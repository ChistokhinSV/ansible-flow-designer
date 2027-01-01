// Run as skeleton (check mode) and local real runs (decision 18, ADR-0009): regenerate, ask for the
// flow inputs, confirm real runs with inventory facts, prompt for the vault password per run, run
// ansible-playbook in a terminal task, audit the launch, and map the events back to nodes. AFD-81:
// the events are read while the run goes, so the canvas follows it; with the flow's designer open
// the terminal stays out of the way unless the run stalls or the canvas cannot explain it.
//
// AFD-271: what a run does once every question is answered (the run's folder, the process's
// environment, following its events, redaction, keeping the result) is node/run/runFlow.ts, shared
// with hosts that run flows without VS Code. This file asks the questions and supplies the terminal.

import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { realInCheckLines } from '../../core/ai/runTools';
import { engineFor } from '../../core/engine/engines';
import { type PartialRun, partialFlow, partialLine } from '../../core/engine/partial';
import { buildModel, modelOf } from '../../core/flow/model';
import type { SchemaValidator } from '../../core/flow/schema';
import type { FlowDocument } from '../../core/flow/types';
import { validateFlow } from '../../core/flow/validate';
import type { RunErrorCode, RunView } from '../../core/protocol';
import type { ProcessSpec } from '../../core/run/command';
import { cutShort, cutShortLines } from '../../core/run/cutShort';
import {
  agreedFacts,
  type LaunchFacts,
  realRunLines,
  realRunQuestion,
  sameFacts,
  targetsOf,
} from '../../core/run/launch';
import { revealAfterRun } from '../../core/run/redact';
import { type FailureFilters, type PointSpec, STEP_TIMEOUT_S } from '../../core/run/step';
import { makeCodeDir, sweepCodeDirs } from '../../node/ai/agentCode';
import { realInCheckRun } from '../../node/ai/checkModeScan';
import type { DebugRunHooks } from '../../node/debug/adapter';
import { codeDigest } from '../../node/run/code';
import { type Execution, endTree, exitOrGone, processAlive } from '../../node/run/exec';
import {
  launchFacts as factsOfLaunch,
  inventoryGroups as groupsOfInventory,
  repositoryCallbacks,
} from '../../node/run/facts';
import { stamp } from '../../node/run/ids';
import { askToStop, takeLock } from '../../node/run/lock';
import { playbookHosts, unansweredPrompt } from '../../node/run/prompts';
import {
  LIVE_MS,
  runFlow as runGenerated,
  STALL_MS,
  type StepDriver,
} from '../../node/run/runFlow';
import { KEEP_RUNS } from '../../node/run/storage';
import { rootFromGenerated } from '../codegen';
import { environmentFor, type ProbeManager } from '../env/environment';
import { showEnvironmentError } from '../env/setupEnvironment';
import { CANCELLED } from '../errors';
import { askBeside } from './beside';
import { collectInputs } from './inputs';
import { auditHeader, prepareRun } from './prepare';
import { pointSpecs, stepReported, stepStarted } from './stepRun';
import { runPreparing, runStarted, stopRun } from './stop';
import { showRunTerminal, watchRunTerminal } from './terminal';

export { LIVE_MS, STALL_MS };

/**
 * AFD-405: a refusal by the lock offers to stop the run that holds it. In a browser, the window
 * of that run may be gone (a closed tab) while its extension host still runs it.
 */
function offerStop(storage: string, flowId: string, held: string): void {
  void vscode.window.showWarningMessage(held, 'Stop It').then(async (pick) => {
    if (!pick) return;
    void vscode.window.showInformationMessage(
      (await askToStop(storage, flowId)) ? 'Stopped: start your run again.' : 'It did not stop.',
    );
  });
}
/** AFD-244: where a partial run's code is generated, beside generated/; removed after the run. */
const PARTIAL_DIR = '.afd-run';

export interface RunOptions {
  mode: 'check' | 'real';
  /** Flow input values; prompted for when missing. */
  inputs?: Record<string, unknown>;
  /** Test mode only: answer the real-run confirmation with yes. */
  yes?: boolean;
  /**
   * AFD-82: the launch dialog showed the facts and the person chose Run. Set by the host only,
   * after it checked the dialog's single-use token; never from a command argument.
   */
  confirmed?: boolean;
  /** The facts the dialog showed: when the inventory answers differently now, nothing runs. */
  expect?: LaunchFacts;
  /** AFD-584: and the text of the flow it showed them for: another flow is another run. */
  flow?: string;
  /** AFD-592: `codeDigest` of when the dialog opened. */
  code?: string;
  /** From the dialog: the vault password for this run (asked for otherwise). */
  vaultPassword?: string;
  /** AFD-244: start at a top-level step, or run that step alone. Skeleton runs only. */
  partial?: PartialRun;
  /** AFD-346: run step by step: pause before every step (Step, Continue, Pause, Stop). */
  step?: boolean;
  /**
   * ADR-0040 (AFD-369): a debug run, driven by VS Code's debugger: its pause points, failure
   * filters and whether it pauses before the first step come from the debug session.
   */
  debug?: DebugRunHooks;
  /**
   * AFD-398 (ADR-0041): a check-mode run an agent started through Copilot's run tools. Its id,
   * reports and driver go to the run registry too; it asks nothing (inputs and the vault password
   * come with it); its points join the debug session's; a pause waits `pauseTimeoutS`. Set by the
   * run tools only, never from a command argument.
   */
  agent?: {
    id: string;
    report(run: RunView): void;
    started(stop: () => Promise<void>, driver?: StepDriver): void;
    points?: PointSpec[];
    failures?: FailureFilters;
    pauseTimeoutS: number;
    /** AFD-564: aborts when the agent stops the run, also before it started. */
    signal?: AbortSignal;
    /** What the audit log says of the agent (source, client, debug). */
    audit: Record<string, unknown>;
  };
}

export interface RunDeps {
  schema: SchemaValidator;
  probes: ProbeManager;
  probeDir: string;
  storage: vscode.Uri;
  state: vscode.Memento;
  testMode: boolean;
  report: (run: RunView) => void;
  /** The flow's designer is open: the canvas shows the run, the terminal stays quiet (AFD-81). */
  designerOpen?: () => boolean;
}

const inventoryOf = (scope: vscode.Uri): string | undefined =>
  vscode.workspace.getConfiguration('afd', scope).get<string>('run.inventory', '') || undefined;

/**
 * What a run with these inputs would touch (the real-run confirmation, the launch dialog): the
 * hosts the targets match in the inventory, the inventory_targets, what looks like production.
 */
export async function launchFacts(
  doc: FlowDocument,
  inputs: Record<string, unknown>,
  folder: vscode.Uri,
  probes: ProbeManager,
  /** The flow's file, where the facts are compared later (AFD-584). */
  flow?: vscode.Uri,
): Promise<{ ok: true; facts: LaunchFacts } | { ok: false; error: string }> {
  // The targets first: an empty list needs no Ansible environment to say so.
  if (targetsOf(doc, inputs).length === 0)
    return { ok: false, error: 'No target hosts: the targets input is empty' };
  const probe = probes.forFolder(folder);
  if ('error' in probe) return { ok: false, error: probe.error };
  // Ansible reads the variables beside the playbook too, which stands in the flow's generated/.
  const dir = flow && vscode.workspace.asRelativePath(vscode.Uri.joinPath(flow, '..'), false);
  const beside = dir === undefined ? undefined : [`${dir}/generated`.replaceAll('\\', '/')];
  const found = await factsOfLaunch(
    doc,
    inputs,
    probe,
    inventoryOf(folder),
    beside,
    await playbookHosts(doc, folder.fsPath),
  );
  // AFD-592: the label leaves out the container's options, and they can set the login.
  const env = environmentFor(folder);
  if (found.ok && found.facts.state && env.ok)
    found.facts.state['(environment)'] = createHash('sha256')
      .update(JSON.stringify(env.env))
      .digest('hex');
  return found;
}

/**
 * The inventory's groups, for the dialog's host list suggestions (AFD-82), with each group's hosts
 * (AFD-95, from the probe's inventory_tree, one inventory parse as before); none when it fails.
 */
export async function inventoryGroups(
  folder: vscode.Uri,
  probes: ProbeManager,
): Promise<{ groups: string[]; hosts: Record<string, { count: number; hosts: string[] }> }> {
  const probe = probes.forFolder(folder);
  if ('error' in probe) return { groups: [], hosts: {} };
  return groupsOfInventory(probe, inventoryOf(folder));
}

export async function runFlow(
  document: vscode.TextDocument,
  deps: RunDeps,
  options: RunOptions,
): Promise<RunView> {
  // AFD-564: Stop holds from here on, not only once the process goes.
  const preparing = runPreparing(document.uri);
  const signals = [preparing.signal, options.debug?.stopSignal, options.agent?.signal];
  const signal = AbortSignal.any(signals.filter((s) => s !== undefined));
  try {
    return await prepareAndRun(document, deps, options, signal, preparing.done);
  } finally {
    preparing.done();
  }
}

async function prepareAndRun(
  document: vscode.TextDocument,
  deps: RunDeps,
  options: RunOptions,
  signal: AbortSignal,
  /** The run goes: its own stop takes over. */
  going: () => void,
): Promise<RunView> {
  const startedAt = new Date().toISOString();
  const agent = options.agent;
  const id = agent?.id ?? stamp();
  const fail = (error: string, errorCode?: RunErrorCode): RunView => {
    const run: RunView = {
      id,
      mode: options.mode,
      state: 'error',
      startedAt,
      error,
      ...(errorCode ? { errorCode } : {}),
      // AFD-410: refused before it ran, so the Run panel names it so, not as a local run.
      notStarted: options.debug ? 'debug' : options.step ? 'step' : 'run',
    };
    agent?.report(run);
    deps.report(run);
    return run;
  };
  // ADR-0041: an agent's run is check mode, always.
  if (agent && options.mode !== 'check') return fail('Runs from tools are check-mode runs');

  if (options.flow !== undefined && options.flow !== document.getText())
    return fail('The flow changed since the dialog showed it', 'changed');
  const prepared = await prepareRun(document, deps.schema, { refuseKept: true });
  if (!prepared.ok) return fail(prepared.error);
  const { folder, generated, doc } = prepared;
  // AFD-584: a person takes a while to answer, and a branch can be switched meanwhile.
  const flowAsked = document.getText();
  const codeNow = () => codeDigest(modelOf(doc), folder.uri.fsPath, dirname(document.uri.fsPath));
  const codeAsked = await codeNow();
  if (options.code !== undefined && options.code !== codeAsked)
    return fail('The files the flow runs changed since the dialog showed it', 'changed');
  if (!generated.dir) return fail('Code generation failed');
  // AFD-244: a partial run executes a trimmed copy of the flow, generated beside generated/ for
  // this run only; the flow's own code is not touched.
  let code = generated.result;
  let codeDir = generated.dir;
  let runDoc = doc;
  let partial: RunView['partial'];
  if (options.partial) {
    if (options.mode !== 'check') return fail('Only a skeleton run can run part of a flow');
    const trimmed = partialFlow(doc, options.partial);
    if ('error' in trimmed) return fail(trimmed.error);
    const built = engineFor(trimmed.doc).generate(trimmed.doc, {
      source: document.uri.path.split('/').pop() ?? 'flow.yaml',
      root: rootFromGenerated(document.uri),
    });
    if (!built.ok)
      return fail(
        `This part of the flow does not generate: ${built.findings.find((f) => f.severity === 'error')?.message ?? 'see the flow problems'}`,
      );
    code = built;
    runDoc = trimmed.doc;
    // The run's own: another flow of the folder can run a part of itself at the same time.
    codeDir = vscode.Uri.joinPath(document.uri, '..', `${PARTIAL_DIR}-${id.toLowerCase()}`);
    const title = doc.nodes && buildModel(doc).nodes.get(options.partial.node)?.node.title;
    partial = {
      ...options.partial,
      line: partialLine(title ?? options.partial.node, options.partial.only, trimmed),
      stubbed: trimmed.stubbed.map((s) => s.node),
    };
  }

  const env = environmentFor(folder.uri);
  if (!env.ok) {
    if (!agent) showEnvironmentError(env.error, () => runFlow(document, deps, options));
    return fail(env.error, 'environment');
  }
  const inputs = await collectInputs(doc, options.inputs, deps.state, options.mode === 'check');
  if (!inputs) return fail(CANCELLED, 'cancelled');

  const unanswered = await unansweredPrompt(modelOf(runDoc), folder.uri.fsPath, inputs);
  if (unanswered) return fail(unanswered);

  const config = vscode.workspace.getConfiguration('afd', document.uri);
  // AFD-584: where the run goes is read with the facts, each time: a question can name only what
  // the run then takes.
  const placed = () => {
    const now = environmentFor(folder.uri);
    if (!now.ok) return { ok: false as const, error: now.error };
    const at = deps.probes.forFolder(folder.uri);
    if ('error' in at) return { ok: false as const, error: at.error };
    return { ok: true as const, env: now.env, probe: at, inventory: inventoryOf(folder.uri) };
  };
  const first = placed();
  if (!first.ok) return fail(first.error);
  let place = first;
  const look = async (): ReturnType<typeof launchFacts> => {
    const now = placed();
    if (!now.ok) return now;
    place = now;
    return launchFacts(doc, inputs, folder.uri, deps.probes, document.uri);
  };
  const found = await look();
  if (!found.ok) return fail(found.error);
  let facts = found.facts;
  // Stopped while the inventory was read: nothing is asked any more.
  if (signal.aborted) return fail(CANCELLED, 'cancelled');
  // AFD-82: the dialog showed other facts than the inventory gives now: show them again first.
  if (options.expect && !sameFacts(options.expect, facts)) {
    const agreed = await agreedFacts(options.expect, look);
    if (typeof agreed === 'string')
      return fail('What the run would touch changed since the dialog showed it', 'changed');
    if ('error' in agreed) return fail(agreed.error);
    facts = agreed.facts;
  }

  let asked = false;
  const checked = validateFlow(runDoc);
  const cut = cutShortLines(cutShort(checked.model, checked.findings));
  const asksReal = options.mode === 'real' && !options.confirmed && !(deps.testMode && options.yes);
  const confirmReal = async (of: LaunchFacts, changed: boolean): Promise<boolean> => {
    const go = 'Run for real';
    asked = true;
    const pick = await vscode.window.showWarningMessage(
      `${changed ? 'What the run would touch changed while you were asked. ' : ''}${realRunQuestion(doc.flow.name, of)}`,
      {
        modal: true,
        detail: [
          ...(changed && sameFacts({ ...of, state: facts.state }, facts)
            ? [
                'The hosts are reached in another way now: an address, a login or another variable of theirs changed.',
              ]
            : []),
          ...realRunLines(of),
          ...(cut.length ? ['', ...cut] : []),
        ].join('\n'),
      },
      go,
    );
    return pick === go;
  };
  if (asksReal && !(await confirmReal(facts, false))) return fail(CANCELLED, 'cancelled');

  // AFD-486: a skeleton run started without the launch dialog (Run from Here, Run This Step, the
  // command) says what the dialog would: which steps change hosts in it anyway.
  if (options.mode === 'check' && !options.confirmed && !agent && !deps.testMode) {
    const reach = await realInCheckRun(
      modelOf(runDoc),
      folder.uri.fsPath,
      dirname(document.uri.fsPath),
    );
    if (reach.steps.length || reach.unchecked.length) {
      const go = 'Run Anyway';
      asked = true;
      const pick = await vscode.window.showWarningMessage(
        reach.steps.length
          ? 'Some steps change hosts in this check run too.'
          : 'It is not known whether this check run changes something.',
        { modal: true, detail: realInCheckLines(reach).join('\n') },
        go,
      );
      if (pick !== go) return fail(CANCELLED, 'cancelled');
    }
  }

  const ask = config.get<'auto' | 'always' | 'never'>('run.askVaultPassword', 'auto');
  let vaultPassword: string | undefined = options.vaultPassword;
  if (
    !agent &&
    vaultPassword === undefined &&
    (ask === 'always' || (ask === 'auto' && facts.vault))
  ) {
    asked = true;
    vaultPassword = await vscode.window.showInputBox({
      title: 'Vault password',
      prompt: 'Used for this run only; never stored or logged',
      password: true,
      ignoreFocusOut: true,
    });
    if (vaultPassword === undefined) return fail(CANCELLED, 'cancelled');
  }

  // AFD-584: what was agreed to is what runs.
  if (asked && !signal.aborted) {
    const agreed = await agreedFacts(
      facts,
      look,
      asksReal ? (now) => confirmReal(now, true) : undefined,
    );
    if (agreed === 'cancelled') return fail(CANCELLED, 'cancelled');
    if (agreed === 'changed')
      return fail('What the run would touch changed while the run asked its questions', 'changed');
    if ('error' in agreed) return fail(agreed.error);
    facts = agreed.facts;
  }
  if ((asked || !options.inputs) && document.getText() !== flowAsked)
    return fail('The flow changed while the run asked its questions. Run it again');
  // AFD-592: the code in the repository is of the branch that is there now.
  if (asked || !options.inputs) {
    if ((await codeNow()) !== codeAsked)
      return fail(
        'The files the flow runs (roles, playbooks, scripts) changed while the run asked its questions. Run it again',
      );
    const again = await prepareRun(document, deps.schema, { refuseKept: true });
    if (!again.ok) return fail(again.error);
    if (document.getText() !== flowAsked)
      return fail('The flow changed while the run asked its questions. Run it again');
  }
  const { uses, prod } = facts;
  const { probe, inventory } = place;

  if (signal.aborted) return fail(CANCELLED, 'cancelled');
  // AFD-141: the repository's callbacks keep running next to ours; without an answer, ours alone.
  const callbacks = await repositoryCallbacks(probe);
  let removeCode: (() => Promise<void>) | undefined;
  if (partial) {
    // Written last, after every question the run asks: a run given up leaves no folder.
    // Never committed: the folder ignores itself. One a closed window left goes later.
    await sweepCodeDirs(deps.storage.fsPath);
    removeCode = await makeCodeDir(deps.storage.fsPath, codeDir.fsPath);
    const put = (name: string, text: string) =>
      vscode.workspace.fs.writeFile(
        vscode.Uri.joinPath(codeDir, name),
        new TextEncoder().encode(text),
      );
    for (const file of code.files) await put(file.name, file.text);
  }
  const relative = (uri: vscode.Uri) =>
    vscode.workspace.asRelativePath(uri, false).replaceAll('\\', '/');
  const root = code.files[0]?.name ?? `${doc.flow.key}.yml`;
  const label = `${doc.flow.key} (${options.mode === 'check' ? 'skeleton, check mode' : 'real run'})`;
  const designerOpen = deps.designerOpen?.() ?? false;

  /** The run as a VS Code task in a terminal of its own, so its output and its prompts show. */
  const inTerminal = (
    spec: ProcessSpec,
    processEnv: Record<string, string>,
    stopping: () => boolean,
  ): Promise<Execution> => {
    const task = new vscode.Task(
      { type: 'afd-run', flow: doc.flow.key, mode: options.mode },
      folder,
      label,
      'Ansible Flow',
      // AFD-247: over SSH the secrets go on the connection's input, written by afd-ssh-run.
      spec.input?.length
        ? new vscode.ProcessExecution(
            process.execPath,
            [
              join(deps.probeDir, '..', 'afd-ssh-run.js'),
              spec.input.join(','),
              spec.command,
              ...spec.args,
            ],
            { cwd: spec.cwd, env: { ...processEnv, ELECTRON_RUN_AS_NODE: '1' } },
          )
        : new vscode.ProcessExecution(spec.command, spec.args, { cwd: spec.cwd, env: processEnv }),
    );
    task.presentationOptions = {
      reveal: designerOpen ? vscode.TaskRevealKind.Silent : vscode.TaskRevealKind.Always,
      panel: vscode.TaskPanelKind.Dedicated,
      clear: true,
    };
    const terminal = watchRunTerminal(document.uri, label);
    return new Promise<Execution>((started) => {
      let execution: vscode.TaskExecution | undefined;
      // AFD-406: the task's process, watched: with no window (a closed browser tab) the task's
      // end never comes, and a stopped run would never end.
      let pidOf: (pid: number | undefined) => void = () => undefined;
      let known: number | undefined;
      const pid = new Promise<number | undefined>((r) => {
        pidOf = (p) => {
          known = p;
          r(p);
        };
      });
      const early = new Map<vscode.TaskExecution, number>();
      const starts = vscode.tasks.onDidStartTaskProcess((e) => {
        if (!execution) early.set(e.execution, e.processId);
        else if (e.execution === execution) pidOf(e.processId);
      });
      // A process the window cannot terminate (none there) is ended here.
      const terminate = (x: vscode.TaskExecution) => {
        // AFD-415: the task's processes, Ansible's workers in sessions of their own included,
        // read before the window ends the task (an orphan is no longer under it), then ended.
        if (known) {
          void endTree(known, { first: () => x.terminate(), temp: spec.temp });
          return;
        }
        x.terminate();
        void pid.then((p) =>
          setTimeout(() => {
            try {
              if (p && processAlive(p)) process.kill(p);
            } catch {
              // It ended meanwhile.
            }
          }, 3000),
        );
      };
      const reported = new Promise<number | undefined>((resolve) => {
        // A terminated task may end without a process exit event: either event ends the run.
        const sub = vscode.tasks.onDidEndTaskProcess((e) => {
          if (e.execution !== execution) return;
          sub.dispose();
          ended.dispose();
          resolve(e.exitCode);
        });
        const ended = vscode.tasks.onDidEndTask((e) => {
          if (e.execution !== execution || !stopping()) return;
          sub.dispose();
          ended.dispose();
          resolve(undefined);
        });
        void vscode.tasks.executeTask(task).then(
          (x) => {
            execution = x;
            const p = early.get(x);
            if (p !== undefined) pidOf(p);
            early.clear();
            started({ exit, terminate: () => terminate(x) });
          },
          () => {
            sub.dispose();
            ended.dispose();
            resolve(undefined);
            pidOf(undefined);
            started({ exit, terminate: () => undefined });
          },
        );
      });
      const exit = exitOrGone(reported, pid).finally(() => {
        starts.dispose();
        terminal.dispose();
      });
    });
  };

  // AFD-398: one debugger per flow across processes (an MCP server may debug it); an agent's run
  // took the lock in the run registry already.
  let release: (() => void) | undefined;
  if ((options.step || options.debug) && !agent) {
    const lock = await takeLock(
      deps.storage.fsPath,
      doc.flow.id,
      { what: options.debug ? 'a debug run in VS Code' : 'a step-by-step run in VS Code' },
      // AFD-405: another window's "Stop It" (a browser tab closed on this window's paused run).
      () => void stopRun(document.uri),
    );
    if ('held' in lock) {
      await removeCode?.();
      if (!deps.testMode) offerStop(deps.storage.fsPath, doc.flow.id, lock.held);
      return fail(lock.held);
    }
    release = lock.release;
  }

  return runGenerated(
    {
      id,
      startedAt,
      mode: options.mode,
      doc,
      code,
      env: place.env,
      environment: probe.label,
      root: folder.uri.fsPath,
      probeDir: deps.probeDir,
      playbook: relative(vscode.Uri.joinPath(codeDir, root)),
      inventory,
      storage: deps.storage.fsPath,
      keepRuns: config.get<number>('runs.keep', KEEP_RUNS),
      inputs,
      vaultPassword,
      callbacks,
      signal,
      // AFD-341: the values each step's inputs had, per host (redacted, size-limited).
      ...(config.get<boolean>('run.recordInputs', true) ? {} : { recordInputs: false }),
      // A reload of the window ends this session, not the run.
      leaves: true,
      ...(partial ? { partial, syncAlso: [relative(codeDir)] } : {}),
      // A partial run executes a trimmed copy generated for it, not the kept files.
      ...(!partial && generated.accepted.length ? { keptCode: generated.accepted } : {}),
      // AFD-346: paused before every step; Continue runs on to the flow's pause points.
      ...(options.debug
        ? {
            step: {
              every: options.debug.every,
              points: [...options.debug.points, ...(agent?.points ?? [])],
              timeoutS:
                agent?.pauseTimeoutS ?? config.get<number>('run.stepTimeout', STEP_TIMEOUT_S),
              debug: true,
              failures: agent?.failures ?? options.debug.failures,
            },
          }
        : options.step
          ? {
              step: {
                every: true,
                points: pointSpecs(deps.state, doc.flow.id),
                timeoutS: config.get<number>('run.stepTimeout', STEP_TIMEOUT_S),
              },
            }
          : {}),
      audit: {
        ...(await auditHeader(document, doc)),
        mode: options.mode,
        environment: probe.label,
        inventory: facts.sources,
        hosts: facts.count,
        // The declared pattern: a resolved one can hold input values, which the audit never records.
        targets: uses.map((u) => ({ target: u.declared, nodes: u.nodes, hosts: u.count })),
        prod,
        vault: vaultPassword !== undefined,
        ...(options.step || options.debug ? { stepByStep: true } : {}),
        ...(options.debug ? { debug: true } : {}),
        ...(agent?.audit ?? {}),
      },
    },
    {
      report: (run) => {
        stepReported(document.uri, run);
        options.debug?.report(run);
        agent?.report(run);
        deps.report(run);
      },
      execute: inTerminal,
      // Stop Run (AFD-39) terminates the task; the run then ends as stopped, not as an error.
      // AFD-346: a paused step-by-step run is stopped at its step instead (stats written).
      started: (stop, step) => {
        going();
        const registration = runStarted(document.uri, async () => {
          if (step?.paused() && !(await step.send('stop'))) return;
          await stop();
        });
        const stepping = step ? stepStarted(document.uri, step, !!options.debug) : undefined;
        if (step) options.debug?.started(step);
        agent?.started(stop, step);
        return () => {
          registration.dispose();
          stepping?.dispose();
        };
      },
      // Nobody can answer for an agent: its run says so in its status.
      ...(agent || deps.testMode ? {} : { beside: askBeside }),
      watchQuiet: designerOpen,
      quiet: () => {
        const show = 'Show Terminal';
        void vscode.window
          .showInformationMessage(
            `No new events from "${doc.flow.name}" for ${STALL_MS / 1000} s: a step may be slow, or waiting for input in the run's terminal.`,
            show,
          )
          .then((pick) => (pick === show ? showRunTerminal(document.uri) : undefined));
      },
      finished: (end) => {
        if (revealAfterRun({ designerOpen, ...end })) void showRunTerminal(document.uri);
      },
    },
  ).finally(async () => {
    release?.();
    await removeCode?.();
  });
}
