// `vars_prompt` of the playbooks a flow runs: nobody can answer it in a run, and Ansible then gives
// the variable no value at all: a template wrote the word "None" on a device. Only an extra variable
// answers it (the run's inputs are), not the variables a step passes to its playbook.
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { parse } from 'yaml';
import { externalSteps } from '../../core/ai/runTools';
import { type FlowModel, modelOf } from '../../core/flow/model';
import type { FlowDocument } from '../../core/flow/types';

const MOST = 200;
const isMap = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** The plays of a playbook and of those it imports, each with its file. */
async function playsOf(
  read: (path: string) => Promise<string | undefined>,
  path: string,
  seen: Set<string>,
): Promise<{ play: Record<string, unknown>; file: string }[]> {
  const file = posix.normalize(path);
  if (seen.has(file) || seen.size >= MOST) return [];
  seen.add(file);
  let plays: unknown;
  try {
    plays = parse((await read(file)) ?? '', { logLevel: 'silent', customTags: [] });
  } catch {
    // Ansible says what is wrong with it.
    return [];
  }
  const out: { play: Record<string, unknown>; file: string }[] = [];
  for (const play of Array.isArray(plays) ? plays.filter(isMap) : []) {
    const next =
      play.import_playbook ??
      play['ansible.builtin.import_playbook'] ??
      play['ansible.legacy.import_playbook'];
    if (typeof next === 'string' && !next.includes('{{'))
      out.push(...(await playsOf(read, posix.join(posix.dirname(file), next), seen)));
    out.push({ play, file });
  }
  return out;
}

const reader = (root: string) => (path: string) =>
  readFile(posix.join(root, path), 'utf8').catch(() => undefined);

/**
 * AFD-592: the hosts the playbooks of playbook steps name themselves, other than the controller:
 * they run there whatever hosts arrive.
 */
export async function playbookHosts(
  doc: FlowDocument,
  root: string,
  read = reader(root),
): Promise<{ target: string; nodes: string[] }[]> {
  const uses = new Map<string, Set<string>>();
  for (const step of externalSteps(modelOf(doc))) {
    if (step.kind !== 'playbook') continue;
    for (const { play } of await playsOf(read, step.ref, new Set())) {
      const target = [play.hosts ?? []].flat().map(String).join(',').trim();
      if (!target || target.includes('afd_hosts') || /^(localhost|127\.0\.0\.1|::1)$/.test(target))
        continue;
      uses.set(target, (uses.get(target) ?? new Set()).add(step.path));
    }
  }
  return [...uses].map(([target, nodes]) => ({ target, nodes: [...nodes] }));
}

/** Why a run with these inputs cannot start: a prompt nobody can answer; undefined: none. */
export async function unansweredPrompt(
  model: FlowModel,
  root: string,
  inputs: Record<string, unknown>,
  read = reader(root),
): Promise<string | undefined> {
  const seen = new Set<string>();
  for (const step of externalSteps(model)) {
    if (step.kind !== 'playbook') continue;
    for (const { play, file } of await playsOf(read, step.ref, seen))
      for (const p of [play.vars_prompt].flat())
        if (
          isMap(p) &&
          p.name !== undefined &&
          (p.default ?? null) === null &&
          (inputs[String(p.name)] ?? null) === null
        )
          return `${file} asks for ${p.name} when it starts (vars_prompt), and nobody can answer it in a run: give the flow an input ${p.name} with a value, or the prompt a default`;
  }
  return undefined;
}
