// AFD-396 (server ADR-0040 §3, D7): the schedules of an AWX template, from the API or an
// `awx export --schedules` file, and each one's rule (an iCalendar RRULE) as a cron line in its
// time zone, as one run at a time, or as the reason it cannot be said so. A rule cron cannot say
// exactly (every second week, the second Tuesday, the last ten runs, until a date) is reported,
// never guessed: a schedule that runs at other times than AWX's is worse than none.

import type { TemplateKind } from './api';
import { splitVars } from './launch';
import { type AwxExport, type AwxReader, varsOf } from './workflow';

export type ScheduleWhen =
  /** Five-field cron (minute hour day-of-month month day-of-week) in `timezone`. */
  | {
      cron: string;
      timezone: string /** The first run is not before this (local time). */;
      start: string;
    }
  /** One run, at `at` (local time, `YYYY-MM-DDTHH:MM:SS`) in `timezone`. */
  | { once: true; at: string; timezone: string }
  | { unsupported: string };

export interface ScheduleSource {
  name: string;
  description?: string;
  /** Turned on in AWX. */
  enabled: boolean;
  /** As AWX keeps it. */
  rrule: string;
  when: ScheduleWhen;
  /** The schedule's own variables, secret-looking ones left out (`secretVars`). */
  extraVars?: Record<string, unknown>;
  secretVars?: string[];
  limit?: string;
  /** What else it sets for its runs, in place of the template's; absent when nothing. */
  own?: ScheduleOwn;
}

/** The launch settings a schedule gives its runs, beside its variables and its limit (AFS-569). */
export interface ScheduleOwn {
  jobType?: 'run' | 'check';
  tags?: string;
  skipTags?: string;
  /** By name; `#5` when AWX gave its number only. */
  inventory?: string;
  branch?: string;
  environment?: string;
  /** What changes no target and no task, in words: `verbosity 2`, `diff mode on`. */
  other?: string[];
}

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const KNOWN = new Set([
  'FREQ',
  'INTERVAL',
  'BYDAY',
  'BYMONTHDAY',
  'BYMONTH',
  'BYHOUR',
  'BYMINUTE',
  'COUNT',
  'UNTIL',
  'WKST',
]);

const no = (unsupported: string): ScheduleWhen => ({ unsupported });
const pad = (n: number) => String(n).padStart(2, '0');

/** Whole numbers of a list (`1,15`), each within bounds; undefined when one is not. */
function numbers(text: string, min: number, max: number): number[] | undefined {
  const out = text.split(',').map((t) => (/^\d+$/.test(t) ? Number(t) : Number.NaN));
  return out.every((n) => n >= min && n <= max) ? out : undefined;
}

/** A minute or hour field: `every` units from `first` (a divisor of the cycle), or the list. */
function stepField(first: number, every: number, cycle: number): string | undefined {
  if (every === 1) return '*';
  if (cycle % every !== 0) return undefined;
  const from = first % every;
  return from === 0 ? `*/${every}` : `${from}-${cycle - 1}/${every}`;
}

