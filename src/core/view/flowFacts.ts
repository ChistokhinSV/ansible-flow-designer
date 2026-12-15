// What the Flows view says about each flow (AFD-86, wave 8 group D): its problems and the state of
// its generated code, so a repository's health shows without opening every flow (round 1: P16, T7
// given up). The code state uses the same write plan a save does (ADR-0009), so "edited by hand"
// here is what a save would leave alone. Pure, with the generated folder read through GeneratedDir.
// AFD-93 (wave 9): each flow's problems with their places, for the Problems panel of flows that are
// not open, and the workspace's state in a line for the flow panel (round 2: S8, T7 given up).

import { type GeneratedDir, planGenerated } from '../engine/writePlan';
import { parseFlow, rangeOf } from '../flow/document';
import type { SchemaValidator } from '../flow/schema';
import { type Finding, validateFlow } from '../flow/validate';

export type CodeState = 'current' | 'out of date' | 'edited by hand' | 'no code yet' | 'blocked';

export interface FlowFacts {
  name: string;
  key: string;
  /** AFD-378: the flow's ID, to find copies that share it. */
  id?: string;
  errors: number;
  warnings: number;
  code: CodeState;
  /** Generated files edited by hand (a save leaves them alone) that nobody decided to keep. */
  kept: string[];
  /** AFD-451: edited by hand and kept with a reason: no warning, and a run goes ahead. */
  keptOk?: string[];
  /** The flow does not parse. */
  broken?: string;
  /** AFD-93: its errors and warnings with their places (validation only: no catalog, no files). */
  problems: FlowProblem[];
}

/** A line and character, both from 0, as VS Code counts them (UTF-16, like JS strings). */
export interface LinePos {
  line: number;
  character: number;
}

export interface FlowProblem {
  start: LinePos;
  end: LinePos;
  message: string;
  severity: Finding['severity'];
  code: string;
}

/** Where an offset of the text is, as a line and character. */
export function lineCol(text: string, offset: number): LinePos {
  const at = Math.max(0, Math.min(offset, text.length));
  const before = text.lastIndexOf('\n', at - 1);
  let line = 0;
  for (let i = text.indexOf('\n'); i !== -1 && i < at; i = text.indexOf('\n', i + 1)) line++;
  return { line, character: at - before - 1 };
}

export async function flowFacts(
  text: string,
  schema: SchemaValidator,
  dir: GeneratedDir,
  options: { source: string; root?: string },
): Promise<FlowFacts> {
  const parsed = parseFlow(text);
  const doc = parsed.doc;
  if (!doc) {
    const broken = parsed.errors[0]?.message ?? 'The file does not parse';
    const at = lineCol(text, parsed.errors[0]?.offset ?? 0);
    return {
      name: options.source.replace(/\.flow\.ya?ml$/, ''),
      key: '',
      errors: 1,
      warnings: 0,
      code: 'blocked',
      kept: [],
      broken,
      problems: [
        {
          start: at,
          end: { line: at.line, character: at.character + 1 },
          message: broken,
          severity: 'error',
          code: 'yaml',
        },
      ],
    };
  }
  const findings = validateFlow(doc, schema(doc)).findings;
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  const problems = findings.map((f): FlowProblem => {
    const [start, end] = rangeOf(parsed.file, f.path);
    return {
      start: lineCol(text, start),
      end: lineCol(text, end),
      message: f.message,
      severity: f.severity,
      code: f.code,
    };
  });
  const base = {
    name: doc.flow.name,
    key: doc.flow.key,
    ...(typeof doc.flow.id === 'string' ? { id: doc.flow.id } : {}),
    errors,
    warnings,
    problems,
  };
  if (errors > 0) return { ...base, code: 'blocked', kept: [] };
  const plan = await planGenerated(text, schema, dir, options);
  const names = (accepted: boolean) =>
    plan.edits.filter((e) => !!e.accepted === accepted).map((e) => e.name);
  const keptOk = names(true).length ? { keptOk: names(true) } : {};
  if (names(false).length > 0)
    return { ...base, code: 'edited by hand', kept: names(false), ...keptOk };
  if ((await dir.list()).length === 0) return { ...base, code: 'no code yet', kept: [] };
  const stale = plan.write.length > 0 || plan.remove.length > 0;
  return { ...base, code: stale ? 'out of date' : 'current', kept: [], ...keptOk };
}

