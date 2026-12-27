// AFD-494: what a module step names, checked without a catalog: Ansible's own modules are known, so
// a mistyped one is said before the run, which would otherwise end before its first step. What a
// collection holds only the environment's catalog can tell (node/catalog/bindingCheck).
import { BUILTIN_MODULES } from '../import/builtins';
import { disabledBy } from './disabled';
import type { FlowModel } from './model';
import type { ImplBinding, Ulid } from './types';

export interface ModuleProblem {
  code: 'module-cannot-run' | 'module-unknown';
  severity: 'error' | 'warning';
  problem: string;
  fix: string;
}

const NAME = /^(?:ansible\.(builtin|legacy)\.)?([a-z0-9_]+)$/;
/** Names ansible.builtin answers to beside its listed modules. */
const ALSO = new Set(['yum', 'async_wrapper', 'normal']);

/** Whether one letter more, less, wrong or swapped with its neighbour makes `a` into `b`. */
function oneSlip(a: string, b: string): boolean {
  if (a === b) return true;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return (
    x.slice(1) === y.slice(1) ||
    x.slice(1) === y ||
    x === y.slice(1) ||
    (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2))
  );
}

/** What is wrong with the module a step runs, as far as the name says. */
export function moduleProblem(impl: ImplBinding | null | undefined): ModuleProblem | undefined {
  if (impl?.kind !== 'module' || typeof impl.ref !== 'string') return undefined;
  const [, space, short = ''] = NAME.exec(impl.ref.trim()) ?? [];
  if (!short) return undefined;
  const cannot = (problem: string, fix: string): ModuleProblem => ({
    code: 'module-cannot-run',
    severity: 'error',
    problem,
    fix,
  });
  // Tried in ansible-core 2.21: the first two end the run before its first step, the last fails
  // every host. import_role, import_tasks and include_tasks run.
  if (short === 'include_role')
    return cannot(
      `${impl.ref} cannot run as a module step: Ansible refuses the whole flow before its first step`,
      'Bind the role itself: kind role, ref the name of the role, its variables as parameters.',
    );
  if (short === 'include')
    return cannot(
      `${impl.ref} was removed from Ansible: it refuses the whole flow before its first step`,
      'Use ansible.builtin.include_tasks for a task file.',
    );
  if (short === 'import_playbook')
    return cannot(
      `${impl.ref} cannot run as a module step: it fails on every host`,
      'Bind the playbook itself: kind playbook, ref its path in the repository.',
    );
  if (BUILTIN_MODULES.has(short) || ALSO.has(short)) return undefined;
  const near = [...BUILTIN_MODULES].find((m) => short.length > 2 && oneSlip(short, m));
  // A short name may be a module of the repository or of a collection: only a likely slip is said.
  if (space !== 'builtin' && !near) return undefined;
  return {
    code: 'module-unknown',
    severity: 'warning',
    problem: `${impl.ref} is not one of Ansible's own modules${near ? ` (did you mean ansible.builtin.${near}?)` : ''}: where the environment has no such module, the run ends before its first step`,
    fix: near
      ? `Bind ansible.builtin.${near}, or write the full name of the module you mean.`
      : 'Write the full name with its collection, such as community.docker.docker_container.',
  };
}

/** What is wrong with the modules a run would load, a line a step: `stops` ends it at once. */
export function moduleProblems(model: FlowModel): { stops: string[]; doubts: string[] } {
  const out = { stops: [] as string[], doubts: [] as string[] };
  for (const { node } of model.nodes.values()) {
    const p = nodeModuleProblem(model, node.id);
    if (p)
      out[p.severity === 'error' ? 'stops' : 'doubts'].push(
        `"${node.title}": ${p.problem}. ${p.fix}`,
      );
  }
  return out;
}

/** The same for a node of a flow; a disabled step is not generated, so nothing is wrong with it. */
export function nodeModuleProblem(model: FlowModel, id: Ulid): ModuleProblem | undefined {
  const problem = moduleProblem(model.nodes.get(id)?.node.impl);
  return problem && !disabledBy(model, id) ? problem : undefined;
}
