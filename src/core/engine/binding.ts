// What a bound node runs and how data reaches it (M5, ADR-0011): the module task or include_role
// Option A emits, the play vars that pass upstream outputs in as node inputs, and set_fact
// placeholders that let an unbound node's outputs flow through a skeleton run.

import { outputVar, registerName } from '../flow/dataNames';
import { resolveFrom } from '../flow/dataRefs';
import { ROLE_TASK_KEYWORDS, WITH } from '../flow/keywords';
import { rootedParams } from '../flow/localFiles';
import type { FlowModel } from '../flow/model';
import { controllerInterpreter, scriptParams, scriptPath, targetInterpreter } from '../flow/script';
import type { ContractType, FlowNode, ImplBinding } from '../flow/types';
import { jinjaLiteral } from './util';
import { flow, type Out, type OutMap, oneLine, writeBlock } from './yamlWriter';

/** include_role options; every other role param becomes a role var. */
export const INCLUDE_OPTIONS = new Set([
  'tasks_from',
  'vars_from',
  'defaults_from',
  'handlers_from',
  'public',
  'allow_duplicates',
  'rolespec_validate',
]);

/** Keywords ansible-core accepts on include_tasks itself; the others go into its apply. */
const INCLUDE_TASK_KEYWORDS: ReadonlySet<string> = new Set([
  'when',
  'loop',
  'loop_control',
  'vars',
  'ignore_errors',
  'no_log',
  'run_once',
  'debugger',
]);

/** A binding that runs a task file at run time (its tasks are not known to the flow). */
export function isIncludeTasks(ref: string | undefined): boolean {
  return /^(ansible\.(builtin|legacy)\.)?include_tasks$/.test(ref ?? '');
}

/** Whether a keyword value reads as true; a Jinja template may be, so it counts as true. */
function keywordOn(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return /^(true|yes|on|1)$/i.test(text) || text.includes('{{');
}

/**
 * AFD-469: a module or script step with run_once whose failure must reach every host. Ansible
 * fails only the host a run_once task ran on: the others leave the block without its rescue, so
 * they took no fail port and reached no end. Steps that ignore errors already go on everywhere.
 */
export function sharesRunOnceFailure(impl: ImplBinding | null | undefined): boolean {
  return runsOnce(impl) && !keywordOn(impl?.keywords?.ignore_errors);
}

/** A module or script step that runs for one host, whose result every host then has. */
export function runsOnce(impl: ImplBinding | null | undefined): boolean {
  if (impl?.kind !== 'module' && impl?.kind !== 'script') return false;
  return keywordOn(impl.keywords?.run_once);
}

/**
 * The run_once task runs with ignore_errors (its registered result is every host's), then this
 * task fails each host on that result, so every host enters the rescue and takes failed_hosts.
 */
export function runOnceFailure(node: FlowNode, reg: string): OutMap {
  return {
    name: `[${node.key}] the run-once result fails every host`,
    // The message the one run failed with, and what it wrote to stderr (a script says why there).
    'ansible.builtin.debug': {
      msg: `{{ ${reg}.msg | default('The step failed') }}{{ (': ' ~ ${reg}.stderr) if (${reg}.stderr | default('')) else '' }}`,
    },
    failed_when: `${reg} is failed`,
  };
}

