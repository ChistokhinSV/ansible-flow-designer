// What the extension's parts share (AFD-37): the services built at activation, the open flow
// sessions, and the one answer to "which flow does the user mean". Commands live in their area's
// module and get this object; activate() only composes.

import * as vscode from 'vscode';
import { createIdFactory } from '../core/flow/ids';
import { createSchemaValidator } from '../core/flow/schema';
import { type AwxDeps, followUnfinishedAwx } from './awx/awxRun';
import { CatalogService, ensureCacheDir } from './catalog/catalogService';
import type { CodegenOutcome } from './codegen';
import { CMD } from './commands/ids';
import { ProbeManager } from './env/environment';
import { FlowIndex } from './flowIndex';
import { FlowSession, type SessionDeps } from './flowSession';
import type { PlaybookImportDeps } from './import/playbookImport';
import { logChannel } from './log';
import type { RunDeps } from './run/runner';
import type { ScenarioLive } from './run/scenarioLive';
import type { ScenarioTests } from './run/testController';
import { serverCatalogSource } from './runner/serverEnvironments';
import { ServerLibrary } from './runner/serverLibrary';
import { ServerWatch } from './runner/serverWatch';
import { ShownFlows } from './shownFlows';
import { VarIndexService } from './varIndexService';
import { knownBase } from './versionBase';

export const VIEW_TYPE = 'afd.flowEditor';

/**
 * Documents a flow session is for. AFD-164: only files the user edits (on disk, unsaved, or in a
 * remote window); a `git:` copy shown by a diff or the Timeline got a build, a layout, diagnostics
 * and a place among the shown flows.
 */
const FLOW_SCHEMES = new Set(['file', 'untitled', 'vscode-remote']);

export const isFlow = (doc: vscode.TextDocument) =>
  FLOW_SCHEMES.has(doc.uri.scheme) && doc.uri.path.endsWith('.flow.yaml');

export class Host {
  readonly testMode: boolean;
  readonly log = logChannel();
  readonly diagnostics = vscode.languages.createDiagnosticCollection('ansible-flow');
  readonly codeDiagnostics = vscode.languages.createDiagnosticCollection('ansible-flow-code');
  readonly probeDir: string;
  readonly probes: ProbeManager;
  readonly catalog: CatalogService;
  readonly deps: SessionDeps;
  /** Imports bind short module names by the folder's catalog, when one is loaded (AFD-26). */
  readonly playbookDeps: PlaybookImportDeps;
  readonly sessions = new Map<string, FlowSession>();
  /** Each flow's text as last saved, for the version bump on the next save (ADR-0006). */
  readonly lastSaved = new Map<string, string>();
  /** The code generation started by each flow's last save (tests wait for it). */
  readonly savedCode = new Map<string, Promise<CodegenOutcome>>();
  /** AFD-92: what the designer last showed of each flow, per workspace. */
  readonly shown: ShownFlows;
  /** AFD-284: the server's branch, followed for open flows. */
  readonly server: ServerWatch;
  /** AFD-295: the server's library, for shared subflows from it. */
  readonly library: ServerLibrary;
  /** AFD-340: the repository's variables, for where a value comes from. */
  readonly vars = new VarIndexService();
  /** AFD-93: the workspace's flows, for the Flows view, Problems and the flow panel. */
  readonly index: FlowIndex;
  /** AFD-115: the live check of every flow's scenarios (set when the extension activates). */
  scenarioLive?: ScenarioLive;
  /** AFD-118: the scenarios in the Testing view. */
  scenarioTests?: ScenarioTests;

  constructor(readonly context: vscode.ExtensionContext) {
    this.testMode = context.extensionMode === vscode.ExtensionMode.Test;
    this.probeDir = vscode.Uri.joinPath(context.extensionUri, 'dist', 'probe').fsPath;
    this.probes = new ProbeManager(this.probeDir, ensureCacheDir(context.globalStorageUri), (l) =>
      l.startsWith('probe stderr:') ? this.log.debug(l) : this.log.info(l),
    );
    this.shown = new ShownFlows(context.storageUri);
    // Tests start with nothing shown: the test workspace's storage outlives a run, and what an
    // earlier run showed would come back as marks.
    void (this.testMode ? this.shown.forget() : this.shown.prune());
    this.catalog = new CatalogService({
      storage: context.globalStorageUri,
      probes: this.probes,
      extensionUri: context.extensionUri,
      state: context.workspaceState,
      server: (folder) => serverCatalogSource(folder, context.secrets),
    });
    this.server = new ServerWatch(context.secrets);
    this.library = new ServerLibrary(context.secrets);
    context.subscriptions.push(this.server);
    context.subscriptions.push(
      this.vars,
      this.vars.onDidChange(() => {
        for (const s of this.sessions.values()) s.varsChanged();
      }),
    );
    this.deps = {
      extensionUri: context.extensionUri,
      diagnostics: this.diagnostics,
      schema: createSchemaValidator(),
      newId: createIdFactory(),
      testMode: this.testMode,
      catalog: this.catalog,
      sync: { probes: this.probes, catalog: this.catalog },
      lens: {
        probes: this.probes,
        state: context.workspaceState,
        storage: context.globalStorageUri,
      },
      run: (uri) => this.runDeps(uri),
      versionBase: (uri) => knownBase(uri, this.lastSaved.get(uri.toString())),
      followUnfinished: (document) =>
        void followUnfinishedAwx(document, this.awxDeps(document.uri)).catch(() => undefined),
      shown: this.shown,
      repo: () => this.index.state(),
      // AFD-284: the server's branch for flows in a clone of a server project.
      server: this.server,
      library: this.library,
      vars: this.vars,
      // AFD-116: the live check owns the scenarios file's changes (set when the extension starts).
      scenarios: {
        edit: (flow, doc, request) =>
          this.scenarioLive?.edit(flow, doc, request) ??
          Promise.resolve({ ok: false, error: 'Scenarios are not ready yet' }),
        undo: (flow) =>
          this.scenarioLive?.undo(flow) ??
          Promise.resolve({ ok: false, error: 'Scenarios are not ready yet' }),
      },
    };
    this.index = new FlowIndex(this);
    this.playbookDeps = {
      newId: this.deps.newId,
      resolveModule: (folder) => {
        const index = this.catalog.cached(folder)?.index;
        return index ? (name, collections) => index.resolve(name, collections).fqcn : undefined;
      },
    };
    context.subscriptions.push(
      this.log,
      this.diagnostics,
      this.codeDiagnostics,
      this.probes,
      this.catalog,
    );
  }

