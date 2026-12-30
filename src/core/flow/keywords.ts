// Ansible task keywords on a binding (AFD-26, `impl.keywords`): written on the generated task as
// they are. What the flow models itself (register, tags, become, timeout, retries, until, handlers,
// blocks) is refused here with the place it belongs; the schema allow-lists the rest.
import { exprRefs, refsIn } from './jinja';
import type { ImplBinding } from './types';

/** Keywords a binding may carry. `with_<lookup>` is allowed too (WITH). */
export const ALLOWED_KEYWORDS: readonly string[] = [
  'when',
  'changed_when',
  'failed_when',
  'loop',
  'loop_control',
  'ignore_errors',
  'delegate_to',
  'delegate_facts',
  'run_once',
  'no_log',
  'check_mode',
  'diff',
  'environment',
  'become_user',
  'become_method',
  'become_flags',
  'become_exe',
  'connection',
  'remote_user',
  'port',
  'throttle',
  'async',
  'poll',
  'vars',
  'module_defaults',
  'debugger',
];

export const WITH = /^with_[a-z_]+$/;

/** Jinja tests written without braces. */
export const BARE_KEYWORDS: ReadonlySet<string> = new Set(['when', 'changed_when', 'failed_when']);

/** Module parameters Ansible evaluates as bare expressions, by module short name. */
export const BARE_PARAMS: Readonly<Record<string, readonly string[]>> = {
  assert: ['that'],
  debug: ['var'],
};

/** Whether a module's parameter is a bare expression (assert `that`, debug `var`; AFD-224). */
export function isBareParam(ref: string | undefined, name: string): boolean {
  const short = (ref ?? '').replace(/^ansible\.(builtin|legacy)\./, '');
  return (BARE_PARAMS[short] ?? []).includes(name);
}

/** On include_role these stay on the task; every other keyword goes into `apply` (static roles). */
export const ROLE_TASK_KEYWORDS: ReadonlySet<string> = new Set(['when', 'loop', 'loop_control']);

/** Keywords the flow models itself, with where they go instead. */
export const RESERVED_KEYWORDS: Readonly<Record<string, string>> = {
  name: 'the node title',
  register: 'impl.register',
  tags: 'settings.tags',
  become: 'settings.become',
  timeout: 'settings.timeout',
  retries: 'settings.retries',
  delay: 'settings.delay',
  until: 'settings.until',
  notify: 'a handler step with when: <register> is changed',
  listen: 'a handler step with when: <register> is changed',
  ignore_unreachable: 'the unreachable port',
  block: 'a subflow',
  rescue: 'a failure path from failed_hosts',
  always: 'the always port or a step after both paths',
  action: 'impl.ref and impl.params',
  local_action: 'impl.ref with delegate_to: localhost',
  args: 'impl.params',
  any_errors_fatal: 'settings.max_fail_percentage: 0',
  collections: 'a fully qualified impl.ref',
};

/** The fields of a node's settings; the schema describes them (AFD-517). */
export const SETTINGS: readonly string[] = [
  'max_fail_percentage',
  'max_fail_per_batch',
  'serial',
  'rolling',
  'timeout',
  'retries',
  'delay',
  'until',
  'become',
  'become_user',
  'credential',
  'execution_environment',
  'inventory_target',
  'target_optional',
  'target_mode',
  'tags',
];

/** The fields of a binding (`impl`, `undo`); the schema describes them (AFD-557). */
export const BINDING_FIELDS: readonly string[] = [
  'kind',
  'ref',
  'collection_version',
  'params',
  'register',
  'keywords',
];

const ROLE_PART = /^(tasks|vars|defaults|handlers)_from$/;

/**
 * AFD-557: a field written into a binding that nothing reads, with its right place: `when` beside
 * `params` guarded nothing, and the step ran on every host. `part`: impl or undo.
 */
export function bindingPlace(key: string, part = 'impl'): string | undefined {
  if (SETTINGS.includes(key)) return `settings.${key}`;
  if (ROLE_PART.test(key)) return `${part}.params.${key}, beside the role's variables`;
  const place = strayPlace(key);
  return part === 'undo' ? place?.replace(/\bimpl\b/g, part) : place;
}

/**
 * AFS-572: keywords a step does without and still does its work, or fails where everybody sees it.
 * Flows that hold one ran before anybody looked for them, so it is a warning.
 */