/** The module task or include_role of a bound node (without Option A's routing around it). */
export function bindingTask(node: FlowNode, impl: ImplBinding, timeout?: number | string): OutMap {
  const tag = `node_${node.id}`;
  const keywords = Object.entries(impl.keywords ?? {});
  if (impl.kind === 'role') {
    const options: OutMap = { name: impl.ref };
    const roleVars: OutMap = {};
    for (const [k, v] of Object.entries(impl.params ?? {}))
      (INCLUDE_OPTIONS.has(k) ? options : roleVars)[k] = v as Out;
    // Task keywords (AFD-26): conditions and loops stay on include_role; the rest reach every task
    // of the role through apply, as a static roles: entry would. Role variables live in params.
    const onTask: OutMap = {};
    const applied: OutMap = {};
    for (const [k, v] of keywords) {
      if (k === 'vars') continue;
      (ROLE_TASK_KEYWORDS.has(k) || WITH.test(k) ? onTask : applied)[k] = v as Out;
    }
    options.apply = { tags: flow([tag]), timeout, ...applied };
    return {
      name: `[${node.key}] Apply role`,
      'ansible.builtin.include_role': options,
      ...onTask,
      vars: Object.keys(roleVars).length > 0 ? roleVars : undefined,
    };
  }
  const reg = registerName(node, impl);
  if (impl.kind === 'script') return scriptTask(node, impl, timeout);
  if (isIncludeTasks(impl.ref)) {
    // AFD-179: ansible-core refuses keywords outside its include list on include_tasks (no
    // ignore_unreachable, retries or until). Conditions, loops and vars stay on the include; the
    // rest reach every included task through apply, with the node's tag, as for a role.
    const onTask: OutMap = {};
    const applied: OutMap = {};
    for (const [k, v] of keywords) {
      (INCLUDE_TASK_KEYWORDS.has(k) || WITH.test(k) ? onTask : applied)[k] = v as Out;
      // AFD-527: on the include alone these say nothing about the tasks of the file: no_log there
      // hides the file's name and prints what its tasks do.
      if (k === 'no_log' || k === 'ignore_errors') applied[k] = v as Out;
    }
    const params = typeof impl.params === 'string' ? { file: impl.params } : (impl.params ?? {});
    return {
      name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`,
      [impl.ref]: { ...(params as OutMap), apply: { tags: flow([tag]), timeout, ...applied } },
      ...onTask,
      register: reg,
    };
  }
  const { retries, delay, until } = node.settings ?? {};
  // A polling step stops when `until` holds (AFD-21); plain retries stop on the first success.
  const condition = until?.trim() || (retries ? `${reg} is succeeded` : undefined);
  return {
    name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`,
    // AFD-291: a relative file the step reads is the repository's, not generated/'s.
    [impl.ref]: rootedParams(impl.ref, impl.params ?? {}) as Out,
    ...(Object.fromEntries(keywords) as OutMap),
    register: reg,
    ignore_unreachable: true,
    timeout,
    retries,
    delay: condition ? delay : undefined,
    until: condition,
  };
}

/**
 * The node's inputs as one JSON object for a script (AFD-275). A template that ends in to_json
 * stays text in ansible-core 2.19 and later, so the script reads the JSON exactly as printed.
 */
export function scriptInputJson(node: FlowNode): string {
  const names = Object.keys(node.inputs ?? {});
  const dict = names.map((n) => `${jinjaValue(n)}: ${n} | default(none)`).join(', ');
  return `{{ {${dict}} | to_json }}`;
}

/**
 * Whether a script step's script ran and printed something. A skipped script prints nothing:
 * `script` on the targets reports itself skipped (check mode, creates), while `command` on the
 * controller (AFD-416) reports an existing creates path as an ok result whose stdout reads
 * "skipped, since … exists"; only a command that ran has a start time.
 */
export function scriptPrinted(reg: string, controller: boolean): string {
  const ran = controller
    ? `${reg} is not skipped and (${reg}.start | default(none)) is not none`
    : `${reg} is not skipped`;
  return `${ran} and ${reg}.stdout | default('') | trim | length > 0`;
}

/** What a script step's output reads: the key of its name in the JSON the script printed. */
export function scriptOutput(
  reg: string,
  output: string,
  controller = false,
): { value: string; when: string } {
  const parsed = `(${reg}.stdout | from_json)`;
  return {
    value: `{{ ${parsed}[${jinjaValue(output)}] }}`,
    // A skipped script (check mode, creates) printed nothing: its outputs stay unset.
    when: `${scriptPrinted(reg, controller)} and ${jinjaValue(output)} in ${parsed}`,
  };
}

/**
 * AFD-416: a script with outputs that printed something other than one JSON object fails its
 * host with a message that says so, not with from_json's parse error inside a condition.
 * AFD-418: two objects, one per line, too: a line break between `}` and `{` is never inside one
 * object (JSON strings cannot hold a raw line break, and objects in a list have a comma between).
 */
export function scriptOutputCheck(key: string, reg: string, controller: boolean): OutMap {
  const text = `(${reg}.stdout | trim)`;
  return {
    name: `[${key}] check the script printed JSON`,
    'ansible.builtin.fail': {
      msg: `The script must print one JSON object; it printed: {{ ${text} | truncate(120) }}`,
    },
    when: `${scriptPrinted(reg, controller)} and not (${text}.startswith('{') and ${text}.endswith('}') and ${text} is not search('}[ \\t\\r]*\\n[ \\t\\r]*{'))`,
  };
}

/**
 * AFD-492: over SSH Ansible asks for a terminal, which puts what the script writes to standard
 * error among its output; the outputs are then no JSON. Without a terminal the device does not
 * notice that the run was stopped or its connection ended, and the script goes on changing it. So
 * the script then runs beside a watcher of its standard input, which Ansible holds open for as long
 * as the connection lives: when it ends, the script and what it started get the hang-up signal a
 * terminal would have sent. Only where that is known to hold, plain SSH with no become or sudo;
 * elsewhere (`su` may need the terminal, `local` closes the input at once) nothing changes.
 * `ansible_connection` is always set for the task, and never while the ssh plugin reads its options.
 *
 * AFD-513: a step with a timeout runs its script so too, with or without outputs. At the timeout
 * Ansible lets go of its ssh client and a script on a terminal goes on beside whatever comes next:
 * a rollback, the next item of a loop.
 */
const OVER_SSH =
  "{{ ansible_connection | default('ssh') in ['ssh', 'smart', 'ansible.builtin.ssh'] and ansible_shell_type | default('sh') not in ['powershell', 'cmd'] and ansible_become_method | default(lookup('ansible.builtin.config', 'DEFAULT_BECOME_METHOD')) in ['sudo', 'ansible.builtin.sudo'] }}";
const HANG_UP =
  'exec 3<&0; (while read -r _; do :; done; trap "" HUP; kill -HUP 0) <&3 3<&- >/dev/null 2>&1 & "$@" </dev/null 3<&-; rc=$?; kill $! 2>/dev/null; exit $rc';

/** Whether a step on the targets runs its script beside the watcher, where the host allows it. */
const watched = (node: FlowNode, keywords: OutMap, timeout?: number | string): boolean =>
  (Object.keys(node.outputs ?? {}).length > 0 || !!timeout) &&
  keywords.delegate_to === undefined &&
  (keywords.become_method === undefined ||
    ['sudo', 'ansible.builtin.sudo'].includes(String(keywords.become_method)));

/**
 * A script step (AFD-275, ADR-0042): on the targets `script` copies it to each host and runs it
 * there; on the controller `command` runs it, delegated to localhost, once per host. Both read
 * the file from the repository root, report no change unless changed_when says otherwise, and
 * fail the host on a non-zero exit code.
 */
function scriptTask(node: FlowNode, impl: ImplBinding, timeout?: number | string): OutMap {
  const p = scriptParams(impl);
  const keywords: OutMap = { ...((impl.keywords ?? {}) as OutMap) };
  const file = `'{{ afd_repo_root }}/${scriptPath(impl.ref)}'`;
  const json = scriptInputJson(node);
  const own = keywords.environment;
  delete keywords.environment;
  const environment: OutMap = {
    ...(own && typeof own === 'object' && !Array.isArray(own) ? (own as OutMap) : {}),
    AFD_INPUT: json,
    AFD_CHECK_MODE: "{{ ansible_check_mode | ternary('true', 'false') }}",
  };
  const line = (head: string) => [head, file, p.args].filter(Boolean).join(' ');
  let action: OutMap;
  if (p.run_on === 'controller') {
    const interpreter = p.interpreter ?? controllerInterpreter(impl.ref);
    action = {
      'ansible.builtin.command': {
        cmd: interpreter ? line(interpreter) : [file, p.args].filter(Boolean).join(' '),
        chdir: '{{ afd_repo_root }}',
        stdin: json,
        creates: p.creates,
      },
      delegate_to: 'localhost',
    };
  } else {
    const interpreter = p.interpreter ?? targetInterpreter(impl.ref);
    const watch = watched(node, keywords, timeout);
    action = {
      'ansible.builtin.script': {
        cmd: [file, p.args].filter(Boolean).join(' '),
        executable: watch
          ? `{{ afd_over_ssh | ternary(afd_hang_up, '') }}${interpreter ?? ''}`
          : interpreter,
        creates: p.creates,
      },
    };
    // The step's own vars win.
    if (watch)
      keywords.vars = {
        afd_over_ssh: OVER_SSH,
        afd_hang_up: `sh -c '${HANG_UP}' sh `,
        ansible_ssh_use_tty: '{{ not afd_over_ssh }}',
        ...((keywords.vars ?? {}) as OutMap),
      };
  }
  const reg = registerName(node, impl);
  const { retries, delay, until } = node.settings ?? {};
  const condition = until?.trim() || (retries ? `${reg} is succeeded` : undefined);
  return {
    name: `[${node.key}] ${jinjaLiteral(oneLine(node.title))}`,
    ...action,
    environment,
    changed_when: false,
    ...keywords,
    register: reg,
    ignore_unreachable: true,
    timeout,
    retries,
    delay: condition ? delay : undefined,
    until: condition,
  };
}

/** The generated task as text, for the properties view ("Generated task", mockup 11). */
export function bindingTaskText(node: FlowNode, impl: ImplBinding): string {
  if (impl.kind === 'playbook')
    return writeBlock(
      [{ import_playbook: impl.ref, vars: { afd_hosts: '<hosts arriving here>' } }],
      0,
    ).join('\n');
  const task = bindingTask(node, impl);
  if (impl.kind === 'module' || impl.kind === 'script') {
    // The preview shows what the user configured; Option A adds ignore_unreachable for routing.
    delete task.ignore_unreachable;
    task.tags = flow([`node_${node.id}`]);
  }
  return writeBlock([task], 0).join('\n');
}

/**
 * The expression a `from:` reads, and whether it is a host variable of the producing host (an
 * output) rather than an extra var. Inside a subflow, `<subflow>.<input>` follows the subflow's
 * input to where it comes from (AFD-21); an input without `from` is read by its own name.
 */
export function sourceExpr(
  model: FlowModel,
  node: FlowNode,
  level: string,
  from: string,
  depth = 0,
): { expr: string; host: boolean; fallback?: unknown } | undefined {
  const src = resolveFrom(model, node, level, 'inputs', from);
  switch (src.kind) {
    case 'flow':
      return { expr: [src.name, ...src.path].join('.'), host: false };
    case 'output':
      return src.name
        ? { expr: [outputVar(model, src.node, src.name), ...src.path].join('.'), host: true }
        : undefined;
    case 'subflowInput': {
      const up = src.field.from?.trim();
      const at = model.nodes.get(src.node.id)?.level;
      const inner =
        up && at && depth < 16 ? sourceExpr(model, src.node, at, up, depth + 1) : undefined;
      // AFD-293: an input of the subflow that nothing feeds gives its default.
      if (!inner)
        return {
          expr: [src.name, ...src.path].join('.'),
          host: false,
          ...(!up && src.path.length === 0 && src.field.default !== undefined
            ? { fallback: src.field.default }
            : {}),
        };
      return { expr: [inner.expr, ...src.path].join('.'), host: inner.host };
    }
    case 'unresolved': {
      // The validator reports it; the code reads the name, as it did before AFD-21.
      const [head, name = '', ...path] = from.split('.');
      if (src.target && name)
        return { expr: [outputVar(model, src.target, name), ...path].join('.'), host: true };
      return head === 'flow' && name ? { expr: [name, ...path].join('.'), host: false } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Play vars for a node's inputs (05 §4): `from: <key>.<output>[.path]` reads the upstream node's
 * output variable (hostvars persist across plays and imported levels in one run), `from:
 * flow.<input>` reads the extra var. Same-name references need no var (and `x: "{{ x }}"` would
 * recurse). `via` reads upstream outputs from another host's hostvars: a node that runs on its
 * inventory_target reads them from the first arriving host (AFD-14).
 */
export function inputVars(model: FlowModel, level: string, node: FlowNode, via?: string): OutMap {
  const vars: OutMap = {};
  for (const [name, field] of Object.entries(node.inputs ?? {})) {
    const from = field?.from?.trim();
    // AFD-187: an input's default is what the step gets when its source left nothing; before, the
    // checker counted it as fed while the code never saw it.
    const fallback = field?.default;
    if (!from) {
      if (fallback !== undefined) vars[name] = fallback as Out;
      continue;
    }
    const src = sourceExpr(model, node, level, from);
    const expr = src && (src.host && via ? `${via}.${src.expr}` : src.expr);
    if (!expr) continue;
    if (expr === name) {
      // `x: "{{ x }}"` would recurse; the host's own variables (inventory, facts, extra vars) do
      // not include task vars, so a value set there still wins over the default (AFD-293).
      const dflt = fallback ?? src.fallback;
      if (dflt !== undefined)
        vars[name] =
          `{{ hostvars[inventory_hostname][${jinjaValue(name)}] | default(${defaultExpr(dflt)}) }}`;
      continue;
    }
    const unset = fallback === undefined ? scriptOutputUnset(model, node, level, from) : undefined;
    vars[name] =
      fallback !== undefined
        ? `{{ ${expr} | default(${defaultExpr(fallback)}) }}`
        : unset
          ? `{{ ${expr} | default(undef(hint=${jinjaValue(unset)})) }}`
          : `{{ ${expr} }}`;
  }
  return vars;
}

/**
 * AFD-416: why an input read from a script step's printed output may have no value, for the
 * error its reader then fails with: a check run skips scripts, and Ansible alone would only name
 * the generated variable (afd_collect__serial). Undefined for any other source.
 */
function scriptOutputUnset(
  model: FlowModel,
  node: FlowNode,
  level: string,
  from: string,
): string | undefined {
  const src = scriptOutputSource(model, node, level, from);
  if (src)
    return `${src.node.key}.${src.name} is unset: the script did not run (check runs skip scripts) or did not print it`;
}

/**
 * AFD-416: the script step and output an input reads from what the script prints; undefined for
 * any other source. A disabled step, or an output read from the register (there whether the
 * script ran or not), does not count.
 */
export function scriptOutputSource(
  model: FlowModel,
  node: FlowNode,
  level: string,
  from: string,
): { node: FlowNode; name: string } | undefined {
  const src = resolveFrom(model, node, level, 'inputs', from);
  if (src.kind !== 'output' || src.node.impl?.kind !== 'script' || src.node.disabled) return;
  if (src.node.outputs?.[src.name]?.from?.trim().startsWith('impl.')) return;
  return src;
}

/** A YAML value as a Jinja literal: strings quoted, null as none, lists and dicts element-wise. */
export function jinjaValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string')
    return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
  // `.inf` and `.nan`: Jinja has no word for them.
  if (typeof value === 'number' && !Number.isFinite(value))
    return `('${String(value).replace('Infinity', 'inf').toLowerCase()}' | float)`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(jinjaValue).join(', ')}]`;
  if (typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${jinjaValue(k)}: ${jinjaValue(v)}`)
      .join(', ')}}`;
  return 'none';
}

/**
 * AFD-428: a default as the argument of `default(...)`. A default that holds a template (a role's
 * `seed_hosts: "{{ groups['lab'] }}"`, an image name with `{{ version }}` in it) is written as the
 * expression it stands for: as a quoted text it was never rendered, since Ansible does not template
 * the result of an expression again. A whole template keeps its value's type; text around
 * templates is joined. Blocks and comments ({% %}, {# #}) cannot be an expression and stay text.
 */
export function defaultExpr(value: unknown): string {
  if (typeof value === 'string') {
    if (!value.includes('{{') || /\{[%#]/.test(value)) return jinjaValue(value);
    const parts: string[] = [];
    let at = 0;
    for (const m of value.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
      if (m.index > at) parts.push(jinjaValue(value.slice(at, m.index)));
      parts.push(`(${(m[1] ?? '').trim()})`);
      at = m.index + m[0].length;
    }
    if (!parts.length) return jinjaValue(value);
    if (at < value.length) parts.push(jinjaValue(value.slice(at)));
    return parts.length === 1 ? (parts[0] as string) : `(${parts.join(' ~ ')})`;
  }
  if (Array.isArray(value)) return `[${value.map(defaultExpr).join(', ')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${jinjaValue(k)}: ${defaultExpr(v)}`)
      .join(', ')}}`;
  return jinjaValue(value);
}

const PLACEHOLDER: Record<ContractType, Out> = {
  string: 'TODO',
  integer: 0,
  boolean: false,
  list: [],
  dict: {},
  host_list: [],
  any: 'TODO',
};

/** set_fact placeholders for the outputs of an unbound node, so downstream inputs resolve. */
export function stubFacts(node: FlowNode): OutMap | undefined {
  const outputs = Object.entries(node.outputs ?? {});
  if (outputs.length === 0) return undefined;
  const facts: OutMap = {};
  for (const [name, field] of outputs) {
    const value = field?.default ?? PLACEHOLDER[field?.type ?? 'any'] ?? 'TODO';
    facts[name] = value as Out;
  }
  return { name: `[${node.key}] TODO outputs`, 'ansible.builtin.set_fact': facts };
}
