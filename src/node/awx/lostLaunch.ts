// AFD-564: a launch AWX did not answer. AWX has no key that makes a second launch safe, so it is not
// sent again: what AWX shows is looked at, and the run says that nobody knows whether it started.
import { TIMEOUTS } from '../timeouts';
import { type AwxClient, AwxError } from './client';

export interface LaunchedTemplate {
  id: number;
  name: string;
  workflow: boolean;
}

const jobsOf = (t: LaunchedTemplate) =>
  t.workflow
    ? `/api/v2/workflow_job_templates/${t.id}/workflow_jobs/`
    : `/api/v2/job_templates/${t.id}/jobs/`;

/** Whether a failed launch may have started its job: AWX got it, or may have. */
export function maybeLaunched(e: unknown): e is AwxError {
  return e instanceof AwxError && (e.lost || (e.status ?? 0) >= 500);
}

/** The number of the template's newest job, read before a launch; undefined when AWX did not say. */
export async function newestJob(awx: AwxClient, t: LaunchedTemplate): Promise<number | undefined> {
  try {
    const page = await awx.get<{ results: { id: number }[] }>(
      `${jobsOf(t)}?order_by=-id&page_size=1`,
    );
    return page.results[0]?.id ?? 0;
  } catch {
    return undefined;
  }
}

/** Whether a job was launched with these values; AWX hides a password question's answer. */
function launchedWith(text: string, vars: Record<string, unknown>): boolean {
  try {
    const has = JSON.parse(text || '{}') as Record<string, unknown>;
    return Object.entries(vars).every(
      ([k, v]) => has[k] === '$encrypted$' || JSON.stringify(has[k]) === JSON.stringify(v),
    );
  } catch {
    return false;
  }
}

/** What to say of a launch without an answer, after a look at the template's jobs since then. */
export async function lostLaunchWords(
  awx: AwxClient,
  t: LaunchedTemplate,
  vars: Record<string, unknown>,
  /** `newestJob` before the launch. */
  before: number | undefined,
  why: string,
): Promise<string> {
  const kind = t.workflow ? 'workflow' : 'job';
  const page = `${awx.base}/#/templates/${kind === 'job' ? 'job' : 'workflow_job'}_template/${t.id}/jobs`;
  const unknown = `It is not known whether AWX started the ${kind}: ${why}.`;
  const look = `Look at the jobs of ${t.name} (${page}) before you launch again`;
  for (let i = 0; before !== undefined && i < 3; i++) {
    // AWX may still be starting it, or be restarting itself.
    await new Promise((r) => setTimeout(r, TIMEOUTS.awxPoll * (i + 1)));
    try {
      const { results } = await awx.get<{ results: { id: number; extra_vars?: string }[] }>(
        `${jobsOf(t)}?order_by=-id&page_size=20&id__gt=${before}`,
      );
      // Somebody else may launch the template with the same values: named, not taken as this run.
      const like = results.filter((j) => launchedWith(j.extra_vars ?? '', vars));
      if (like.length)
        return `${unknown} AWX shows ${kind} ${like.map((j) => `#${j.id}`).join(', ')} with the same inputs, started since then, so it probably did. ${look}.`;
    } catch {
      // Not back yet.
    }
  }
  return `${unknown} ${look}: it may be running.`;
}
