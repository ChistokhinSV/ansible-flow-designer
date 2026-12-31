// A role as a flow in VS Code (AFD-447): `afd-role:` documents. Opening one reads the role's files
// into a flow (core/role/roleFlow) that the designer shows like any flow; Save writes the change
// into the role's own files and nothing else. A save the role cannot hold fails with the reasons,
// and the files are left as they were. No generated code, runs or scenarios: the file is the role.
import { posix } from 'node:path';
import * as vscode from 'vscode';
import { parseFlow } from '../../core/flow/document';
import { createIdFactory } from '../../core/flow/ids';
import { flowText } from '../../core/flow/text';
import { roleFiles, roleFolder } from '../../core/import/expandRole';
import type { RoleFile, RoleMap } from '../../core/role/roleFlow';
import { CMD } from '../commands/ids';
import { VIEW_TYPE } from '../host';
import { workspaceSource } from '../import/common';

export const ROLE_SCHEME = 'afd-role';

// Bundled apart (dist/role-flow.js) and loaded with the first role: extension.js loads in every window.
const roleFlow = () => import('../../core/role/roleFlow');

interface Open {
  folder: vscode.WorkspaceFolder;
  /** The role folder, relative to the workspace folder. */
  dir: string;
  map: RoleMap;
  /** The role's files as they were read or last saved: a save checks that they are still so. */
  files: RoleFile[];
  text: Uint8Array;
  mtime: number;
}

/** The role document of a role folder: its path, with `<role>.flow.yaml` so the designer opens it. */
export function roleUri(folder: vscode.Uri): vscode.Uri {
  const name = posix.basename(folder.path);
  return folder.with({ scheme: ROLE_SCHEME, path: posix.join(folder.path, `${name}.flow.yaml`) });
}

/** A role document's role folder, as a file URI; undefined for any other document. */
export function roleFolderOf(uri: vscode.Uri): vscode.Uri | undefined {
  if (uri.scheme !== ROLE_SCHEME) return undefined;
  return uri.with({ scheme: 'file', path: posix.dirname(uri.path) });
}

function sameFiles(a: readonly RoleFile[], b: readonly RoleFile[]): boolean {
  return a.length === b.length && a.every((f) => b.find((g) => g.path === f.path)?.text === f.text);
}

/** A file of the role with a change in an editor that is not on the disk. */
function unsavedOf(o: Pick<Open, 'folder' | 'dir' | 'files'>): RoleFile | undefined {
  return o.files.find((f) => {
    const at = vscode.Uri.joinPath(o.folder.uri, o.dir, ...f.path.split('/')).toString();
    return vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.toString() === at);
  });
}

export class RoleDocuments implements vscode.FileSystemProvider {
  private readonly open = new Map<string, Open>();
  private readonly queue = new Map<string, Promise<Open>>();
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    // Checked against the files, so the time VS Code keeps is that of what readFile gives.
    const o = await this.load(uri, true);
    return { type: vscode.FileType.File, ctime: o.mtime, mtime: o.mtime, size: o.text.byteLength };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return (await this.load(uri, true)).text;
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const o = await this.load(uri);
    const parsed = parseFlow(new TextDecoder().decode(content));
    if (!parsed.doc) throw vscode.FileSystemError.NoPermissions('The flow does not parse');
    // AFD-583: an unsaved editor has the text from before a pull; saving it here would undo that.
    const unsaved = unsavedOf(o);
    if (unsaved)
      throw vscode.FileSystemError.NoPermissions(
        `${unsaved.path} of role ${o.map.role} has unsaved changes in an editor: save or revert it first, then close the role and open it again`,
      );
    const { flowToRole } = await roleFlow();
    const now = await this.read(o.folder, o.dir);
    // Changed outside since it was read (or the flow is of an older read): the steps no longer
    // point at their tasks.
    if (!sameFiles(now, o.files) || parsed.doc.flow.id !== o.map.base.flow.id)
      throw vscode.FileSystemError.NoPermissions(
        `The files of role ${o.map.role} changed since it was opened: close it and open it again`,
      );
    const saved = flowToRole(parsed.doc, o.map, o.files);
    if (saved.refused.length || !saved.map)
      throw vscode.FileSystemError.NoPermissions(
        `Role ${o.map.role} is not saved: ${saved.refused.join('; ')}`,
      );
    for (const f of saved.files) {
      const target = vscode.Uri.joinPath(o.folder.uri, o.dir, ...f.path.split('/'));
      await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(f.text));
    }
    o.files = o.files
      .map((f) => saved.files.find((s) => s.path === f.path) ?? f)
      .concat(saved.files.filter((s) => !o.files.some((f) => f.path === s.path)));
    o.map = saved.map;
    o.text = content;
    o.mtime = Date.now();
  }

  private async read(folder: vscode.WorkspaceFolder, dir: string): Promise<RoleFile[]> {
    return roleFiles(workspaceSource(folder), dir);
  }

  /**
   * The role as read. The same read while the role's files are unchanged: VS Code reads a
   * document again (closed and opened, reverted), and a new read has new step IDs, which the
   * document it already holds does not have.
   */
  private load(uri: vscode.Uri, check = false): Promise<Open> {
    // One at a time per document: VS Code asks for stat and content at once, and two first reads
    // would give it the text of one and keep the steps of the other.
    const key = uri.toString();
    const next = (this.queue.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.loadNow(uri, check));
    this.queue.set(key, next);
    return next;
  }

  private async loadNow(uri: vscode.Uri, check: boolean): Promise<Open> {
    const had = this.open.get(uri.toString());
    if (had && !check) return had;
    const roleDir = roleFolderOf(uri);
    const folder = roleDir && vscode.workspace.getWorkspaceFolder(roleDir);
    if (!roleDir || !folder) throw vscode.FileSystemError.FileNotFound(uri);
    // Not posix.relative: the folder's drive letter may be cased otherwise (C: and c:).
    const dir = vscode.workspace.asRelativePath(roleDir, false);
    const files = await this.read(folder, dir);
    // AFD-593: a change in an editor can be reverted; a read of it has step IDs the open document
    // does not have, and that could then never be saved.
    if (had && (sameFiles(files, had.files) || unsavedOf(had))) return had;
    const role = posix.basename(dir);
    const read = (await roleFlow()).roleAsFlow(role, files, createIdFactory());
    if ('error' in read) throw vscode.FileSystemError.Unavailable(read.error);
    for (const note of read.notes) void vscode.window.showInformationMessage(note);
    const o: Open = {
      folder,
      dir,
      map: read.map,
      files,
      text: new TextEncoder().encode(flowText(read.doc)),
      mtime: Date.now(),
    };
    this.open.set(uri.toString(), o);
    return o;
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }
  createDirectory(): void {
    throw vscode.FileSystemError.NoPermissions('A role document has no folders');
  }
  delete(): void {
    throw vscode.FileSystemError.NoPermissions('Delete the role folder instead');
  }
  rename(): void {
    throw vscode.FileSystemError.NoPermissions('Rename the role folder instead');
  }
}

