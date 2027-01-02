// Run on Ansible Flow Server (AFD-276): the flow's operation on the server (AFD-461), launched
// with the flow inputs, followed until it ends and shown on the canvas like local runs. The server
// runs its own commit of the project (the configuration's, else the newest of its branch); the
// confirmation says which and warns when the local HEAD differs. The server's access levels and
// audit log are the record; the local audit log records the launch. The token lives in
// SecretStorage only.
import * as vscode from 'vscode';
import { formatOf } from '../../core/flow/migrate';
import { nodeDesigns } from '../../core/flow/semantic';
import { validateFlow } from '../../core/flow/validate';
import type { RunApproval, RunErrorCode, RunView } from '../../core/protocol';
import { cutShort, cutShortLines } from '../../core/run/cutShort';
import { inputText } from '../../core/run/launch';
import type { RunStep } from '../../core/run/step';
import { usedByRun } from '../../core/run/usedFiles';
import { followLimit } from '../../node/awx/client';
import type { DebugRunHooks } from '../../node/debug/adapter';
import {
  type RunnerClient as Client,
  incompatible,
  type LaunchRequest,
  RunnerClient,
  type RunnerConfig,
  RunnerError,
  type RunnerGate,
  type RunnerRun,
  UNKNOWN_START,
} from '../../node/runner/client';
import { configChoices, freeConfigName, inventoryQuestion } from '../../node/runner/configChoice';
import { devBundle } from '../../node/runner/devBundle';
import { remoteStepDriver } from '../../node/runner/remoteStep';
import { TIMEOUTS } from '../../node/timeouts';
import type { AwxDeps } from '../awx/awxRun';
import { generatedDir } from '../codegen';
import { CANCELLED } from '../errors';
import { gitState, remoteUrls } from '../gitHead';
import { appendAudit } from '../run/audit';
import { collectInputs, targetsOf } from '../run/inputs';
import { auditHeader, prepareRun, stamp } from '../run/prepare';
import { stepReported, stepStarted } from '../run/stepRun';
import { runPreparing, runStarted } from '../run/stop';
import { relativeTo } from '../sync/codeSync';

export type RunnerDeps = Pick<
  AwxDeps,
  'secrets' | 'storage' | 'state' | 'schema' | 'testMode' | 'report'
>;

/** The user's own setting only (AFD-161): a repository must not weaken the token's transport. */
const userOnly = (c: vscode.WorkspaceConfiguration, key: string, fallback: boolean) =>
  c.inspect<boolean>(key)?.globalValue ?? fallback;

function settings(scope: vscode.Uri) {
  const c = vscode.workspace.getConfiguration('afd', scope);
  return {
    url: (c.get<string>('runner.url', '') ?? '').trim().replace(/\/+$/, ''),
    project: (c.get<string>('runner.project', '') ?? '').trim(),
    verifyTls: userOnly(c, 'runner.verifyTls', true),
    allowHttp: userOnly(c, 'runner.allowHttp', false),
  };
}

/** AFD-295: the address of the folder's Ansible Flow Server, when one is set. */
export const runnerUrl = (scope: vscode.Uri): string | undefined =>
  settings(scope).url || undefined;

/** Whether an Ansible Flow Server is set up for this folder: the run menu offers it then. */
export const runnerConfigured = (scope: vscode.Uri) => !!settings(scope).url;

const tokenKey = (url: string) => `afd.runner.token:${url}`;
const configKey = (url: string, flowFile: string) => `afd.runner.config:${url}:${flowFile}`;

/** Like AWX launches (AFD-140): an untrusted repository does not launch on the user's server. */
export const RUNNER_UNTRUSTED =
  'This workspace is not trusted, so Ansible Flow does not run its flows on Ansible Flow Server: trust the workspace first';

const warnedTls = new Set<string>();

export async function runnerClient(
  scope: vscode.Uri,
  secrets: vscode.SecretStorage,
): Promise<Client | { error: string; code: RunErrorCode }> {
  const { url, verifyTls, allowHttp } = settings(scope);
  if (!url)
    return {
      error: 'Set afd.runner.url to the address of Ansible Flow Server first',
      code: 'runner-url',
    };
  try {
    new URL(url);
  } catch {
    return { error: `afd.runner.url is not an address: ${url}`, code: 'runner-url' };
  }
  if (!verifyTls && !warnedTls.has(url)) {
    warnedTls.add(url);
    void vscode.window.showWarningMessage(
      `TLS verification for ${url} is off (afd.runner.verifyTls): the token goes to whoever answers there. Use this for a lab server only.`,
    );
  }
  const token = await secrets.get(tokenKey(url));
  if (!token)
    return {
      error: `No access token for ${url}: run "Ansible Flow: Set Server Token"`,
      code: 'runner-token',
    };
  return new RunnerClient(url, token, { verifyTls, allowHttp });
}

