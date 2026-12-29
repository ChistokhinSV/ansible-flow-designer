// Copilot's flow tools (AFD-19): the core tools over the workspace as VS Code sees it. They read
// open documents (unsaved changes included) and edit through one WorkspaceEdit, one undo step; the
// file is saved afterwards when it had no unsaved changes before, so the usual save rules (version
// bump, generated/) apply as for any save.
import * as vscode from 'vscode';
import { COPILOT_PREFIX } from '../../core/ai/contributions';
import { type FlowIO, runTool } from '../../core/ai/handlers';
import { changedMeanwhile, type InventoryIO } from '../../core/ai/inventory';
import { type Op, opLabel } from '../../core/ai/ops';
import { isRunTool, type RunToolName } from '../../core/ai/runToolNames';
import { isSourceFile, SKIP_GLOB, SOURCE_MAX_BYTES } from '../../core/ai/sourceRules';
import { TOOL_SPECS, type ToolSpec } from '../../core/ai/specs';
import { parseFlow } from '../../core/flow/document';
import type { IdFactory } from '../../core/flow/ids';
import type { SchemaValidator } from '../../core/flow/schema';
import { normalize, type SourceIO } from '../../core/import/read';
import { readInventory } from '../../core/inventory/files';
import { pathBefore } from '../../core/inventory/plan';
import { buildVarIndex } from '../../core/inventory/varIndex';
import { type ScenarioResult, scenariosFileName } from '../../core/scenario/scenarios';
import { flowFacts } from '../../core/view/flowFacts';
import { inventoryPath } from '../../core/view/inventorySources';
import { diffEdits } from '../../core/yaml/edits';
import { layoutLevel, shownPositions } from '../../node/autoLayout';
import { sameKeyFindings } from '../../node/flowSiblings';
import { limitedReplace } from '../../node/limitedReplace';
import { repoFileFindings } from '../../node/repoFiles';
import { generatedDir, generateFlow, rootFromGenerated } from '../codegen';
import { CMD } from '../commands/ids';
import {
  type LanguageModelTool,
  type LmTools,
  lmTools,
  type PreparedToolInvocation,
  type ToolInvocationOptions,
  type ToolPrepareOptions,
} from '../compat';
import { layoutDirection } from '../flowSession';
import { authorName } from '../gitHead';
import { stillInside, workspaceSource } from '../import/common';
import { writeInventoryFiles } from '../inventoryEdit';
import { workspaceFs } from '../inventoryFiles';
import { followScenarios } from '../run/scenarioFollow';

const FLOWS = '**/*.flow.yaml';
const SKIP = SKIP_GLOB;

export interface HostToolDeps {
  schema: SchemaValidator;
  newId: IdFactory;
  /** The flow open in the active tab (designer or text), if any. */
  activeFlow(): vscode.Uri | undefined;
  /** Opens a flow the tools created in the designer. */
  open(uri: vscode.Uri): Thenable<unknown>;
  /** AFD-27: short module names → FQCN from the folder's catalog, when one is loaded. */
  resolveModule?(
    folder: vscode.WorkspaceFolder,
  ): ((name: string, collections: string[]) => string | undefined) | undefined;
}

/** Whether a file of the folder really lies inside it (a symlink may point elsewhere). */
/**
 * A workspace folder's Ansible files for the tools: inside the folder only (through symlinks too),
 * read-only, the same kinds and sizes the MCP server reads (AFD-37, core/ai/sourceRules).
 */
function toolSource(folder: vscode.WorkspaceFolder): SourceIO {
  const io = workspaceSource(folder);
  const ok = (path: string) => !normalize(path).startsWith('..');
  return {
    read: async (path) => {
      if (!ok(path) || !isSourceFile(path) || !(await stillInside(folder, path))) return undefined;
      try {
        const stat = await vscode.workspace.fs.stat(vscode.Uri.joinPath(folder.uri, path));
        if (stat.size > SOURCE_MAX_BYTES) return undefined;
      } catch {
        return undefined;
      }
      return io.read(path);
    },
    list: async (dir) => (ok(dir) ? io.list(dir) : []),
    exists: async (path) => ok(path) && (await exists(vscode.Uri.joinPath(folder.uri, path))),
  };
}

