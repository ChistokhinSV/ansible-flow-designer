// AFD-396 (server ADR-0040 §3, D9): where an AWX or Ansible Automation Platform answers, and its
// job and workflow templates a page at a time. AAP 2.5 and later put the controller's API under
// /api/controller/v2/ behind the platform gateway; AWX and older AAP answer at /api/v2/. The
// readers of this folder ask for /api/v2/ paths; `onApiBase` sends them where the API is. Pure:
// AWX is read through `AwxReader`, which AwxClient (and a server's own reader) satisfies.
import type { AwxReader } from './workflow';

/** The paths an AWX API is tried at, in order. */
export const API_BASES = ['/api/v2/', '/api/controller/v2/'] as const;
export type ApiBase = (typeof API_BASES)[number];

const V2 = '/api/v2/';

export interface FoundApi {
  /** Where the API answered. */
  base: ApiBase;
  /** AWX's version, as its ping says it ("24.6.1"; AAP says its controller's). */
  version?: string;
}

/**
 * Where the API is: /api/v2/ first, then /api/controller/v2/ (AAP 2.5 and later). A base counts
 * only when its `ping/` answers as AWX does (a JSON object with `version`): a gateway's web page
 * at an unknown path is not an API. Throws, naming both, when neither answers.
 */
export async function findApiBase(reader: Pick<AwxReader, 'get'>): Promise<FoundApi> {
  const why: string[] = [];
  for (const base of API_BASES) {
    try {
      const ping = await reader.get<unknown>(`${base}ping/`);
      if (
        ping &&
        typeof ping === 'object' &&
        typeof (ping as { version?: unknown }).version === 'string'
      )
        return { base, version: (ping as { version: string }).version };
      why.push(`${base}: not an AWX answer`);
    } catch (e) {
      why.push(`${base}: ${(e as Error).message}`);
    }
  }
  throw new Error(`No AWX API answered (${why.join('; ')})`);
}

/** A reader that sends the /api/v2/ paths of this folder's readers to `base`. */
export function onApiBase(reader: AwxReader, base: string): AwxReader {
  if (base === V2) return reader;
  const to = (path: string) => (path.startsWith(V2) ? `${base}${path.slice(V2.length)}` : path);
  return {
    get: <T>(path: string) => reader.get<T>(to(path)),
    all: <T>(path: string) => reader.all<T>(to(path)),
  };
}

export type TemplateKind = 'job' | 'workflow';

/** One job or workflow template, as a list of templates shows it. */
export interface TemplateRow {
  kind: TemplateKind;
  id: number;
  name: string;
  description?: string;
  /** A job template's playbook. */
  playbook?: string;
  /** A workflow's nodes; absent when not counted (`steps: false`). */
  steps?: number;
  /** Its survey is turned on. */
  survey: boolean;
  /** How many schedules start it. */
  schedules: number;
}

export interface TemplatePage {
  templates: TemplateRow[];
  /** Templates that match, on every page. */
  count: number;
  /** This page, from 1. */
  page: number;
  /** The next page, when there is one. */
  next?: number;
}

export interface ListTemplatesOptions {
  /** AWX's own search (`?search=`): names and descriptions. */
  search?: string;
  /** Only the template of exactly this name. */
  name?: string;
  /** From 1 (default 1). */
  page?: number;
  /** Templates per page (default 25, at most 200). */
  pageSize?: number;
  /** Count each workflow's nodes (one request per workflow on the page). Default true. */
  steps?: boolean;
}

interface ApiTemplate {
  id: number;
  type: string;
  name: string;
  description?: string;
  playbook?: string;
  survey_enabled?: boolean;
}

const KIND: Record<string, TemplateKind> = {
  job_template: 'job',
  workflow_job_template: 'workflow',
};

/**
 * One page of the job and workflow templates the token reaches, by name, with each one's survey
 * and schedule count (one request for the page's schedules). `reader` asks for /api/v2/ paths:
 * pass `onApiBase(reader, base)` for AAP 2.5.
 */
export async function listTemplates(
  reader: AwxReader,
  options: ListTemplatesOptions = {},
): Promise<TemplatePage> {
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const size = Math.min(200, Math.max(1, Math.floor(options.pageSize ?? 25)));
  const query = new URLSearchParams({
    type: 'job_template,workflow_job_template',
    order_by: 'name',
    page: String(page),
    page_size: String(size),
  });
  if (options.search) query.set('search', options.search);
  if (options.name) query.set('name', options.name);
  const answer = await reader.get<{
    count?: number;
    next?: string | null;
    results?: ApiTemplate[];
  }>(`${V2}unified_job_templates/?${query}`);
  const rows = (answer.results ?? []).filter((t) => KIND[t.type]);
  const ids = rows.map((t) => t.id);
  const schedules = new Map<number, number>();
  if (ids.length) {
    const list = await reader.all<{ unified_job_template?: number }>(
      `${V2}schedules/?unified_job_template__in=${ids.join(',')}`,
    );
    for (const s of list)
      if (typeof s.unified_job_template === 'number')
        schedules.set(s.unified_job_template, (schedules.get(s.unified_job_template) ?? 0) + 1);
  }
  const templates: TemplateRow[] = [];
  for (const t of rows) {
    const kind = KIND[t.type] as TemplateKind;
    const row: TemplateRow = {
      kind,
      id: t.id,
      name: t.name,
      ...(t.description?.trim() ? { description: t.description } : {}),
      ...(kind === 'job' && t.playbook ? { playbook: t.playbook } : {}),
      survey: !!t.survey_enabled,
      schedules: schedules.get(t.id) ?? 0,
    };
    if (kind === 'workflow' && options.steps !== false) {
      const nodes = await reader.get<{ count?: number }>(
        `${V2}workflow_job_templates/${t.id}/workflow_nodes/?page_size=1`,
      );
      row.steps = nodes.count ?? 0;
    }
    templates.push(row);
  }
  return {
    templates,
    count: answer.count ?? templates.length,
    page,
    ...(answer.next ? { next: page + 1 } : {}),
  };
}

/** Every page of `listTemplates`, for a host that shows them all at once (VS Code's pick). */
export async function allTemplates(
  reader: AwxReader,
  options: Omit<ListTemplatesOptions, 'page'> = {},
): Promise<TemplateRow[]> {
  const out: TemplateRow[] = [];
  let page: number | undefined = 1;
  // 500 pages of 200 is more than any AWX holds; a `next` that never ends stops here.
  for (let n = 0; page && n < 500; n++) {
    const got: TemplatePage = await listTemplates(reader, { pageSize: 200, ...options, page });
    out.push(...got.templates);
    page = got.next;
  }
  return out;
}
