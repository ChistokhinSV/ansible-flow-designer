// AFD-283: Ansible Flow: Set Up Flow Merging in Repository. Puts the merge driver into the
// repository (.afd/afd-merge.js, to commit), tells git which files it merges (.gitattributes, to
// commit) and sets this clone's git to call it (git settings are per clone: others run the command
// too, or the two `git config` lines of the guide).
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import {
  DRIVER_FILE,
  driverRevision,
  MERGE_DRIVER,
  MERGE_NODE,
  mergeDriverProblem,
  OWN_REVISION,
  renewDriverFile,
  renewMergeDriver,
  withMergeAttributes,
} from '../node/flowMerge';
import { GitNotTrusted } from '../node/gitTrusted';

const git = (cwd: string, args: string[]) =>
  new Promise<void>((done, fail) =>
    execFile('git', args, { cwd, timeout: 15_000, windowsHide: true }, (e) =>
      e ? fail(e) : done(),
    ),
  );

export async function setupFlowMerging(extensionUri: vscode.Uri, uri?: vscode.Uri): Promise<void> {
  const folder =
    (uri && vscode.workspace.getWorkspaceFolder(uri)) ?? vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showErrorMessage('Open a folder to set up flow merging in');
    return;
  }
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showErrorMessage(new GitNotTrusted().message);
    return;
  }
  const script = vscode.Uri.joinPath(extensionUri, 'dist', 'afd-merge.js');
  // R2T7-4: a driver git cannot run loses the other side's changes; nothing is set up then.
  const problem = await mergeDriverProblem(script.fsPath);
  if (problem) {
    const renewed = await renewMergeDriver(folder.uri.fsPath);
    void vscode.window.showErrorMessage(
      `Flow merging is not set up: ${problem}. Git runs the merge with Node.js ${MERGE_NODE} or later: install it, restart VS Code and set up again. Until then git merges flows as text here${renewed ? ' (the older setting of this clone now does so too)' : ''}.`,
    );
    return;
  }
  const file = vscode.Uri.joinPath(folder.uri, DRIVER_FILE);
  // One a later designer put there stays: an earlier one would merge worse for everybody.
  const later = await vscode.workspace.fs.readFile(file).then(
    (b) => (driverRevision(new TextDecoder().decode(b)) ?? 0) > OWN_REVISION,
    () => false,
  );
  if (!later)
    try {
      await vscode.workspace.fs.copy(script, file, { overwrite: true });
    } catch (e) {
      void vscode.window.showErrorMessage(
        `Flow merging is not set up: ${DRIVER_FILE} cannot be written (${(e as Error).message})`,
      );
      return;
    }
  const attributes = vscode.Uri.joinPath(folder.uri, '.gitattributes');
  const before = await vscode.workspace.fs.readFile(attributes).then(
    (b) => new TextDecoder().decode(b),
    () => '',
  );
  const after = withMergeAttributes(before);
  if (after !== undefined)
    await vscode.workspace.fs.writeFile(attributes, new TextEncoder().encode(after));
  try {
    const cwd = folder.uri.fsPath;
    await git(cwd, ['config', 'merge.ansible-flow.name', 'Ansible Flow Designer flow merge']);
    await git(cwd, ['config', 'merge.ansible-flow.driver', MERGE_DRIVER]);
  } catch (e) {
    void vscode.window.showErrorMessage(
      `${DRIVER_FILE} is there, but git could not be set up here: ${(e as Error).message}`,
    );
    return;
  }
  void vscode.window.showInformationMessage(
    `Flows now merge by their steps in this clone.${later ? ` ${DRIVER_FILE} is of a later version than this designer and stays.` : ''} Commit .afd/afd-merge.js and .gitattributes; in each other clone run Set Up Flow Merging once. A clone without it merges flows as text.`,
  );
}

/**
 * At the start, for a folder opened later, and once the workspace is trusted (git is not run before):
 * clones set up with the older driver line get the one that never drops a side, and a driver file
 * of an earlier version is renewed, or asked about where the repository has it (R4T7-3).
 */
export function renewFlowMerging(context: vscode.ExtensionContext): vscode.Disposable[] {
  const script = vscode.Uri.joinPath(context.extensionUri, 'dist', 'afd-merge.js').fsPath;
  const seen = new Set<string>();
  const look = async () => {
    if (!vscode.workspace.isTrusted) return;
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      if (f.uri.scheme !== 'file' || seen.has(f.uri.fsPath)) continue;
      seen.add(f.uri.fsPath);
      await renewMergeDriver(f.uri.fsPath);
      await renewFile(f.uri.fsPath, script, context.globalState).catch(() => undefined);
    }
  };
  void look();
  return [
    vscode.workspace.onDidGrantWorkspaceTrust(() => void look()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void look()),
  ];
}

const EARLIER =
  'Merging flows with it can lose comments and wires of the other side without saying so.';

async function renewFile(cwd: string, script: string, memory: vscode.Memento): Promise<void> {
  // Asked, or failed, once for each version of the driver.
  const key = (root: string) => `afd.mergeDriver:${root}`;
  let root = cwd;
  const done = await renewDriverFile(cwd, script, async (top) => {
    root = top;
    if (memory.get(key(top)) === OWN_REVISION) return false;
    const renew = 'Renew';
    const answer = await vscode.window.showWarningMessage(
      `${basename(top)} has the flow merge driver of an earlier version (${DRIVER_FILE}). ${EARLIER} Renew it? The file is in the repository: commit the change so that everybody gets it.`,
      renew,
      'Not Now',
    );
    return answer === renew;
  });
  if (done === 'current') return;
  if (done === 'left') {
    await memory.update(key(root), OWN_REVISION);
    return;
  }
  if ('renewed' in done) {
    void vscode.window.showInformationMessage(
      `${done.renewed} is now the flow merge driver of this version`,
    );
    return;
  }
  if (memory.get(key(done.failed)) === OWN_REVISION) return;
  await memory.update(key(done.failed), OWN_REVISION);
  void vscode.window.showErrorMessage(
    `${done.failed} stays the flow merge driver of an earlier version: ${done.why}. ${EARLIER} When that is put right, run Ansible Flow: Set Up Flow Merging in Repository.`,
  );
}
