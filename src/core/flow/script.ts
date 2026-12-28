// Script steps (AFD-275, ADR-0042): a shell or Python script from the repository, run through
// Ansible so it behaves the same locally, in AWX and on Ansible Flow Server. `impl.ref` is the
// script's repository path; `impl.params` says where and how it runs. Pure: the generator, the
// validator, the binding tab and the tools read the same rules.
import type { CatalogOption } from '../catalog/types';
import { jinjaValue } from './jinjaValue';
import type { ImplBinding } from './types';

export const SCRIPT_RUN_ON = ['targets', 'controller'] as const;
export type ScriptRunOn = (typeof SCRIPT_RUN_ON)[number];

/** The params a script step takes; anything else in params is reported and ignored. */
export interface ScriptParams {
  /** Where it runs: on each arriving host (copied there) or on the controller, once per host. */
  run_on: ScriptRunOn;
  /** The program that runs it (`python3`, `bash`); unset: see `interpreterOf`. */
  interpreter?: string;
  /** Arguments as written on a command line; Jinja may read inputs. */
  args?: string;
  /** A path: when it exists (on the host the script runs on), the script is skipped. */
  creates?: string;
}

export const SCRIPT_PARAM_NAMES = ['run_on', 'interpreter', 'args', 'creates'] as const;

/** The params as the binding tab shows them, in the catalog's shape. */
export const SCRIPT_OPTIONS: Record<string, CatalogOption> = {
  run_on: {
    type: 'str',
    description:
      'targets: copied to each arriving host and run there. controller: run on the Ansible controller, once for each arriving host.',
    choices: [...SCRIPT_RUN_ON],
    default: 'targets',
  },
  interpreter: {
    type: 'str',
    description:
      "The program that runs the script (python3, bash). Unset: on the targets the script's #! line; on the controller Ansible's own Python for .py, bash for .sh.",
  },
  args: {
    type: 'str',
    description: 'Arguments, as written on a command line. May read inputs with {{ }}.',
  },
  creates: {
    type: 'path',
    description: 'When this path exists where the script runs, the script is skipped.',
  },
};

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** The params of a script binding with the default filled in. */
export function scriptParams(impl: Pick<ImplBinding, 'params'>): ScriptParams {
  const p = (impl.params ?? {}) as Record<string, unknown>;
  const runOn = str(p.run_on);
  return {
    run_on: runOn === 'controller' ? 'controller' : 'targets',
    ...(str(p.interpreter) ? { interpreter: str(p.interpreter) } : {}),
    ...(str(p.args) ? { args: str(p.args) } : {}),
    ...(str(p.creates) ? { creates: str(p.creates) } : {}),
  };
}

/** The script's repository path as the generator writes it (no leading ./). */
export function scriptPath(ref: string): string {
  return ref.trim().replace(/^(\.\/)+/, '');
}

/**
 * Why a script path cannot be used and what to do about it (AFD-416: a fix of its own for each
 * problem), or undefined: it must be a path inside the repository, as the generated play reads it
 * from `{{ afd_repo_root }}`.
 */
function pathCheck(ref: string): [problem: string, fix: string] | undefined {
  const path = scriptPath(ref);
  if (!path)
    return [
      'Name the script by its path in the repository (scripts/check.py)',
      'Set the script path from the repository root.',
    ];
  if (path.includes('{{') || path.includes('{%'))
    return [
      'A script path is a repository path, without Jinja',
      'Use a plain path; pass varying values as inputs or args.',
    ];
  const outside = 'Put the script in the repository and name it from the root.';
  if (/^([/~\\]|[A-Za-z]:)/.test(path))
    return ['A script path is relative to the repository root, not absolute', outside];
  if (path.split(/[/\\]/).includes('..'))
    return ['A script path stays inside the repository', outside];
  if (path.includes("'"))
    return ['A script path cannot hold a single quote', 'Remove the single quote from the path.'];
  return undefined;
}

/** Why the params cannot be used and what to do about it, or undefined. */
function paramsCheck(params: unknown): [problem: string, fix: string] | undefined {
  if (params === undefined || params === null) return undefined;
  if (typeof params !== 'object' || Array.isArray(params))
    return [
      'Script params are a mapping: run_on, interpreter, args, creates',
      'Write params as a mapping.',
    ];
  const p = params as Record<string, unknown>;
  const runOn = p.run_on;
  if (runOn !== undefined && !SCRIPT_RUN_ON.includes(runOn as ScriptRunOn))
    return [
      `run_on is targets or controller, not ${JSON.stringify(runOn)}`,
      'Set run_on to targets or controller.',
    ];
  for (const name of ['interpreter', 'args', 'creates'] as const)
    if (p[name] !== undefined && typeof p[name] !== 'string')
      return [
        `${name} is text, as written on a command line`,
        'Write interpreter, args and creates as text.',
      ];
  const unknown = Object.keys(p).filter(
    (k) => !(SCRIPT_PARAM_NAMES as readonly string[]).includes(k),
  );
  if (unknown.length)
    return [
      `A script step takes run_on, interpreter, args and creates, not ${unknown.join(', ')}: inputs reach the script as JSON in AFD_INPUT`,
      'Remove the other params; pass values as inputs.',
    ];
  return undefined;
}

/** Why a script path cannot be used, or undefined. */
export const scriptPathProblem = (ref: string): string | undefined => pathCheck(ref)?.[0];

/** Why the params cannot be used, or undefined. */
export const scriptParamsProblem = (params: unknown): string | undefined =>
  paramsCheck(params)?.[0];

/** Why the path or the params cannot be used and what to do about it, or undefined. */
export const scriptCheck = (ref: string, params: unknown): [string, string] | undefined =>
  pathCheck(ref) ?? paramsCheck(params);

/**
 * The program that runs the script on the controller when none is set: Ansible's own Python for
 * .py (present wherever Ansible runs, also in an execution environment), bash for .sh and .bash;
 * else the file itself, which then needs its executable bit and #! line.
 */
export function controllerInterpreter(ref: string): string | undefined {
  if (/\.py$/i.test(ref)) return '{{ ansible_playbook_python }}';
  if (/\.(sh|bash)$/i.test(ref)) return 'bash';
  return undefined;
}

/**
 * AFD-503: the same on the targets, where the `#!` line rules: a .py file without one was run by
 * `sh`, a syntax error at its first import. The file is looked at as the step runs, on the
 * controller; one that cannot be read there as text keeps running by itself.
 */
export function targetInterpreter(ref: string): string | undefined {
  if (!/\.py$/i.test(ref)) return undefined;
  const text = `lookup('ansible.builtin.file', afd_repo_root ~ ${jinjaValue(`/${scriptPath(ref)}`)}, errors='ignore')`;
  return `{{ '' if (${text} or '#!').startswith('#!') else 'python3' }}`;
}

/** A short description for the canvas: the path, and where it runs when not on the targets. */
export function scriptLabel(impl: Pick<ImplBinding, 'ref' | 'params'>): string {
  const where = scriptParams(impl).run_on === 'controller' ? ' · on the controller' : '';
  return `script ${scriptPath(impl.ref)}${where}`;
}