const multiRoot = () => (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
const relative = (uri: vscode.Uri) => vscode.workspace.asRelativePath(uri, multiRoot());

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/** A tool's path as a URI inside the workspace; anything else is refused. */
export async function resolve(
  path: string,
  mustExist = true,
  exportFile = false,
): Promise<vscode.Uri> {
  if (exportFile && !/\.(drawio|svg)$/i.test(path))
    throw new Error(`${path}: exports are .drawio or .svg files`);
  if (!exportFile && !path.endsWith('.flow.yaml'))
    throw new Error(`${path} is not a flow file (*.flow.yaml)`);
  const folders = vscode.workspace.workspaceFolders ?? [];
  const candidates = /^([a-zA-Z]:[\\/]|\/)/.test(path)
    ? [vscode.Uri.file(path)]
    : folders.flatMap((f) => {
        const [first, ...rest] = path.split(/[\\/]/);
        return [
          vscode.Uri.joinPath(f.uri, path),
          ...(first === f.name && rest.length ? [vscode.Uri.joinPath(f.uri, ...rest)] : []),
        ];
      });
  // AFD-137: inside a folder by path, and still inside once links are resolved.
  const inside: vscode.Uri[] = [];
  for (const u of candidates) {
    const folder = vscode.workspace.getWorkspaceFolder(u);
    if (folder && (await stillInside(folder, vscode.workspace.asRelativePath(u, false))))
      inside.push(u);
  }
  for (const uri of inside) if (await exists(uri)) return uri;
  if (!mustExist && inside[0]) return inside[0];
  throw new Error(
    inside.length
      ? `No flow ${path}; flow_list shows the flows`
      : `${path} is outside the workspace; tools only touch flows in the open folders`,
  );
}

/** AFD-117: the scenarios file next to a flow; its open document when it has one. */
async function scenariosOf(
  path: string,
  key: string,
): Promise<{ uri: vscode.Uri; text?: string; doc?: vscode.TextDocument }> {
  const uri = vscode.Uri.joinPath(await resolve(path), '..', scenariosFileName(key));
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (doc) return { uri, text: doc.getText(), doc };
  try {
    return { uri, text: new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)) };
  } catch {
    return { uri };
  }
}

/** AFD-261: the inventory of the folder the open flow is in, else of the first folder. */
function hostInventory(deps: HostToolDeps): InventoryIO {
  const folder = () => {
    const flow = deps.activeFlow();
    return (
      (flow && vscode.workspace.getWorkspaceFolder(flow)) ?? vscode.workspace.workspaceFolders?.[0]
    );
  };
  return {
    async read(inventory) {
      const at = folder();
      if (!at) return 'Open a folder to work on its inventory';
      const setting = inventoryPath(
        inventory ??
          vscode.workspace.getConfiguration('afd', at.uri).get<string>('run.inventory', ''),
      );
      const data = await readInventory(workspaceFs(at.uri), setting);
      const label = setting
        ? setting
        : data.named.length
          ? `${data.named.join(', ')} (the default of ansible.cfg)`
          : 'the default inventory (ansible.cfg names none in the repository)';
      return { data, label };
    },
    async varIndex(inputs) {
      const at = folder();
      if (!at) throw new Error('no folder is open');
      const setting = inventoryPath(
        vscode.workspace.getConfiguration('afd', at.uri).get<string>('run.inventory', ''),
      );
      return buildVarIndex(workspaceFs(at.uri), { inventory: setting, ...inputs });
    },
    async write(writes, renames, before) {
      const at = folder();
      if (!at) throw new Error('no folder is open');
      // AFD-491: a file changed since the edit was made from it is not written over.
      const now = workspaceFs(at.uri);
      for (const w of writes) {
        const old = pathBefore(w.path, renames);
        const text = await now.read(old);
        if (text !== before.get(old) || (text === undefined && (await now.kind(old))))
          throw changedMeanwhile(old, before.has(old));
      }
      // The view's writer: through the editor when a file is open, never over unsaved changes.
      if (!(await writeInventoryFiles(at.uri, writes, renames)))
        throw new Error(
          'VS Code did not write the files (a file with unsaved changes is not touched)',
        );
      return ['Saved.'];
    },
  };
}

