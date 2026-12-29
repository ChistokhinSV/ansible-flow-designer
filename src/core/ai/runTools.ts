// AFD-398 (ADR-0041): what the run tools take and say, without running anything. The run registry
// (node/ai/agentRuns.ts) starts and drives runs; this reads the tools' arguments, decides what is
// refused before a run starts, turns step keys into node ids and writes the answers in the words
// the canvas and VS Code's debugger use (core/run/debug.ts, step.ts).
//
// The rules of the product owner (2026-11-29): check mode only, and the tools never offer a real
// run; a step that runs for real in check mode (`check_mode: false`) is refused; production-looking
// hosts only with a user setting; the vault password only from a file named in a user setting,
// read by the run; no secret input through a tool.

import { scriptOutputSource } from '../engine/binding';
import { pausableNode } from '../flow/canvasMenu';
import { disabledBy } from '../flow/disabled';
import { bareExpr } from '../flow/jinja';
import type { FlowModel } from '../flow/model';
import { fieldSecret, flowInputSecret } from '../flow/secretInput';
import type { ContractField, FlowDocument, Ulid } from '../flow/types';
import { parseAnsible } from '../import/read';
import type { RunView } from '../protocol';
import {
  failedLines,
  failuresOf,
  maskedText,
  pausesAt,
  RETRY_AS_STARTED,
  reasonLine,
  retryWarning,
} from '../run/debug';
import { exactJson, isKept } from '../run/exactNumbers';
import { runsForReal } from '../run/impact';
import { missingWords } from '../run/inventoryCheck';
import { type LaunchFacts, parseInput } from '../run/launch';
import {
  hostOutcomes,
  outcomeCounts,
  outcomeCountsText,
  recoveryText,
  stopAllText,
} from '../run/outcome';
import {
  type FailureFilters,
  type InspectAnswer,
  type InspectArgs,
  type InspectOp,
  type PausePoint,
  type PointSpec,
  pointNode,
  type StepCommand,
  type StepPause,
  stepPath,
  stopsIn,
  type VarScope,
} from '../run/step';
import { hostsWord, LOST } from '../run/words';
import { keyPath, RefError, resolveNode } from './refs';

import type { RunPreview, RunToolName, RunToolResult } from './runToolNames';

export {
  isRunTool,
  NOT_HERE,
  RUN_TOOLS,
  type RunPreview,
  type RunToolName,
  type RunToolResult,
  type RunTools,
} from './runToolNames';

/**
 * VS Code's confirmation of a run tool call that is not read-only (ADR-0041): the launch names
 * the flow, the environment, the host count, check mode and whether it pauses; a step names the
 * command. Undefined: nothing to confirm.
 */
export function runConfirmation(
  name: RunToolName,
  input: Record<string, unknown>,
  preview: RunPreview | undefined,
  runMinutes: number = RUN_LIMITS.runMinutes,
): { title: string; message: string } | undefined {
  if (name === 'flow_run_launch') {
    const args = readLaunch(input);
    const path = preview?.path ?? (typeof input.path === 'string' ? input.path : 'the open flow');
    if ('error' in args)
      return { title: 'Run in Check Mode?', message: `**${path}**: ${args.error}` };
    const pauses = args.debug
      ? [
          args.failures?.failed === false ? '' : 'when a host fails a step',
          args.failures?.unreachable ? 'when a host is unreachable' : '',
          args.points.length
            ? `before ${args.points.map((p) => (typeof p === 'string' ? p : p.node)).join(', ')}`
            : '',
          args.stopOnEntry ? 'before the first step' : '',
        ].filter(Boolean)
      : [];
    const what = args.partial
      ? `${args.partial.only ? `the step ${args.partial.node} alone` : `from the step ${args.partial.node}`} of **${path}**`
      : `**${path}**`;
    const lines = [
      `Run ${what} in **check mode**${args.debug ? `, as a debug session you can follow and drive in VS Code's debugger${pauses.length ? `; it pauses ${pauses.join(', ')}` : ''}` : ''}.`,
      '',
      `Environment: ${preview?.environment ?? 'from your settings'}. Hosts: ${preview?.hosts ?? 'as the targets match'}.`,
      '',
      `Check mode connects to the hosts with your credentials; bound modules report what they would change, and a task set to run even in a check (check_mode: false), also one inside a role or an included file, changes hosts. The run stops after ${runMinutes} minutes, and a pause nobody answers after ${RUN_LIMITS.pauseS / 60}.`,
      ...(preview?.unchecked?.length
        ? ['', `${UNCHECKED_TEXT}: ${preview.unchecked.join(', ')}.`]
        : []),
      ...(preview?.blocked
        ? ['', 'Something is in the way: the tool will say what, and run nothing.']
        : []),
    ];
    return { title: 'Run in Check Mode?', message: lines.join('\n') };
  }
  if (name === 'flow_run_step') {
    const run = typeof input.run === 'string' ? ` ${input.run}` : '';
    switch (input.command) {
      case 'retry':
        return {
          title: 'Retry the Step?',
          message: `Run the failed step of run${run} again on the hosts that failed it (check mode). Changes on hosts are not undone.`,
        };
      case 'stop':
        return { title: 'Stop the Run?', message: `Stop run${run}.` };
      case 'pause':
        return { title: 'Pause the Run?', message: `Pause run${run} before its next step.` };
      case 'step':
        return {
          title: 'Run the Next Step?',
          message: `Run the next step of run${run} (check mode), then pause again.`,
        };
      case 'continue':
        return {
          title: 'Continue the Run?',
          message: `Let run${run} go on (check mode) to the next pause point, a failure or the end.`,
        };
      default:
        return undefined;
    }
  }
  return undefined;
}