/** An AWX schedule's rule as cron, one run, or the reason it is neither. */
export function scheduleFromRrule(rrule: string): ScheduleWhen {
  const parts = rrule.trim().split(/\s+/).filter(Boolean);
  let start: { date: string; time: [number, number, number]; weekday: number } | undefined;
  let timezone = 'UTC';
  const rules: string[] = [];
  for (const part of parts) {
    const dt = /^DTSTART(?:;TZID=([^:]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i.exec(
      part,
    );
    if (dt) {
      const [, tz, y, mo, d, h, mi, se] = dt as unknown as string[];
      timezone = tz ?? 'UTC';
      start = {
        date: `${y}-${mo}-${d}`,
        time: [Number(h), Number(mi), Number(se)],
        weekday: new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d))).getUTCDay(),
      };
    } else if (/^RRULE:/i.test(part)) rules.push(part.slice(6));
    else if (/^(EXRULE|EXDATE|RDATE)[:;]/i.test(part))
      return no('it adds or leaves out dates of its own (EXRULE, EXDATE or RDATE)');
    else return no(`a part of it is not read: ${part.slice(0, 40)}`);
  }
  if (!start) return no('it has no start (DTSTART)');
  const at = `${start.date}T${pad(start.time[0])}:${pad(start.time[1])}:${pad(start.time[2])}`;
  if (rules.length === 0) return { once: true, at, timezone };
  if (rules.length > 1) return no(`it has ${rules.length} rules`);
  const rule = new Map<string, string>();
  for (const kv of (rules[0] as string).split(';').filter(Boolean)) {
    const [k, v = ''] = kv.split('=');
    rule.set((k as string).toUpperCase(), v.toUpperCase());
  }
  for (const k of rule.keys()) if (!KNOWN.has(k)) return no(`cron cannot say ${k}`);
  const freq = rule.get('FREQ') ?? '';
  const interval = Number(rule.get('INTERVAL') ?? '1');
  if (!Number.isInteger(interval) || interval < 1) return no('its interval is not a whole number');
  const count = rule.get('COUNT');
  // AWX writes "run once" as one run of a rule (COUNT=1).
  if (count === '1') return { once: true, at, timezone };
  if (count) return no(`it ends after ${count} runs`);
  if (rule.has('UNTIL')) return no(`it ends on ${rule.get('UNTIL')}`);

  const [hour0, minute0] = start.time;
  let minute = String(minute0);
  let hour = String(hour0);
  let dom = '*';
  let month = '*';
  let dow = '*';
  const byHour = rule.get('BYHOUR');
  const byMinute = rule.get('BYMINUTE');
  if (byMinute) {
    if (!numbers(byMinute, 0, 59)) return no(`its minutes are not read: ${byMinute}`);
    minute = byMinute;
  }
  if (byHour) {
    if (!numbers(byHour, 0, 23)) return no(`its hours are not read: ${byHour}`);
    hour = byHour;
  }
  const byDay = rule.get('BYDAY');
  if (byDay) {
    const days = byDay.split(',');
    // "2TU", "-1FR": the nth weekday of a month or year.
    if (days.some((d) => !DAYS.includes(d)))
      return no(`cron cannot say the nth weekday (${byDay})`);
    dow = days.map((d) => DAYS.indexOf(d)).join(',');
  }
  const byMonthDay = rule.get('BYMONTHDAY');
  if (byMonthDay) {
    if (!numbers(byMonthDay, 1, 31))
      return no(`cron cannot say these days of the month (${byMonthDay})`);
    dom = byMonthDay;
  }
  const byMonth = rule.get('BYMONTH');
  if (byMonth) {
    if (!numbers(byMonth, 1, 12)) return no(`its months are not read: ${byMonth}`);
    month = byMonth;
  }
  // Cron runs on a day that matches either day field; the rule wants both.
  if (byDay && byMonthDay) return no('it names days of the week and of the month both');
  const every = (unit: string) => no(`every ${interval} ${unit}: cron cannot say it exactly`);

  switch (freq) {
    case 'MINUTELY': {
      if (byMinute || byHour) return no('a minutely rule with set hours or minutes');
      const m = stepField(minute0, interval, 60);
      if (!m) return every('minutes');
      minute = m;
      hour = '*';
      break;
    }
    case 'HOURLY': {
      if (byHour) return no('an hourly rule with set hours');
      const h = stepField(hour0, interval, 24);
      if (!h) return every('hours');
      hour = h;
      break;
    }
    case 'DAILY':
      if (interval > 1) return every('days');
      break;
    case 'WEEKLY':
      if (interval > 1) return every('weeks');
      if (!byDay) dow = String(start.weekday);
      break;
    case 'MONTHLY':
      if (interval > 1) return every('months');
      if (!byDay && !byMonthDay) dom = String(Number(start.date.slice(8)));
      break;
    case 'YEARLY':
      if (interval > 1) return every('years');
      if (!byDay && !byMonthDay) dom = String(Number(start.date.slice(8)));
      if (!byMonth) month = String(Number(start.date.slice(5, 7)));
      break;
    default:
      return no(`its frequency is not read: ${freq || 'none'}`);
  }
  return { cron: `${minute} ${hour} ${dom} ${month} ${dow}`, timezone, start: at };
}

interface ApiSchedule {
  name: string;
  description?: string;
  enabled?: boolean;
  rrule: string;
  extra_data?: unknown;
  limit?: string | null;
  unified_job_template?: number | { name?: string; type?: string } | null;
  job_type?: string | null;
  job_tags?: string | null;
  skip_tags?: string | null;
  inventory?: number | { name?: string } | null;
  scm_branch?: string | null;
  execution_environment?: number | { name?: string } | null;
  diff_mode?: boolean | null;
  verbosity?: number | null;
  forks?: number | null;
  job_slice_count?: number | null;
  timeout?: number | null;
  summary_fields?: { inventory?: { name?: string }; execution_environment?: { name?: string } };
}