export function hostFlowIO(deps: HostToolDeps): FlowIO {
  let sourceFolder: vscode.WorkspaceFolder | undefined;
  return {
    inventory: hostInventory(deps),
    async readScenarios(path, key) {
      return (await scenariosOf(path, key)).text;
    },
    async writeScenarios(path, key, before, after) {
      const s = await scenariosOf(path, key);
      if (s.text !== before)
        throw new Error('the scenarios file changed while the tool worked; list them again');
      const edit = new vscode.WorkspaceEdit();
      const doc =
        s.doc ??
        (before === undefined ? undefined : await vscode.workspace.openTextDocument(s.uri));
      if (!doc) edit.createFile(s.uri, { contents: new TextEncoder().encode(after) });
      else
        for (const e of diffEdits(before ?? '', after))
          edit.replace(
            s.uri,
            new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)),
            e.newText,
          );
      const wasDirty = doc?.isDirty ?? false;
      if (!(await vscode.workspace.applyEdit(edit))) throw new Error('VS Code rejected the edit');
      if (wasDirty)
        return ['Not saved: the scenarios file had unsaved changes; the user saves it.'];
      if (doc) await doc.save();
      return ['Saved.'];
    },
    async verifyScenarios(path, names) {
      const results = await vscode.commands.executeCommand<ScenarioResult[] | undefined>(
        CMD.runScenarios,
        await resolve(path),
        names,
      );
      return results ?? 'The scenarios did not run: the notification in VS Code says why';
    },
    async list() {
      const uris = await vscode.workspace.findFiles(FLOWS, SKIP, 500);
      return uris.map(relative).sort();
    },
    current() {
      const uri = deps.activeFlow();
      return uri?.path.endsWith('.flow.yaml') ? relative(uri) : undefined;
    },
    async read(path) {
      return (await vscode.workspace.openTextDocument(await resolve(path))).getText();
    },
    async write(path, before, after) {
      const uri = await resolve(path);
      const doc = await vscode.workspace.openTextDocument(uri);
      if (doc.getText() !== before)
        throw new Error('the file changed while the tool worked; describe it again');
      const wasDirty = doc.isDirty;
      const edit = new vscode.WorkspaceEdit();
      for (const e of diffEdits(before, after))
        edit.replace(
          uri,
          new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)),
          e.newText,
        );
      // AFD-115: steps renamed or moved are renamed in the flow's scenarios file too.
      const follow = await followScenarios(uri, parseFlow(before).doc, parseFlow(after).doc).catch(
        () => undefined,
      );
      // AFD-491: typed or written while the scenarios were read: the places above are of the old text.
      if (doc.getText() !== before)
        throw new Error('the file changed while the tool worked; describe it again');
      follow?.apply(edit);
      const followed = follow ? [`Scenarios updated: ${follow.notes.join(', ')}.`] : [];
      if (!(await vscode.workspace.applyEdit(edit))) throw new Error('VS Code rejected the edit');
      if (wasDirty)
        return {
          text: doc.getText(),
          notes: [
            'Not saved: the file had unsaved changes before the edit; the user saves it.',
            ...followed,
          ],
        };
      // Saving the flow saves a scenarios file its edit changed (saveFollowed).
      await doc.save();
      return {
        text: doc.getText(),
        notes: ['Saved (Ctrl+Z in the editor undoes the edit).', ...followed],
      };
    },
    // AFD-191: generated/ from the flow as it is now, as Generate Code does.
    async generate(path) {
      const doc = await vscode.workspace.openTextDocument(await resolve(path));
      const out = await generateFlow(doc, deps.schema);
      if (!out.ok) return [`generated/ not updated: ${out.error ?? 'the flow has errors'}`];
      const name = (u: vscode.Uri) => u.path.split('/').pop();
      const parts = [
        out.written.length ? `wrote ${out.written.map(name).join(', ')}` : '',
        out.removed.length ? `removed ${out.removed.map(name).join(', ')}` : '',
        out.kept.length ? `kept ${out.kept.map(name).join(', ')} (edited by hand)` : '',
      ].filter(Boolean);
      return [
        parts.length ? `generated/: ${parts.join('; ')}` : 'generated/: already current',
        ...(out.clash ? [`Warning: ${out.clash}.`] : []),
      ];
    },
    // AFD-416: what the Problems panel also shows, a missing script or playbook file.
    async repoFindings(path, doc) {
      const folder = vscode.workspace.getWorkspaceFolder(await resolve(path));
      return folder?.uri.scheme === 'file'
        ? [
            ...sameKeyFindings((await resolve(path)).fsPath, doc.flow.key),
            ...repoFileFindings(
              doc,
              folder.uri.fsPath,
              vscode.Uri.joinPath(await resolve(path), '..').fsPath,
            ),
          ]
        : [];
    },
    async codeState(path) {
      const uri = await resolve(path);
      const doc = await vscode.workspace.openTextDocument(uri);
      const dir = generatedDir(uri);
      const facts = await flowFacts(
        doc.getText(),
        deps.schema,
        {
          read: async (name) => {
            try {
              return new TextDecoder().decode(
                await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, name)),
              );
            } catch {
              return undefined;
            }
          },
          list: async () => {
            try {
              return (await vscode.workspace.fs.readDirectory(dir))
                .filter(([, type]) => type === vscode.FileType.File)
                .map(([n]) => n);
            } catch {
              return [];
            }
          },
        },
        { source: uri.path.split('/').pop() ?? 'flow.yaml', root: rootFromGenerated(uri) },
      );
      return facts.code === 'current'
        ? 'current'
        : facts.code === 'out of date'
          ? 'out of date: run flow_edit with the regenerate op'
          : facts.code === 'edited by hand'
            ? `edited by hand (${facts.kept.join(', ')})`
            : facts.code === 'no code yet'
              ? 'none yet: the regenerate op writes it'
              : 'blocked by errors';
    },
    async create(path, text) {
      const uri = await resolve(path, false);
      if (await exists(uri)) throw new Error(`${path} exists; edit it with flow_edit`);
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
      await deps.open(uri);
      return { text, notes: ['Opened in the designer.'] };
    },
    async writeExport(path, text) {
      const uri = await resolve(path, false, true);
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
      return relative(uri);
    },
    ops(path) {
      return {
        newId: deps.newId,
        replacer: limitedReplace,
        author: async () => {
          try {
            return await authorName(await resolve(path));
          } catch {
            return undefined;
          }
        },
        // AFD-192: the canvas direction, so the layout check sees what the canvas shows.
        layout: (level) => layoutLevel(level, layoutDirection()),
        positions: (model) => shownPositions(model, layoutDirection()),
        // AFD-293: the workspace folder the flow is in, for expand_role.
        source: async () => {
          const folder = vscode.workspace.getWorkspaceFolder(await resolve(path));
          return folder ? toolSource(folder) : undefined;
        },
      };
    },
    schema: deps.schema,
    source(path) {
      const folders = vscode.workspace.workspaceFolders ?? [];
      const [first, ...rest] = path.split(/[\\/]/);
      const named = folders.length > 1 ? folders.find((f) => f.name === first) : undefined;
      const folder = named ?? folders[0];
      if (!folder) return undefined;
      sourceFolder = folder;
      return {
        io: toolSource(folder),
        path: named ? rest.join('/') : path,
        prefix: named ? `${first}/` : folders.length > 1 ? `${folder.name}/` : '',
      };
    },
    resolveModule(name, collections) {
      // The folder the import reads from (multi-root), else the first one.
      const folder = sourceFolder ?? vscode.workspace.workspaceFolders?.[0];
      return folder ? deps.resolveModule?.(folder)?.(name, collections) : undefined;
    },
  };
}

