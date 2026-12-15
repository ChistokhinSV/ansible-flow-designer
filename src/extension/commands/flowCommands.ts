// Commands on a flow (AFD-37): Generate Code, New Flow, Tidy Up, Complete IDs, Copy and Paste
// Nodes, Open in Text Editor (Check Flow is with the run commands, AFD-41). Each works on the flow the user means (Host.resolveTargetFlow).
import * as vscode from 'vscode';
import { slugify } from '../../core/flow/ids';
import { CURRENT_FORMAT } from '../../core/flow/migrate';
import { buildModel } from '../../core/flow/model';
import { reasonsRequired } from '../../core/flow/policy';
import { newFlowText } from '../../core/flow/template';
import { problemFix } from '../../core/view/nodeProblems';
import { besideFlowIn, nestedRepos } from '../../node/runner/nestedRepos';
import { AcceptProblemActions } from '../ai/acceptProblemAction';
import { COMPLETE_IDS, CompleteIdsActions } from '../ai/completeIdsAction';
import { codegenNotice, writeCode } from '../documents';
import { ExpandedRoleActions, expandRole } from '../expandRole';
import { askForFolder } from '../help';
import type { Host } from '../host';
import { dirOf } from '../runner/flowsGit';
import { saveSubflowToLibrary } from '../runner/saveToLibrary';
import { insertShared, SharedSubflowActions, unlinkShared, updateShared } from '../sharedSubflows';
import { UseFactActions } from '../useFactAction';
import { CMD } from './ids';

