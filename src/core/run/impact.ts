// AFD-474 (Ansible Flow Server ADR-0044, decision 7): what a run of a flow may do, read from the
// flow alone before it runs. One value, with one set of words, for the editor's launch dialog,
// Check Flow, the AI tools and Ansible Flow Server's catalog, form, confirmation and API.
//
// The codes are those of the contract (`contract/impact.json`): `may-change` (steps that change
// devices in a real run; in a check a module reports what it would change where it supports check
// mode, and is skipped where not), `runs-in-check` (steps with check_mode not true: they run for real even in
// a check), `unknown` (code whose effect the flow cannot show: a playbook, a script, or the shell,
// command, raw and script modules) and `approvals-skipped` (approvals a check passes by itself).
// The flow does not show what is inside a role or an included task file: a task there set to run in
// a check changes devices, and only a reading of its files (node/ai/checkModeScan, the server's own)
// finds it. So `may-change` is no promise that a check of the step changes nothing.
// No reading of a flow ever says it changes nothing: a step bound to nothing yet says so instead.
import { type FlowModel, modelOf } from '../flow/model';
import type { FlowDocument, FlowNode, Ulid } from '../flow/types';

/** The codes of what a run may do, before it runs, in the order the words say them. */
export const IMPACT_CODES = [
  'may-change',
  'runs-in-check',
  'unknown',
  'approvals-skipped',
] as const;
export type ImpactCode = (typeof IMPACT_CODES)[number];

/** A step the impact names: by key path (`sub/inner`) and title. */
export interface ImpactStep {
  id: Ulid;
  key: string;
  title: string;
}

export interface FlowImpact {
  /**
   * `yes`: some step runs on the devices. `no`: every step runs on the controller (or none is
   * bound). `unknown`: no step plainly reaches them, but a playbook step names its own hosts.
   */
  contact: 'yes' | 'no' | 'unknown';
  /**
   * Module and role steps not set to run in a check: they may change devices in a real run. In a
   * check a module reports it; a role or an included file may hold tasks that run for real.
   */
  mayChange: ImpactStep[];
  /** Steps whose `check_mode` is not true: they run for real even in a check. */
  runsInCheck: ImpactStep[];
  /** Steps whose effect the flow cannot show: playbooks, scripts, shell, command and raw. */
  unknown: ImpactStep[];
  /** Approvals a check passes by itself; a real run waits at them. */
  approvalsSkipped: ImpactStep[];
  /** Steps bound to no code yet: a run prints TODO for them. */
  unbound: ImpactStep[];
}

/** Modules that run what they are given: Ansible cannot say in a check what they would change. */
const OPAQUE = new Set(['shell', 'command', 'raw', 'script']);
const LOCAL = /^\s*(localhost|127\.0\.0\.1|::1)\s*$/;

/** The run's own mode handed on, which is true in a check. Anything more is not judged. */
const OWN_MODE = /^\s*\{\{-?\s*ansible_check_mode(\s*\|\s*bool)?\s*-?\}\}\s*$/;

/** Whether a check_mode value lets a task run for real in a check (anything but true). */
export function runsForReal(value: unknown): boolean {
  if (value === true) return false;
  if (typeof value === 'string' && /^\s*(true|yes|on)\s*$/i.test(value)) return false;
  if (typeof value === 'string' && OWN_MODE.test(value)) return false;
  return true;
}

/** `ansible.builtin.shell`, `shell` or `ansible.legacy.command`: the module's short name. */
const shortName = (ref: string) => ref.trim().split('.').at(-1) ?? '';

/** Where one bound step runs: on the devices, on the controller, or not known from the flow. */
function reach(node: FlowNode): 'yes' | 'no' | 'unknown' {
  const impl = node.impl;
  if (!impl) return 'no';
  const keywords = impl.keywords ?? {};
  if (keywords.connection === 'local') return 'no';
  if (typeof keywords.delegate_to === 'string' && LOCAL.test(keywords.delegate_to)) return 'no';
  if (impl.kind === 'script') return impl.params?.run_on === 'controller' ? 'no' : 'yes';
  if (impl.kind === 'playbook') return 'unknown';
  return 'yes';
}