type Input = Record<string, unknown>;

/**
 * AFD-165: what a flow_scenarios call does, per action. list and check only read, so they ask
 * nothing; add, update and delete write the scenarios file next to the flow; verify runs
 * ansible-playbook in the run environment (every step as its stub).
 */
export function scenariosConfirmation(
  input: Record<string, unknown>,
  where: string,
  invocationMessage: string,
): PreparedToolInvocation {
  const action = typeof input.action === 'string' ? input.action : 'list';
  const name = typeof input.name === 'string' ? ` "${input.name}"` : '';
  const file = `the scenarios file of **${where}**`;
  const detail: Record<string, string> = {
    add: `Add the scenario${name} to ${file}. One undo step; the flow itself does not change.`,
    update: `Change the scenario${name} in ${file}. One undo step; the flow itself does not change.`,
    delete: `Delete the scenario${name} from ${file}. One undo step; the flow itself does not change.`,
    verify: `Run ${typeof input.names === 'object' && Array.isArray(input.names) ? `${input.names.length} scenario(s)` : 'every scenario'} of **${where}** with ansible-playbook in your run environment. Every step runs as its stub on local-connection hosts, so nothing reaches a device; it can take minutes.`,
  };
  const text = detail[action];
  if (!text) return { invocationMessage };
  return {
    invocationMessage,
    confirmationMessages: {
      title: action === 'verify' ? 'Verify Scenarios in Ansible?' : 'Edit Scenarios?',
      message: new vscode.MarkdownString(text),
    },
  };
}

