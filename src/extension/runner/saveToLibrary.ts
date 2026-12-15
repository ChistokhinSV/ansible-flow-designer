// AFD-446: Save to Library from VS Code. A subflow of the flow being edited becomes a flow of a
// library project on the folder's Ansible Flow Server: the server makes the library flow, its
// version and the one commit (as its own pages do); this side sends the flow as it is in the
// editor and, when asked, the roles and files its steps run that the library lacks. Then the
// step here can become the library's copy, an edit Ctrl+Z takes back.
import * as vscode from 'vscode';
import { parseFlow } from '../../core/flow/document';
import { SLUG } from '../../core/flow/ids';
import { subflowsOf } from '../../core/flow/refs';
import { type LibraryPlan, RunnerError } from '../../node/runner/client';
import { gatherNeeds, type NeededFile } from '../../node/runner/libraryFiles';
import type { Host } from '../host';
import { relativeTo } from '../sync/codeSync';
import { RUNNER_UNTRUSTED, runnerClient } from './runnerRun';

const words = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function saveSubflowToLibrary(
  host: Host,
  uri: vscode.Uri | undefined,
  node: string | undefined,
): Promise<boolean> {
  const fail = (message: string) => {
    void vscode.window.showErrorMessage(message);
    return false;
  };
  const doc = await host.resolveTargetFlow(uri);
  if (!doc || !node) return false;
  const flow = parseFlow(doc.getText()).doc;
  const sub = flow ? subflowsOf(flow).find((s) => s.node.id === node)?.node : undefined;
  if (!sub) return fail('Save to Library: select a subflow of this flow');
  const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
  if (!folder) return fail('Save to Library: open the folder the flow is in');
  if (!vscode.workspace.isTrusted) return fail(RUNNER_UNTRUSTED);
  const client = await runnerClient(doc.uri, host.context.secrets);
  if ('error' in client) return fail(client.error);

  let library: string;
  try {
    if (!(await client.meta()).features?.includes('library-save'))
      return fail(
        `Ansible Flow Server ${client.base} does not take a subflow from VS Code yet: update the server, or use Save to Library… in its pages`,
      );
    const writable = ((await client.library()).projects ?? []).filter((p) => p.mayWrite);
    if (writable.length === 0)
      return fail(
        `No library project on ${client.base} takes your subflows: saving needs edit access (rw) to a library project's workspace`,
      );
    const picked =
      writable.length === 1
        ? writable[0]
        : (
            await vscode.window.showQuickPick(
              writable.map((p) => ({
                label: `${p.workspace}/${p.project}`,
                description: p.name,
                project: p,
              })),
              { title: `Save "${sub.title}" to a library on ${client.base}`, ignoreFocusOut: true },
            )
          )?.project;
    if (!picked) return false;
    library = `${picked.workspace}/${picked.project}`;
  } catch (e) {
    return fail(words(e));
  }

  const name = await vscode.window.showInputBox({
    title: `Save to ${library}: name`,
    prompt: 'What the library lists it as',
    value: sub.title,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim() ? undefined : 'Give it a name'),
  });
  if (name === undefined) return false;
  const ask = {
    flow: doc.getText(),
    file: relativeTo(folder.uri, doc.uri),
    source: folder.name,
    node,
    library,
    name: name.trim(),
  };

  let key = sub.key;
  let plan: LibraryPlan;
  let replace = false;
  for (;;) {
    const typed = await vscode.window.showInputBox({
      title: `Save to ${library}: key`,
      prompt: 'The flow is saved as flows/<key>/<key>.flow.yaml',
      value: key,
      ignoreFocusOut: true,
      validateInput: (v) =>
        SLUG.test(v.trim()) && v.trim().length <= 64
          ? undefined
          : 'Lowercase letters, digits and dashes (backup-verify)',
    });
    if (typed === undefined) return false;
    key = typed.trim();
    try {
      plan = await client.libraryPlan({ ...ask, key });
    } catch (e) {
      return fail(words(e));
    }
    if (!plan.taken) break;
    const replaceIt = `Replace (Version ${plan.version})`;
    const other = 'Choose Another Key';
    const choice = await vscode.window.showWarningMessage(
      `${library} already has ${key} (version ${plan.taken.version}${plan.taken.by ? `, by ${plan.taken.by}` : ''}).`,
      {
        modal: true,
        detail: 'A replace is the next version: flows with a copy of it are offered Update.',
      },
      replaceIt,
      other,
    );
    if (!choice) return false;
    if (choice === replaceIt) {
      replace = true;
      break;
    }
  }

  // What the steps run that the library lacks: sent with the flow when the person says so.
  const missing = plan.needs.filter((n) => n.missing);
  let files: NeededFile[] = [];
  let unread: string | undefined;
  if (missing.length > 0) {
    const got = await gatherNeeds(folder.uri.fsPath, missing);
    files = got.files;
    unread = got.over;
  }
  const plainSave = missing.length > 0 ? 'Save Without Them' : 'Save';
  const withFiles = `Save and Copy ${files.length} File${files.length === 1 ? '' : 's'}`;
  const detail = [
    `${plan.file}, version ${plan.version}, one commit by you.`,
    ...(missing.length > 0
      ? [
          '',
          `${library} does not have what these steps run:`,
          ...missing.map((n) => `- ${n.title}: ${n.kind === 'role' ? `roles/${n.path}` : n.path}`),
          files.length > 0
            ? `Copied with it, they go into the same commit (${files.length} file${files.length === 1 ? '' : 's'} of this folder). Without them, those steps are drafts there.`
            : (unread ?? 'This folder does not have them either: those steps are drafts there.'),
        ]
      : []),
  ].join('\n');
  const choice = await vscode.window.showInformationMessage(
    `Save "${plan.name}" to ${library}?`,
    { modal: true, detail },
    ...(files.length > 0 ? [withFiles] : []),
    plainSave,
  );
  if (!choice) return false;
  const copy = choice === withFiles;

  let saved: Awaited<ReturnType<typeof client.librarySave>>;
  try {
    saved = await client.librarySave({
      ...ask,
      key,
      ...(replace ? { replace: true } : {}),
      ...(copy ? { copy: true, files } : {}),
    });
  } catch (e) {
    // Someone saved the key meanwhile: said as the server says it.
    return fail(e instanceof RunnerError ? e.message : words(e));
  }
  void host.library.refresh(doc.uri);

  const use = "Use the Library's Copy Here";
  const said = `Saved "${plan.name}" to ${library}, version ${saved.library.version}${saved.library.copied ? `, with ${saved.library.copied} file${saved.library.copied === 1 ? '' : 's'}` : ''}.`;
  if (!saved.adopt) {
    void vscode.window.showInformationMessage(said);
    return true;
  }
  const next = await vscode.window.showInformationMessage(said, use);
  if (next === use) {
    const outcome = await host.sessionFor(doc).runCommand({
      kind: 'adoptReference',
      node,
      ref: {
        from: saved.library.from,
        version: saved.library.version,
        design: saved.adopt.design,
        commit: saved.library.commit,
      },
      source: saved.adopt.source,
    });
    if (!outcome.ok)
      void vscode.window.showWarningMessage(
        `Saved, but the step here stays as it is: ${outcome.error ?? 'it could not be changed'}`,
      );
  }
  return true;
}
