// What a save writes into generated/ (ADR-0009), decided without touching disk so the extension and
// the MCP server (AFD-19) share it: changed files only, never over hand edits unless forced, and
// level files the flow no longer generates removed when they are ours and untouched.
import { findAccepted } from '../flow/decisions';
import { parseFlow } from '../flow/document';
import type { SchemaIssue } from '../flow/schema';
import type { Ulid } from '../flow/types';
import { validateFlow } from '../flow/validate';
import { engineFor } from './engines';
import { GENERATED_MARK, generatedState } from './files';
import type { GenerateResult } from './types';
import { checksum } from './util';

export interface GeneratedDir {
  /** Text of generated/<name>, undefined when it does not exist. */
  read(name: string): Promise<string | undefined>;
  /** File names in generated/ (empty when the folder does not exist). */
  list(): Promise<string[]>;
}

export interface WritePlan {
  ok: boolean;
  error?: string;
  write: { name: string; text: string }[];
  /** Exist but were edited by hand (or are not ours): left alone unless forced. */
  kept: string[];
  /**
   * AFD-451: each kept file with the steps whose plays it holds and the finding a "keep, with a
   * reason" decision names. `accepted`: the flow records that decision for the file as it is now.
   */
  edits: KeptFile[];
  remove: string[];
  result?: GenerateResult;
}

export interface KeptFile {
  name: string;
  nodes: Ulid[];
  /** `code:hand-edit:<file>:<checksum>`: of the file's text and the steps the flow puts in it. */
  finding: string;
  accepted?: { reason: string; by?: string };
}

/**
 * The finding that keeps a hand edit: it names the file as it is and the steps in it, so an edit
 * to either ends the decision (the card is back) without anything having to remove it.
 */
export function handEditFinding(name: string, text: string, nodes: readonly Ulid[]): string {
  return `code:hand-edit:${name}:${checksum(`${text.replaceAll('\r\n', '\n')}\n${nodes.join(',')}`)}`;
}

export async function planGenerated(
  text: string,
  schema: (doc: unknown) => SchemaIssue[],
  dir: GeneratedDir,
  /** `force`: over hand edits too; a list of file names forces only those (AFD-450). */
  options: { source: string; root?: string; force?: boolean | readonly string[] },
): Promise<WritePlan> {
  const empty = { write: [], kept: [], edits: [], remove: [] };
  const parsed = parseFlow(text);
  if (!parsed.doc) return { ok: false, error: 'The flow does not parse', ...empty };
  const errors = validateFlow(parsed.doc, schema(parsed.doc)).findings.filter(
    (f) => f.severity === 'error',
  );
  if (errors.length > 0)
    return {
      ok: false,
      error: `The flow has ${errors.length} error(s); generated code was not updated`,
      ...empty,
    };
  const result = engineFor(parsed.doc).generate(parsed.doc, {
    source: options.source,
    eol: text.includes('\r\n') ? '\r\n' : '\n',
    root: options.root,
  });
  if (!result.ok)
    return {
      ok: false,
      error: result.findings[0]?.message ?? 'Code generation failed',
      ...empty,
      result,
    };

  const plan: WritePlan = { ok: true, write: [], kept: [], edits: [], remove: [], result };
  const plays = Object.entries(result.plays);
  for (const file of result.files) {
    const existing = await dir.read(file.name);
    if (existing === file.text) continue;
    const forced = Array.isArray(options.force) ? options.force.includes(file.name) : options.force;
    if (existing !== undefined && !forced) {
      const state = generatedState(existing);
      if (!state.ours || state.edited) {
        plan.kept.push(file.name);
        const nodes = plays.filter(([, range]) => range.file === file.name).map(([node]) => node);
        const finding = handEditFinding(file.name, existing, nodes);
        const accepted = findAccepted(parsed.doc, 'lens', finding);
        plan.edits.push({
          name: file.name,
          nodes,
          finding,
          ...(accepted
            ? {
                accepted: {
                  reason: accepted.reason ?? '',
                  ...(accepted.by ? { by: accepted.by } : {}),
                },
              }
            : {}),
        });
        continue;
      }
    }
    plan.write.push(file);
  }

  // Level files of this flow that are no longer generated (a subflow lost its inner graph).
  const key = parsed.doc.flow.key;
  const names = new Set(result.files.map((f) => f.name));
  for (const name of await dir.list()) {
    if (names.has(name) || !name.startsWith(`${key}.`) || !name.endsWith('.yml')) continue;
    const existing = await dir.read(name);
    if (!existing?.startsWith(GENERATED_MARK) || generatedState(existing).edited) continue;
    plan.remove.push(name);
  }
  return plan;
}