/**
 * AFD-261: what an inventory call does. list only reads, so it asks nothing; edit says each change
 * before it is made (a variable's value is not repeated: it may be a secret).
 */
export function inventoryConfirmation(input: Record<string, unknown>): PreparedToolInvocation {
  const invocationMessage = 'Inventory';
  if (input.action !== 'edit') return { invocationMessage };
  const ops = Array.isArray(input.ops) ? (input.ops as Record<string, unknown>[]) : [];
  const say = (o: Record<string, unknown>) => {
    const s = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '?');
    switch (o.op) {
      case 'add_host':
        return `add the host ${s('host')} to ${s('group')}`;
      case 'remove_host':
        return `remove the host ${s('host')} from ${typeof o.group === 'string' ? o.group : 'every group'}`;
      case 'rename_host':
        return `rename the host ${s('host')} to ${s('to')}`;
      case 'move_host':
        return `move the host ${s('host')} from ${s('from')} to ${s('to')}`;
      case 'add_group':
        return `add the group ${s('group')}${typeof o.parent === 'string' ? ` under ${o.parent}` : ''}`;
      case 'remove_group':
        return `delete the group ${s('group')}`;
      case 'rename_group':
        return `rename the group ${s('group')} to ${s('to')}`;
      case 'move_group':
        return `move the group ${s('group')} ${typeof o.to === 'string' ? `under ${o.to}` : 'to the top level'}`;
      case 'set_var':
        return `set the variable ${s('key')} of ${typeof o.host === 'string' ? o.host : s('group')}`;
      case 'remove_var':
        return `remove the variable ${s('key')} of ${typeof o.host === 'string' ? o.host : s('group')}`;
      default:
        return String(o.op);
    }
  };
  return {
    invocationMessage,
    confirmationMessages: {
      title: 'Change the Inventory?',
      message: new vscode.MarkdownString(
        [
          `Change the inventory${typeof input.inventory === 'string' ? ` **${input.inventory}**` : ' the runs use'}:`,
          ...ops.slice(0, 20).map((o) => `- ${say(o)}`),
          ...(ops.length > 20 ? [`- and ${ops.length - 20} more`] : []),
          '',
          'All or none; the files are saved. A file with unsaved changes is not touched.',
        ].join('\n'),
      ),
    },
  };
}

/**
 * AFD-398 (ADR-0041): the confirmation of flow_run_launch (the flow, the environment, the host
 * count, check mode, whether it pauses) and flow_run_step (the command). The launch reads the
 * inventory first, as flow_run_check does.
 */
export async function runPrepared(
  spec: ToolSpec,
  input: Input,
  io: FlowIO,
): Promise<PreparedToolInvocation> {
  const c = await io.runs?.confirmation?.(spec.name as RunToolName, input).catch(() => undefined);
  const invocationMessage = `${spec.title}: ${typeof input.path === 'string' ? input.path : 'the open flow'}`;
  if (!c) return { invocationMessage };
  return {
    invocationMessage,
    confirmationMessages: { title: c.title, message: new vscode.MarkdownString(c.message) },
  };
}

