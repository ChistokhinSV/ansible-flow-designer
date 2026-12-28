// `vars_prompt` of the playbooks a flow runs: nobody can answer it in a run, and Ansible then gives
// the variable no value at all: a template wrote the word "None" on a device. Only an extra variable
// answers it (the run's inputs are), not the variables a step passes to its playbook.
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
import { parse } from 'yaml';
import { externalSteps } from '../../core/ai/runTools';
import type { FlowModel } from '../../core/flow/model';

const MOST = 200;
const isMap = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

/** The prompts of a playbook and of those it imports, without a default, each with its file. */
async function promptsOf(
  read: (path: string) => Promise<string | undefined>,
  path: string,
  seen: Set<string>,
): Promise<{ name: string; file: string }[]> {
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
  const out: { name: string; file: string }[] = [];
  for (const play of Array.isArray(plays) ? plays.filter(isMap) : []) {
    const next =
      play.import_playbook ??
      play['ansible.builtin.import_playbook'] ??
      play['ansible.legacy.import_playbook'];
    if (typeof next === 'string' && !next.includes('{{'))
      out.push(...(await promptsOf(read, posix.join(posix.dirname(file), next), seen)));
    for (const p of [play.vars_prompt].flat())
      if (isMap(p) && p.name !== undefined && (p.default ?? null) === null)
        out.push({ name: String(p.name), file });
  }
  return out;
}

/** Why a run with these inputs cannot start: a prompt nobody can answer; undefined: none. */
export async function unansweredPrompt(
  model: FlowModel,
  root: string,
  inputs: Record<string, unknown>,
  read = (path: string) => readFile(posix.join(root, path), 'utf8').catch(() => undefined),
): Promise<string | undefined> {
  const seen = new Set<string>();
  for (const step of externalSteps(model)) {
    if (step.kind !== 'playbook') continue;
    for (const p of await promptsOf(read, step.ref, seen))
      if ((inputs[p.name] ?? null) === null)
        return `${p.file} asks for ${p.name} when it starts (vars_prompt), and nobody can answer it in a run: give the flow an input ${p.name} with a value, or the prompt a default`;
  }
  return undefined;
}
