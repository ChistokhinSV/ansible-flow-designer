// Run commands (AFD-37): skeleton and real runs, the syntax check, the audit log, the module
// catalog, and AWX (launch, template, token). Errors carry the command that fixes them.

import * as vscode from 'vscode';
import { parseFlow } from '../../core/flow/document';
import type { Notice, NoticeLevel, RunView } from '../../core/protocol';
import { impactLines, impactOf } from '../../core/run/impact';
import { missingWords } from '../../core/run/inventoryCheck';
import type { FailureFilters, PointSpec } from '../../core/run/step';
import { stepRefusal } from '../../core/run/step';
import { runVerdict } from '../../core/run/view';
import { awxRunWord, hostsWord } from '../../core/run/words';
import { clearToken, launchInAwx, setToken, setupTemplate } from '../awx/awxRun';
import { debugFlow } from '../debug/flowDebugger';
import { copyFileToHost, setUpEnvironment } from '../env/setupEnvironment';
import { switchEnvironment } from '../env/switchEnvironment';
import { isCancelled, showOutcomeError } from '../errors';
import { setupFlowMerging } from '../flowMergeSetup';
import type { Host } from '../host';
import { auditUri } from '../run/audit';
import { takeLaunch } from '../run/launch';
import { type RunOptions, runFlow } from '../run/runner';
import { copyScenarioRunner, runScenariosCommand } from '../run/scenarios';
import { sendStep, setFailureFilters, setPausePoint, togglePausePoint } from '../run/stepRun';
import { stopRun } from '../run/stop';
import { syntaxCheck } from '../run/syntaxCheck';
import { serverCommands, showServerState } from '../runner/connect';
import { flowsGitCommands } from '../runner/flowsGit';
import {
  clearRunnerToken,
  decideOnServer,
  launchOnServer,
  serverHostOutput,
  setRunnerToken,
} from '../runner/runnerRun';
import { serverEnvironment } from '../runner/serverEnvironments';
import { markTourKey, SKELETON_RUN } from '../tour';
import { CMD } from './ids';

type Quiet = { quiet?: boolean };