/** Stores a token for the configured server after checking it (never shown or logged again). */
export async function setRunnerToken(
  scope: vscode.Uri,
  secrets: vscode.SecretStorage,
  given?: string,
): Promise<string | undefined> {
  const { url, verifyTls, allowHttp } = settings(scope);
  if (!url) return 'Set afd.runner.url to the address of Ansible Flow Server first';
  const token =
    given ??
    (await vscode.window.showInputBox({
      title: `Access token for ${url}`,
      prompt: 'A personal access token (My account on the server); stored in VS Code SecretStorage',
      password: true,
      ignoreFocusOut: true,
    }));
  if (!token) return CANCELLED;
  try {
    const me = await new RunnerClient(url, token.trim(), { verifyTls, allowHttp }).me();
    await secrets.store(tokenKey(url), token.trim());
    if (!given)
      void vscode.window.showInformationMessage(`Token stored for ${me.login} at ${url}.`);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

export async function clearRunnerToken(
  scope: vscode.Uri,
  secrets: vscode.SecretStorage,
): Promise<void> {
  const { url } = settings(scope);
  if (url) await secrets.delete(tokenKey(url));
}

/** `<workspace>/<project>` of the server at `base` that is a git remote of the folder, if any. */
export async function remoteProject(base: string, folder: vscode.Uri): Promise<string | undefined> {
  const host = new URL(base).host;
  for (const remote of await remoteUrls(folder)) {
    let u: URL;
    try {
      u = new URL(remote);
    } catch {
      continue;
    }
    const m = /\/git\/([^/]+)\/([^/]+?)(\.git)?\/?$/.exec(u.pathname);
    if (u.host === host && m) return `${m[1]}/${m[2]}`;
  }
  return undefined;
}

/**
 * The server's project for the repository: the one whose git address is a remote of it, else
 * afd.runner.project (`<workspace>/<project>`).
 */
export async function projectOf(
  client: Client,
  folder: vscode.Uri,
): Promise<{ id: string; workspace: string; key: string; commit?: string } | undefined> {
  const named = (await remoteProject(client.base, folder)) ?? settings(folder).project;
  const [workspace, key] = named.split('/');
  if (!workspace || !key) return undefined;
  const project = (await client.projects(workspace)).find((p) => p.key === key);
  return project ? { id: project.id, workspace, key, commit: project.commit } : undefined;
}

/**
 * AFD-441: a first operation made from here, so a new flow reaches a server check
 * without the browser: Check mode, the inventory ansible.cfg names (or the one picked), the
 * credentials picked. Undefined when the person cancels.
 */
async function makeConfig(
  client: Client,
  project: string,
  flowFile: string,
  flowName: string,
  taken: string[],
  ask: boolean,
): Promise<RunnerConfig | undefined> {
  const name = freeConfigName(flowName, taken);
  let inventory: string | undefined;
  let credentials: string[] = [];
  if (ask) {
    const make = 'Make';
    const go = await vscode.window.showInformationMessage(
      `No operation runs this flow yet. Make "${name}" (check mode)?`,
      { modal: true },
      make,
    );
    if (go !== make) return undefined;
    const offer = await client.configOffer(project);
    const question = inventoryQuestion(offer);
    inventory = question.inventory;
    if (question.pick) {
      inventory = await vscode.window.showQuickPick(question.pick, { title: 'Inventory' });
      if (!inventory) return undefined;
    }
    if (offer?.credentials.length) {
      const picked = await vscode.window.showQuickPick(
        [...offer.credentials.map((c) => ({ label: c.name, id: c.id })), { label: 'None', id: '' }],
        { title: 'Credentials' },
      );
      if (!picked) return undefined;
      credentials = picked.id ? [picked.id] : [];
    }
  }
  try {
    return await client.createConfig(project, {
      name,
      flowFile,
      mode: 'check',
      ...(inventory ? { inventory } : {}),
      ...(credentials.length ? { credentials } : {}),
    });
  } catch (e) {
    throw new Error(`${flowFile} has no operation, and none was made: ${(e as Error).message}`);
  }
}

/**
 * The operation of this flow: the only one; with several, the one picked (the one used
 * last comes first, so Enter repeats it, and New… makes another); with none, one made here.
 */
async function configOf(
  client: Client,
  project: string,
  flow: { file: string; name: string },
  state: vscode.Memento,
  options: { named?: string; ask: boolean },
): Promise<RunnerConfig | undefined> {
  const every = await client.configs(project);
  const all = every.filter((c) => c.flowFile === flow.file);
  const taken = every.map((c) => c.name);
  if (options.named) {
    const found = all.find((c) => c.name === options.named || c.id === options.named);
    if (!found) throw new Error(`No operation ${options.named} runs this flow`);
    return found;
  }
  const key = configKey(client.base, flow.file);
  if (all.length === 0)
    return makeConfig(client, project, flow.file, flow.name, taken, options.ask);
  if (all.length === 1 || !options.ask) return all.find((c) => c.id === state.get(key)) ?? all[0];
  const pick = await vscode.window.showQuickPick(
    [
      ...configChoices(all, state.get<string>(key)).map(({ config, lastUsed }) => ({
        label: config.name,
        description: `${config.mode}${config.inventory ? `, ${config.inventory}` : ''}${lastUsed ? ', used last' : ''}`,
        config: config as RunnerConfig | undefined,
      })),
      { label: '$(add) New operation…', config: undefined },
    ],
    { title: `Operation on ${client.base}`, ignoreFocusOut: true },
  );
  if (!pick) return undefined;
  const config =
    pick.config ?? (await makeConfig(client, project, flow.file, flow.name, taken, true));
  if (config) await state.update(key, config.id);
  return config;
}

const ENDED = new Set(['succeeded', 'failed', 'cancelled', 'lost']);

/** AFD-446: a debug session's side of a run on the server; `signal` aborts to leave it going. */
export type ServerDebug = DebugRunHooks & { signal?: AbortSignal };

/** AFD-446: a flow's debug run on a server, kept so a session can attach to it again. */
interface KeptDebug {
  run: string;
  number: number;
  /** The server it runs on. */
  base: string;
  config: string;
  /** The local run id, start and mode its views carry. */
  id: string;
  startedAt: string;
  mode: 'check' | 'real';
  dev?: boolean;
  /** A session follows it now: one that a window reload ended attaches again. */
  attached: boolean;
}
const KEPT_DEBUG = 'afd.runner.debugRuns';
const keptDebug = (state: vscode.Memento): Record<string, KeptDebug> =>
  state.get<Record<string, KeptDebug>>(KEPT_DEBUG) ?? {};
async function keepDebug(state: vscode.Memento, flow: vscode.Uri, kept?: KeptDebug) {
  const all = { ...keptDebug(state) };
  if (kept) all[flow.fsPath] = kept;
  else delete all[flow.fsPath];
  await state.update(KEPT_DEBUG, all);
}

/**
 * AFD-446: follows a debug run on the server for a debug session: the run's event stream feeds
 * the session and the canvas, and a driver sends the session's commands to the server. Resolves
 * when the run ends, the session detaches, or the stream is gone for good.
 */
async function followDebug(f: {
  document: vscode.TextDocument;
  deps: RunnerDeps;
  client: Client;
  run: RunnerRun;
  base: Pick<RunView, 'id' | 'mode' | 'startedAt' | 'flowVersion' | 'design'>;
  info: { url: string; config: string; drift?: string; dev?: boolean };
  debug: ServerDebug;
  /** An attach: the session's points become the run's. */
  attach?: boolean;
}): Promise<RunView> {
  const { document, deps, client, debug } = f;
  let run = f.run;
  let served: Record<string, unknown> | undefined;
  let gates: RunnerGate[] = [];
  const stepOf = () => served?.step as RunStep | undefined;
  const compose = (): RunView => {
    const view = viewOf(f.base, run, f.info, served, gates);
    const step = stepOf();
    return step ? { ...view, step } : view;
  };
  let last = compose();
  const tell = () => {
    last = compose();
    stepReported(document.uri, last);
    debug.report(last);
    deps.report(last);
  };
  const features = await client.meta().then(
    (m) => m.features,
    () => undefined,
  );
  const driver = remoteStepDriver(client, run.id, stepOf, features?.includes('step-pause'));
  const stopping = runStarted(document.uri, async () => {
    if (driver.paused() && !(await driver.send('stop'))) return;
    await client.cancel(run.id);
  });
  const stepping = stepStarted(document.uri, driver, true);
  debug.started(driver);
  const kept: KeptDebug = {
    run: run.id,
    number: run.number,
    base: client.base,
    config: f.info.config,
    id: f.base.id,
    startedAt: f.base.startedAt,
    mode: f.base.mode,
    ...(f.info.dev ? { dev: true } : {}),
    attached: true,
  };
  await keepDebug(deps.state, document.uri, kept);
  if (f.attach) {
    const refused = await driver.setPoints(debug.points);
    if (refused) void vscode.window.showWarningMessage(refused);
  }
  tell();
  let endState: string | undefined;
  const outcome = await new Promise<'ended' | 'detached' | Error>((resolve) => {
    let asking = false;
    const stop = client.watch(run.id, (e) => {
      if (e.type === 'run') {
        run = e.run;
        // An approval the run waits at: who may decide comes from its own route.
        if (run.state === 'waiting' && !asking) {
          asking = true;
          client.gates(run.id).then(
            (got) => {
              asking = false;
              gates = got;
              tell();
            },
            () => {
              asking = false;
            },
          );
        }
        tell();
      } else if (e.type === 'view') {
        served = e.view;
        tell();
      } else if (e.type === 'end') {
        endState = e.state;
        resolve('ended');
      } else
        resolve(
          new Error(
            e.status === 404
              ? 'the run is not on the server any more'
              : 'the server does not take the token for it',
          ),
        );
    });
    debug.signal?.addEventListener(
      'abort',
      () => {
        stop();
        resolve('detached');
      },
      { once: true },
    );
  });
  stopping.dispose();
  stepping.dispose();
  if (outcome === 'detached') {
    await keepDebug(deps.state, document.uri, { ...kept, attached: false });
    return last;
  }
  if (outcome instanceof Error) {
    await keepDebug(deps.state, document.uri, { ...kept, attached: false });
    const view: RunView = {
      ...last,
      state: 'error',
      error: `Stopped following run ${run.number}: ${outcome.message}. It goes on on the server.`,
    };
    stepReported(document.uri, view);
    deps.report(view);
    return view;
  }
  await keepDebug(deps.state, document.uri);
  try {
    run = await client.run(run.id);
    served = (await client.view(run.id)) ?? served;
  } catch {
    // The stream said it ended: its state is enough when the record cannot be read again.
    if (endState && !ENDED.has(run.state)) run = { ...run, state: endState as RunnerRun['state'] };
  }
  last = compose();
  stepReported(document.uri, last);
  deps.report(last);
  await appendAudit(deps.storage, {
    event: 'finish',
    run: f.base.id,
    source: 'runner',
    runner: { run: run.id, state: run.state },
    hosts: last.summary?.hosts.length ?? 0,
  });
  return last;
}

/** AFD-446: the flows whose debug run on a server was being followed when the window closed. */
export function debugRunsToAttach(state: vscode.Memento): { flow: string; run: string }[] {
  return Object.entries(keptDebug(state))
    .filter(([, k]) => k.attached)
    .map(([flow, k]) => ({ flow, run: k.run }));
}

/**
 * AFD-446: attaches a debug session to a debug run going on the server: `run`, or the flow's
 * last one started from here. The session's pause points become the run's.
 */
export async function attachOnServer(
  document: vscode.TextDocument,
  deps: RunnerDeps,
  options: { run?: string; debug: ServerDebug; quiet?: boolean },
): Promise<RunView> {
  const kept = keptDebug(deps.state)[document.uri.fsPath];
  const startedAt = kept?.startedAt ?? new Date().toISOString();
  const id = kept?.id ?? stamp();
  const fail = (error: string, errorCode?: RunErrorCode): RunView => {
    const run: RunView = {
      id,
      mode: kept?.mode ?? 'check',
      state: 'error',
      startedAt,
      error,
      source: 'runner',
      ...(errorCode ? { errorCode } : {}),
    };
    if (!options.quiet) deps.report(run);
    return run;
  };
  const prepared = await prepareRun(document, deps.schema);
  if (!prepared.ok) return fail(prepared.error);
  if (!vscode.workspace.isTrusted) return fail(RUNNER_UNTRUSTED, 'environment');
  const client = await runnerClient(document.uri, deps.secrets);
  if ('error' in client) return fail(client.error, client.code);
  const runId = options.run ?? (kept?.base === client.base ? kept.run : undefined);
  if (!runId)
    return fail(
      'No debug run of this flow on the server to attach to: start one with Debug on Server, or name it (run) in launch.json',
    );
  let run: RunnerRun;
  try {
    run = await client.run(runId);
  } catch (e) {
    return fail((e as Error).message);
  }
  const flowFile = relativeTo(prepared.folder.uri, document.uri);
  if (run.flow.file !== flowFile)
    return fail(`Run ${run.number} on the server is a run of ${run.flow.file}, not of this flow`);
  if (ENDED.has(run.state)) {
    if (kept?.run === run.id) await keepDebug(deps.state, document.uri);
    return fail(`Run ${run.number} on the server has ended (${run.state})`);
  }
  const mine = kept?.run === run.id ? kept : undefined;
  return followDebug({
    document,
    deps,
    client,
    run,
    base: {
      id: mine?.id ?? stamp(),
      mode: run.mode,
      startedAt: mine?.startedAt ?? new Date().toISOString(),
      flowVersion: prepared.doc.flow.version,
      design: nodeDesigns(prepared.doc),
    },
    info: {
      url: client.runUrl(run.id),
      config: mine?.config ?? 'attached',
      ...(run.dev ? { dev: true } : {}),
    },
    debug: options.debug,
    attach: true,
  });
}

/** A run on the server as the canvas shows it. */
function viewOf(
  base: Pick<RunView, 'id' | 'mode' | 'startedAt' | 'flowVersion' | 'design'>,
  run: RunnerRun,
  info: { url: string; config: string; drift?: string; dev?: boolean },
  served: Record<string, unknown> | undefined,
  gates: RunnerGate[],
): RunView {
  const gateOf = (node: string) => gates.find((g) => g.node.id === node);
  const approvals = served?.approvals as Record<string, RunApproval> | undefined;
  const ended = ENDED.has(run.state);
  // A run whose hosts failed shows as a local one does (done, rc 2); one that did not run is an error.
  const failed = run.state !== 'succeeded' && !(run.state === 'failed' && served?.summary);
  return {
    ...base,
    state: !ended ? 'running' : failed ? 'error' : 'done',
    source: 'runner',
    environment: `Ansible Flow Server: ${info.config}`,
    runner: {
      runId: run.id,
      number: run.number,
      url: info.url,
      state: run.state,
      commit: run.commit,
      config: info.config,
      ...(info.drift ? { drift: info.drift } : {}),
      ...(info.dev ? { dev: true as const } : {}),
    },
    ...(served?.summary ? { summary: served.summary as RunView['summary'] } : {}),
    ...(approvals
      ? {
          approvals: Object.fromEntries(
            Object.entries(approvals).map(([node, a]) => [
              node,
              {
                ...a,
                url: info.url,
                ...(gateOf(node)?.mayDecide ? { mayDecide: true } : {}),
                ...(gateOf(node)?.notHere?.length ? { notHere: gateOf(node)?.notHere } : {}),
                // AFD-473: what its deciders weigh, and the version a decision sends back.
                ...(gateOf(node)?.evidence ? { evidence: gateOf(node)?.evidence } : {}),
              },
            ]),
          ),
        }
      : {}),
    ...(ended
      ? {
          finishedAt: run.endedAt ?? new Date().toISOString(),
          rc: run.state === 'succeeded' ? 0 : 2,
          ...(failed ? { error: run.error ?? `The run ${run.state} on the server` } : {}),
        }
      : {}),
  };
}

/** Run on Server: inputs, what would run, a confirmation, the run, then its state until it ends. */
export async function launchOnServer(
  document: vscode.TextDocument,
  deps: RunnerDeps,
  options: ServerLaunch = {},
): Promise<RunView> {
  // AFD-564: Stop holds while the launch is prepared too.
  const preparing = runPreparing(document.uri);
  const signals = [preparing.signal, options.debug?.stopSignal].filter((s) => s !== undefined);
  try {
    return await prepareAndLaunch(document, deps, options, AbortSignal.any(signals));
  } finally {
    preparing.done();
  }
}

export interface ServerLaunch {
  inputs?: Record<string, unknown>;
  yes?: boolean;
  mode?: 'check' | 'real';
  config?: string;
  /** AFD-282: send the local work and check it (a dev run), without asking. */
  dev?: boolean;
  /**
   * AFD-438: for a dev run: the server environment (its name) and the inventory (a path in the
   * repository) the work runs in, in place of the operation's.
   */
  environment?: string;
  inventory?: string;
  /**
   * AFD-446: a debug run for a debug session: the work is sent when it differs from the
   * server's (check mode), without the question a plain run asks; a real run still asks.
   */
  debug?: ServerDebug;
}

async function prepareAndLaunch(
  document: vscode.TextDocument,
  deps: RunnerDeps,
  options: ServerLaunch,
  signal: AbortSignal,
): Promise<RunView> {
  const id = stamp();
  const startedAt = new Date().toISOString();
  const fail = (
    error: string,
    errorCode?: RunErrorCode,
    mode: 'check' | 'real' = 'real',
  ): RunView => {
    const run: RunView = {
      id,
      mode,
      state: 'error',
      startedAt,
      error,
      source: 'runner',
      ...(errorCode ? { errorCode } : {}),
    };
    deps.report(run);
    return run;
  };
  const prepared = await prepareRun(document, deps.schema);
  if (!prepared.ok) return fail(prepared.error);
  const { folder, doc } = prepared;
  if (!vscode.workspace.isTrusted) return fail(RUNNER_UNTRUSTED, 'environment');
  const client = await runnerClient(document.uri, deps.secrets);
  if ('error' in client) return fail(client.error, client.code);

  const flowFile = relativeTo(folder.uri, document.uri);
  let config: RunnerConfig;
  let projectId: string;
  let features: string[] = [];
  // AFD-438: what a dev run names beyond its configuration, and what the confirmation says of it.
  const chosen: { environment?: string; inventory?: string } = {};
  let chosenLine: string | undefined;
  try {
    const meta = await client.meta();
    const why = incompatible(meta, formatOf(doc));
    if (why) return fail(why);
    features = meta.features ?? [];
    const project = await projectOf(client, folder.uri);
    if (!project)
      return fail(
        `Ansible Flow Server ${client.base} has no project for this repository: clone it from the server, or set afd.runner.project to <workspace>/<project>`,
        'runner-project',
      );
    const found = await configOf(
      client,
      project.id,
      { file: flowFile, name: doc.flow.name },
      deps.state,
      {
        ...(options.config ? { named: options.config } : {}),
        ask: !(deps.testMode && options.yes),
      },
    );
    if (!found) return fail(CANCELLED, 'cancelled');
    config = found;
    projectId = project.id;
    const inventory = (options.inventory ?? '').trim().replaceAll('\\', '/');
    const relative = inventory && !/^([a-zA-Z]:|\/|~)/.test(inventory) ? inventory : '';
    if (options.environment || relative) {
      if (!features.includes('environments'))
        chosenLine =
          "This server runs your work in the operation's environment and inventory (a newer server takes the ones chosen here)";
      else {
        if (options.environment) {
          const env = (await client.environments(project.workspace)).find(
            (e) => e.name === options.environment,
          );
          if (!env)
            return fail(
              `The server has no environment ${options.environment}: choose another with Switch Ansible Environment…`,
              'runner-project',
              'check',
            );
          chosen.environment = env.id;
        }
        if (relative) chosen.inventory = relative;
        chosenLine = `Your work runs in: ${[
          options.environment ? `environment ${options.environment}` : '',
          relative ? `inventory ${relative}` : '',
        ]
          .filter(Boolean)
          .join(', ')}`;
      }
    }
  } catch (e) {
    return fail((e as Error).message);
  }

  const inputs = await collectInputs(doc, options.inputs, deps.state);
  if (!inputs) return fail(CANCELLED, 'cancelled');
  if (targetsOf(doc, inputs).length === 0)
    return fail('No target hosts: the targets input is empty');
  const asText = Object.fromEntries(
    Object.entries(inputs).map(([k, v]) => [k, inputText(v, doc.flow.inputs?.[k]?.type)]),
  );

  // What the server would run; its problems are the server's words, by input.
  let mode = options.mode ?? config.mode;
  const checked = mode;
  let launch: Awaited<ReturnType<Client['check']>>;
  // AFD-473: the fingerprint of what the check showed; a real launch runs only that plan.
  let expect: string | undefined;
  try {
    ({ launch, expect } = await client.checkPlan(config.id, { mode, inputs: asText }));
  } catch (e) {
    const problems = e instanceof RunnerError ? (e.problems ?? []) : [];
    return fail(
      problems.length
        ? problems.map((p) => (p.field ? `${p.field}: ${p.message}` : p.message)).join('; ')
        : (e as Error).message,
      undefined,
      mode,
    );
  }
  const flowDir = relativeTo(folder.uri, vscode.Uri.joinPath(document.uri, '..'));
  // The server generates the flow's code itself: generated files are not what it misses.
  const git = await gitState(
    folder.uri,
    usedByRun(doc, {
      file: flowFile,
      dir: flowDir,
      generated: relativeTo(folder.uri, generatedDir(document.uri)),
      inventory: chosen.inventory ?? launch.inventory,
    }),
  );
  const drift = git?.dirty.length
    ? `Uncommitted changes (${git.dirty.slice(0, 4).join(', ')}): the server runs ${launch.commit.slice(0, 7)}, without them`
    : git?.sha && git.sha !== launch.commit
      ? `The server runs ${launch.commit.slice(0, 7)}, not your HEAD ${git.commit}: push your work so the server runs it`
      : undefined;

  if (signal.aborted) return fail(CANCELLED, 'cancelled', mode);
  // AFD-282: work the server does not have can be checked there as a dev run (check mode only).
  const mayDev = !!drift && features.includes('dev-runs');
  let devRun = options.dev === true;
  // AFD-566: by the flow here; the server's commit may differ, and the lines above say when it does.
  const problems = validateFlow(doc);
  const cut = cutShortLines(cutShort(problems.model, problems.findings));
  if (devRun && !features.includes('dev-runs'))
    return fail(
      'This server does not take dev runs: push the work, then run it',
      undefined,
      'check',
    );
  if (options.debug && mode === 'check') devRun = devRun || mayDev;
  else if (options.debug && drift)
    return fail(
      `A real run on the server runs its commit: ${drift}. Push the work first, or debug in check mode`,
      undefined,
      mode,
    );
  else if (options.debug && !(deps.testMode && options.yes)) {
    const real = 'Debug for Real on Server';
    const choice = await vscode.window.showWarningMessage(
      `Debug "${doc.flow.name}" for real on Ansible Flow Server?`,
      {
        modal: true,
        detail: [
          `Server: ${client.base}`,
          `Operation: ${config.name}`,
          `Commit: ${launch.commit.slice(0, 12)}`,
          `Targets: ${launch.targets.length} (${launch.targets.slice(0, 8).join(', ')}${launch.targets.length > 8 ? ', …' : ''})`,
          ...(cut.length ? ['', ...cut] : []),
        ].join('\n'),
      },
      real,
    );
    if (choice !== real) return fail(CANCELLED, 'cancelled', mode);
  } else if (!(deps.testMode && options.yes)) {
    const detail = [
      `Server: ${client.base}`,
      `Operation: ${config.name}`,
      `Commit: ${launch.commit.slice(0, 12)}${launch.ref ? ` (newest of ${launch.ref})` : ''}`,
      `Targets: ${launch.targets.length} (${launch.targets.slice(0, 8).join(', ')}${launch.targets.length > 8 ? ', …' : ''})`,
      ...(launch.inventory ? [`Inventory: ${launch.inventory}`] : []),
      ...(drift ? [drift] : []),
      ...(mayDev
        ? [
            'Check My Work on Server sends your work, committed or not, and checks it there (check mode: bound steps report what they would change).',
            ...(chosenLine ? [chosenLine] : []),
          ]
        : []),
      ...(cut.length ? ['', ...cut] : []),
    ];
    const check = 'Check on Server';
    const real = 'Run for Real on Server';
    const work = 'Check My Work on Server';
    const choice = await vscode.window.showWarningMessage(
      `Run "${doc.flow.name}" on Ansible Flow Server?`,
      { modal: true, detail: detail.join('\n') },
      ...(mayDev ? [work] : []),
      ...(mode === 'real' ? [real, check] : [check, real]),
    );
    if (!choice) return fail(CANCELLED, 'cancelled', mode);
    devRun = choice === work;
    mode = choice === real ? 'real' : 'check';
  }
  if (devRun) mode = 'check';

  // AFD-473: a real run says which plan it runs (`expect`). Chosen real after a check in check
  // mode, it is asked again as real; it runs only when the commit and devices are those shown.
  if (mode === 'real' && checked !== 'real') {
    try {
      const again = await client.checkPlan(config.id, { mode, inputs: asText });
      const same =
        again.launch.commit === launch.commit &&
        again.launch.targets.join('\n') === launch.targets.join('\n');
      if (!same)
        return fail(
          'What the run would do changed since it was shown (the commit or the devices): run it again to see it',
          undefined,
          mode,
        );
      expect = again.expect;
    } catch (e) {
      return fail((e as Error).message, undefined, mode);
    }
  }

  // AFD-282: the work, as a bundle the server keeps for a while, then launched as a dev run.
  let dev: string | undefined;
  if (devRun) {
    try {
      const sent = await devBundle(folder.uri.fsPath, launch.commit);
      if (sent) dev = (await client.devBundle(projectId, sent.bundle)).id;
    } catch (e) {
      return fail(`The work could not be sent: ${(e as Error).message}`, undefined, 'check');
    }
  }

  if (signal.aborted) return fail(CANCELLED, 'cancelled', mode);
  let run: RunnerRun;
  try {
    const request: LaunchRequest = {
      mode,
      inputs: asText,
      ...(dev ? { dev, ...chosen } : {}),
      // A dev run runs the work sent, not the commit checked: its plan differs by design.
      ...(mode === 'real' && !dev && expect ? { expect } : {}),
      // With no pause point the server pauses before every step: `every` is left to it then.
      ...(options.debug
        ? {
            step: {
              ...(options.debug.every ? { every: true } : {}),
              points: options.debug.points,
              debug: true,
              failures: options.debug.failures,
            },
          }
        : {}),
    };
    run = await client.launchOnce(config.id, request, () =>
      vscode.window.setStatusBarMessage(
        'Ansible Flow Server did not answer the launch: asking again…',
        5000,
      ),
    );
  } catch (e) {
    // AFD-564: a launch nobody answered may run: the audit log says so.
    if ((e as RunnerError).code === UNKNOWN_START)
      await appendAudit(deps.storage, {
        event: 'launch',
        run: id,
        ...(await auditHeader(document, doc)),
        mode,
        source: 'runner',
        runner: { url: client.base, config: config.name, commit: launch.commit },
        hosts: launch.targets.length,
        started: 'not known',
      });
    return fail((e as Error).message, undefined, mode);
  }
  const url = client.runUrl(run.id);
  // AFD-564: stopped while the server started it: it is stopped there, and followed to its end.
  if (signal.aborted)
    await client.cancel(run.id).catch((e: Error) => {
      void vscode.window.showErrorMessage(`The run on the server was not stopped: ${e.message}`);
    });
  await appendAudit(deps.storage, {
    event: 'launch',
    run: id,
    ...(await auditHeader(document, doc)),
    mode,
    source: 'runner',
    runner: {
      url: client.base,
      config: config.name,
      run: run.id,
      number: run.number,
      commit: run.commit,
      ...(dev ? { dev: true } : {}),
    },
    hosts: launch.targets.length,
    ...(options.debug ? { stepByStep: true, debug: true } : {}),
  });
  const base = { id, mode, startedAt, flowVersion: doc.flow.version, design: nodeDesigns(doc) };
  // A dev run runs the local work: nothing drifted from it.
  const info = { url, config: config.name, ...(dev ? { dev: true } : drift ? { drift } : {}) };
  if (options.debug)
    return followDebug({ document, deps, client, run, base, info, debug: options.debug });
  deps.report(viewOf(base, run, info, undefined, []));
  // Stop Run (AFD-39) stops it on the server; following then ends with it.
  const stopping = runStarted(document.uri, async () => {
    await client.cancel(run.id);
  });

  let last = viewOf(base, run, info, undefined, []);
  const outcome = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Following run ${run.number} on Ansible Flow Server`,
      cancellable: true,
    },
    async (_progress, token) => {
      const stop = followLimit(() => token.isCancellationRequested);
      for (;;) {
        const why = stop();
        if (why) return why;
        try {
          run = await client.run(run.id);
          const served = await client.view(run.id);
          const gates = run.state === 'waiting' ? await client.gates(run.id) : [];
          last = viewOf(base, run, info, served, gates);
          deps.report(last);
          if (ENDED.has(run.state)) return 'ended';
        } catch (e) {
          // A dropped connection or a restarting server: keep the last state and say why.
          return e as Error;
        }
        await new Promise((r) => setTimeout(r, TIMEOUTS.runnerPoll));
      }
    },
  );
  stopping.dispose();
  if (outcome !== 'ended') {
    const message =
      outcome instanceof Error
        ? `Stopped following run ${run.number}: ${outcome.message}. It goes on on the server.`
        : `Stopped following run ${run.number}; it goes on on the server.`;
    const open = 'Open on Server';
    void vscode.window.showWarningMessage(message, open).then((pick) => {
      if (pick === open) void vscode.env.openExternal(vscode.Uri.parse(url));
    });
    const view: RunView = { ...last, state: 'error', error: message };
    deps.report(view);
    return view;
  }
  await appendAudit(deps.storage, {
    event: 'finish',
    run: id,
    source: 'runner',
    runner: { run: run.id, state: run.state },
    hosts: last.summary?.hosts.length ?? 0,
  });
  // The same as the panel says: a dev run ran the local work (AFD-558).
  if (drift && !dev && run.state !== 'cancelled') void vscode.window.showWarningMessage(drift);
  return last;
}

/** Decides an approval of a run on the server, as the user (the server says whether they may). */
export async function decideOnServer(
  scope: vscode.Uri,
  secrets: vscode.SecretStorage,
  runId: string,
  node: string,
  decision: 'approved' | 'rejected',
  comment?: string,
  evidenceVersion?: string,
): Promise<string | undefined> {
  const client = await runnerClient(scope, secrets);
  if ('error' in client) return client.error;
  try {
    await client.decide(runId, node, decision, comment, evidenceVersion);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/** What one host did in one step of a run on the server. */
export async function serverHostOutput(
  scope: vscode.Uri,
  secrets: vscode.SecretStorage,
  runId: string,
  node: string,
  host: string,
): Promise<{ entries?: unknown[]; error?: string }> {
  const client = await runnerClient(scope, secrets);
  if ('error' in client) return { error: client.error };
  try {
    return { entries: (await client.hostOutput(runId, node, host)).entries ?? [] };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
