// Run on Ansible Flow Server (AFD-276): the flow's launch configuration on the server, launched
// with the flow inputs, followed until it ends and shown on the canvas like local runs. The server
// runs its own commit of the project (the configuration's, else the newest of its branch); the
// confirmation says which and warns when the local HEAD differs. The server's access levels and
// audit log are the record; the local audit log records the launch. The token lives in
// SecretStorage only.
import * as vscode from 'vscode';
import { formatOf } from '../../core/flow/migrate';
import { nodeDesigns } from '../../core/flow/semantic';
import type { RunApproval, RunErrorCode, RunView } from '../../core/protocol';
import { inputText } from '../../core/run/launch';
import { followLimit } from '../../node/awx/client';
import {
  type RunnerClient as Client,
  incompatible,
  RunnerClient,
  type RunnerConfig,
  RunnerError,
  type RunnerRun,
} from '../../node/runner/client';
import { configChoices, freeConfigName, inventoryQuestion } from '../../node/runner/configChoice';
import { devBundle } from '../../node/runner/devBundle';
import { TIMEOUTS } from '../../node/timeouts';
import type { AwxDeps } from '../awx/awxRun';
import { generatedDir } from '../codegen';
import { CANCELLED } from '../errors';
import { gitState, remoteUrls } from '../gitHead';
import { appendAudit } from '../run/audit';
import { collectInputs, targetsOf } from '../run/inputs';
import { auditHeader, prepareRun, stamp } from '../run/prepare';
import { runStarted } from '../run/stop';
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
 * AFD-441: a first launch configuration made from here, so a new flow reaches a server check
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
      `No launch configuration yet. Make "${name}" (check mode)?`,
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
    throw new Error(
      `${flowFile} has no launch configuration, and none was made: ${(e as Error).message}`,
    );
  }
}

/**
 * The launch configuration of this flow: the only one; with several, the one picked (the one used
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
    if (!found) throw new Error(`No launch configuration ${options.named}`);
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
      { label: '$(add) New launch configuration…', config: undefined },
    ],
    { title: `Launch configuration on ${client.base}`, ignoreFocusOut: true },
  );
  if (!pick) return undefined;
  const config =
    pick.config ?? (await makeConfig(client, project, flow.file, flow.name, taken, true));
  if (config) await state.update(key, config.id);
  return config;
}

const ENDED = new Set(['succeeded', 'failed', 'cancelled', 'lost']);

/** A run on the server as the canvas shows it. */
function viewOf(
  base: Pick<RunView, 'id' | 'mode' | 'startedAt' | 'flowVersion' | 'design'>,
  run: RunnerRun,
  info: { url: string; config: string; drift?: string; dev?: boolean },
  served: Record<string, unknown> | undefined,
  mayDecide: Set<string>,
): RunView {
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
              { ...a, url: info.url, ...(mayDecide.has(node) ? { mayDecide: true } : {}) },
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
  options: {
    inputs?: Record<string, unknown>;
    yes?: boolean;
    mode?: 'check' | 'real';
    config?: string;
    /** AFD-282: send the local work and check it (a dev run), without asking. */
    dev?: boolean;
  } = {},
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
  } catch (e) {
    return fail((e as Error).message);
  }

  const inputs = await collectInputs(doc, options.inputs, deps.state);
  if (!inputs) return fail(CANCELLED, 'cancelled');
  if (targetsOf(doc, inputs).length === 0)
    return fail('No target hosts: the targets input is empty');
  const asText = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, inputText(v)]));

  // What the server would run; its problems are the server's words, by input.
  let mode = options.mode ?? config.mode;
  let launch: Awaited<ReturnType<Client['check']>>;
  try {
    launch = await client.check(config.id, { mode, inputs: asText });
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
  const generatedPath = relativeTo(folder.uri, generatedDir(document.uri));
  const git = await gitState(
    folder.uri,
    (p) => (p.startsWith(`${flowDir}/`) || p === flowFile) && !p.startsWith(`${generatedPath}/`),
  );
  const drift = git?.dirty.length
    ? `Uncommitted changes (${git.dirty.slice(0, 4).join(', ')}): the server runs ${launch.commit.slice(0, 7)}, without them`
    : git?.sha && git.sha !== launch.commit
      ? `The server runs ${launch.commit.slice(0, 7)}, not your HEAD ${git.commit}: push your work so the server runs it`
      : undefined;

  // AFD-282: work the server does not have can be checked there as a dev run (check mode only).
  const mayDev = !!drift && features.includes('dev-runs');
  let devRun = options.dev === true;
  if (devRun && !features.includes('dev-runs'))
    return fail(
      'This server does not take dev runs: push the work, then run it',
      undefined,
      'check',
    );
  if (!(deps.testMode && options.yes)) {
    const detail = [
      `Server: ${client.base}`,
      `Launch configuration: ${config.name}`,
      `Commit: ${launch.commit.slice(0, 12)}${launch.ref ? ` (newest of ${launch.ref})` : ''}`,
      `Targets: ${launch.targets.length} (${launch.targets.slice(0, 8).join(', ')}${launch.targets.length > 8 ? ', …' : ''})`,
      ...(launch.inventory ? [`Inventory: ${launch.inventory}`] : []),
      ...(drift ? [drift] : []),
      ...(mayDev
        ? [
            'Check My Work on Server sends your work, committed or not, and checks it there (check mode: bound steps report what they would change).',
          ]
        : []),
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

  let run: RunnerRun;
  try {
    run = await client.launch(config.id, { mode, inputs: asText, ...(dev ? { dev } : {}) });
  } catch (e) {
    return fail((e as Error).message, undefined, mode);
  }
  const url = client.runUrl(run.id);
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
  });
  const base = { id, mode, startedAt, flowVersion: doc.flow.version, design: nodeDesigns(doc) };
  // A dev run runs the local work: nothing drifted from it.
  const info = { url, config: config.name, ...(dev ? { dev: true } : drift ? { drift } : {}) };
  deps.report(viewOf(base, run, info, undefined, new Set()));
  // Stop Run (AFD-39) stops it on the server; following then ends with it.
  const stopping = runStarted(document.uri, async () => {
    await client.cancel(run.id);
  });

  let last = viewOf(base, run, info, undefined, new Set());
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
          const mayDecide = new Set(gates.filter((g) => g.mayDecide).map((g) => g.node.id));
          last = viewOf(base, run, info, served, mayDecide);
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
  if (drift && run.state !== 'cancelled') void vscode.window.showWarningMessage(drift);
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
): Promise<string | undefined> {
  const client = await runnerClient(scope, secrets);
  if ('error' in client) return client.error;
  try {
    await client.decide(runId, node, decision, comment);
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
