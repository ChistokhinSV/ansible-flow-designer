// A client of Ansible Flow Server (AFD-276): the routes the extension's server target uses, as
// the designer's contract with the server names them (contract/server-api.json, AFD-280).
// node:http(s) rather than fetch so TLS verification can be turned off for a lab server, as the
// AWX client does; the token travels only in the Authorization header, to the configured server.

import { randomUUID } from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import type { LibrarySubflow } from '../../core/flow/library';
import type { FlowNode } from '../../core/flow/types';
import type { ApprovalEvidence } from '../../core/protocol';
import type {
  FailureFilters,
  InspectAnswer,
  InspectArgs,
  InspectOp,
  PointSpec,
  StepCommand,
} from '../../core/run/step';
import { cleartextTo } from '../awx/client';
import { mayBeSent } from '../requestSent';
import { TIMEOUTS } from '../timeouts';

export class RunnerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** The server's error code (`not_found`, `read_only_token`, …). */
    readonly code?: string,
    /** A launch's problems, by field. */
    readonly problems?: { field?: string; message: string }[],
    /** AFD-564: the request may have reached the server, and its answer did not come. */
    readonly lost = false,
  ) {
    super(message);
    this.name = 'RunnerError';
  }
}

export interface RunnerMeta {
  name: string;
  version: string;
  api: string;
  designer: { version: string; format: number; formats?: number[]; bundle?: string };
  features?: string[];
}

export interface RunnerProject {
  id: string;
  key: string;
  name: string;
  gitPath: string;
  gitRef: string;
  commit?: string;
}

/**
 * One way of running a flow on the server: which inventory, credentials and image, who may run
 * it, what they are asked. The server called it a launch configuration before its 1.4 (AFD-461);
 * the names in this code keep "config".
 */
export interface RunnerConfig {
  id: string;
  name: string;
  flowFile: string;
  mode: 'check' | 'real';
  inventory?: string;
  gitRef?: string;
  commit?: string;
}

/** What a new operation is made of; the server fills in the rest. */
export interface NewRunnerConfig {
  name: string;
  flowFile: string;
  mode: 'check' | 'real';
  inventory?: string;
  credentials?: string[];
}

/** What the server offers for a first configuration (its first-check offer; AFD-441). */
export interface RunnerConfigOffer {
  inventories: string[];
  /** The inventory ansible.cfg names: what a configuration without one runs with. */
  cfgInventory?: string;
  credentials: { id: string; name: string; kind: string }[];
}

/** What a launch would run (the server's PreparedLaunch, without its inputs). */
export interface RunnerLaunch {
  commit: string;
  ref?: string;
  flow: { file: string; key: string; name: string; version: number };
  mode: 'check' | 'real';
  inventory?: string;
  targets: string[];
}

/** AFD-473: a check's answer: what a launch would run, and the fingerprint of its plan. */
export interface RunnerCheck {
  launch: RunnerLaunch;
  /** Sent back with a real launch of the same body: it runs only this plan (409 when it moved). */
  expect?: string;
}

export interface RunnerRun {
  id: string;
  number: number;
  project: string;
  commit: string;
  flow: { file: string; key: string; name: string };
  mode: 'check' | 'real';
  state: 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'lost';
  error?: string;
  endedAt?: string;
  /** AFD-282: a check run of someone's unpushed work. */
  dev?: true;
  /** AFD-446: who launched it: only they (or an admin) drive and inspect a debug run. */
  requestedBy?: { login?: string; name?: string };
}

/** AFD-446: what a launch's `step` asks for: a step-by-step run, a debug run with `debug`. */
export interface StepAsk {
  /** Pause before every step; the server's default when no point is named. */
  every?: boolean;
  points?: PointSpec[];
  debug?: boolean;
  failures?: FailureFilters;
}

/** AFD-446: a run as it happens (the server's run event stream). */
export type RunEvent =
  | { type: 'run'; run: RunnerRun }
  | { type: 'view'; view: Record<string, unknown> }
  | { type: 'end'; state?: string }
  /** The stream is gone for good: the token is refused, or the run is not there. */
  | { type: 'gone'; status?: number };

