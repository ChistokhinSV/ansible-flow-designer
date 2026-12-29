// AFD-398 (ADR-0041): runs for Copilot's run tools, through the extension's own runner: the run has
// its terminal task, the canvas follows it and it is kept in the run history. A debug run is a real
// VS Code debug session, so the person sees its threads, variables and canvas, and can press
// Continue or Stop too; the agent drives the same StepDriver.
//
// Bundled apart (dist/chat-runs.js) and loaded on the first run tool call, so activation does not
// carry it. What it uses of the extension is given to it (`ChatRunsDeps`): a copy of the runner,
// the debugger or the probes here would have state of its own.
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import type { FlowIO } from '../../core/ai/handlers';
import { runMinutes } from '../../core/ai/runToolNames';
import type { AgentRunSettings, PartialArg } from '../../core/ai/runTools';
import type { SchemaValidator } from '../../core/flow/schema';
import type { RunView } from '../../core/protocol';
import { targetsOf } from '../../core/run/launch';
import {
  type AgentRunBackend,
  AgentRuns,
  type PreparedRun,
  type StartHooks,
  type StartRequest,
} from '../../node/ai/agentRuns';
import { readForRun } from '../../node/ai/runPrepare';
import type { debugFlow } from '../debug/flowDebugger';
import type { environmentFor } from '../env/environment';
import type { launchFacts, RunOptions, runFlow } from '../run/runner';
import type { resolve } from './lmTools';

export interface ChatRunsDeps {
  io: FlowIO;
  schema: SchemaValidator;
  storage: vscode.Uri;
  /** The flow a tool's path names, inside the workspace. */
  resolve: typeof resolve;
  environmentFor: typeof environmentFor;
  /** What a run would touch, through the folder's probe. */
  launchFacts(
    doc: Parameters<typeof launchFacts>[0],
    inputs: Record<string, unknown>,
    folder: vscode.Uri,
  ): ReturnType<typeof launchFacts>;
  /** The extension's runner with the flow's run dependencies. */
  run(document: vscode.TextDocument, options: RunOptions): ReturnType<typeof runFlow>;
  debugFlow: typeof debugFlow;
}

/** The registry of the chat's run tools (the lazily loaded bundle's export). */
export function createChatRuns(deps: ChatRunsDeps): AgentRuns {
  return new AgentRuns(new ChatRuns(deps));
}

interface Context {
  uri: vscode.Uri;
}

export class ChatRuns implements AgentRunBackend {
  readonly source = 'chat' as const;
  readonly outputElsewhere =
    'Output: in the run’s terminal in VS Code (its Ansible Flow task); the person sees it there.';
  constructor(private readonly deps: ChatRunsDeps) {}

  storage(): string {
    return this.deps.storage.fsPath;
  }

  client() {
    // The chat's tools have no client of their own: the editor they run in.
    return { name: vscode.env.appName, version: vscode.version };
  }

  async settings(): Promise<AgentRunSettings> {
    // Machine scope: VS Code reads these from the user's settings only, never a workspace's.
    const c = vscode.workspace.getConfiguration('afd');
    const vault = c.get<string>('ai.vaultPasswordFile', '').trim();
    return {
      allowProduction: c.get<boolean>('ai.allowProductionHosts', false) === true,
      ...(vault ? { vaultFile: vault } : {}),
      runMinutes: runMinutes(c.get<number>('ai.runTimeout', 15)),
    };
  }

  async prepare(
    path: string | undefined,
    inputs: Record<string, unknown>,
    partial?: PartialArg,
  ): Promise<PreparedRun | { error: string }> {
    let uri: vscode.Uri;
    try {
      let named = path?.trim() || this.deps.io.current?.();
      if (!named) {
        const all = await this.deps.io.list();
        if (all.length !== 1)
          return {
            error: all.length
              ? `Name the flow with path: ${all.slice(0, 20).join(', ')}`
              : 'No flow files (*.flow.yaml) here',
          };
        named = all[0] as string;
      }
      uri = await this.deps.resolve(named);
    } catch (e) {
      return { error: (e as Error).message };
    }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return { error: 'Open the repository folder that contains this flow first' };
    const shown = vscode.workspace.asRelativePath(
      uri,
      (vscode.workspace.workspaceFolders?.length ?? 0) > 1,
    );
    const read = await readForRun({
      text: (await vscode.workspace.openTextDocument(uri)).getText(),
      path: shown,
      root: folder.uri.fsPath,
      flowDir: dirname(uri.fsPath),
      source: uri.path.split('/').pop() ?? 'flow.yaml',
      inputs,
      ...(partial ? { partial } : {}),
      schema: this.deps.schema,
    });
    if ('error' in read) return read;
    const { preflight, doc } = read;
    const env = this.deps.environmentFor(folder.uri);
    const inventory = vscode.workspace
      .getConfiguration('afd', uri)
      .get<string>('run.inventory', '')
      .trim();
    preflight.inventory = inventory || 'the default of ansible.cfg';
    if (!env.ok) preflight.environmentError = env.error;
    else {
      preflight.environment = env.env.label;
      if (!preflight.missing.length && !preflight.inputProblems.length) {
        if (targetsOf(doc, preflight.inputs).length === 0)
          preflight.factsError = 'No target hosts: the targets input is empty';
        else {
          const found = await this.deps.launchFacts(doc, preflight.inputs, folder.uri);
          if (found.ok) preflight.facts = found.facts;
          else preflight.factsError = found.error;
        }
      }
    }
    const context: Context = { uri };
    return {
      preflight,
      doc,
      model: read.model,
      flowId: doc.flow.id,
      ...(read.partial ? { partial: read.partial } : {}),
      context,
    };
  }

  start(run: PreparedRun, req: StartRequest, hooks: StartHooks): Promise<RunView> {
    const { uri } = run.context as Context;
    return new Promise<RunView>((done) => {
      let last: RunView | undefined;
      const options: RunOptions = {
        mode: 'check',
        inputs: run.preflight.inputs,
        ...(run.partial ? { partial: run.partial } : {}),
        ...(req.vaultPassword !== undefined ? { vaultPassword: req.vaultPassword } : {}),
        agent: {
          id: req.id,
          report: (view) => {
            last = view;
            hooks.report(view);
            if (view.state !== 'running') done(view);
          },
          started: hooks.started,
          signal: req.signal,
          ...(req.debug ? { points: req.debug.points, failures: req.debug.failures } : {}),
          pauseTimeoutS: req.pauseTimeoutS,
          audit: req.audit,
        },
      };
      const gone = (error: string) =>
        done(
          last && last.state !== 'running'
            ? last
            : {
                id: req.id,
                mode: 'check',
                state: 'error',
                startedAt: new Date().toISOString(),
                error,
              },
        );
      if (req.debug) {
        // A visible debug session; its adapter starts the run with these options.
        void this.deps.debugFlow(uri, options, req.debug.every).then(
          (started) => {
            if (!started) gone('VS Code did not start the debug session');
          },
          (e: unknown) => gone(e instanceof Error ? e.message : String(e)),
        );
        return;
      }
      void vscode.workspace
        .openTextDocument(uri)
        .then((doc) => this.deps.run(doc, options))
        .then(
          (view) => done(view),
          (e: unknown) => gone(e instanceof Error ? e.message : String(e)),
        );
    });
  }
}