function keyPathOf(model: FlowModel, id: Ulid): string {
  const parts: string[] = [];
  let entry = model.nodes.get(id);
  while (entry) {
    parts.unshift(entry.node.key);
    const level = model.levels.get(entry.level);
    entry = level?.parent ? model.nodes.get(level.parent) : undefined;
  }
  return parts.join('/');
}

/** What a run of the flow may do, from the flow alone. */
export function impactOf(doc: FlowDocument): FlowImpact {
  const model = modelOf(doc);
  const out: FlowImpact = {
    contact: 'no',
    mayChange: [],
    runsInCheck: [],
    unknown: [],
    approvalsSkipped: [],
    unbound: [],
  };
  const reached = new Set<'yes' | 'no' | 'unknown'>();
  for (const { node } of model.nodes.values()) {
    if (node.disabled) continue;
    const step = { id: node.id, key: keyPathOf(model, node.id), title: node.title };
    if (node.type === 'approval') {
      out.approvalsSkipped.push(step);
      continue;
    }
    if (node.type !== 'task') continue;
    const impl = node.impl;
    if (!impl) {
      out.unbound.push(step);
      continue;
    }
    reached.add(reach(node));
    const keywords = impl.keywords;
    const real = !!keywords && 'check_mode' in keywords && runsForReal(keywords.check_mode);
    if (real) out.runsInCheck.push(step);
    const opaque =
      impl.kind === 'playbook' ||
      impl.kind === 'script' ||
      (impl.kind === 'module' && OPAQUE.has(shortName(impl.ref)));
    if (opaque) out.unknown.push(step);
    else if (!real) out.mayChange.push(step);
  }
  out.contact = reached.has('yes') ? 'yes' : reached.has('unknown') ? 'unknown' : 'no';
  return out;
}

/** Which codes a run in `mode` has: `approvals-skipped` is a check's only. */
export function impactCodes(impact: FlowImpact, mode: 'check' | 'real'): ImpactCode[] {
  const has: Record<ImpactCode, boolean> = {
    'may-change': impact.mayChange.length > 0,
    'runs-in-check': mode === 'check' && impact.runsInCheck.length > 0,
    unknown: impact.unknown.length > 0,
    'approvals-skipped': mode === 'check' && impact.approvalsSkipped.length > 0,
  };
  return IMPACT_CODES.filter((code) => has[code]);
}

/** Whether the run reaches the devices at all, in words. */
export function contactText(contact: FlowImpact['contact']): string {
  if (contact === 'yes') return 'It connects to the devices';
  if (contact === 'no') return 'It does not connect to any device';
  return 'It is not known whether it connects to the devices: a playbook step names its own hosts';
}

const titles = (steps: ImpactStep[]) => steps.map((s) => s.title).join(', ');

/**
 * What a run in `mode` may change, one sentence a line (no full stop): the words Ansible Flow
 * Server's launch form says. The first line is always there; none says the run changes nothing.
 */
export function impactLines(impact: FlowImpact, mode: 'check' | 'real'): string[] {
  const real = mode === 'real';
  // AFD-478: in a check, a script that runs for real is said once, as the worse of the two: a
  // person read "changes devices" and "cannot be known" of the same step.
  const said = new Set(real ? [] : impact.runsInCheck.map((s) => s.id));
  const unknown = impact.unknown.filter((s) => !said.has(s.id));
  const bound = impact.mayChange.length + impact.runsInCheck.length + impact.unknown.length;
  const lines = [
    bound === 0
      ? 'No step is bound to code yet: a run prints TODO for each step'
      : real
        ? 'It may change the devices'
        : 'It reports what would change, where a step supports it',
  ];
  if (!real && impact.runsInCheck.length)
    lines.push(`These steps change devices even in a check: ${titles(impact.runsInCheck)}`);
  if (unknown.length)
    lines.push(
      `It cannot be known from the flow whether ${titles(unknown)} ${unknown.length === 1 ? 'changes' : 'change'} anything`,
    );
  if (!real && impact.approvalsSkipped.length)
    lines.push('No approval wait in a check: its approvals pass by themselves');
  return lines;
}