const DOES_WITHOUT: ReadonlySet<string> = new Set([
  'name',
  'tags',
  'register',
  'timeout',
  'retries',
  'delay',
  'become',
  'become_user',
  'become_method',
  'become_flags',
  'become_exe',
  'changed_when',
  'ignore_errors',
  'ignore_unreachable',
  'debugger',
  'async',
  'poll',
  'collections',
  'execution_environment',
]);

/**
 * Whether a keyword in a place nothing reads makes the step run otherwise than written, unseen: on
 * other hosts, on all at once, for real in a check, with a secret in the output, or as a success.
 */
export function lostKeyword(key: string, value: unknown): boolean {
  // A step tagged never was meant to wait until it is asked for.
  if (key === 'tags') return [value].flat().includes('never');
  // diff: false can keep a secret out of the output.
  if (key === 'diff') return value !== true;
  return !DOES_WITHOUT.has(key);
}

/**
 * AFD-517: a field written into settings that nothing reads, with its right place when it is a
 * keyword Ansible knows. Such a step would run otherwise than its author wrote: on the devices
 * instead of the controller, for `delegate_to`.
 */
export function strayPlace(key: string): string | undefined {
  if (isAllowedKeyword(key)) return `impl.keywords.${key}`;
  return Object.hasOwn(RESERVED_KEYWORDS, key) ? RESERVED_KEYWORDS[key] : undefined;
}

export function isAllowedKeyword(key: string): boolean {
  return ALLOWED_KEYWORDS.includes(key) || WITH.test(key);
}

/** "tags is a setting: use settings.tags", or undefined for an allowed keyword. */
export function keywordProblem(key: string): string | undefined {
  if (isAllowedKeyword(key)) return undefined;
  const instead = RESERVED_KEYWORDS[key];
  return instead
    ? `${key} is modelled by the flow: use ${instead}`
    : `${key} is not a task keyword a binding can carry`;
}

/**
 * What a binding's keywords read: templated values (`loop: "{{ items }}"`), bare tests (`when`),
 * and the names they define themselves (loop variables, `vars` keys), which count as known.
 */
export function keywordReads(impl: ImplBinding | null | undefined): {
  templated: string[];
  bare: string[];
  own: string[];
} {
  const kw = impl?.keywords;
  if (!kw || typeof kw !== 'object') return { templated: [], bare: [], own: [] };
  const templated: string[] = [];
  const bare: string[] = [];
  for (const [k, v] of Object.entries(kw)) {
    if (BARE_KEYWORDS.has(k)) {
      // A list of tests is ANDed; a string with braces is templated anyway.
      for (const t of Array.isArray(v) ? v : [v]) {
        if (typeof t !== 'string') continue;
        if (t.includes('{{')) templated.push(...refsIn(t));
        else bare.push(...exprRefs(t));
      }
    } else templated.push(...refsIn(v));
  }
  const own: string[] = [];
  const control = kw.loop_control;
  if (control && typeof control === 'object') {
    for (const k of ['loop_var', 'index_var'] as const) {
      const name = (control as Record<string, unknown>)[k];
      if (typeof name === 'string' && name) own.push(name);
    }
  }
  if (kw.vars && typeof kw.vars === 'object') own.push(...Object.keys(kw.vars));
  return { templated, bare, own };
}

/**
 * AFD-456: what "when + loop" stands for, a line each, for the hover of a node's sub line: the
 * card has no room for a condition, and it read as a mark with nothing behind it.
 */
export function keywordDetail(impl: ImplBinding | null | undefined): string[] {
  const kw = impl?.keywords ?? {};
  const one = (v: unknown) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v));
  const lines: string[] = [];
  // A list of conditions is ANDed; a list to loop over is a list.
  if (kw.when !== undefined)
    lines.push(`when: ${Array.isArray(kw.when) ? kw.when.map(one).join(' and ') : one(kw.when)}`);
  for (const [k, v] of Object.entries(kw))
    if (k === 'loop' || WITH.test(k))
      lines.push(`${k}: ${Array.isArray(v) ? v.map(one).join(', ') : one(v)}`);
  return lines;
}

/** "when", "loop" or "when + loop": what a node card's sub line says about its keywords. */
export function keywordHint(impl: ImplBinding | null | undefined): string {
  const keys = Object.keys(impl?.keywords ?? {});
  return [
    keys.includes('when') ? 'when' : '',
    keys.some((k) => k === 'loop' || WITH.test(k)) ? 'loop' : '',
  ]
    .filter(Boolean)
    .join(' + ');
}