export function registerRunCommands(host: Host): vscode.Disposable[] {
  const run = async (
    mode: RunOptions['mode'],
    uri?: vscode.Uri,
    more: Omit<RunOptions, 'mode'> = {},
  ) => {
    const doc = await host.resolveTargetFlow(uri);
    if (!doc) return undefined;
    const result = await runFlow(doc, host.runDeps(doc.uri), { mode, ...more });
    // AFD-82: the inventory answers differently from what the dialog showed: show it again.
    const session = host.sessions.get(doc.uri.toString());
    // The dialog runs the whole flow: a part of it is asked for again where it was.
    if (result.errorCode === 'changed' && session && !more.partial) {
      await session.openLaunch(
        mode,
        'The flow, its hosts, or where they come from are others now: check them, then Run again.',
        undefined,
        more.step,
      );
      return result;
    }
    if (result.state === 'error')
      void showOutcomeError(result.error ?? 'The run failed', result.errorCode, doc.uri);
    else if (result.state === 'done') {
      if (mode === 'check') markTourKey(SKELETON_RUN);
      void announceRun(result);
    }
    return result;
  };
  return [
    vscode.commands.registerCommand(CMD.runSkeleton, (uri?: vscode.Uri) => run('check', uri)),
    // AFD-244: skeleton only; the step comes from the designer's menu.
    vscode.commands.registerCommand(
      CMD.runPartial,
      (uri?: vscode.Uri, partial?: { node?: string; only?: boolean }) =>
        typeof partial?.node === 'string'
          ? run('check', uri, { partial: { node: partial.node, only: partial.only === true } })
          : undefined,
    ),
    vscode.commands.registerCommand(CMD.setUpEnvironment, () => setUpEnvironment()),
    vscode.commands.registerCommand(CMD.copyFileToHost, () => copyFileToHost()),
    vscode.commands.registerCommand(CMD.switchEnvironment, (scope?: unknown) =>
      switchEnvironment(scope instanceof vscode.Uri ? scope : undefined, host.context.secrets),
    ),
    // Scenario tests (AFD-58); `only` names scenarios (tests).
    vscode.commands.registerCommand(
      CMD.runScenarios,
      (uri?: vscode.Uri, only?: readonly string[]) => runScenariosCommand(host, uri, only),
    ),
    vscode.commands.registerCommand(CMD.copyScenarioRunner, (uri?: vscode.Uri) =>
      copyScenarioRunner(host, uri),
    ),
    // AFD-283: flows merge by their steps in git.
    vscode.commands.registerCommand(CMD.setupFlowMerging, (uri?: vscode.Uri) =>
      setupFlowMerging(host.context.extensionUri, uri),
    ),
    vscode.commands.registerCommand(CMD.runReal, (uri?: vscode.Uri) => run('real', uri)),
    // AFD-82: the designer's Run (top bar, Ctrl+F5) opens its launch dialog; a flow with no
    // designer open gets the input boxes, as Run as Skeleton from the Command Palette does.
    vscode.commands.registerCommand(
      CMD.runLaunch,
      async (arg?: vscode.Uri | { mode?: RunOptions['mode'] }, given?: RunOptions['mode']) => {
        const uri = arg instanceof vscode.Uri ? arg : undefined;
        const mode = (arg instanceof vscode.Uri ? given : arg?.mode) ?? 'check';
        const doc = await host.resolveTargetFlow(uri);
        if (!doc) return undefined;
        const session = host.sessions.get(doc.uri.toString());
        if (!session?.hasPanels) return run(mode, doc.uri);
        await session.openLaunch(mode);
        return undefined;
      },
    ),
    // AFD-82: Run in the launch dialog. The token is the host's own and single-use: only then do
    // the input boxes and the real-run modal stay away, and only when the dialog showed the facts.
    vscode.commands.registerCommand(
      CMD.runLaunched,
      async (
        uri: vscode.Uri,
        token: string,
        inputs: Record<string, unknown>,
        vaultPassword?: string,
        step?: boolean,
        debug?: boolean,
      ) => {
        const launch = takeLaunch(token, uri);
        if (!launch) {
          void vscode.window.showWarningMessage(
            'That launch dialog has expired or was used: press Run again.',
          );
          return undefined;
        }
        // ADR-0040: a debug run goes through VS Code's debugger (threads, variables, the console).
        if (debug === true)
          return debugFlow(
            uri,
            {
              mode: launch.mode,
              inputs,
              vaultPassword,
              confirmed: launch.mode === 'check' || !!launch.facts,
              expect: launch.facts,
              flow: launch.flow,
              code: launch.code,
            },
            step === true,
          );
        return run(launch.mode, uri, {
          inputs,
          vaultPassword,
          confirmed: launch.mode === 'check' || !!launch.facts,
          expect: launch.facts,
          flow: launch.flow,
          code: launch.code,
          ...(step === true ? { step: true } : {}),
        });
      },
    ),
    // AFD-346 (ADR-0039): Run Step by Step opens the launch dialog with it chosen; a flow with no
    // designer open runs at once. `target: 'awx'` is refused: AWX starts Ansible itself.
    vscode.commands.registerCommand(
      CMD.runStepByStep,
      async (
        arg?: vscode.Uri | { mode?: RunOptions['mode']; target?: 'local' | 'awx' | 'runner' },
        given?: { mode?: RunOptions['mode']; target?: 'local' | 'awx' | 'runner' },
      ) => {
        const uri = arg instanceof vscode.Uri ? arg : undefined;
        const opts = (arg instanceof vscode.Uri ? given : arg) ?? {};
        const refused = stepRefusal(opts.target ?? 'local');
        if (refused) {
          void vscode.window.showInformationMessage(`${refused}.`);
          return { error: refused };
        }
        const mode = opts.mode ?? 'check';
        const doc = await host.resolveTargetFlow(uri);
        if (!doc) return undefined;
        const session = host.sessions.get(doc.uri.toString());
        if (!session?.hasPanels) return run(mode, doc.uri, { step: true });
        await session.openLaunch(mode, undefined, undefined, true);
        return undefined;
      },
    ),
    ...(
      [
        [CMD.stepNext, 'step'],
        [CMD.stepContinue, 'continue'],
        [CMD.stepPause, 'pause'],
      ] as const
    ).map(([id, command]) =>
      vscode.commands.registerCommand(id, async (uri?: vscode.Uri, pause?: unknown) => {
        const outcome = await sendStep(command, host.targetUri(uri), pause);
        if (outcome === 'none')
          void vscode.window.showInformationMessage(
            'No step-by-step run is going for this flow: start one with Run Step by Step.',
          );
        else if (outcome !== 'sent') void vscode.window.showErrorMessage(outcome.error);
        return outcome;
      }),
    ),
    vscode.commands.registerCommand(
      CMD.togglePausePoint,
      async (uri?: vscode.Uri, node?: string) => {
        const doc = await host.resolveTargetFlow(uri);
        if (!doc || typeof node !== 'string') return undefined;
        const session = host.sessionFor(doc);
        const flowId = (await session.snapshot()).doc?.flow.id;
        if (!flowId) return undefined;
        const points = await togglePausePoint(host.context.workspaceState, doc.uri, flowId, node);
        await session.showPausePoints();
        return points;
      },
    ),
    // ADR-0040 (AFD-369): Debug Flow: the launch dialog for a debug run where the designer is
    // open; otherwise VS Code's debugger at once (inputs asked as Run asks them).
    vscode.commands.registerCommand(
      CMD.runDebug,
      async (
        arg?: vscode.Uri | { mode?: RunOptions['mode'] },
        given?: { mode?: RunOptions['mode'] },
      ) => {
        const uri = arg instanceof vscode.Uri ? arg : undefined;
        const mode = (arg instanceof vscode.Uri ? given?.mode : arg?.mode) ?? 'check';
        const doc = await host.resolveTargetFlow(uri);
        if (!doc) return undefined;
        const session = host.sessions.get(doc.uri.toString());
        if (!session?.hasPanels) return debugFlow(doc.uri, { mode });
        await session.openLaunch(mode, undefined, undefined, false, true);
        return undefined;
      },
    ),
    // AFD-372: Retry at a failure pause (the step bar's button, the exception's words).
    vscode.commands.registerCommand(CMD.debugRetry, async (uri?: vscode.Uri, pause?: unknown) => {
      const outcome = await sendStep('retry', host.targetUri(uri), pause);
      if (outcome === 'none')
        void vscode.window.showInformationMessage(
          'No debug run waits at a failure: Retry is offered where a host failed a step.',
        );
      else if (outcome !== 'sent') void vscode.window.showWarningMessage(outcome.error);
      return outcome;
    }),
    vscode.commands.registerCommand(
      CMD.setPausePoint,
      async (uri?: vscode.Uri, node?: string, point?: PointSpec | null) => {
        const doc = await host.resolveTargetFlow(uri);
        if (!doc || typeof node !== 'string' || point === undefined) return undefined;
        const session = host.sessionFor(doc);
        const flowId = (await session.snapshot()).doc?.flow.id;
        if (!flowId) return undefined;
        const points = await setPausePoint(
          host.context.workspaceState,
          doc.uri,
          flowId,
          node,
          point,
        );
        await session.showPausePoints();
        return points;
      },
    ),
    vscode.commands.registerCommand(
      CMD.setFailureFilters,
      async (uri?: vscode.Uri, failures?: FailureFilters) => {
        const doc = await host.resolveTargetFlow(uri);
        if (!doc || !failures || typeof failures !== 'object') return undefined;
        const session = host.sessionFor(doc);
        const flowId = (await session.snapshot()).doc?.flow.id;
        if (!flowId) return undefined;
        const next = await setFailureFilters(
          host.context.workspaceState,
          doc.uri,
          flowId,
          failures,
        );
        await session.showPausePoints();
        return next;
      },
    ),
    vscode.commands.registerCommand(CMD.stopRun, async (uri?: vscode.Uri) => {
      const flow = host.targetUri(uri);
      const outcome = await stopRun(flow);
      // AFD-585: none of this window's: one of a session that ended (a crash, a reload) may go on.
      if (outcome === 'none' && flow) {
        const left = host.sessionFor(await vscode.workspace.openTextDocument(flow)).stopLeft();
        void vscode.window.setStatusBarMessage('$(sync~spin) Looking for a run to stop…', left);
        const said = await left;
        if (said?.stopped) return void vscode.window.showInformationMessage(`${said.text}.`);
        if (said) return void vscode.window.showErrorMessage(`${said.text}.`);
      }
      if (outcome === 'none') void vscode.window.showInformationMessage('No run is going.');
      else if (outcome === 'which')
        void vscode.window.showInformationMessage(
          'Several flows are running: open the one to stop, then Stop Run.',
        );
    }),
    vscode.commands.registerCommand(CMD.checkFlow, async (uri?: vscode.Uri, opts?: Quiet) => {
      const doc = await host.resolveTargetFlow(uri);
      if (!doc) return undefined;
      // `quiet`: the designer says it over its canvas (AFD-46); the outcome is returned either way.
      const tell = (level: NoticeLevel, text: string, show: (t: string) => unknown): Notice => {
        if (!opts?.quiet) void show(text);
        return { level, text };
      };
      // Check Flow (AFD-41) folds Validate Design and Check Generated Code: the design first, and
      // the generated code in the environment only when the design has no errors.
      await host.sessionFor(doc).refresh();
      const problems = vscode.languages.getDiagnostics(doc.uri);
      const errors = problems.filter((d) => d.severity === vscode.DiagnosticSeverity.Error).length;
      if (problems.length > 0)
        await vscode.commands.executeCommand('workbench.actions.view.problems');
      if (errors > 0)
        return tell(
          'error',
          `The design has ${errors} error${errors === 1 ? '' : 's'} (see Problems): the generated code is checked once they are fixed.`,
          (t) => vscode.window.showWarningMessage(t),
        );
      // A cancellable progress (AFD-39): the check can take minutes in a cold environment.
      const outcome = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Check Flow: the generated code in the environment',
          cancellable: true,
        },
        (_progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort());
          return syntaxCheck(
            doc,
            host.deps.schema,
            host.probes,
            host.codeDiagnostics,
            abort.signal,
          );
        },
      );
      const design = problems.length
        ? `The design has no errors (${problems.length} warning${problems.length === 1 ? '' : 's'})`
        : 'The design has no problems';
      // AFD-474: what a check run would do, in the words the launch dialog and the server use.
      const flow = parseFlow(doc.getText()).doc;
      const impact = flow
        ? ` In a check run: ${impactLines(impactOf(flow), 'check')
            .join('. ')
            .replace(/^./, (c) => c.toLowerCase())}.`
        : '';
      if (outcome.ok)
        return tell('success', `${design}. ${outcome.message}.${impact}`, (t) =>
          vscode.window.showInformationMessage(t),
        );
      if (isCancelled(outcome.message)) return undefined;
      return tell('error', `${design}. ${outcome.message}`, (t) =>
        vscode.window.showErrorMessage(t),
      );
    }),
    vscode.commands.registerCommand(CMD.showAudit, async () => {
      try {
        await vscode.window.showTextDocument(auditUri(host.storage), { preview: false });
      } catch {
        void vscode.window.showInformationMessage('No run has been launched yet.');
      }
    }),
    vscode.commands.registerCommand(CMD.rebuildCatalog, async (uri?: vscode.Uri) => {
      const scope = host.scopeUri(uri);
      const folder = scope && vscode.workspace.getWorkspaceFolder(scope);
      if (!folder) return void vscode.window.showErrorMessage('Open a repository folder first.');
      try {
        await host.catalog.ready(folder, true);
        const s = host.catalog.status(folder);
        void vscode.window.showInformationMessage(
          `Ansible catalog rebuilt: ${s.plugins ?? 0} plugins from ${s.collections ?? 0} collections.`,
        );
      } catch (err) {
        void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      }
    }),
    vscode.commands.registerCommand(CMD.awxLaunch, async (uri?: vscode.Uri) => {
      const doc = await host.resolveTargetFlow(uri);
      if (!doc) return undefined;
      const result = await launchInAwx(doc, host.awxDeps(doc.uri));
      if (result.state === 'error')
        await showOutcomeError(result.error ?? 'The AWX run failed', result.errorCode, doc.uri);
      else if (result.state === 'done') void announceRun(result);
      return result;
    }),
    vscode.commands.registerCommand(CMD.awxSetupTemplate, async (uri?: vscode.Uri) => {
      const doc = await host.resolveTargetFlow(uri);
      if (!doc) return;
      const r = await setupTemplate(doc, host.awxDeps(doc.uri));
      if (r.ok) {
        const survey =
          r.survey === 'written'
            ? ' Its survey asks for the flow inputs.'
            : r.survey === 'kept'
              ? ' Its survey stays as edited in AWX.'
              : '';
        void vscode.window.showInformationMessage(
          `AWX job template "${r.template}" is ready; the flow now launches it.${survey}`,
        );
      } else if (!isCancelled(r.error))
        void vscode.window.showErrorMessage(r.error ?? 'Setting up the AWX template failed');
    }),
    vscode.commands.registerCommand(CMD.awxSetToken, async (uri?: vscode.Uri) => {
      const scope = host.scopeUri(uri);
      if (!scope) return;
      const error = await setToken(scope, host.context.secrets);
      if (error && !isCancelled(error)) void vscode.window.showErrorMessage(error);
    }),
    vscode.commands.registerCommand(CMD.awxClearToken, async (uri?: vscode.Uri) => {
      const scope = host.scopeUri(uri);
      if (scope) await clearToken(scope, host.context.secrets);
    }),
    // AFD-276: Ansible Flow Server.
    // AFD-438: with `work` (the launch dialog's inputs) the working copy is checked there, in the
    // server environment and the inventory this folder uses.
    vscode.commands.registerCommand(CMD.runnerLaunch, async (uri?: vscode.Uri, work?: unknown) => {
      const doc = await host.resolveTargetFlow(uri);
      if (!doc) return undefined;
      const dev =
        work && typeof work === 'object'
          ? {
              inputs: work as Record<string, unknown>,
              dev: true,
              environment: serverEnvironment(doc.uri),
              inventory: vscode.workspace
                .getConfiguration('afd', doc.uri)
                .get<string>('run.inventory', ''),
            }
          : {};
      const result = await launchOnServer(doc, host.awxDeps(doc.uri), dev);
      if (result.state === 'error')
        await showOutcomeError(
          result.error ?? 'The run on the server failed',
          result.errorCode,
          doc.uri,
        );
      else if (result.state === 'done') void announceRun(result);
      return result;
    }),
    // AFD-446: a debug run on the server, in VS Code's debugger.
    vscode.commands.registerCommand(CMD.runnerDebug, async (uri?: vscode.Uri) => {
      const doc = await host.resolveTargetFlow(uri);
      if (!doc) return false;
      return debugFlow(doc.uri, { mode: 'check' }, false, 'server');
    }),
    vscode.commands.registerCommand(CMD.runnerSetToken, async (uri?: vscode.Uri) => {
      const scope = host.scopeUri(uri);
      if (!scope) return;
      const error = await setRunnerToken(scope, host.context.secrets);
      if (error && !isCancelled(error)) void vscode.window.showErrorMessage(error);
      // AFD-284: designers open before the token now follow the server.
      if (!error) host.server.retry();
    }),
    vscode.commands.registerCommand(CMD.runnerClearToken, async (uri?: vscode.Uri) => {
      const scope = host.scopeUri(uri);
      if (scope) await clearRunnerToken(scope, host.context.secrets);
      void showServerState(scope, host.context.secrets);
    }),
    // AFD-301: connecting the folder to Ansible Flow Server from the Flows pane.
    ...serverCommands(host),
    // AFD-304: commit & push, pull, duplicate and delete from the Flows pane.
    ...flowsGitCommands(host),
    vscode.commands.registerCommand(
      CMD.runnerDecide,
      (
        uri: vscode.Uri,
        run: string,
        node: string,
        decision: 'approved' | 'rejected',
        comment?: string,
        evidenceVersion?: string,
      ) => decideOnServer(uri, host.context.secrets, run, node, decision, comment, evidenceVersion),
    ),
    vscode.commands.registerCommand(
      CMD.runnerHostOutput,
      (uri: vscode.Uri, run: string, node: string, host2: string) =>
        serverHostOutput(uri, host.context.secrets, run, node, host2),
    ),
  ];
}