export interface RunnerGate {
  node: { id: string; key: string; title: string };
  status: string;
  mayDecide: boolean;
  why?: string;
  /** The run's hosts that did not get to it (servers from 2.0). */
  notHere?: { name: string; words: string; reason?: string }[];
  /** AFD-473: what its deciders weigh (servers with approval evidence). */
  evidence?: ApprovalEvidence;
}

export interface LaunchRequest {
  mode?: 'check' | 'real';
  /** AFD-282: a dev bundle's id: the server runs its commit, in check mode. */
  dev?: string;
  limit?: string;
  /** The flow's inputs as typed text, by name. */
  inputs?: Record<string, string>;
  /** AFD-438: a dev run only: the server environment (its id) and the inventory (a path) it uses. */
  environment?: string;
  inventory?: string;
  /** AFD-446: run it step by step (a debug run with `debug`). */
  step?: StepAsk;
  /** AFD-473: the `expect` of a check of the same body: the launch runs only that plan. */
  expect?: string;
}

/** AFD-438: an execution environment of a workspace, as much as the designer uses of it. */
export interface RunnerEnvironment {
  id: string;
  name: string;
  kind: 'spec' | 'image';
  /** The image a run on the server gets now. */
  current?: string;
  /** The image as this machine pulls it, or why it cannot. */
  pull?: { image?: string; why?: string };
  catalog?: { ansibleCore?: string; collections?: Record<string, string> };
}

/** AFD-438: the collections whose plugin docs the server read from an environment's image. */
export interface RunnerEnvCatalog {
  state: 'ready' | 'loading' | 'error';
  image?: string;
  error?: string;
  collections?: { name: string; version: string }[];
}

/** AFD-446: a library project of the server; `mayWrite`: this token may save a subflow to it. */
export interface RunnerLibraryProject {
  workspace: string;
  project: string;
  name: string;
  mayWrite?: boolean;
}

/** AFD-446: a subflow of the flow sent, to save to a library project. */
export interface LibrarySaveRequest {
  flow: string;
  file: string;
  /** What this side calls where the flow is (the folder's name). */
  source?: string;
  node: string;
  /** `<workspace>/<project>`. */
  library: string;
  key?: string;
  name?: string;
  replace?: boolean;
  /** Copy what the steps run, from `files`, where the library lacks it. */
  copy?: boolean;
  files?: { path: string; base64: string; executable?: boolean }[];
}

/** AFD-446: what a save would do; nothing is saved. */
export interface LibraryPlan {
  library: string;
  file: string;
  key: string;
  name: string;
  version: number;
  taken?: { version: number; by?: string; at?: string };
  needs: {
    step: string;
    title: string;
    kind: 'playbook' | 'role' | 'file';
    path: string;
    missing: boolean;
  }[];
}

export interface LibrarySaved {
  library: {
    project: string;
    file: string;
    commit: string;
    from: string;
    version: number;
    copied?: number;
  };
  /** What makes the step here the library's copy (`adoptReference`). */
  adopt?: { design: string; source: FlowNode };
}

/** AFD-461: the feature a server names in its `meta` when its routes speak of operations. */
export const OPERATIONS = 'operations';

/**
 * AFD-473 (the server's ADR-0044): the REST API this client speaks. It reads `GET /api/meta`
 * before anything else and talks to a server only when that names v2; it never falls back to v1.
 */
export const RUNNER_API = 'v2';
/** Where the routes of that API are. */
const API = `/api/${RUNNER_API}`;
/** How long what `/api/meta` said is trusted before it is read again. */
const META_TTL_MS = 60_000;

/** AFD-564: the error code of a launch nobody answered: the run may have started. */
export const UNKNOWN_START = 'unknown_start';

/** The error code of a server that does not speak this client's API. */
export const OLD_SERVER = 'server_too_old';

