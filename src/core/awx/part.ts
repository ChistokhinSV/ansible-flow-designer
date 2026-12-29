import type { JobPart } from './workflow';

/** What AWX runs of a job, in words, when that is not its whole playbook for real. */
export function partWords(part: JobPart): string[] {
  const list = (tags: string | undefined) =>
    (tags ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  const tags = list(part.tags);
  const skip = list(part.skipTags);
  return [
    ...(part.check ? ['as a check that changes nothing (--check)'] : []),
    ...(tags.length && !tags.includes('all')
      ? [`with only the tasks tagged ${tags.join(', ')}`]
      : []),
    ...(skip.length ? [`without the tasks tagged ${skip.join(', ')}`] : []),
    ...(part.startAt ? [`from the task "${part.startAt}" on`] : []),
  ];
}