  get storage(): vscode.Uri {
    return this.context.globalStorageUri;
  }

  runDeps(uri: vscode.Uri): RunDeps {
    return {
      schema: this.deps.schema,
      probes: this.probes,
      probeDir: this.probeDir,
      storage: this.storage,
      state: this.context.workspaceState,
      testMode: this.testMode,
      report: (run) => this.sessions.get(uri.toString())?.setRun(run),
      designerOpen: () => this.sessions.get(uri.toString())?.hasPanels ?? false,
    };
  }

  awxDeps(uri: vscode.Uri): AwxDeps {
    return {
      secrets: this.context.secrets,
      storage: this.storage,
      state: this.context.workspaceState,
      schema: this.deps.schema,
      testMode: this.testMode,
      report: (run) => this.sessions.get(uri.toString())?.setRun(run),
      runCommand: async (command) => {
        const doc = await vscode.workspace.openTextDocument(uri);
        return this.sessionFor(doc).runCommand(command);
      },
    };
  }

  sessionFor(document: vscode.TextDocument): FlowSession {
    const key = document.uri.toString();
    let session = this.sessions.get(key);
    if (!session) {
      session = new FlowSession(document, this.deps);
      this.sessions.set(key, session);
      if (!document.isDirty) this.lastSaved.set(key, document.getText());
    }
    return session;
  }

  /** The session of the active tab: the designer, or the flow open as text. */
  activeSession(): FlowSession | undefined {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const uri =
      input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputText
        ? input.uri
        : undefined;
    return uri ? this.sessions.get(uri.toString()) : undefined;
  }

  /** A flow file open as text in the active editor. */
  private activeFlowText(): vscode.Uri | undefined {
    const editor = vscode.window.activeTextEditor?.document;
    return editor && isFlow(editor) ? editor.uri : undefined;
  }

  /** The flow a command means: its argument, else the active designer or flow editor. */
  targetUri(arg?: vscode.Uri): vscode.Uri | undefined {
    return arg ?? this.activeSession()?.uri ?? this.activeFlowText();
  }

  /**
   * The flow a command works on, opened as a document. Without one it says so (once per call),
   * instead of doing nothing; `quiet` skips the message (callers that report it themselves).
   */
  async resolveTargetFlow(
    arg?: vscode.Uri,
    options: { quiet?: boolean } = {},
  ): Promise<vscode.TextDocument | undefined> {
    const uri = this.targetUri(arg);
    if (uri) return vscode.workspace.openTextDocument(uri);
    if (!options.quiet && !this.testMode) {
      const create = 'New Flow…';
      void vscode.window
        .showInformationMessage(
          'Open a flow first: this command works on the flow in the designer or the editor.',
          create,
        )
        .then((pick) =>
          pick === create ? vscode.commands.executeCommand(CMD.newFlow) : undefined,
        );
    }
    return undefined;
  }

  /** A folder-level scope (the AWX settings, the catalog): the flow's, else the first folder. */
  scopeUri(arg?: vscode.Uri): vscode.Uri | undefined {
    return this.targetUri(arg) ?? vscode.workspace.workspaceFolders?.[0]?.uri;
  }

  /**
   * AFD-317: the workspace folder of `scopeUri` (the folder a server is set for). Work in that
   * folder (git, a file search) needs the folder: with the flow file's own URI a search spawned
   * ripgrep in a file as its directory, and Node reported it as `spawn …rg.exe ENOENT`.
   */
  folderUri(arg?: vscode.Uri): vscode.Uri | undefined {
    // AFD-319: a view's title button passes its own argument, not a URI; getWorkspaceFolder
    // threw on it ("An unknown error occurred" from the server button).
    const scope = this.scopeUri(arg instanceof vscode.Uri ? arg : undefined);
    if (!scope) return undefined;
    return (
      vscode.workspace.getWorkspaceFolder(scope)?.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri
    );
  }

  openDesigner(uri: vscode.Uri): Thenable<unknown> {
    return vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE, { preview: false });
  }
}