/** Why this client and the server do not fit for a flow in `format`, or undefined. */
export function incompatible(meta: RunnerMeta, format: number): string | undefined {
  if (meta.name !== 'Ansible Flow Server') return 'The address is not an Ansible Flow Server';
  if (meta.api !== RUNNER_API)
    return `The server speaks API ${meta.api}; this extension speaks ${RUNNER_API}: update the one that is older`;
  // AFD-461: the server renamed launch configurations to operations and dropped the old routes
  // (its 1.4). An older one would answer 404 to every call here: say what to do instead.
  if (!(meta.features ?? []).includes(OPERATIONS))
    return `Ansible Flow Server ${meta.version} is older than this extension runs flows on: it needs a server with operations (1.4 or newer). Update the server, or install the extension version that goes with it`;
  const formats = meta.designer.formats ?? [meta.designer.format];
  if (!formats.includes(format))
    return `The flow is in format ${format}; the server (${meta.version}) reads formats ${formats.join(', ')}: upgrade the server`;
  return undefined;
}

/** AFD-284: what happened to which flows between two commits, and who did it. */
export interface RunnerChanges {
  from: string;
  to: string;
  flows: {
    file: string;
    change: 'added' | 'changed' | 'removed';
    authors: string[];
    at?: string;
    commit?: string;
  }[];
}

/** AFD-284: where the project's branch is (`commit`), and each time it moves (`moved`). */
export type ProjectEvent =
  | { type: 'commit'; commit: string | null }
  | { type: 'moved'; from?: string; to: string };

export interface RunnerOptions {
  verifyTls?: boolean;
  /** Send the token over plain http to another machine (a lab only). */
  allowHttp?: boolean;
  timeoutMs?: number;
}

const MAX_BODY = 32 * 1024 * 1024;
const enc = encodeURIComponent;

export class RunnerClient {
  readonly base: string;
  private readonly origin: string;
  /** What `/api/meta` said, and when it was asked: every call waits on it. */
  private known?: { at: number; meta: Promise<RunnerMeta> };

  constructor(
    url: string,
    private readonly token: string,
    private readonly options: RunnerOptions = {},
  ) {
    this.base = url.replace(/\/+$/, '');
    this.origin = new URL(this.base).origin;
  }

  /** A run's page on the server. */
  runUrl(id: string): string {
    return `${this.base}/runs/${enc(id)}`;
  }

  /** Refuses a URL the token must not go to: another origin, or plain http without consent. */
  private guard(url: URL): RunnerError | undefined {
    if (url.origin !== this.origin)
      return new RunnerError(`Not sending the token to ${url.origin}`);
    if (cleartextTo(url) && !this.options.allowHttp)
      return new RunnerError(
        `Not sending the token unencrypted to ${url.origin}: use an https address, or turn on afd.runner.allowHttp in your user settings (a lab server only)`,
      );
    return undefined;
  }

  /**
   * AFD-284: follows a project's event stream (server-sent events) until `stop` is called, going
   * back after a dropped connection (5 s, then up to a minute between tries). `commit` comes at
   * once and after each reconnect, so a move missed while away is noticed.
   */
  follow(project: string, onEvent: (e: ProjectEvent) => void): () => void {
    return this.stream(
      () => `${API}/projects/${enc(project)}/events`,
      (type, data) => {
        if (type !== 'commit' && type !== 'moved') return;
        onEvent({ type, ...(data as object) } as ProjectEvent);
      },
    );
  }

  /**
   * AFD-446: follows a run as it happens until `stop` is called or the run ends: its record, the
   * designer's view of it (with the pause it waits at), and its end. Goes back after a dropped
   * connection, from the output it had, so a long run's output is not sent again.
   */
  watch(run: string, onEvent: (e: RunEvent) => void): () => void {
    let next: number | undefined;
    const stop = this.stream(
      () => `${API}/runs/${enc(run)}/events${next === undefined ? '' : `?from=${next}`}`,
      (type, data) => {
        if (type === 'output') next = (data as { next?: number }).next ?? next;
        else if (type === 'run') onEvent({ type, run: data as RunnerRun });
        else if (type === 'view') onEvent({ type, view: data as Record<string, unknown> });
        else if (type === 'end') {
          stop();
          onEvent({ type, state: (data as { state?: string }).state });
        }
      },
      (status) => onEvent({ type: 'gone', status }),
    );
    return stop;
  }

