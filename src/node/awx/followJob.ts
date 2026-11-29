// Following one AWX job until it ends and its events are stored (M7). Used by a launch, and by
// AFD-399 for a job launched before a reload: its events are all in AWX, so it is read again from
// the first one.
import { type AwxJob, type AwxJobEvent, FINISHED } from '../../core/awx/types';
import { TIMEOUTS } from '../timeouts';
import { type AwxClient, StoppedFollowing } from './client';

/** The job as last read and its events so far, in counter order; changed in place. */
export interface FollowedJob {
  job: AwxJob;
  events: AwxJobEvent[];
}

/**
 * Polls the job until it finished and AWX stored its events. Returns undefined when it ended,
 * `StoppedFollowing` when `stop` said so, or the error when AWX could not be read (a dropped
 * tunnel, a restarting AWX): the last state is kept.
 */
export async function followJob(
  awx: AwxClient,
  followed: FollowedJob,
  options: {
    stop: () => 'cancelled' | 'timeout' | undefined;
    /** New events came. */
    changed(): void;
  },
): Promise<StoppedFollowing | Error | undefined> {
  const id = followed.job.id;
  let ended: number | undefined;
  for (;;) {
    await new Promise((r) => setTimeout(r, TIMEOUTS.awxPoll));
    const why = options.stop();
    if (why) return new StoppedFollowing('job', id, awx.jobUrl(id), why === 'timeout');
    try {
      followed.job = await awx.job(id);
      const fresh = await awx.events(id, followed.events.at(-1)?.counter ?? 0);
      followed.events.push(...fresh);
      const finished = FINISHED.has(followed.job.status);
      if (finished) ended ??= Date.now();
      const complete = (followed.job as AwxJob & { event_processing_finished?: boolean })
        .event_processing_finished;
      if (finished && (complete || Date.now() - (ended ?? 0) > TIMEOUTS.awxEventsGrace)) break;
      if (fresh.length > 0) options.changed();
    } catch (e) {
      return e as Error;
    }
  }
  // AWX stores a running job's events out of counter order, so polling `counter__gt` can skip
  // one that lands late: read them all once more now that the job ended.
  try {
    followed.events.splice(0, followed.events.length, ...(await awx.events(id, 0)));
  } catch {
    // Keep what was polled; the summary may then miss a late event.
  }
  return undefined;
}