/** What a schedule sets for its runs; undefined when it leaves all of it to the template. */
export function scheduleOwn(s: Omit<ApiSchedule, 'name' | 'rrule'>): ScheduleOwn | undefined {
  const named = (key: 'inventory' | 'execution_environment') => {
    const v = s[key];
    const name = s.summary_fields?.[key]?.name ?? (typeof v === 'object' ? v?.name : undefined);
    return name || (v ? `#${typeof v === 'object' ? '?' : v}` : undefined);
  };
  const other = [
    typeof s.diff_mode === 'boolean' && `diff mode ${s.diff_mode ? 'on' : 'off'}`,
    typeof s.verbosity === 'number' && `verbosity ${s.verbosity}`,
    typeof s.forks === 'number' && `forks ${s.forks}`,
    typeof s.job_slice_count === 'number' && `job slicing ${s.job_slice_count}`,
    typeof s.timeout === 'number' && `timeout ${s.timeout} s`,
  ].filter((w) => w !== false);
  const own = {
    jobType: s.job_type === 'check' || s.job_type === 'run' ? s.job_type : undefined,
    tags: s.job_tags?.trim(),
    skipTags: s.skip_tags?.trim(),
    inventory: named('inventory'),
    branch: s.scm_branch?.trim(),
    environment: named('execution_environment'),
    other: other.length ? other : undefined,
  };
  const set = Object.entries(own).filter(([, v]) => v);
  return set.length ? (Object.fromEntries(set) as ScheduleOwn) : undefined;
}

function scheduleOf(s: ApiSchedule): ScheduleSource {
  const { plain, secret } = splitVars(varsOf(s.extra_data));
  const own = scheduleOwn(s);
  return {
    name: s.name,
    ...(s.description?.trim() ? { description: s.description } : {}),
    enabled: s.enabled !== false,
    rrule: s.rrule,
    when: scheduleFromRrule(s.rrule ?? ''),
    ...(Object.keys(plain).length ? { extraVars: plain } : {}),
    ...(secret.length ? { secretVars: secret } : {}),
    ...(s.limit?.trim() ? { limit: s.limit } : {}),
    ...(own ? { own } : {}),
  };
}

const API_KIND: Record<TemplateKind, string> = {
  job: 'job_templates',
  workflow: 'workflow_job_templates',
};

/** A template's schedules, read through the AWX API. */
export async function schedulesFromApi(
  reader: AwxReader,
  kind: TemplateKind,
  id: number,
): Promise<ScheduleSource[]> {
  const list = await reader.all<ApiSchedule>(`/api/v2/${API_KIND[kind]}/${id}/schedules/`);
  return list.map(scheduleOf);
}

const EXPORT_TYPE: Record<TemplateKind, string> = {
  job: 'job_template',
  workflow: 'workflow_job_template',
};

/**
 * A template's schedules in an export file, by the template's name: under the template
 * (`related.schedules`, as awxkit writes them) or in the file's own `schedules` list, naming it.
 * `kind` tells a job template from a workflow of the same name.
 */
export function schedulesFromExport(
  data: AwxExport & { schedules?: ApiSchedule[] },
  name: string,
  kind?: TemplateKind,
): ScheduleSource[] {
  const owners = [
    ...(kind !== 'workflow' ? (data.job_templates ?? []) : []),
    ...(kind !== 'job' ? (data.workflow_job_templates ?? []) : []),
  ] as { name: string; related?: { schedules?: ApiSchedule[] } }[];
  const nested = owners.filter((t) => t?.name === name).flatMap((t) => t.related?.schedules ?? []);
  const listed = (data.schedules ?? []).filter((s) => {
    const owner = s.unified_job_template;
    return (
      !!owner &&
      typeof owner === 'object' &&
      owner.name === name &&
      (!kind || !owner.type || owner.type === EXPORT_TYPE[kind])
    );
  });
  const seen = new Set<string>();
  return [...nested, ...listed]
    .filter((s) => s && typeof s.rrule === 'string')
    .filter((s) => !seen.has(s.name) && !!seen.add(s.name))
    .map(scheduleOf);
}