  /**
   * A server-sent event stream, read until `stop` is called: each event's name and JSON data.
   * Goes back after a dropped connection (5 s, then up to a minute between tries); a token the
   * server refuses or a thing gone ends it (`gone`), since trying again changes nothing.
   */
  private stream(
    path: () => string,
    onEvent: (type: string, data: unknown) => void,
    gone?: (status?: number) => void,
  ): () => void {
    let stopped = false;
    let req: http.ClientRequest | undefined;
    let retry: NodeJS.Timeout | undefined;
    let wait = 5_000;
    const again = () => {
      if (stopped) return;
      clearTimeout(retry);
      retry = setTimeout(connect, wait);
      wait = Math.min(wait * 2, 60_000);
    };
    const connect = () => {
      if (stopped) return;
      // AFD-473: no stream from a server that does not speak v2; asked again on a reconnect.
      this.meta().then(open, (e: unknown) => {
        if (stopped) return;
        if (e instanceof RunnerError && e.code === OLD_SERVER) {
          stopped = true;
          gone?.(e.status);
          return;
        }
        again();
      });
    };
    const open = () => {
      if (stopped) return;
      const url = new URL(`${this.base}${path()}`);
      if (this.guard(url)) return;
      const lib = url.protocol === 'https:' ? https : http;
      req = lib.request(
        url,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${this.token}`, Accept: 'text/event-stream' },
          ...(url.protocol === 'https:'
            ? { rejectUnauthorized: this.options.verifyTls !== false }
            : {}),
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 404) {
              stopped = true;
              gone?.(res.statusCode);
              return;
            }
            again();
            return;
          }
          wait = 5_000;
          res.setEncoding('utf8');
          let buffer = '';
          res.on('data', (chunk: string) => {
            buffer += chunk;
            for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
              const block = buffer.slice(0, at);
              buffer = buffer.slice(at + 2);
              const type = /^event: (.*)$/m.exec(block)?.[1];
              const data = /^data: (.*)$/m.exec(block)?.[1];
              if (!type || !data || stopped) continue;
              let json: unknown;
              try {
                json = JSON.parse(data);
              } catch {
                // A line it cannot read: the next event says where things are.
                continue;
              }
              onEvent(type, json);
            }
          });
          res.on('end', again);
          res.on('error', again);
        },
      );
      req.on('error', again);
      req.end();
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      req?.destroy();
    };
  }

  /** The answer's body as text, and its status. */
  private send(
    method: string,
    path: string,
    body?: unknown,
    /** A body sent as it is, with its content type (a git bundle). */
    raw?: { bytes: Buffer; type: string },
    extra: Record<string, string> = {},
  ): Promise<{ status: number; text: string }> {
    const url = new URL(`${this.base}${path}`);
    const refused = this.guard(url);
    if (refused) return Promise.reject(refused);
    const lib = url.protocol === 'https:' ? https : http;
    const data = raw?.bytes ?? (body === undefined ? undefined : JSON.stringify(body));
    const type = raw?.type ?? 'application/json';
    return new Promise((resolve, reject) => {
      const req = lib.request(
        url,
        {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'application/json',
            ...extra,
            ...(data ? { 'Content-Type': type, 'Content-Length': Buffer.byteLength(data) } : {}),
          },
          timeout: this.options.timeoutMs ?? TIMEOUTS.runnerRequest,
          ...(url.protocol === 'https:'
            ? { rejectUnauthorized: this.options.verifyTls !== false }
            : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > MAX_BODY) {
              req.destroy(new Error('the answer is too large'));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
          );
          res.on('error', (e) =>
            reject(
              new RunnerError(
                `The server at ${this.base} did not finish its answer: ${e.message}`,
                undefined,
                undefined,
                undefined,
                true,
              ),
            ),
          );
        },
      );
      const sent = mayBeSent(req, url.protocol === 'https:');
      req.on('timeout', () => req.destroy(new Error('no answer in time')));
      req.on('error', (e) =>
        reject(
          new RunnerError(
            `The server at ${this.base} does not answer: ${e.message}`,
            undefined,
            undefined,
            undefined,
            sent(),
          ),
        ),
      );
      req.end(data);
    });
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    raw?: { bytes: Buffer; type: string },
    headers?: Record<string, string>,
  ): Promise<T> {
    if (path.startsWith(`${API}/`)) await this.meta();
    const { status, text } = await this.send(method, path, body, raw, headers);
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (status >= 200 && status < 300) return json as T;
    const e = (json ?? {}) as {
      error?: string;
      message?: string;
      problems?: { field?: string; message: string }[];
    };
    const why =
      status === 401
        ? 'The server does not take the token: set it again (it may have expired or been revoked)'
        : status === 413
          ? 'The work is larger than the server takes (AFS_DEV_BUNDLE_MAX_MB)'
          : (e.message ?? `The server answered ${status}`);
    throw new RunnerError(why, status, e.error, e.problems);
  }

  /** The output of a request whose answer is plain text. */
  async text(path: string): Promise<string> {
    if (path.startsWith(`${API}/`)) await this.meta();
    const { status, text } = await this.send('GET', path);
    if (status >= 200 && status < 300) return text;
    throw new RunnerError(`The server answered ${status}`, status);
  }

  /**
   * AFD-473: what the server is and what its v2 API offers, from `GET /api/meta` (read at most
   * once a minute; a failed read is not kept). A server that does not name v2 (one before 2.0,
   * or not this server at all) is refused here, before any other call reaches it.
   */
  meta = (): Promise<RunnerMeta> => {
    const now = Date.now();
    if (this.known && now - this.known.at < META_TTL_MS) return this.known.meta;
    const meta = this.readMeta();
    const known = { at: now, meta };
    this.known = known;
    meta.catch(() => {
      if (this.known === known) this.known = undefined;
    });
    return meta;
  };

  private async readMeta(): Promise<RunnerMeta> {
    const { status, text } = await this.send('GET', '/api/meta');
    let json: Record<string, unknown> | undefined;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      json = undefined;
    }
    if (status === 401)
      throw new RunnerError(
        'The server does not take the token: set it again (it may have expired or been revoked)',
        status,
      );
    const v2 = (json?.apis as Record<string, { features?: unknown }> | undefined)?.[RUNNER_API];
    if (status === 200 && json && Array.isArray(v2?.features)) {
      const { apis: _apis, ...server } = json;
      return {
        ...(server as Omit<RunnerMeta, 'api'>),
        api: RUNNER_API,
        features: v2.features as string[],
      };
    }
    // Not v2: say which server it is when it says so (a 1.x answers at /api/v1/meta).
    const old = await this.send('GET', '/api/v1/meta')
      .then((r) => (r.status === 200 ? (JSON.parse(r.text) as Partial<RunnerMeta>) : undefined))
      .catch(() => undefined);
    if (old?.name && old.name !== 'Ansible Flow Server')
      throw new RunnerError('The address is not an Ansible Flow Server', status, OLD_SERVER);
    throw new RunnerError(
      old?.version
        ? `Ansible Flow Server ${old.version} is older than this extension: it needs a server that speaks API ${RUNNER_API} (2.0 or newer). Update the server, or install the extension version that goes with it`
        : `The server at ${this.base} does not say it speaks API ${RUNNER_API} (no /api/meta): it needs Ansible Flow Server 2.0 or newer`,
      status,
      OLD_SERVER,
    );
  }

  /** AFD-295: the subflows of the server's library this token may read. */
  library = () =>
    this.request<{ subflows: LibrarySubflow[]; projects?: RunnerLibraryProject[] }>(
      'GET',
      `${API}/library/subflows`,
    );
  /** AFD-446: what saving a subflow to a library would do (servers with `library-save`). */
  libraryPlan = (req: LibrarySaveRequest) =>
    this.request<LibraryPlan>('POST', `${API}/library/save`, { ...req, preview: true });
  /** AFD-446: saves it: one commit in the library project. */
  librarySave = (req: LibrarySaveRequest) =>
    this.request<LibrarySaved>('POST', `${API}/library/save`, req);
  /** AFD-295: one library subflow as it is now, to copy. */
  librarySubflow = (from: string) =>
    this.request<LibrarySubflow & { node: FlowNode }>(
      'GET',
      `${API}/library/subflow?from=${encodeURIComponent(from)}`,
    );
  me = () => this.request<{ login: string; name: string }>('GET', `${API}/session`);
  /** AFD-301: the workspaces this token reaches, to pick the folder's project when connecting. */
  workspaces = () =>
    this.request<{ id: string; key: string; name: string }[]>('GET', `${API}/workspaces`);
  /** AFD-302: a hosted project (no source of its own: its history is pushed to the server). */
  createProject = (workspace: string, key: string, name: string) =>
    this.request<RunnerProject>('POST', `${API}/workspaces/${enc(workspace)}/projects`, {
      key,
      name,
    });
  projects = (workspace: string) =>
    this.request<RunnerProject[]>('GET', `${API}/workspaces/${enc(workspace)}/projects`);
  project = (id: string) => this.request<RunnerProject>('GET', `${API}/projects/${enc(id)}`);
  configs = (project: string) =>
    this.request<RunnerConfig[]>('GET', `${API}/projects/${enc(project)}/operations`);
  /** AFD-441: an operation made from here (edit access on the flow). */
  createConfig = (project: string, config: NewRunnerConfig) =>
    this.request<RunnerConfig>('POST', `${API}/projects/${enc(project)}/operations`, config);
  /**
   * AFD-441: the repository's inventories and the workspace's machine credentials, to make a
   * first configuration; undefined when the server does not say (no edit access on the
   * workspace, an older server): the configuration is then made with the server's defaults.
   */
  configOffer = (project: string) =>
    this.request<RunnerConfigOffer>('GET', `${API}/projects/${enc(project)}/first-check`).catch(
      (e: unknown) => {
        if ((e as RunnerError).status && ((e as RunnerError).status as number) < 500)
          return undefined;
        throw e;
      },
    );
  /** What a launch with this body would run, and its plan's fingerprint (`expect`). */
  checkPlan = (config: string, req: LaunchRequest) =>
    this.request<RunnerCheck>('POST', `${API}/operations/${enc(config)}/check`, req);
  check = async (config: string, req: LaunchRequest) => (await this.checkPlan(config, req)).launch;
  /**
   * Starts a run. AFD-473: with an `Idempotency-Key` (new for each launch, the same `key` when the
   * caller sends it again), so a resend after a lost answer never starts a second run.
   */
  launch = (config: string, req: LaunchRequest, key: string = randomUUID()) =>
    this.request<RunnerRun>('POST', `${API}/operations/${enc(config)}/launch`, req, undefined, {
      'Idempotency-Key': key,
    });
  /**
   * AFD-564: a launch whose answer may be lost: it is sent again with the same key, which the server
   * answers with the run it made then, so there is never a second one. When no answer comes at
   * all the error says that nobody knows (`UNKNOWN_START`), not that nothing started.
   */
  launchOnce = async (
    config: string,
    req: LaunchRequest,
    /** Called before each time it is sent again. */
    again?: () => void,
  ): Promise<RunnerRun> => {
    const key = randomUUID();
    // Read first: a server that is not there started nothing.
    await this.meta();
    let open: Error | undefined;
    for (const wait of [...TIMEOUTS.runnerResend, undefined]) {
      try {
        return await this.launch(config, req, key);
      } catch (e) {
        const { lost, status = 0, code } = e as RunnerError;
        // A proxy's error page, or the server's own failure in the middle, says nothing either.
        const unsure = lost || status >= 500 || code === 'idempotency_in_progress';
        // A refusal says that nothing started: the server looked for the key before it. After a
        // lost answer only its own refusals do, not those made before that look (the token, a
        // limit, an address that is not the server any more).
        const looked = !!code && status >= 400 && ![401, 403, 429].includes(status);
        if (!unsure && (!open || (looked && code !== OLD_SERVER))) throw e;
        open = e as Error;
      }
      if (wait === undefined) break;
      again?.();
      await new Promise((r) => setTimeout(r, wait));
    }
    throw new RunnerError(
      `It is not known whether the run started: ${open?.message}. Look at the runs on the server (${this.base}/runs) before you run it again`,
      undefined,
      UNKNOWN_START,
      undefined,
      true,
    );
  };
  /** AFD-438: the workspace's environments (servers with the `environments` feature say `pull`). */
  environments = (workspace: string) =>
    this.request<RunnerEnvironment[]>('GET', `${API}/workspaces/${enc(workspace)}/environments`);
  environmentCatalog = (id: string) =>
    this.request<RunnerEnvCatalog>('GET', `${API}/environments/${enc(id)}/catalog`);
  collectionDocs = (id: string, name: string) =>
    this.request<unknown>('GET', `${API}/environments/${enc(id)}/catalog/collections/${enc(name)}`);
  run = (id: string) => this.request<RunnerRun>('GET', `${API}/runs/${enc(id)}`);
  /** How the run went, as the designer shows it (the server's RunView); 404 until it has one. */
  view = async (id: string) => {
    try {
      return await this.request<Record<string, unknown>>('GET', `${API}/runs/${enc(id)}/view`);
    } catch (e) {
      if (e instanceof RunnerError && e.status === 404) return undefined;
      throw e;
    }
  };
  /** AFD-446: Step, Continue, Pause, Retry or Stop, new pause points or failure filters. */
  step = (
    id: string,
    body: {
      command?: StepCommand;
      /** The pause the command answers (feature `step-pause`). */
      pause?: string;
      points?: PointSpec[];
      failures?: FailureFilters;
    },
  ) => this.request<RunnerRun>('POST', `${API}/runs/${enc(id)}/step`, body);
  /** AFD-446: a question about the pause a debug run waits at (variables, evaluate, watch). */
  inspect = (id: string, op: InspectOp, args: InspectArgs = {}) =>
    this.request<InspectAnswer>('POST', `${API}/runs/${enc(id)}/inspect`, { ...args, op });
  gates = (id: string) => this.request<RunnerGate[]>('GET', `${API}/runs/${enc(id)}/approvals`);
  cancel = (id: string) => this.request<RunnerRun>('POST', `${API}/runs/${enc(id)}/cancel`);
  /**
   * Decides an approval. AFD-473: with the version of the evidence the person was shown; the
   * server refuses (409 `evidence_changed`) a decision made on evidence that moved since.
   */
  decide = (
    id: string,
    node: string,
    decision: 'approved' | 'rejected',
    comment?: string,
    evidenceVersion?: string,
  ) =>
    this.request<unknown>('POST', `${API}/runs/${enc(id)}/approvals/${enc(node)}`, {
      decision,
      ...(comment?.trim() ? { comment: comment.trim() } : {}),
      ...(evidenceVersion ? { evidenceVersion } : {}),
    });
  /** AFD-282: unpushed work for a dev run; resolves with the bundle's id and commit. */
  devBundle = (project: string, bytes: Buffer) =>
    this.request<{ id: string; commit: string; expiresAt: string }>(
      'POST',
      `${API}/projects/${enc(project)}/dev-bundles`,
      undefined,
      { bytes, type: 'application/x-git-bundle' },
    );
  /** AFD-284: the flows changed between `from` and the project's commit (or `to`). */
  changes = (project: string, from: string, to?: string) =>
    this.request<RunnerChanges>(
      'GET',
      `${API}/projects/${enc(project)}/changes?from=${enc(from)}${to ? `&to=${enc(to)}` : ''}`,
    );
  /** AFD-303: the project's flows at its commit (those this token may see). */
  flows = (project: string) =>
    this.request<{ commit?: string; flows: { file: string }[] }>(
      'GET',
      `${API}/projects/${enc(project)}/flows`,
    );
  /** AFD-303: a file of the project as it is at a commit, as text. */
  fileText = (project: string, path: string, commit: string) =>
    this.text(
      `${API}/projects/${enc(project)}/files/content?path=${enc(path)}&commit=${enc(commit)}`,
    );
  /** AFD-284: one flow as the server reads it at a commit (its document in `snapshot.doc`). */
  flowAt = (project: string, path: string, commit: string) =>
    this.request<{ commit: string; file: string; snapshot: { doc?: unknown } }>(
      'GET',
      `${API}/projects/${enc(project)}/flows/view?path=${enc(path)}&commit=${enc(commit)}`,
    );
  /** What one host did in one step of the run. */
  hostOutput = (id: string, node: string, host: string) =>
    this.request<{ entries?: unknown[] }>(
      'GET',
      `${API}/runs/${enc(id)}/hosts/${enc(node)}/${enc(host)}`,
    );
}