export function registerFlowCommands(host: Host): vscode.Disposable[] {
  return [
    vscode.commands.registerCommand(
      CMD.generateCode,
      async (uri?: vscode.Uri, opts?: { quiet?: boolean }) => {
        const doc = await host.resolveTargetFlow(uri);
        if (!doc) return undefined;
        if (doc.isDirty) await doc.save();
        return codegenNotice(await writeCode(doc, host.deps, true, opts?.quiet));
      },
    ),
    vscode.commands.registerCommand(CMD.newFlow, (at?: unknown) =>
      newFlow(host, at instanceof vscode.Uri ? at : undefined),
    ),
    // AFD-326: New Flow Here on a folder of the Flows pane.
    vscode.commands.registerCommand('afd.flows.newFlowHere', (item?: unknown) =>
      newFlow(host, dirOf(item as Parameters<typeof dirOf>[0])),
    ),
    // Upgrade Flow Format (AFD-49): the flow to the current format, as one undo step.
    vscode.commands.registerCommand(CMD.upgradeFormat, async (uri?: vscode.Uri) => {
      const doc = await host.resolveTargetFlow(uri);
      if (!doc) return undefined;
      const outcome = await host.sessionFor(doc).runCommand({ kind: 'upgradeFormat' });
      if (outcome.ok)
        void vscode.window.showInformationMessage(
          `Upgraded to flow format ${CURRENT_FORMAT}. Undo reverts it; save to keep it.`,
        );
      else void vscode.window.showErrorMessage(outcome.error ?? 'The flow was not upgraded');
      return outcome;
    }),
    vscode.commands.registerCommand(CMD.tidyUp, async () => {
      const outcome = await host.activeSession()?.tidyUp();
      if (outcome && !outcome.ok)
        void vscode.window.showErrorMessage(outcome.error ?? 'Tidy Up failed');
    }),
    vscode.commands.registerCommand(COMPLETE_IDS, async (uri?: vscode.Uri) => {
      const doc = await host.resolveTargetFlow(uri);
      if (!doc) return;
      const outcome = await host.sessionFor(doc).completeIds();
      if (!outcome.ok) void vscode.window.showErrorMessage(outcome.error ?? 'IDs not completed');
    }),
    vscode.languages.registerCodeActionsProvider(
      { pattern: '**/*.flow.yaml' },
      new CompleteIdsActions(),
      { providedCodeActionKinds: CompleteIdsActions.kinds },
    ),
    vscode.languages.registerCodeActionsProvider(
      { pattern: '**/*.flow.yaml' },
      new AcceptProblemActions(),
      { providedCodeActionKinds: AcceptProblemActions.kinds },
    ),
    // AFD-287: a fact an earlier step sets, used as an input.
    vscode.languages.registerCodeActionsProvider(
      { pattern: '**/*.flow.yaml' },
      new UseFactActions(),
      { providedCodeActionKinds: UseFactActions.kinds },
    ),
    vscode.commands.registerCommand(
      CMD.useFact,
      async (uri: vscode.Uri, message: string, code = 'binding-unknown-var') => {
        const doc = await host.resolveTargetFlow(uri);
        if (!doc) return undefined;
        const session = host.sessionFor(doc);
        const snap = await session.snapshot();
        const found = snap.findings.find((f) => f.code === code && f.message === message);
        // AFD-343: the fix the step's own Details offer (Add as input).
        const fix = found && snap.doc ? problemFix(buildModel(snap.doc), found) : undefined;
        if (!fix) {
          void vscode.window.showErrorMessage(
            found
              ? 'There is no one-click fix for that problem'
              : 'That problem is no longer in the flow',
          );
          return undefined;
        }
        const outcome = await session.runCommand(fix.command);
        if (!outcome.ok) void vscode.window.showErrorMessage(outcome.error ?? 'Not changed');
        return outcome;
      },
    ),
    // Shared subflows (AFD-60).
    vscode.languages.registerCodeActionsProvider(
      { pattern: '**/*.flow.yaml' },
      new SharedSubflowActions(),
      { providedCodeActionKinds: SharedSubflowActions.kinds },
    ),
    // AFD-446: from a subflow's menu on the canvas.
    vscode.commands.registerCommand(CMD.saveToLibrary, (uri?: vscode.Uri, node?: string) =>
      saveSubflowToLibrary(host, uri, node),
    ),
    vscode.commands.registerCommand(
      CMD.insertShared,
      (uri?: vscode.Uri, where?: Parameters<typeof insertShared>[2]) =>
        insertShared(host, uri, where),
    ),
    vscode.commands.registerCommand(CMD.updateShared, (uri: vscode.Uri, target) =>
      updateShared(host, uri, target),
    ),
    vscode.commands.registerCommand(CMD.unlinkShared, (uri: vscode.Uri, target) =>
      unlinkShared(host, uri, target),
    ),
    // Roles expanded into subflows (AFD-293).
    vscode.languages.registerCodeActionsProvider(
      { pattern: '**/*.flow.yaml' },
      new ExpandedRoleActions(),
      { providedCodeActionKinds: ExpandedRoleActions.kinds },
    ),
    vscode.commands.registerCommand(CMD.expandRole, (uri: vscode.Uri, target) =>
      expandRole(host, uri, target),
    ),
    vscode.commands.registerCommand(
      CMD.acceptProblem,
      async (uri: vscode.Uri, code: string, message: string, reason?: string) => {
        const doc = await host.resolveTargetFlow(uri);
        if (!doc) return undefined;
        const session = host.sessionFor(doc);
        // The diagnostic carries only its code and words; the session knows the node and subject.
        const snapshot = await session.snapshot();
        const found = snapshot.findings.find((f) => f.code === code && f.message === message);
        // AFD-440: the reason is asked for, and needed only when the flow's policy says so.
        const needed = reasonsRequired(snapshot.doc);
        if (!found?.node) {
          void vscode.window.showErrorMessage('That problem is no longer in the flow');
          return undefined;
        }
        const why =
          reason ??
          (await vscode.window.showInputBox({
            title: 'Accept with Reason',
            prompt: message,
            placeHolder: `Why it stays as it is (${needed ? 'required' : 'optional'}; recorded in the flow with your Git user name)`,
            validateInput: (v) => (v.trim() || !needed ? undefined : 'Say why'),
          }));
        if (why === undefined) return undefined;
        const outcome = await session.runCommand({
          kind: 'acceptCheck',
          node: found.node,
          code,
          ...(found.subject ? { subject: found.subject } : {}),
          reason: why,
        });
        if (!outcome.ok) {
          const upgrade = 'Upgrade Flow Format';
          const offer = /Upgrade Flow Format/.test(outcome.error ?? '') ? [upgrade] : [];
          const pick = await vscode.window.showErrorMessage(
            outcome.error ?? 'The problem was not accepted',
            ...offer,
          );
          if (pick === upgrade) await vscode.commands.executeCommand(CMD.upgradeFormat, doc.uri);
        }
        return outcome;
      },
    ),
    vscode.commands.registerCommand(CMD.copyNodes, () => host.activeSession()?.copyNodes()),
    vscode.commands.registerCommand(CMD.pasteNodes, () => host.activeSession()?.pasteNodes()),
    vscode.commands.registerCommand(CMD.openInTextEditor, async (uri?: vscode.Uri) => {
      const target = host.targetUri(uri);
      if (target) await vscode.commands.executeCommand('vscode.openWith', target, 'default');
    }),
  ];
}