/** The limits of ADR-0041 (product owner, 2026-11-29). */
export const RUN_LIMITS = {
  /** A run from a tool is stopped after this (afd.ai.runTimeout, minutes). */
  runMinutes: 15,
  maxRunMinutes: 60,
  /** A pause nobody answers stops the run after this (instead of STEP_TIMEOUT_S). */
  pauseS: 600,
  /** How long launch and step wait for the next pause or the end, by default and at most. */
  waitS: 30,
  maxWaitS: 120,
  /** output_tail at most. */
  outputTail: 20_000,
  /** vars rows per page at most. */
  varsRows: 200,
  /** Live runs per process; one per flow. */
  perProcess: 2,
} as const;

/** The user settings of tool runs (machine scope: a workspace cannot set them). */
export interface AgentRunSettings {
  /** afd.ai.allowProductionHosts: production-looking hosts may be run on (check mode). */
  allowProduction: boolean;
  /** afd.ai.vaultPasswordFile: the file the run reads the vault password from. */
  vaultFile?: string;
  /** afd.ai.runTimeout, minutes. */
  runMinutes: number;
}

/**
 * Words for a tool given a real run, naming the argument that asked for it (AFD-402). The tools
 * run in check mode only and offer nothing else.
 */
export const checkOnlyText = (arg: string): string =>
  `The run tools run flows in check mode only and take no ${arg}: nothing ran. Leave ${arg} out.`;

/** A secret input given to a tool. */
export const secretInputsText = (names: string[]): string =>
  `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} secret: secrets never pass through the tools. Leave ${names.length === 1 ? 'it' : 'them'} out; a flow that needs one is run by a person in VS Code.`;

// ---- arguments -------------------------------------------------------------------------------

type Input = Record<string, unknown>;

const has = (o: Input, k: string) => o[k] !== undefined && o[k] !== null;

/**
 * The argument that would ask for a real run (any spelling an agent tried): refused, never
 * mapped.
 */
function realAsked(input: Input): string | undefined {
  if (has(input, 'mode') && input.mode !== 'check') return 'mode';
  if (input.real === true) return 'real';
  if (input.check === false) return 'check';
  if (input.check_mode === false) return 'check_mode';
  return undefined;
}

export interface PartialArg {
  node: string;
  only: boolean;
}

export interface LaunchArgs {
  path?: string;
  inputs: Input;
  partial?: PartialArg;
  debug: boolean;
  points: (string | (Omit<PausePoint, 'node'> & { node: string }))[];
  failures?: FailureFilters;
  stopOnEntry: boolean;
  waitS: number;
}

function waitOf(input: Input): number | string {
  if (!has(input, 'wait_s')) return RUN_LIMITS.waitS;
  const w = input.wait_s;
  if (typeof w !== 'number' || !Number.isFinite(w) || w < 0 || w > RUN_LIMITS.maxWaitS)
    return `wait_s is seconds from 0 to ${RUN_LIMITS.maxWaitS}`;
  return w;
}

function partialOf(input: Input): PartialArg | undefined | string {
  if (!has(input, 'partial')) return undefined;
  const p = input.partial as Input;
  if (!p || typeof p !== 'object' || typeof p.node !== 'string' || !p.node.trim())
    return 'partial is {node: <step key>, only?: true}';
  if (has(p, 'only') && typeof p.only !== 'boolean') return 'partial.only is true or false';
  return { node: p.node.trim(), only: p.only === true };
}

function inputsOf(input: Input): Input | string {
  if (!has(input, 'inputs')) return {};
  const v = input.inputs;
  if (!v || typeof v !== 'object' || Array.isArray(v))
    return 'inputs is an object: {input name: value}';
  return v as Input;
}

/** flow_run_check's arguments, or why they do not read. */
export function readCheck(
  input: Input,
): { path?: string; inputs: Input; partial?: PartialArg } | { error: string } {
  const real = realAsked(input);
  if (real) return { error: checkOnlyText(real) };
  const inputs = inputsOf(input);
  if (typeof inputs === 'string') return { error: inputs };
  const partial = partialOf(input);
  if (typeof partial === 'string') return { error: partial };
  return {
    ...(typeof input.path === 'string' && input.path.trim() ? { path: input.path.trim() } : {}),
    inputs,
    ...(partial ? { partial } : {}),
  };
}

/** flow_run_launch's arguments, or why they do not read. */
export function readLaunch(input: Input): LaunchArgs | { error: string } {
  const base = readCheck(input);
  if ('error' in base) return base;
  if (has(input, 'vault_password') || has(input, 'password'))
    return {
      error:
        'The vault password never passes through the tools: the run reads it from the file the user names in afd.ai.vaultPasswordFile.',
    };
  const waitS = waitOf(input);
  if (typeof waitS === 'string') return { error: waitS };
  if (has(input, 'debug') && typeof input.debug !== 'boolean')
    return { error: 'debug is true or false' };
  if (has(input, 'stop_on_entry') && typeof input.stop_on_entry !== 'boolean')
    return { error: 'stop_on_entry is true or false' };
  const points: LaunchArgs['points'] = [];
  if (has(input, 'points')) {
    if (!Array.isArray(input.points))
      return { error: 'points is a list of step keys or {node, condition?, hits?, log?}' };
    for (const p of input.points) {
      if (typeof p === 'string' && p.trim()) {
        points.push(p.trim());
        continue;
      }
      const q = p as Input;
      if (!q || typeof q !== 'object' || typeof q.node !== 'string' || !q.node.trim())
        return {
          error: 'each point is a step key, or {node: <step key>, condition?, hits?, log?}',
        };
      if (has(q, 'condition') && typeof q.condition !== 'string')
        return { error: `point ${q.node}: condition is a Jinja test without braces` };
      if (has(q, 'hits') && !(Number.isInteger(q.hits) && (q.hits as number) > 0))
        return { error: `point ${q.node}: hits is a whole number of arrivals, 1 or more` };
      if (has(q, 'log') && typeof q.log !== 'string')
        return { error: `point ${q.node}: log is the message text` };
      points.push({
        node: q.node.trim(),
        ...(typeof q.condition === 'string' && q.condition.trim()
          ? { condition: q.condition.trim() }
          : {}),
        ...(typeof q.hits === 'number' ? { hits: q.hits } : {}),
        ...(typeof q.log === 'string' && q.log.trim() ? { log: q.log } : {}),
      });
    }
  }
  let failures: FailureFilters | undefined;
  if (has(input, 'failures')) {
    const f = input.failures as Input;
    if (
      !f ||
      typeof f !== 'object' ||
      (has(f, 'failed') && typeof f.failed !== 'boolean') ||
      (has(f, 'unreachable') && typeof f.unreachable !== 'boolean')
    )
      return { error: 'failures is {failed?: true|false, unreachable?: true|false}' };
    failures = {
      ...(typeof f.failed === 'boolean' ? { failed: f.failed } : {}),
      ...(typeof f.unreachable === 'boolean' ? { unreachable: f.unreachable } : {}),
    };
  }
  const stopOnEntry = input.stop_on_entry === true;
  // Points, failure filters and a pause before the first step are what a debug run is for.
  const debug = input.debug === true || points.length > 0 || !!failures || stopOnEntry;
  if (input.debug === false && debug)
    return {
      error: 'points, failures and stop_on_entry need a debug run: leave debug out or true',
    };
  return { ...base, debug, points, ...(failures ? { failures } : {}), stopOnEntry, waitS };
}

