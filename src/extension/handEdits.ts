// AFD-450: a generated file edited by hand, from the designer: what Generate Code would write
// against the file as it is (VS Code's diff), and Generate Code's question for that one file.
import * as vscode from 'vscode';
import type { SchemaValidator } from '../core/flow/schema';
import { type HandEdit, handEdits } from '../core/view/handEdits';
import { generatedDir, generateFlow, planFlow } from './codegen';

const SCHEME = 'afd-generated';
/** What Generate Code would write, by the virtual document that shows it. */
const texts = new Map<string, string>();
const changed = new vscode.EventEmitter<vscode.Uri>();

/** Serves `afd-generated:` documents: a generated file as Generate Code would write it now. */
export function registerGeneratedPreview(): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
    onDidChange: changed.event,
    provideTextDocumentContent: (uri) => texts.get(uri.toString()) ?? '',
  });
}

/** The flow's generated files that were edited by hand, with the steps in each. */
export async function handEditsOf(
  document: vscode.TextDocument,
  schema: SchemaValidator,
): Promise<HandEdit[]> {
  const { plan } = await planFlow(document, schema);
  return plan.ok ? handEdits(plan) : [];
}

/** Only a file this flow generates and that is kept: the name comes from the designer. */
async function kept(document: vscode.TextDocument, schema: SchemaValidator, name: string) {
  const { plan, dir } = await planFlow(document, schema);
  if (!plan.ok || !plan.kept.includes(name)) return undefined;
  const text = plan.result?.files.find((f) => f.name === name)?.text;
  return text === undefined ? undefined : { text, file: vscode.Uri.joinPath(dir, name) };
}

const GONE = 'is no longer edited by hand: nothing to show';

/** Opens the diff: left what Generate Code would write, right the file (it stays editable). */
export async function showHandEdit(
  document: vscode.TextDocument,
  schema: SchemaValidator,
  name: string,
): Promise<string | undefined> {
  const found = await kept(document, schema, name);
  if (!found) return `${name} ${GONE}`;
  const preview = found.file.with({ scheme: SCHEME, query: 'generated' });
  texts.set(preview.toString(), found.text);
  changed.fire(preview);
  await vscode.commands.executeCommand(
    'vscode.diff',
    preview,
    found.file,
    `${name}: as generated ↔ edited by hand`,
  );
  return undefined;
}

/** Generate Code's question, for one file. Returns what to say on the canvas, if anything. */
export async function overwriteHandEdit(
  document: vscode.TextDocument,
  schema: SchemaValidator,
  name: string,
): Promise<{ ok: boolean; text?: string }> {
  const found = await kept(document, schema, name);
  if (!found) return { ok: false, text: `${name} ${GONE}` };
  const where = vscode.workspace.asRelativePath(found.file);
  const overwrite = 'Overwrite';
  const pick = await vscode.window.showWarningMessage(
    `Overwrite ${where} with the code the flow generates?`,
    { modal: true, detail: 'The edits made to it by hand are lost. Other files are left alone.' },
    overwrite,
  );
  if (pick !== overwrite) return { ok: true };
  const outcome = await generateFlow(document, schema, { force: [name] });
  return outcome.ok
    ? {
        ok: true,
        text: `Wrote ${vscode.workspace.asRelativePath(generatedDir(document.uri))}/${name}`,
      }
    : { ok: false, text: outcome.error ?? 'Code generation failed' };
}
