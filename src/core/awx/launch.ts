// AFD-396 (server ADR-0040 §3, D8): what an AWX template runs with, for a host that makes a launch
// configuration of it: the inventory and the credentials by name (AWX never gives a secret, so
// none is copied), the limit, the extra variables without the secret-looking ones, and the
// execution environment's image. The same for a template read through the API and one of an
// export file: both are a `WorkflowSource` first.
import type { GitState } from '../drift/types';
import { isSecret } from '../import/secrets';
import { secretName } from '../inventory/edit';
import type { WorkflowSource } from './workflow';

export interface LaunchSettings {
  /** The AWX inventory, by name: a host maps it to a file of the repository. */
  inventory?: string;
  /** Each AWX credential by name and type (AWX's `kind`: ssh, net, vault, …), once each. */
  credentials: { name: string; type?: string }[];
  limit?: string;
  /** The extra variables that can be copied. */
  extraVars: Record<string, unknown>;
  /** Names of extra variables left out: the name looks secret, or the value is encrypted. */
  secretVars: string[];
  /** The execution environment's name and image, when the template's steps agree on one. */
  executionEnvironment?: string;
  image?: string;
  /** What could not be said one to one, in words. */
  notes: string[];
}

/**
 * Variables split for copying: plain ones, and the names of those left out because the name
 * looks secret (the import's rule and the inventory's) or the value is encrypted.
 */
export function splitVars(vars: Record<string, unknown> | undefined): {
  plain: Record<string, unknown>;
  secret: string[];
} {
  const plain: Record<string, unknown> = {};
  const secret: string[] = [];
  for (const [k, v] of Object.entries(vars ?? {}))
    if (isSecret(k, v) || secretName(k)) secret.push(k);
    else plain[k] = v;
  return { plain, secret };
}

/** The launch settings of a template, from `jobTemplateFromApi`, `workflowFromApi` or the export's. */
export function launchSettingsOf(source: WorkflowSource): LaunchSettings {
  const jobs: NonNullable<WorkflowSource['nodes'][number]['job']>[] = [];
  const walk = (w: WorkflowSource) => {
    for (const n of w.nodes) {
      if (n.job) jobs.push(n.job);
      if (n.workflow) walk(n.workflow);
    }
  };
  walk(source);
  const credentials = new Map<string, { name: string; type?: string }>();
  for (const j of jobs)
    for (const c of j.credentials)
      if (!credentials.has(c.name))
        credentials.set(c.name, { name: c.name, ...(c.kind ? { type: c.kind } : {}) });
  const notes: string[] = [];
  const environments = new Map<string, string | undefined>();
  for (const j of jobs)
    if (j.executionEnvironment)
      environments.set(j.executionEnvironment, j.executionEnvironmentImage);
  const [only] = environments;
  if (environments.size > 1)
    notes.push(
      `Its steps use ${environments.size} execution environments (${[...environments.keys()].join(', ')}): pick one image.`,
    );
  else if (jobs.length && environments.size === 0)
    notes.push(
      'It names no execution environment: AWX takes the organization’s or its default one.',
    );
  else if (only && !only[1])
    notes.push(`The image of the execution environment ${only[0]} is not known here.`);
  const { plain, secret } = splitVars(source.extraVars);
  if (secret.length)
    notes.push(`Left out of the start values, as secret-looking: ${secret.join(', ')}.`);
  return {
    ...(source.inventory ? { inventory: source.inventory } : {}),
    credentials: [...credentials.values()],
    ...(source.limit ? { limit: source.limit } : {}),
    extraVars: plain,
    secretVars: secret,
    ...(environments.size === 1 && only ? { executionEnvironment: only[0] } : {}),
    ...(environments.size === 1 && only?.[1] ? { image: only[1] } : {}),
    notes,
  };
}

/**
 * AFD-405: the Launch in AWX confirmation's line on the code AWX runs: the last pushed commit. It
 * asks for a push only when something is not pushed (or Git cannot tell). AFD-406: pushed to the
 * branch's upstream promises nothing: AWX's project may use another remote.
 */
export function commitLine(git: GitState | undefined): string {
  if (git?.dirty.length)
    return `Uncommitted changes: ${git.dirty.slice(0, 4).join(', ')}. AWX runs the last pushed commit.`;
  const commit = `Commit: ${git?.commit ?? 'unknown'}.`;
  return git?.ahead === 0
    ? `${commit} Pushed to its upstream: AWX runs what its project's remote has.`
    : `${commit} Push it so AWX runs the same code.`;
}