const COMMANDS: readonly StepCommand[] = ['step', 'continue', 'pause', 'stop', 'retry'];

export function readStep(
  input: Input,
): { run?: string; command: StepCommand; pause?: string; waitS: number } | { error: string } {
  if (!COMMANDS.includes(input.command as StepCommand))
    return { error: `command is one of ${COMMANDS.join(', ')}` };
  const waitS = waitOf(input);
  if (typeof waitS === 'string') return { error: waitS };
  const pause = typeof input.pause === 'string' && input.pause ? { pause: input.pause } : {};
  return { ...runOf(input), command: input.command as StepCommand, ...pause, waitS };
}

export function readStatus(input: Input): { run?: string; outputTail: number } | { error: string } {
  let outputTail = 0;
  if (has(input, 'output_tail')) {
    const t = input.output_tail;
    if (!Number.isInteger(t) || (t as number) < 0 || (t as number) > RUN_LIMITS.outputTail)
      return { error: `output_tail is characters from 0 to ${RUN_LIMITS.outputTail}` };
    outputTail = t as number;
  }
  return { ...runOf(input), outputTail };
}

const OPS: readonly InspectOp[] = ['scopes', 'vars', 'facts', 'eval', 'watch'];
const SCOPES: readonly VarScope[] = ['inputs', 'host', 'flow', 'facts'];

export function readInspect(
  input: Input,
): { run?: string; op: InspectOp; args: InspectArgs } | { error: string } {
  const op = input.op as InspectOp;
  if (!OPS.includes(op)) return { error: `op is one of ${OPS.join(', ')}` };
  const args: InspectArgs = {};
  if (has(input, 'host')) {
    if (typeof input.host !== 'string') return { error: 'host is a host name' };
    args.host = input.host;
  }
  if (has(input, 'hosts')) {
    if (!Array.isArray(input.hosts) || input.hosts.some((h) => typeof h !== 'string'))
      return { error: 'hosts is a list of host names' };
    args.hosts = input.hosts as string[];
  }
  if (has(input, 'scope')) {
    if (!SCOPES.includes(input.scope as VarScope))
      return { error: `scope is one of ${SCOPES.join(', ')}` };
    args.scope = input.scope as VarScope;
  }
  if (has(input, 'path')) {
    if (
      !Array.isArray(input.path) ||
      input.path.some((p) => typeof p !== 'string' && !Number.isInteger(p))
    )
      return { error: 'path is a list of names and indexes' };
    args.path = input.path as (string | number)[];
  }
  if (has(input, 'start')) {
    if (!Number.isInteger(input.start) || (input.start as number) < 0)
      return { error: 'start is a row number from 0' };
    args.start = input.start as number;
  }
  if (has(input, 'count')) {
    if (!Number.isInteger(input.count) || (input.count as number) < 1)
      return { error: `count is rows from 1 to ${RUN_LIMITS.varsRows}` };
  }
  if (op === 'vars' || op === 'facts')
    args.count = Math.min((input.count as number | undefined) ?? 100, RUN_LIMITS.varsRows);
  if (has(input, 'expr')) {
    if (typeof input.expr !== 'string') return { error: 'expr is a Jinja expression' };
    args.expr = bareExpr(input.expr);
  }
  if (has(input, 'exprs')) {
    if (!Array.isArray(input.exprs) || input.exprs.some((e) => typeof e !== 'string'))
      return { error: 'exprs is a list of Jinja expressions' };
    args.exprs = (input.exprs as string[]).map(bareExpr);
  }
  if ((op === 'scopes' || op === 'vars' || op === 'facts' || op === 'eval') && !args.host)
    return { error: `${op} needs host: one of the hosts waiting at the pause` };
  if (op === 'vars' && !args.scope)
    return { error: 'vars needs scope: inputs, host, flow or facts' };
  if (op === 'eval' && !args.expr?.trim()) return { error: 'eval needs expr' };
  if (op === 'watch' && !args.exprs?.length) return { error: 'watch needs exprs' };
  return { ...runOf(input), op, args };
}

function runOf(input: Input): { run?: string } {
  return typeof input.run === 'string' && input.run.trim() ? { run: input.run.trim() } : {};
}

// ---- the flow before it runs -----------------------------------------------------------------