/** Opens a role folder (a workspace URI) in the designer. */
export async function openRoleFolder(folder: vscode.Uri): Promise<void> {
  const parts = await Promise.resolve(vscode.workspace.fs.readDirectory(folder)).catch(
    (): [string, vscode.FileType][] => [],
  );
  if (!parts.some(([name]) => name === 'tasks')) {
    void vscode.window.showErrorMessage(
      `${posix.basename(folder.path)} is not a role: it has no tasks folder`,
    );
    return;
  }
  await vscode.commands.executeCommand('vscode.openWith', roleUri(folder), VIEW_TYPE);
}

/** The roles of the workspace's roles/ folders, to pick one. */
async function pickRole(): Promise<vscode.Uri | undefined> {
  const mains = await vscode.workspace.findFiles(
    '**/roles/*/tasks/main.{yml,yaml}',
    '**/node_modules/**',
    500,
  );
  const roles = [
    ...new Map(
      mains.map((m) => {
        const folder = vscode.Uri.joinPath(m, '..', '..');
        return [folder.toString(), folder] as const;
      }),
    ).values(),
  ].sort((a, b) => a.path.localeCompare(b.path));
  if (!roles.length) {
    void vscode.window.showInformationMessage('No roles/<name>/tasks/main.yml in the workspace');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    roles.map((r) => ({
      label: posix.basename(r.path),
      description: vscode.workspace.asRelativePath(r),
      uri: r,
    })),
    { placeHolder: 'The role to open as a flow' },
  );
  return picked?.uri;
}

/**
 * Edit Role as Flow on a role step: the role it runs, found as a play at the repository root finds
 * it. A role of a collection is not in the repository and cannot be opened.
 */
export async function openRoleOfStep(flow: vscode.Uri, ref: string): Promise<void> {
  const folder = vscode.workspace.getWorkspaceFolder(flow);
  if (!folder) {
    void vscode.window.showErrorMessage('Edit Role as Flow reads the role from a workspace folder');
    return;
  }
  const found = await roleFolder(workspaceSource(folder), ref);
  if (!found) {
    void vscode.window.showErrorMessage(
      `Role ${ref} is not in the repository (a role of a collection cannot be edited here)`,
    );
    return;
  }
  await openRoleFolder(vscode.Uri.joinPath(folder.uri, ...found.dir.split('/')));
}

export function registerRoleDocuments(): vscode.Disposable[] {
  const docs = new RoleDocuments();
  return [
    vscode.workspace.registerFileSystemProvider(ROLE_SCHEME, docs, { isCaseSensitive: true }),
    vscode.commands.registerCommand(CMD.openRoleAsFlow, async (target?: vscode.Uri) => {
      const folder = target?.scheme === 'file' ? target : await pickRole();
      if (folder) await openRoleFolder(folder);
    }),
  ];
}