/**
 * AFD-326: where a new flow's folder goes: `at` itself when it is in a `flows` folder (the flow
 * goes beside the others there), else `at/flows`. Without `at`: the workspace folders and, for one
 * that is not a repository, the repositories of flows inside it; asked when there are several.
 */
export async function flowsDirFor(at?: vscode.Uri): Promise<vscode.Uri | undefined> {
  const tops = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const under = (dir: vscode.Uri): vscode.Uri => {
    // A flow's own folder (flows/<key>/ with <key>.flow.yaml): the new one goes beside it. AFD-411:
    // not a workspace folder or a repository's top with a flow loose in it: that went above it.
    if (besideFlowIn(dir.fsPath, tops)) return vscode.Uri.joinPath(dir, '..');
    return /(^|\/)flows(\/|$)/.test(dir.path) ? dir : vscode.Uri.joinPath(dir, 'flows');
  };
  if (at) return under(at);
  const folders = vscode.workspace.workspaceFolders ?? [];
  const places: { label: string; description: string; uri: vscode.Uri }[] = [];
  for (const f of folders) {
    const nested = f.uri.scheme === 'file' ? nestedRepos(f.uri.fsPath) : [];
    for (const n of nested)
      places.push({
        label: n.name,
        description: n.project ?? n.path,
        uri: vscode.Uri.file(n.path),
      });
    places.push({
      label: f.name,
      description: nested.length ? 'the folder itself (not a repository)' : f.uri.fsPath,
      uri: f.uri,
    });
  }
  if (places.length <= 1) return places[0] && under(places[0].uri);
  const pick = await vscode.window.showQuickPick(places, {
    title: 'New Flow: where?',
    placeHolder: 'The repository the flow belongs to',
  });
  return pick && under(pick.uri);
}

async function newFlow(host: Host, at?: vscode.Uri): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) return askForFolder('A flow is a file in it.');
  const dir = await flowsDirFor(at);
  if (!dir) return;
  const name = await vscode.window.showInputBox({
    title: 'New Flow',
    prompt: 'Name the flow after what it does',
    placeHolder: 'NTP baseline',
    validateInput: (v) => (v.trim() ? undefined : 'Enter a name'),
  });
  if (!name) return;
  const key = slugify(name, 'flow');
  const uri = vscode.Uri.joinPath(dir, key, `${key}.flow.yaml`);
  try {
    await vscode.workspace.fs.stat(uri);
    void vscode.window.showErrorMessage(`${vscode.workspace.asRelativePath(uri)} already exists.`);
    return;
  } catch {
    // Does not exist yet: create it.
  }
  await vscode.workspace.fs.writeFile(
    uri,
    new TextEncoder().encode(newFlowText(name.trim(), key, host.deps.newId)),
  );
  await host.openDesigner(uri);
}