/** The flow inputs a tool run gets: the given ones (read as their types), else the defaults. */
export function agentInputs(
  doc: FlowDocument,
  given: Input,
): { inputs: Input; missing: string[]; secretNeeded: string[]; problems: string[] } {
  const declared = doc.flow.inputs ?? {};
  const inputs: Input = {};
  const missing: string[] = [];
  const secretNeeded: string[] = [];
  const problems: string[] = [];
  // AFD-442: the flow's own word on each input (its `secret` flag), else the name's looks. No
  // value of such an input is passed on, declared or not.
  const secretGiven = Object.keys(given).filter((name) => flowInputSecret(doc, name));
  if (secretGiven.length) problems.push(secretInputsText(secretGiven));
  for (const name of Object.keys(given))
    if (!(name in declared)) problems.push(`The flow has no input ${name}`);
  for (const [name, field] of Object.entries(declared) as [string, ContractField | undefined][]) {
    const needed = !!field?.required || field?.type === 'host_list';
    if (secretGiven.includes(name)) continue;
    if (name in given) {
      const v = given[name];
      // A host list or a list may come as text, as the launch dialog takes it.
      if (typeof v === 'string' && field?.type && field.type !== 'string' && field.type !== 'any') {
        const r = parseInput(field.type, v);
        if ('error' in r) problems.push(`${name}: expected ${r.error}`);
        else inputs[name] = r.value;
      } else if (field?.type === 'host_list' && Array.isArray(v)) {
        const r = parseInput('host_list', JSON.stringify(v));
        if ('error' in r) problems.push(`${name}: expected ${r.error}`);
        else inputs[name] = r.value;
      } else if (typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v))
        problems.push(`${name}: a number this long is not exact as JSON: give it as text`);
      else inputs[name] = v;
      continue;
    }
    if (field?.default !== undefined) {
      inputs[name] = field.default;
      continue;
    }
    if (!needed) continue;
    if (fieldSecret(name, field)) secretNeeded.push(name);
    else missing.push(name);
  }
  return { inputs, missing, secretNeeded, problems };
}

// AFD-474: one reading of check_mode, the impact model's.
export { runsForReal };