/** The view's description of a flow: problems first, then the code when it needs a look. */
export function factsLine(f: FlowFacts): string {
  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? '' : 's'}`;
  const parts = [
    f.broken ? 'does not parse' : f.errors ? n(f.errors, 'error') : '',
    !f.broken && f.warnings ? n(f.warnings, 'warning') : '',
    f.code === 'out of date'
      ? 'code out of date'
      : f.code === 'edited by hand'
        ? 'code edited by hand'
        : f.code === 'no code yet'
          ? 'no code yet'
          : '',
    f.keptOk?.length && f.code !== 'edited by hand' ? 'code edited by hand, kept' : '',
  ].filter(Boolean);
  return parts.join(' · ');
}

/** What each state means, for the view's tooltip (round 1: "edited by hand" was not understood). */
export const CODE_MEANING: Record<CodeState, string> = {
  current: 'The generated playbooks match the flow.',
  'out of date':
    'The generated playbooks do not match the flow yet: saving the flow (or Generate Code) writes them.',
  'edited by hand':
    'A generated playbook was changed in a text editor, so saving the flow leaves it alone. Generate Code asks before it writes over the change.',
  'no code yet': 'No playbook was generated for this flow yet: saving it writes them.',
  blocked: 'The flow has errors, so no code is generated until they are fixed.',
};

/** A folder of the Flows view: its subfolders and the flows in it. */
export interface FlowFolder {
  name: string;
  /** Path relative to the workspace folder, `/`-separated; empty at the top. */
  path: string;
  folders: FlowFolder[];
  /** Relative paths of the flow files. */
  flows: string[];
}

/**
 * The flows by folder. A folder that only holds its own flow (`flows/hello/hello.flow.yaml`, the
 * New Flow layout) does not make a level of its own: the flow sits in the folder above.
 */
export function flowTree(paths: readonly string[]): FlowFolder {
  const root: FlowFolder = { name: '', path: '', folders: [], flows: [] };
  for (const path of [...paths].sort((a, b) => a.localeCompare(b))) {
    const parts = path.split('/');
    const file = parts.pop() ?? path;
    const key = file.replace(/\.flow\.ya?ml$/, '');
    if (parts.at(-1) === key) parts.pop();
    let at = root;
    for (const name of parts) {
      let next = at.folders.find((f) => f.name === name);
      if (!next) {
        next = { name, path: at.path ? `${at.path}/${name}` : name, folders: [], flows: [] };
        at.folders.push(next);
      }
      at = next;
    }
    at.flows.push(path);
  }
  return root;
}

/** AFD-93: the workspace's flows at a glance, for the flow panel. */
export interface RepoState {
  /** Flows found in the workspace. */
  flows: number;
  withErrors: number;
  editedByHand: number;
  outOfDate: number;
}

export function repoState(all: readonly FlowFacts[], flows = all.length): RepoState {
  return {
    flows,
    withErrors: all.filter((f) => f.broken || f.errors > 0).length,
    editedByHand: all.filter((f) => f.code === 'edited by hand').length,
    outOfDate: all.filter((f) => f.code === 'out of date').length,
  };
}

/** Some flow needs a look: errors, or generated code changed by hand (out of date is routine). */
export const needsLook = (s: RepoState) => s.withErrors + s.editedByHand > 0;

/** "In this workspace: 1 flow with errors, 1 with code edited by hand", or that all is well. */
export function repoLine(s: RepoState): string {
  const parts: string[] = [];
  const add = (count: number, what: string) => {
    if (!count) return;
    const noun = parts.length ? '' : count === 1 ? 'flow ' : 'flows ';
    parts.push(`${count} ${noun}${what}`);
  };
  add(s.withErrors, 'with errors');
  add(s.editedByHand, 'with code edited by hand');
  add(s.outOfDate, 'with code out of date');
  if (parts.length) return `In this workspace: ${parts.join(', ')}`;
  return s.flows > 1
    ? 'Other flows of this workspace have no problems'
    : 'No other flows in this workspace';
}