/** The outcome of a finished run, with a way to its output. */
async function announceRun(run: RunView): Promise<void> {
  const s = run.summary;
  const { ok, failed } = runVerdict(run);
  const what = run.awx
    ? `${awxRunWord(run.awx)} (${run.awx.status})`
    : run.runner
      ? `${run.runner.dev ? 'Dev run' : 'Run'} ${run.runner.number} on the server (${run.runner.state})`
      : run.mode === 'check'
        ? 'Skeleton run (check mode)'
        : 'Run';
  const text = run.error
    ? run.error
    : s?.stoppedEarly
      ? `${what} stopped early (exit ${run.rc}): see the ${run.awx || run.runner ? 'job output' : 'terminal'}`
      : `${what} finished (exit ${run.rc}): ${hostsWord(s?.hosts.length ?? 0)}, ${failed} failed${run.skippedTargets?.length ? `. ${missingWords(run.skippedTargets)}` : ''}`;
  const show = run.awx ? 'Open in AWX' : run.runner ? 'Open on Server' : 'Show Terminal';
  const pick = await (ok
    ? vscode.window.showInformationMessage(text, show)
    : vscode.window.showWarningMessage(text, show));
  if (pick !== show) return;
  if (run.awx) await vscode.env.openExternal(vscode.Uri.parse(run.awx.url));
  else if (run.runner) await vscode.env.openExternal(vscode.Uri.parse(run.runner.url));
  else await vscode.commands.executeCommand('workbench.action.terminal.focus');
}