/** `check_mode: false` (or no, or a template) on a line of task YAML. */
const CHECK_MODE_LINE = /^\s*-?\s*check_mode\s*:\s*(.+?)\s*(#.*)?$/gm;

/** The check_mode values in task YAML that are not plainly true; flow-style tasks too (AFD-486). */
export function checkModeInText(text: string): string[] {
  const out: string[] = [];
  const parsed = parseAnsible(text);
  if (!parsed.error) {
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object')
        for (const [key, value] of Object.entries(v)) {
          if (key === 'check_mode' && runsForReal(value)) out.push(String(value));
          walk(value);
        }
    };
    walk(parsed.value);
    return out;
  }
  // Not readable as YAML: the lines that say it, at least.
  for (const m of text.matchAll(CHECK_MODE_LINE)) {
    const v = (m[1] ?? '').replace(/^['"]|['"]$/g, '');
    if (runsForReal(v)) out.push(v);
  }
  return out;
}

/** Steps of the flow whose binding has `check_mode` that is not true, by key path. */
export function checkModeSteps(model: FlowModel): string[] {
  const out: string[] = [];
  for (const { node } of model.nodes.values()) {
    if (disabledBy(model, node.id)) continue;
    const keywords = node.impl?.keywords;
    if (keywords && 'check_mode' in keywords && runsForReal(keywords.check_mode))
      out.push(`${keyPath(model, node.id)} (check_mode: ${String(keywords.check_mode)})`);
  }
  return out;
}

/**
 * AFD-416: inputs read from what a script step prints, without a default. A check run skips
 * scripts, so those outputs stay unset and the reading step fails there: `check reads
 * collect.serial`.
 */
export function scriptOutputReads(model: FlowModel): string[] {
  const out: string[] = [];
  for (const { node, level } of model.nodes.values()) {
    if (node.disabled) continue;
    for (const field of Object.values(node.inputs ?? {})) {
      const from = field?.from?.trim();
      if (!from || field?.default !== undefined) continue;
      const src = scriptOutputSource(model, node, level, from);
      // AFD-418: a script with check_mode false runs in a check run too: its outputs are set.
      if (src && src.node.impl?.keywords?.check_mode !== false)
        out.push(`${keyPath(model, node.id)} reads ${keyPath(model, src.node.id)}.${src.name}`);
    }
  }
  return out;
}

/** Lookups that run a command or write a file on the controller, in a check run as in a real one. */
const ACTING_LOOKUP =
  /\b(?:lookup|query|q)\s*\(\s*['"](?:ansible\.(?:builtin|legacy)\.)?(pipe|lines|password)['"]/g;
const ACTING_WITH = /^with_(?:ansible\.(?:builtin|legacy)\.)?(pipe|lines|password)$/;

/** The acting lookups named anywhere in a value: a task, a step's bindings, variables. */
export function actingLookups(value: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === 'string') for (const m of v.matchAll(ACTING_LOOKUP)) out.add(m[1] as string);
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object')
      for (const [key, inner] of Object.entries(v)) {
        const loop = ACTING_WITH.exec(key);
        if (loop) out.add(loop[1] as string);
        walk(inner);
      }
  };
  walk(value);
  return [...out];
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const mapOf = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
/** `name=loud tasks_from=x` and `file.yml tags=x`: the free form of a task's arguments. */
function freeForm(v: string): { first: string; args: Record<string, string> } {
  const args: Record<string, string> = {};
  const rest = v.replace(/(^|\s)([A-Za-z_]+)=("[^"]*"|'[^']*'|\S+)/g, (_all, _s, key, value) => {
    args[key as string] = String(value).replace(/^['"]|['"]$/g, '');
    return '';
  });
  return { first: rest.trim(), args };
}

/** The file an include_tasks or import_tasks names, and its `apply`. */
export function includedFile(
  params: unknown,
  args: Record<string, unknown> = {},
): { file?: string; apply?: Record<string, unknown> } {
  const free = typeof params === 'string' ? freeForm(params) : undefined;
  const map = { ...args, ...mapOf(params), ...free?.args };
  return {
    file: free?.first || text(map.file) || text(map._raw_params),
    ...(map.apply ? { apply: mapOf(map.apply) } : {}),
  };
}

/** The role an include_role or import_role names, the files it takes and its `apply`. */
export function includedRole(
  params: unknown,
  args: Record<string, unknown> = {},
): {
  name?: string;
  tasksFrom?: string;
  handlersFrom?: string;
  apply?: Record<string, unknown>;
} {
  const map = {
    ...args,
    ...mapOf(params),
    ...(typeof params === 'string' ? freeForm(params).args : {}),
  };
  const tasksFrom = text(map.tasks_from);
  const handlersFrom = text(map.handlers_from);
  return {
    name: text(map.name) ?? text(map.role),
    ...(tasksFrom ? { tasksFrom } : {}),
    ...(handlersFrom ? { handlersFrom } : {}),
    ...(map.apply ? { apply: mapOf(map.apply) } : {}),
  };
}

/** A step that runs what the flow does not show: read from the repository before a check run. */
export interface ExternalStep {
  path: string;
  /** `tasks`: an included task file. `task`: a module, or a step that calls an acting lookup. */
  kind: 'role' | 'playbook' | 'tasks' | 'task';
  /** The role, playbook, task file or module; as written, so it may be a template. */
  ref: string;
  tasksFrom?: string;
  handlersFrom?: string;
  /** Keywords the include gives every task in it. */
  apply?: Record<string, unknown>;
  /** Lookups in the step itself that act on the controller, in a check run too. */
  lookups?: string[];
}

/** Every step whose effect in a check run the repository has to tell (AFD-398, AFD-486). */
export function externalSteps(model: FlowModel): ExternalStep[] {
  const out: ExternalStep[] = [];
  for (const { node } of model.nodes.values()) {
    if (disabledBy(model, node.id)) continue;
    const path = keyPath(model, node.id);
    const { subflow: _inner, title: _title, intent: _intent, undo: _undo, ...own } = node;
    const found = actingLookups(own);
    const more = found.length ? { lookups: found } : {};
    const impl = node.impl;
    const module = /^(?:ansible\.(?:builtin|legacy)\.)?(include|import)_(tasks|role)$/.exec(
      impl?.kind === 'module' ? impl.ref : '',
    )?.[2];
    if (impl?.kind === 'playbook') out.push({ path, kind: 'playbook', ref: impl.ref, ...more });
    else if (impl?.kind === 'role') {
      const { name: _name, ...use } = includedRole(impl.params);
      out.push({ path, kind: 'role', ref: impl.ref, ...use, ...more });
    } else if (module === 'role') {
      const { name, ...use } = includedRole(impl?.params);
      out.push({ path, kind: 'role', ref: name ?? '', ...use, ...more });
    } else if (module === 'tasks') {
      const { file, ...use } = includedFile(impl?.params);
      out.push({ path, kind: 'tasks', ref: file ?? '', ...use, ...more });
    } else if (impl?.kind === 'module' || found.length)
      out.push({ path, kind: 'task', ref: impl?.ref ?? '', ...more });
  }
  return out;
}

/** A step by key, turned into its node id; a point must be a step that can pause. */
export function stepId(model: FlowModel, key: string): Ulid | string {
  try {
    const r = resolveNode(model, key);
    return r.id;
  } catch (e) {
    return e instanceof RefError ? e.message : String(e);
  }
}

/** The points as control.json takes them (node ids), or the first key that is wrong. */
export function pointSpecs(
  model: FlowModel,
  points: LaunchArgs['points'],
): { points: PointSpec[] } | { error: string } {
  const out: PointSpec[] = [];
  for (const p of points) {
    const key = typeof p === 'string' ? p : p.node;
    const id = stepId(model, key);
    const node = model.nodes.get(id)?.node;
    if (!node) return { error: `points: ${id}` };
    if (!pausableNode(node))
      return {
        error: `points: ${key} is a ${node.disabled ? 'disabled step' : `${node.type} node`}; a run pauses before steps (inside a subflow, name its step: sub/step)`,
      };
    out.push(typeof p === 'string' ? id : { ...p, node: id });
  }
  return { points: out };
}

/** What a tool run would be, as the host found it: the answer of flow_run_check. */
export interface RunPreflight {
  /** The flow as the tools name it. */
  path: string;
  flowName: string;
  /** The Ansible environment ("afd-ee:2.19 (docker)"), or why there is none. */
  environment?: string;
  environmentError?: string;
  /** The inventory the run reads. */
  inventory?: string;
  facts?: LaunchFacts;
  factsError?: string;
  inputs: Input;
  missing: string[];
  secretNeeded: string[];
  inputProblems: string[];
  /** Steps that run for real in check mode, with why. */
  checkModeFalse: string[];
  /** AFD-474: what a check run of the flow may change, as the impact model says it. */
  impact?: string[];
  /** Steps it cannot be known of whether they act in a check run, with why (AFD-486). */
  unchecked: string[];
  /** AFD-416: steps that read what a script step prints, which a check run leaves unset. */
  scriptReads?: string[];
  /** AFD-494: steps whose module cannot run (`stops`) or that may not exist (`doubts`). */
  modules?: { stops: string[]; doubts: string[] };
  /** The code does not generate: why. */
  generateError?: string;
  /** The part of the flow a run ran, as its view says it after the run. */
  partialLine?: string;
  /** The same before the run, as flow_run_check says it. */
  partialPlan?: string;
  partialError?: string;
  /** AFD-405: another run holds the flow's debug lock (VS Code debugging it): who, in words. */
  locked?: string;
}

/** What stops a run from starting, each a sentence; empty: it may start. */
export function blockers(p: RunPreflight, s: AgentRunSettings, vaultReadable: boolean): string[] {
  const out: string[] = [];
  if (p.generateError) out.push(`The flow does not generate: ${p.generateError}`);
  out.push(...(p.modules?.stops ?? []));
  if (p.partialError) out.push(`partial: ${p.partialError}`);
  out.push(...p.inputProblems);
  if (p.missing.length)
    out.push(`Inputs missing: ${p.missing.join(', ')} (no default): pass them in inputs`);
  if (p.secretNeeded.length)
    out.push(
      `The flow needs the secret input${p.secretNeeded.length === 1 ? '' : 's'} ${p.secretNeeded.join(', ')}: secrets never pass through the tools; a person runs it in VS Code`,
    );
  if (p.checkModeFalse.length)
    out.push(
      `Steps that run for real even in check mode (check_mode: false) are not run from tools: ${p.checkModeFalse.join(', ')}`,
    );
  if (p.environmentError) out.push(`No Ansible environment to run in: ${p.environmentError}`);
  else if (p.factsError) out.push(p.factsError);
  const f = p.facts;
  if (f?.prod.length && !s.allowProduction)
    out.push(
      `Production-looking hosts or groups (${f.prod.slice(0, 8).join(', ')}): tools do not run on them unless the user turns on afd.ai.allowProductionHosts in their user settings`,
    );
  if (f?.vault && !s.vaultFile)
    out.push(
      'The inventory or its variables hold vault data: the run needs the vault password, which it reads from the file named in the user setting afd.ai.vaultPasswordFile (not set)',
    );
  else if (s.vaultFile && !vaultReadable)
    out.push('The vault password file named in afd.ai.vaultPasswordFile cannot be read');
  if (p.locked) out.push(p.locked);
  return out;
}

/** AFD-486: what the tools say of steps no reading can vouch for; the names follow. */
export const UNCHECKED_TEXT =
  'Not known whether these change something in a check run (one with no reason beside it is not in the repository)';

/** The same for a person's confirmation of a check run that no dialog showed, a line each. */
export function realInCheckLines(reach: { steps: string[]; unchecked: string[] }): string[] {
  return [
    ...(reach.steps.length ? ['Change hosts in a check run too:', ...reach.steps] : []),
    ...(reach.unchecked.length ? [`${UNCHECKED_TEXT}:`, ...reach.unchecked] : []),
  ];
}

/** flow_run_check's answer. */
export function checkText(p: RunPreflight, s: AgentRunSettings, vaultReadable: boolean): string {
  const f = p.facts;
  const lines = [`${p.path} ("${p.flowName}"), check mode`];
  const part = p.partialPlan ?? p.partialLine;
  if (part) lines.push(`Part of the flow: ${part}`);
  lines.push(`Environment: ${p.environment ?? `none (${p.environmentError ?? 'not set'})`}`);
  if (p.inventory) lines.push(`Inventory: ${p.inventory}`);
  const shown = Object.entries(p.inputs).map(
    ([k, v]) => `${k}=${typeof v === 'string' && !isKept(v) ? v : exactJson(v)}`,
  );
  lines.push(`Inputs: ${shown.length ? shown.join(', ') : 'none'}`);
  if (f) {
    lines.push(
      `Hosts: ${f.count} (${f.hosts.slice(0, 12).join(', ')}${f.count > 12 ? ', …' : ''})`,
    );
    if (f.unknown.length) lines.push(`Not in the inventory: ${f.unknown.join(', ')}`);
    for (const u of f.uses)
      lines.push(
        `Also on inventory_target ${u.pattern ?? u.declared}: ${u.count === undefined ? 'resolved at run time' : hostsWord(u.count)}`,
      );
    lines.push(
      f.prod.length
        ? `Production-looking: ${f.prod.slice(0, 8).join(', ')}${s.allowProduction ? ' (allowed by afd.ai.allowProductionHosts)' : ''}`
        : 'Production-looking: none',
    );
    lines.push(
      `Vault: ${f.vault ? (s.vaultFile ? 'needed; read from the file of afd.ai.vaultPasswordFile' : 'needed') : s.vaultFile ? 'not needed (the file of afd.ai.vaultPasswordFile is passed all the same)' : 'not needed'}`,
    );
  }
  if (p.impact?.length) lines.push(`What it may change: ${p.impact.join('. ')}.`);
  lines.push(
    `Steps with check_mode: false: ${p.checkModeFalse.length ? p.checkModeFalse.join(', ') : p.unchecked.length ? 'none found in what could be read' : 'none'}`,
  );
  if (p.unchecked.length) lines.push(`${UNCHECKED_TEXT}: ${p.unchecked.join(', ')}`);
  if (p.scriptReads?.length)
    lines.push(
      `Warning: a check run skips scripts, so these steps fail reading their outputs: ${p.scriptReads.join(', ')}. Give the input a default.`,
    );
  for (const m of p.modules?.doubts ?? []) lines.push(`Warning: ${m}`);
  const stop = blockers(p, s, vaultReadable);
  lines.push(
    stop.length
      ? `In the way:\n${stop.map((x) => `- ${x}`).join('\n')}`
      : // AFD-418: not "nothing" right under a warning.
        // AFD-486: nor over steps that may change hosts in the check.
        `${p.scriptReads?.length || p.modules?.doubts.length ? 'Nothing else in the way (mind the warning above)' : p.unchecked.length ? 'Nothing found in the way (mind what is not known above; tell the user before running)' : 'Nothing in the way'}: flow_run_launch runs it in check mode (debug: true to pause and look at variables).`,
  );
  lines.push(
    `Limits: a run stops after ${s.runMinutes} minutes, a pause nobody answers after ${RUN_LIMITS.pauseS / 60}.`,
  );
  return lines.join('\n');
}

// ---- the run as it goes ----------------------------------------------------------------------

export interface StatusContext {
  /** The registry's handle of the run. */
  run: string;
  path: string;
  model: FlowModel;
  debug: boolean;
  /** The pause now (fresher than the view's, which is reported every half second). */
  paused?: StepPause;
  /** Why the registry stopped it (its time limit, the client went away). */
  stoppedBecause?: string;
  /** Stop was asked and the run has not ended yet: its last pause is over (AFD-402). */
  stopping?: boolean;
  /** AFD-405: the run was stopped on request, so its end reads "stopped", not an error. */
  stopAsked?: boolean;
  /** The output's end, when asked and the host has it. */
  output?: string;
  /** Where the output is when the host does not keep it (VS Code's terminal). */
  outputElsewhere?: string;
}

const CUT = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const names = (hosts: string[], n = 8) =>
  `${hosts.slice(0, n).join(', ')}${hosts.length > n ? `, … ${hosts.length - n} more` : ''}`;

/** A node id as the tools say it: its key path; never an id. */
function keyOf(model: FlowModel, id: Ulid): string {
  return model.nodes.has(id) ? keyPath(model, id) : 'a step not in the flow now';
}

/** The pause as the agent reads it, with what it may answer. */
export function pauseLines(
  pause: StepPause,
  model: FlowModel,
  points: PointSpec[],
  nowMs: number,
): string[] {
  const title = stepPath(model, pause.node);
  const point = points.find((p) => pointNode(p) === pause.node);
  const lines = [`${reasonLine(pause, title, pausesAt(point))} [${keyOf(model, pause.node)}]`];
  if (pause.kind === 'failure') {
    lines.push(...failedLines(pause).map((l) => `- ${CUT(l, 400)}`));
    lines.push(
      pause.retryRefused
        ? `Retry is not offered here: ${pause.retryRefused}`
        : `Retry: ${retryWarning(pause, title)} ${RETRY_AS_STARTED}`,
    );
  }
  if (pause.matched?.length) lines.push(`Matched: ${names(pause.matched)}`);
  lines.push(`Waiting: ${hostsWord(pause.hosts.length)} (${names(pause.hosts, 12)})`);
  if (pause.debug === false && pause.why) lines.push(`Variables: not offered here: ${pause.why}`);
  lines.push(`Stops by itself in ${stopsIn(pause, nowMs)} if nobody answers.`);
  return lines;
}

/** flow_run_status's answer (also what launch and step answer). */
export function statusText(view: RunView, ctx: StatusContext, nowMs = Date.now()): string {
  const { model } = ctx;
  const stopping = view.state === 'running' && !!ctx.stopping;
  const paused =
    view.state === 'running' && !stopping ? (ctx.paused ?? view.step?.paused) : undefined;
  const state =
    view.state === 'running'
      ? paused
        ? 'paused'
        : stopping
          ? 'stopping'
          : 'running'
      : view.state === 'done'
        ? view.rc === 0
          ? 'ended (rc 0)'
          : `ended (rc ${view.rc ?? '?'})`
        : view.errorCode === 'lost'
          ? LOST
          : // AFD-405: a stop asked for (by the agent, a person or a limit) is not an error.
            view.errorCode === 'cancelled' || ctx.stoppedBecause || ctx.stopAsked
            ? 'stopped'
            : 'ended with an error';
  const lines = [
    `Run ${ctx.run}: ${state} · ${ctx.path} · check mode${ctx.debug ? ', debug' : ''}${view.environment ? ` · ${view.environment}` : ''}`,
  ];
  if (view.partial?.line) lines.push(`Part of the flow: ${view.partial.line}`);
  if (ctx.stoppedBecause) lines.push(ctx.stoppedBecause);
  else if (view.error) lines.push(view.error);
  if (view.beside) lines.push(view.beside);
  if (view.skippedTargets?.length) lines.push(missingWords(view.skippedTargets));
  if (view.state === 'running' && view.step?.running && !paused && !stopping)
    lines.push(`Running ${stepPath(model, view.step.running.node)}…`);
  if (paused) {
    const points: PointSpec[] = [...(view.step?.settings ?? []), ...(view.step?.points ?? [])];
    lines.push('', ...pauseLines(paused, model, points, nowMs), `Pause: ${paused.id}`);
  }
  const refused = view.step?.refused;
  if (refused) lines.push(`Refused: ${refused.command}: ${refused.why}`);
  const s = view.summary;
  if (s) {
    const steps: string[] = [];
    // AFD-416: in the order the run reached them (the summary keeps the first routing first),
    // not the file's, where the first step after start may come last.
    // AFD-418: hosts that failed a step and were not routed (a stop at its failure pause takes
    // them off the fail port they were on while paused) still show at that step, and the step a
    // stop ended in shows too.
    const failedAt = new Map<string, string[]>();
    for (const f of s.failures)
      if (f.node) failedAt.set(f.node, [...(failedAt.get(f.node) ?? []), f.host]);
    const stoppedIn = view.state === 'running' ? undefined : view.stoppedAt;
    for (const id of new Set([...Object.keys(s.nodes), ...failedAt.keys(), stoppedIn ?? ''])) {
      if (!model.nodes.has(id)) continue;
      const failed = failedAt.get(id) ?? [];
      const parts = Object.entries(s.nodes[id] ?? {})
        .filter(([, h]) => h.length)
        .map(([port, h]) => `${port} ${h.length} (${names(h)})`);
      if (failed.length) parts.push(`failed ${failed.length} (${names(failed)})`);
      if (id === stoppedIn) parts.push('stopped here');
      if (parts.length) steps.push(`- ${keyOf(model, id)}: ${parts.join('; ')}`);
    }
    if (s.running && view.state === 'running' && !paused)
      steps.push(`- ${keyOf(model, s.running)}: running`);
    if (steps.length) lines.push('', 'Steps (hosts by port):', ...steps);
    const errors: string[] = [];
    // A failure not rescued is also its step's problem: said once (AFD-402).
    const said = new Set<string>();
    for (const [id, hosts] of Object.entries(s.problems ?? {}))
      for (const [host, p] of Object.entries(hosts)) {
        said.add(`${host} ${id}`);
        errors.push(
          `- ${host} at ${keyOf(model, id)}: ${p.status}: ${CUT([p.task, p.msg].filter(Boolean).join(': '), 400)}`,
        );
      }
    for (const f of s.failures)
      if (!f.node || !said.has(`${f.host} ${f.node}`))
        errors.push(
          `- ${f.host}${f.node ? ` at ${keyOf(model, f.node)}` : ''}: not rescued: ${CUT([f.task, f.msg].filter(Boolean).join(': '), 400)}`,
        );
    if (errors.length)
      lines.push(
        '',
        'First errors:',
        ...errors.slice(0, 12),
        ...(errors.length > 12 ? [`- … ${errors.length - 12} more`] : []),
      );
    if (s.unreachable.length) lines.push(`Unreachable (no route): ${names(s.unreachable)}`);
    const outcome = Object.entries(s.outcome);
    if (outcome.length)
      lines.push(
        '',
        'Outcome problems:',
        ...outcome.slice(0, 12).map(([h, why]) => `- ${h}: ${CUT(why, 300)}`),
      );
    if (s.others)
      lines.push(
        '',
        'Tasks also went to machines that are no hosts of the run (in no count):',
        ...Object.entries(s.others)
          .slice(0, 12)
          .map(
            ([on, steps]) =>
              `- ${on}${steps.length ? `: ${steps.map((id) => keyOf(model, id)).join(', ')}` : ''}`,
          ),
        ...(Object.keys(s.others).length > 12
          ? [`- … ${Object.keys(s.others).length - 12} more`]
          : []),
      );
    if (s.stoppedEarly) lines.push('The run stopped early: the outcome play never ran.');
    // AFD-459: each host once, by the end it reached; a rollback said as what the run knows.
    if (view.state !== 'running' && s.hosts.length) {
      const outcomes = hostOutcomes(model.doc, s, { stopped: !!view.stoppedAt });
      lines.push('', `Where hosts ended: ${outcomeCountsText(outcomeCounts(model.doc, outcomes))}`);
      const stop = stopAllText(model.doc, s, outcomes);
      if (stop) lines.push(stop);
      for (const h of outcomes)
        if (stop && h.outcome === 'stopped' && h.step)
          lines.push(`- ${h.name}: stopped ${h.stoppedWhere ?? 'before'} ${h.step.title}`);
      for (const h of outcomes) {
        const recovery = recoveryText(h);
        if (recovery) lines.push(`- ${h.name}: ${recovery}`);
      }
    }
    if (s.outputs && Object.keys(s.outputs).length)
      lines.push('', `Flow outputs: ${CUT(JSON.stringify(s.outputs), 4000)}`);
    else if (s.outputsTooLarge) lines.push('', 'Flow outputs: larger than a run keeps; left out.');
  }
  const logs = view.step?.logs ?? [];
  if (logs.length) {
    lines.push('', 'Log points (newest last):');
    for (const l of logs.slice(-20))
      lines.push(
        `- [${keyOf(model, l.node)}]${l.host ? ` ${l.host}` : ''}: ${CUT(l.error ? `${l.source ?? 'point'} error: ${l.error}` : (l.message ?? ''), 300)}`,
      );
  }
  if (ctx.output !== undefined)
    lines.push('', 'Output (its end):', ctx.output || '(no output yet)');
  else if (ctx.outputElsewhere) lines.push('', ctx.outputElsewhere);
  lines.push(
    '',
    stopping
      ? 'Next: flow_run_status again: the run is stopping.'
      : nextLine(view, ctx.debug, paused),
  );
  return lines.join('\n');
}

function nextLine(view: RunView, debug: boolean, paused: StepPause | undefined): string {
  if (view.state !== 'running') return 'The run has ended.';
  if (paused)
    return paused.kind === 'failure' && !paused.retryRefused
      ? 'Next: flow_run_inspect to look at variables; flow_run_step with retry, step, continue or stop.'
      : 'Next: flow_run_inspect to look at variables; flow_run_step with step, continue or stop.';
  return debug
    ? 'Next: flow_run_status again, or flow_run_step with pause or stop.'
    : 'Next: flow_run_status again, or flow_run_step with stop.';
}

// ---- inspect -----------------------------------------------------------------------------------

/** Masked values as words: "masked: vault", never with a size. Markers inside values too. */
function wordsFor(value: unknown, depth = 0): unknown {
  if (depth > 40) return value;
  if (Array.isArray(value)) return value.map((v) => wordsFor(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const o = value as Record<string, unknown>;
  if (o.__afd__ === 'masked') return maskedText(String(o.masked ?? ''));
  if (o.type === 'masked' && typeof o.masked === 'string') {
    const { size: _size, value: _value, ...rest } = o;
    return { ...rest, value: maskedText(o.masked) };
  }
  return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, wordsFor(v, depth + 1)]));
}

/** flow_run_inspect's answer: the engine's, with masked values in words; errors as text. */
export function inspectText(answer: InspectAnswer): RunToolResult {
  if (answer.gone)
    return {
      text: 'The run is not paused now (it went on, or it ended): flow_run_status says where it is.',
      isError: true,
    };
  if (answer.error)
    return {
      text: `${answer.refused ? 'Refused' : answer.timeout ? 'Timed out' : 'Error'}: ${answer.error}`,
      isError: true,
    };
  const { v: _v, n: _n, ms: _ms, pause: _pause, ...rest } = answer;
  return { text: JSON.stringify(wordsFor(rest), null, 1) };
}

export { failuresOf };
