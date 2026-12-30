// Writes generated code next to a flow (ADR-0009): generated/<flow-key>.yml plus one file per
// subflow level, only when the content changed, never over hand edits unless forced. What to write
// is decided by the core write plan, shared with the MCP server (AFD-19).
import * as vscode from 'vscode';
import type { GenerateResult } from '../core/engine/types';
import { planGenerated, type WritePlan } from '../core/engine/writePlan';
import type { SchemaValidator } from '../core/flow/schema';
import { sameKeyBeside, sameKeyText } from '../node/flowSiblings';

export interface CodegenOutcome {
  ok: boolean;
  error?: string;
  written: vscode.Uri[];
  /** Files that exist but were edited by hand (or are not ours): left alone unless forced. */
  kept: vscode.Uri[];
  /** AFD-451: those of `kept` nobody decided to keep: what a save or a run still asks about. */
  open: vscode.Uri[];
  /** AFD-451: names of those kept with a reason. */
  accepted: string[];
  removed: vscode.Uri[];
  result?: GenerateResult;
  dir?: vscode.Uri;
  /** AFD-558: files were written that another flow here writes too, in words. */
  clash?: string;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    return decoder.decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return undefined;
  }
}

export function generatedDir(flow: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(flow, '..', 'generated');
}

/** The repository root as seen from generated/ (`../../..` for flows/<key>/generated). */
export function rootFromGenerated(flow: vscode.Uri): string | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(flow);
  if (!folder) return undefined;
  const base = folder.uri.path.replace(/\/+$/, '');
  const depth = generatedDir(flow).path.slice(base.length).split('/').filter(Boolean).length;
  return depth > 0 ? Array.from({ length: depth }, () => '..').join('/') : '.';
}

/** What a save or Generate Code would write for the flow as its editor has it; writes nothing. */
export async function planFlow(
  document: vscode.TextDocument,
  schema: SchemaValidator,
  options: { force?: boolean | readonly string[] } = {},
): Promise<{ plan: WritePlan; dir: vscode.Uri }> {
  const dir = generatedDir(document.uri);
  const plan = await planGenerated(
    document.getText(),
    schema,
    {
      read: (name) => readText(vscode.Uri.joinPath(dir, name)),
      list: async () => {
        try {
          return (await vscode.workspace.fs.readDirectory(dir))
            .filter(([, type]) => type === vscode.FileType.File)
            .map(([name]) => name);
        } catch {
          return [];
        }
      },
    },
    {
      source: document.uri.path.split('/').pop() ?? 'flow.yaml',
      root: rootFromGenerated(document.uri),
      force: options.force,
    },
  );
  return { plan, dir };
}

export async function generateFlow(
  document: vscode.TextDocument,
  schema: SchemaValidator,
  options: { force?: boolean | readonly string[] } = {},
): Promise<CodegenOutcome> {
  const { plan, dir } = await planFlow(document, schema, options);
  const at = (name: string) => vscode.Uri.joinPath(dir, name);
  if (!plan.ok)
    return {
      ok: false,
      error: plan.error,
      written: [],
      kept: [],
      open: [],
      accepted: [],
      removed: [],
      ...(plan.result ? { result: plan.result } : {}),
    };
  const outcome: CodegenOutcome = {
    ok: true,
    written: [],
    kept: plan.kept.map(at),
    open: plan.edits.filter((e) => !e.accepted).map((e) => at(e.name)),
    accepted: plan.edits.filter((e) => e.accepted).map((e) => e.name),
    removed: [],
    result: plan.result,
    dir,
  };
  for (const file of plan.write) {
    await vscode.workspace.fs.writeFile(at(file.name), encoder.encode(file.text));
    outcome.written.push(at(file.name));
  }
  for (const name of plan.remove) {
    await vscode.workspace.fs.delete(at(name));
    outcome.removed.push(at(name));
  }
  const key = plan.result?.files[0]?.name.replace(/\.yml$/, '') ?? '';
  const others =
    outcome.written.length && document.uri.scheme === 'file'
      ? sameKeyBeside(document.uri.fsPath, key)
      : [];
  if (others.length) outcome.clash = sameKeyText(key, others);
  return outcome;
}