class FlowTool implements LanguageModelTool<Input> {
  constructor(
    private readonly spec: ToolSpec,
    private readonly io: FlowIO,
    private readonly lm: LmTools,
  ) {}

  prepareInvocation(
    options: ToolPrepareOptions<Input>,
  ): PreparedToolInvocation | Promise<PreparedToolInvocation> {
    const input = options.input ?? {};
    // AFD-398: a launch or a step asks first, naming what runs; check, status and inspect only read.
    if (isRunTool(this.spec.name) && !this.spec.readOnly)
      return runPrepared(this.spec, input, this.io);
    const where =
      typeof input.path === 'string'
        ? input.path
        : this.spec.name === 'source_outline' || this.spec.name === 'flow_import'
          ? String(input.source ?? '')
          : 'the open flow';
    const message = `${this.spec.title}: ${where}`;
    if (this.spec.readOnly || input.dry_run === true) return { invocationMessage: message };
    // AFD-165: flow_scenarios reads (list, check), writes the scenarios file (add, update,
    // delete) or runs Ansible (verify); the generic "Change <flow>" said none of that.
    if (this.spec.name === 'flow_scenarios') return scenariosConfirmation(input, where, message);
    if (this.spec.name === 'inventory') return inventoryConfirmation(input);
    const ops = Array.isArray(input.ops) ? (input.ops as Op[]) : [];
    const detail =
      this.spec.name === 'flow_new'
        ? `Create **${String(input.path)}** ("${String(input.name)}").`
        : this.spec.name === 'flow_complete_ids'
          ? `Add the missing IDs to **${where}** in one edit.`
          : this.spec.name === 'flow_export'
            ? `Write a ${input.format === 'svg' ? 'SVG image' : 'draw.io diagram'} of **${where}**${typeof input.out === 'string' ? ` to **${input.out}**` : ' next to it'}.`
            : this.spec.name === 'flow_import'
              ? `Create **${typeof input.path === 'string' ? input.path : 'a new flow under flows/'}** from **${String(input.source)}**${typeof input.template === 'string' ? ` (${input.template})` : ''}, one step per task.`
              : [`Change **${where}**:`, ...ops.slice(0, 20).map((o) => `- ${opLabel(o)}`)].join(
                  '\n',
                );
    return {
      invocationMessage: message,
      confirmationMessages: {
        title: `${this.spec.title}?`,
        message: new vscode.MarkdownString(
          this.spec.name === 'flow_export'
            ? `${detail}\n\nThe flow itself does not change; an existing file there is replaced.`
            : this.spec.name === 'flow_import'
              ? `${detail}\n\nThe source is only read; nothing existing changes.`
              : `${detail}\n\nOne undo step; saved when the file had no unsaved changes.`,
        ),
      },
    };
  }

  async invoke(options: ToolInvocationOptions<Input>) {
    const result = await runTool(this.io, this.spec.name, options.input);
    // A thrown error reaches the model as the tool's answer, marked as failed.
    if (result.isError) throw new Error(result.text);
    return this.lm.textResult(result.text);
  }
}

/**
 * Registers the flow tools for Copilot's agent. AFD-171: an editor without the language-model
 * tools API (VS Code before 1.95, VS Code forks) gets none, and the extension activates anyway;
 * their agents reach the same tools through the MCP server.
 */
export function registerFlowTools(io: FlowIO, log?: (line: string) => void): vscode.Disposable[] {
  const lm = lmTools(vscode);
  if (!lm) {
    log?.(
      `No language-model tools API in ${vscode.env.appName} ${vscode.version}: flow tools not registered for the chat`,
    );
    return [];
  }
  const out: vscode.Disposable[] = [];
  try {
    for (const spec of TOOL_SPECS)
      out.push(lm.registerTool(`${COPILOT_PREFIX}${spec.name}`, new FlowTool(spec, io, lm)));
  } catch (err) {
    log?.(
      `Flow tools not registered for the chat: ${err instanceof Error ? err.message : String(err)}`,
    );
    for (const d of out) d.dispose();
    return [];
  }
  return out;
}
