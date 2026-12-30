// AFD-398 (ADR-0041): what both hosts of the run tools do before a run, apart from the Ansible
// environment: read the flow, fill its inputs, trim it for a partial run, generate the code the run
// executes, and find the steps that would run for real in check mode.
import { posix as posixPath, relative } from 'node:path';
import {
  agentInputs,
  type PartialArg,
  type RunPreflight,
  scriptOutputReads,
  stepId,
} from '../../core/ai/runTools';
import { engineFor } from '../../core/engine/engines';
import { partialFlow, partialLine } from '../../core/engine/partial';
import type { GenerateResult } from '../../core/engine/types';
import { parseFlow } from '../../core/flow/document';
import { type FlowModel, modelOf } from '../../core/flow/model';
import { moduleProblems } from '../../core/flow/moduleCheck';
import type { SchemaValidator } from '../../core/flow/schema';
import type { FlowDocument, Ulid } from '../../core/flow/types';
import { validateFlow } from '../../core/flow/validate';
import { impactLines, impactOf } from '../../core/run/impact';
import { unansweredPrompt } from '../run/prompts';
import { realInCheckRun } from './checkModeScan';

export interface ReadForRun {
  text: string;
  /** The flow as the tools name it. */
  path: string;
  /** Repository root and the flow's folder on this machine. */
  root: string;
  flowDir: string;
  /** The flow file's name. */
  source: string;
  inputs: Record<string, unknown>;
  partial?: PartialArg;
  schema: SchemaValidator;
}

export interface ReadRun {
  /** Everything but the environment's part (environment, inventory, facts). */
  preflight: RunPreflight;
  doc: FlowDocument;
  model: FlowModel;
  partial?: { node: Ulid; only: boolean };
  /** The code a run executes (the trimmed flow's for a partial run); none when it does not generate. */
  code?: GenerateResult;
}

const posix = (p: string) => p.replaceAll('\\', '/');

/** The repository root as generated/ (or a folder beside it) reaches it: "../..". */
export function rootFromFlowDir(root: string, flowDir: string): string {
  return posix(relative(posixPath.join(posix(flowDir), 'generated'), posix(root))) || '.';
}

export async function readForRun(o: ReadForRun): Promise<ReadRun | { error: string }> {
  const parsed = parseFlow(o.text);
  const doc = parsed.doc;
  if (!doc?.flow) return { error: `${o.path} does not read as a flow: fix its YAML first` };
  const { findings } = validateFlow(doc, o.schema(doc));
  if (findings.some((f) => f.code === 'missing-id'))
    return { error: `${o.path} was written by hand: run flow_complete_ids first` };
  const model = modelOf(doc);
  const given = agentInputs(doc, o.inputs);
  let partial: ReadRun['partial'];
  let partialError: string | undefined;
  let line: string | undefined;
  let plan: string | undefined;
  let runDoc = doc;
  if (o.partial) {
    const id = stepId(model, o.partial.node);
    if (!model.nodes.has(id)) partialError = id;
    else {
      const trimmed = partialFlow(doc, { node: id, only: o.partial.only });
      if ('error' in trimmed) partialError = trimmed.error;
      else {
        partial = { node: id, only: o.partial.only };
        runDoc = trimmed.doc;
        const title = model.nodes.get(id)?.node.title ?? o.partial.node;
        line = partialLine(title, o.partial.only, trimmed);
        plan = partialLine(title, o.partial.only, trimmed, true);
      }
    }
  }
  const code = engineFor(runDoc).generate(runDoc, {
    source: o.source,
    root: rootFromFlowDir(o.root, o.flowDir),
  });
  const generateError = code.ok
    ? undefined
    : (code.findings.find((f) => f.severity === 'error')?.message ?? 'see flow_validate');
  // What runs: the steps of the trimmed flow for a partial run.
  const runModel = runDoc === doc ? model : modelOf(runDoc);
  const reach = await realInCheckRun(runModel, o.root, o.flowDir);
  const unanswered = given.missing.length
    ? undefined
    : await unansweredPrompt(runModel, o.root, given.inputs);
  const preflight: RunPreflight = {
    path: o.path,
    flowName: doc.flow.name ?? doc.flow.key,
    inputs: given.inputs,
    missing: given.missing,
    secretNeeded: given.secretNeeded,
    inputProblems: [...given.problems, ...(unanswered ? [unanswered] : [])],
    checkModeFalse: reach.steps,
    impact: impactLines(impactOf(runDoc), 'check'),
    unchecked: reach.unchecked,
    scriptReads: scriptOutputReads(runModel),
    modules: moduleProblems(runModel),
    ...(generateError ? { generateError } : {}),
    ...(partialError ? { partialError } : {}),
    ...(line ? { partialLine: line } : {}),
    ...(plan ? { partialPlan: plan } : {}),
  };
  return {
    preflight,
    doc,
    model,
    ...(partial ? { partial } : {}),
    ...(code.ok ? { code } : {}),
  };
}
