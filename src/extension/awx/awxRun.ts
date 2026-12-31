// Run in AWX (M7, ADR-0013): the flow's job template, launched with the flow inputs as extra vars,
// followed through its job events and mapped back to nodes like local runs. AWX's RBAC and
// activity stream are the audit of record (decision 18); the local audit log records the launch.
// The token lives in SecretStorage only.
import * as vscode from 'vscode';
import { commitLine } from '../../core/awx/launch';
import { launchVars, surveyAction, surveyFor } from '../../core/awx/survey';
import type { AwxJob, AwxJobTemplate, AwxNamed } from '../../core/awx/types';
import { engineFor } from '../../core/engine/engines';
import { delegatedTo, resolvePattern, targetUses } from '../../core/engine/targets';
import type { FlowCommand } from '../../core/flow/commands';
import { parseFlow } from '../../core/flow/document';
import { flowFileKey } from '../../core/flow/ids';
import { formatOf } from '../../core/flow/migrate';
import { buildModel, modelOf } from '../../core/flow/model';
import type { SchemaValidator } from '../../core/flow/schema';
import { nodeDesigns } from '../../core/flow/semantic';
import { runtimeKind } from '../../core/flow/status';
import type { FlowDocument } from '../../core/flow/types';
import type { RunErrorCode, RunView } from '../../core/protocol';
import {
  type AwxRunBase,
  cancelOf,
  followAgain,
  isOfAwx,
  isUnfinishedAwx,
  jobView,
  otherAwxWords,
  unfinishedView,
  unreachableWords,
  workflowEnd,
} from '../../node/awx/awxFollow';
import { runWorkflow, setupWorkflow } from '../../node/awx/awxWorkflow';
import { AwxClient, cleartextTo, followLimit, StoppedFollowing } from '../../node/awx/client';
import { type FollowedJob, followJob } from '../../node/awx/followJob';
import { lostLaunchWords, maybeLaunched, newestJob } from '../../node/awx/lostLaunch';
import { forgetRun, keepFinishedRun, unfinishedRuns } from '../../node/run/pastRuns';
import { KEEP_RUNS } from '../../node/run/storage';
import { TIMEOUTS } from '../../node/timeouts';
import { generatedDir } from '../codegen';
import { CANCELLED } from '../errors';
import { gitState } from '../gitHead';
import { appendAudit } from '../run/audit';
import { collectInputs, targetsOf } from '../run/inputs';
import { auditHeader, prepareRun, stamp } from '../run/prepare';
import { runPreparing, runStarted } from '../run/stop';
import { relativeTo } from '../sync/codeSync';

/**
 * Follows a launched job or workflow under a cancellable notification (AFD-29). Cancelling, or the
 * follow limit, stops the polling only: the job keeps running in AWX.
 */
function following<T>(
  title: string,
  follow: (stop: () => 'cancelled' | 'timeout' | undefined) => Promise<T>,
): Promise<T> {
  return Promise.resolve(
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title, cancellable: true },
      (_progress, token) => follow(followLimit(() => token.isCancellationRequested)),
    ),
  );
}

/** After following stopped: the job still runs in AWX, so offer to cancel it there or open it. */
function offerCancel(awx: AwxClient, stopped: StoppedFollowing): void {
  const cancel = 'Cancel It in AWX';
  const open = 'Open in AWX';
  void vscode.window.showWarningMessage(stopped.message, cancel, open).then(async (pick) => {
    if (pick === open) await vscode.env.openExternal(vscode.Uri.parse(stopped.url));
    if (pick !== cancel) return;
    try {
      if (stopped.kind === 'job') await awx.cancel(stopped.id);
      else await awx.cancelWorkflow(stopped.id);
      void vscode.window.showInformationMessage(`AWX ${stopped.kind} ${stopped.id} was cancelled`);
    } catch (e) {
      void vscode.window.showErrorMessage((e as Error).message);
    }
  });
}

/** The runtime to record after Set Up AWX Template: format 2 keeps the template only (AFD-50). */
function runtimeFor(
  doc: FlowDocument,
  kind: 'awx_workflow' | 'awx_job',
  template: string,
  credentials: readonly AwxNamed[],
  ee: AwxNamed | undefined,
): NonNullable<FlowDocument['flow']['runtime']> {
  if (formatOf(doc) >= 2) {
    // Format 2 keeps what the template was set up with (AFD-52); the kind follows from the flow.
    const { kind: _kind, ...rest } = doc.flow.runtime ?? {};
    return {
      ...rest,
      template,
      ...(credentials.length ? { credentials: credentials.map((c) => c.name) } : {}),
      ...(ee ? { execution_environment: ee.name } : {}),
    };
  }
  return { ...doc.flow.runtime, kind, template };
}
export interface AwxDeps {
  secrets: vscode.SecretStorage;
  storage: vscode.Uri;
  state: vscode.Memento;
  schema: SchemaValidator;
  testMode: boolean;
  report(run: RunView): void;
  runCommand(command: FlowCommand): Promise<{ ok: boolean; error?: string }>;
}

export interface AwxPicks {
  project: string;
  inventory: string;
  environment?: string;
  credentials?: string[];
  /** A survey changed in AWX: replace or keep it, without asking (tests). */
  survey?: 'replace' | 'keep';
}

export function templateName(doc: FlowDocument): string {
  return `AFD · ${doc.flow.key}`;
}

/**
 * AFD-161: what weakens the token's transport (no TLS check, plain http) comes from the user's
 * own settings only. A repository's .vscode/settings.json could otherwise turn it on for the AWX
 * the user's token is stored for.
 */
function userOnly(c: vscode.WorkspaceConfiguration, key: string, fallback: boolean): boolean {
  return c.inspect<boolean>(key)?.globalValue ?? fallback;
}

const warnedTls = new Set<string>();

function settings(scope: vscode.Uri): { url: string; verifyTls: boolean; allowHttp: boolean } {
  const c = vscode.workspace.getConfiguration('afd', scope);
  const url = (c.get<string>('awx.url', '') ?? '').trim().replace(/\/+$/, '');
  const verifyTls = userOnly(c, 'awx.verifyTls', true);
  if (url && !verifyTls && !warnedTls.has(url)) {
    warnedTls.add(url);
    void vscode.window.showWarningMessage(
      `AWX TLS verification is off (afd.awx.verifyTls): the token for ${url} goes to whoever answers there. Use this for a lab AWX only.`,
    );
  }
  return { url, verifyTls, allowHttp: userOnly(c, 'awx.allowHttp', false) };
}

const tokenKey = (url: string) => `afd.awx.token:${url}`;

/** AFD-161: why the token may not go to this address, or undefined. */
function cleartext(url: string, allowHttp: boolean): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `afd.awx.url is not an address: ${url}`;
  }
  if (!cleartextTo(parsed) || allowHttp) return undefined;
  return `${url} is plain http, so the AWX token would travel unencrypted: use https, or turn on afd.awx.allowHttp in your user settings (a lab AWX only)`;
}

/**
 * AFD-140: the flow decides which AWX template runs, with which extra vars, and (format 2) which
 * credentials and execution environment the template gets. In Restricted Mode the user-level AWX
 * address and token would still be used, so setting up and launching need a trusted workspace,
 * as local runs do. Importing from AWX only reads, and stays allowed.
 */
export const AWX_UNTRUSTED =
  'This workspace is not trusted, so Ansible Flow does not set up or launch AWX templates from its flows: trust the workspace first';

export async function awxClient(
  scope: vscode.Uri,
  secrets: vscode.SecretStorage,
): Promise<AwxClient | { error: string; code: RunErrorCode }> {
  const { url, verifyTls, allowHttp } = settings(scope);
  if (!url) return { error: 'Set afd.awx.url to the AWX address first', code: 'awx-url' };
  const plain = cleartext(url, allowHttp);
  if (plain) return { error: plain, code: 'awx-url' };
  const token = await secrets.get(tokenKey(url));
  if (!token)
    return {
      error: `No AWX token for ${url}: run "Ansible Flow: Set AWX Token"`,
      code: 'awx-token',
    };
  return new AwxClient(url, token, { verifyTls, allowHttp });
}

/** Stores a token for the configured AWX after checking it (never shown or logged again). */
export async function setToken(
  scope: vscode.Uri,
  secrets: vscode.SecretStorage,
  given?: string,
): Promise<string | undefined> {
  const { url, verifyTls, allowHttp } = settings(scope);
  if (!url) return 'Set afd.awx.url to the AWX address first';
  const plain = cleartext(url, allowHttp);
  if (plain) return plain;
  const token =
    given ??
    (await vscode.window.showInputBox({
      title: `AWX token for ${url}`,
      prompt: 'A personal access token (Users → Tokens in AWX); stored in VS Code SecretStorage',
      password: true,
      ignoreFocusOut: true,
    }));
  if (!token) return 'Cancelled';
  try {
    const me = await new AwxClient(url, token, { verifyTls, allowHttp }).get<{
      results: { username: string }[];
    }>('/api/v2/me/');
    await secrets.store(tokenKey(url), token);
    if (!given)
      void vscode.window.showInformationMessage(
        `AWX token stored for ${me.results[0]?.username ?? 'the user'} at ${url}.`,
      );
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

export async function clearToken(scope: vscode.Uri, secrets: vscode.SecretStorage): Promise<void> {
  const { url } = settings(scope);
  if (url) await secrets.delete(tokenKey(url));
}

async function pick<T extends AwxNamed>(
  items: T[],
  title: string,
  name?: string,
  optional = false,
): Promise<T | undefined | null> {
  if (name) return items.find((i) => i.name === name) ?? null;
  const choice = await vscode.window.showQuickPick(
    [
      ...(optional ? [{ label: '(none)', item: undefined as T | undefined }] : []),
      ...items.map((i) => ({ label: i.name, item: i as T | undefined })),
    ],
    { title, ignoreFocusOut: true },
  );
  return choice ? choice.item : null;
}

/** Why AWX cannot run these playbooks yet (after one project update), or undefined. */
async function missingPlaybooks(
  awx: AwxClient,
  project: AwxNamed,
  playbooks: string[],
): Promise<string | undefined> {
  let books = await awx.get<string[]>(`/api/v2/projects/${project.id}/playbooks/`);
  if (playbooks.every((p) => books.includes(p))) return undefined;
  const status = await waitForProject(awx, project.id);
  books = await awx.get<string[]>(`/api/v2/projects/${project.id}/playbooks/`);
  const missing = playbooks.filter((p) => !books.includes(p));
  return missing.length === 0
    ? undefined
    : `AWX project "${project.name}" has no ${missing.join(', ')} (update ${status}): commit and push the flow, then try again`;
}

async function waitForProject(awx: AwxClient, project: number): Promise<string> {
  const update = await awx.post<{ id: number }>(`/api/v2/projects/${project}/update/`, {});
  const t0 = Date.now();
  while (Date.now() - t0 < TIMEOUTS.awxProjectSync) {
    const u = await awx.get<{ status: string }>(`/api/v2/project_updates/${update.id}/`);
    if (['successful', 'failed', 'error', 'canceled'].includes(u.status)) return u.status;
    await new Promise((r) => setTimeout(r, TIMEOUTS.awxPoll));
  }
  return 'timeout';
}

/**
 * "Set up AWX template" (decision M7-3): picks the AWX project, inventory, execution environment
 * and credentials, creates or updates the job template for the generated playbook, and writes
 * its name to flow.runtime (one edit).
 */
type SurveyOutcome = 'written' | 'same' | 'kept';

/**
 * The template's survey from the flow inputs (AFD-59): written where there is none or ours is as we
 * left it; a survey changed in AWX is replaced only when the user says so (`choice` in tests).
 */
async function applySurvey(
  awx: AwxClient,
  kind: 'job_templates' | 'workflow_job_templates',
  template: AwxNamed,
  doc: FlowDocument,
  choice?: 'replace' | 'keep',
): Promise<SurveyOutcome> {
  const wanted = surveyFor(doc);
  const action = surveyAction(await awx.survey(kind, template.id), wanted);
  if (action === 'same') return 'same';
  if (action === 'ask') {
    const replace = 'Replace Survey';
    const pick =
      choice === undefined
        ? await vscode.window.showWarningMessage(
            `The survey of ${template.name} was changed in AWX. Replace it with the flow's inputs?`,
            { modal: true, detail: 'Keep it to leave the questions as they are in AWX.' },
            replace,
            'Keep It',
          )
        : choice === 'replace'
          ? replace
          : undefined;
    if (pick !== replace) return 'kept';
  }
  await awx.setSurvey(kind, template.id, wanted);
  return 'written';
}

export async function setupTemplate(
  document: vscode.TextDocument,
  deps: AwxDeps,
  picks?: AwxPicks,
): Promise<{ ok: boolean; error?: string; template?: string; survey?: SurveyOutcome }> {
  if (!vscode.workspace.isTrusted) return { ok: false, error: AWX_UNTRUSTED };
  const doc = parseFlow(document.getText()).doc;
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (!doc || !folder)
    return { ok: false, error: 'Open a valid flow inside its repository folder' };
  const awx = await awxClient(document.uri, deps.secrets);
  if ('error' in awx) return { ok: false, error: awx.error };
  try {
    const project = await pick(
      await awx.list<AwxNamed>('projects'),
      'AWX project that holds this repository',
      picks?.project,
    );
    if (!project)
      return {
        ok: false,
        error: project === null && picks ? `No AWX project ${picks.project}` : 'Cancelled',
      };
    const inventory = await pick(
      await awx.list<AwxNamed>('inventories'),
      'Inventory',
      picks?.inventory,
    );
    if (!inventory)
      return {
        ok: false,
        error: inventory === null && picks ? `No AWX inventory ${picks.inventory}` : 'Cancelled',
      };
    // Format 2 (AFD-52): what the flow names is what the template gets; the rest is asked.
    const named = formatOf(doc) >= 2 ? doc.flow.runtime : undefined;
    const ees = await awx.list<AwxNamed>('execution_environments');
    const wantEe = picks?.environment ?? named?.execution_environment;
    const ee =
      picks || wantEe
        ? wantEe
          ? (ees.find((e) => e.name === wantEe) ?? null)
          : undefined
        : await pick(ees, 'Execution environment (ansible-core 2.19+)', undefined, true);
    if (ee === null)
      return {
        ok: false,
        error: wantEe ? `No AWX execution environment ${wantEe}` : 'Cancelled',
      };
    let credentials: AwxNamed[] = [];
    const all = await awx.list<AwxNamed>('credentials');
    const wantCreds = picks?.credentials ?? named?.credentials;
    if (picks || wantCreds?.length) {
      credentials = all.filter((c) => wantCreds?.includes(c.name));
      const missing = (wantCreds ?? []).filter((n) => !credentials.some((c) => c.name === n));
      if (missing.length) return { ok: false, error: `No AWX credential ${missing.join(', ')}` };
      // AFD-140: credentials the flow file names are attached only once the user agrees.
      if (!picks && credentials.length) {
        const attach = 'Attach Credentials';
        const go = await vscode.window.showWarningMessage(
          `The flow asks for the AWX credentials ${credentials.map((c) => `"${c.name}"`).join(', ')} on its template. Attach them?`,
          { modal: true, detail: 'They come from flow.runtime.credentials in the flow file.' },
          attach,
        );
        if (go !== attach) return { ok: false, error: 'Cancelled' };
      }
    } else {
      const chosen = await vscode.window.showQuickPick(
        all.map((c) => ({ label: c.name, item: c })),
        { title: 'Credentials (machine, vault …)', canPickMany: true, ignoreFocusOut: true },
      );
      if (!chosen) return { ok: false, error: 'Cancelled' };
      credentials = chosen.map((c) => c.item);
    }
    // Top-level approvals: an AWX workflow of segment playbooks (AFD-11, ADR-0016).
    const plan = engineFor(doc).generate(doc, { source: document.uri.path.split('/').pop() ?? '' });
    if (!plan.ok)
      return { ok: false, error: plan.findings[0]?.message ?? 'Code generation failed' };
    const blocked = plan.findings.filter((f) => f.code === 'codegen-segments');
    if (blocked.length > 0)
      return {
        ok: false,
        error: `AWX cannot run this flow as a workflow: ${blocked.map((f) => f.message).join('; ')}`,
      };
    if (plan.segments) {
      const dir = generatedDir(document.uri);
      const playbooks = plan.segments.map((s) =>
        relativeTo(folder.uri, vscode.Uri.joinPath(dir, s.file)),
      );
      const missing = await missingPlaybooks(awx, project, playbooks);
      if (missing) return { ok: false, error: missing };
      const name = await setupWorkflow(awx, doc, plan.segments, {
        project,
        inventory,
        environment: ee ?? undefined,
        credentials,
        playbooks,
      });
      const workflow = await awx.named<AwxNamed>('workflow_job_templates', name);
      const survey = workflow
        ? await applySurvey(
            awx,
            'workflow_job_templates',
            workflow,
            doc,
            picks ? (picks.survey ?? 'keep') : undefined,
          )
        : undefined;
      const runtime = runtimeFor(doc, 'awx_workflow', name, credentials, ee ?? undefined);
      if (JSON.stringify(runtime) !== JSON.stringify(doc.flow.runtime ?? {})) {
        const r = await deps.runCommand({ kind: 'updateFlow', patch: { runtime } });
        if (!r.ok) return { ok: false, error: r.error };
      }
      return { ok: true, template: name, survey };
    }
    const playbook = relativeTo(
      folder.uri,
      vscode.Uri.joinPath(generatedDir(document.uri), `${flowFileKey(doc.flow.key)}.yml`),
    );
    const missing = await missingPlaybooks(awx, project, [playbook]);
    if (missing) return { ok: false, error: missing };
    const name = templateName(doc);
    // AFD-140: a template of that name made for another project or playbook (another flow with
    // the same key) is changed only once the user agrees.
    const existing = await awx.named<AwxJobTemplate>('job_templates', name);
    if (!picks && existing && (existing.project !== project.id || existing.playbook !== playbook)) {
      const update = 'Update Template';
      const go = await vscode.window.showWarningMessage(
        `AWX already has a job template "${name}" that runs ${existing.playbook || 'another playbook'}. Point it at this flow's ${playbook}?`,
        { modal: true, detail: 'Another flow with the same key may use it.' },
        update,
      );
      if (go !== update) return { ok: false, error: 'Cancelled' };
    }
    const jt = await awx.upsertTemplate({
      name,
      description: `Ansible Flow Designer: ${doc.flow.name} (${doc.flow.key}), generated playbook`,
      project: project.id,
      playbook,
      inventory: inventory.id,
      execution_environment: ee?.id,
      credentials: credentials.map((c) => c.id),
    });
    const survey = await applySurvey(
      awx,
      'job_templates',
      jt,
      doc,
      picks ? (picks.survey ?? 'keep') : undefined,
    );
    const runtime = runtimeFor(doc, 'awx_job', name, credentials, ee ?? undefined);
    if (JSON.stringify(runtime) !== JSON.stringify(doc.flow.runtime ?? {})) {
      const r = await deps.runCommand({ kind: 'updateFlow', patch: { runtime } });
      if (!r.ok) return { ok: false, error: r.error };
    }
    return { ok: true, template: name, survey };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/**
 * AFD-386: an AWX run that ended is kept like a local one (run.json in the flow's runs folder), so
 * Run mode lists it after a reload. Kept before it is reported: the report reads the list again.
 */
async function keepAwxRun(
  deps: AwxDeps,
  document: vscode.TextDocument,
  doc: FlowDocument,
  run: RunView,
) {
  const keep = vscode.workspace
    .getConfiguration('afd', document.uri)
    .get<number>('runs.keep', KEEP_RUNS);
  await keepFinishedRun(deps.storage.fsPath, doc.flow.id, run, keep);
}

/** AFD-564: a Stop during the launch that AWX did not take: it is said, since the job goes on. */
const notStopped = (e: unknown) =>
  void vscode.window.showErrorMessage(`The run in AWX was not stopped: ${(e as Error).message}`);

/** Launch in AWX: inputs, a confirmation, the job, then its events until it ends. */
export async function launchInAwx(
  document: vscode.TextDocument,
  deps: AwxDeps,
  options: { inputs?: Record<string, unknown>; yes?: boolean } = {},
): Promise<RunView> {
  // AFD-564: Stop holds while the launch is prepared too.
  const preparing = runPreparing(document.uri);
  try {
    return await prepareAndLaunch(document, deps, options, preparing.signal);
  } finally {
    preparing.done();
  }
}

async function prepareAndLaunch(
  document: vscode.TextDocument,
  deps: AwxDeps,
  options: { inputs?: Record<string, unknown>; yes?: boolean },
  signal: AbortSignal,
): Promise<RunView> {
  const id = stamp();
  const startedAt = new Date().toISOString();
  const fail = (error: string, errorCode?: RunErrorCode): RunView => {
    const run: RunView = {
      id,
      mode: 'real',
      state: 'error',
      startedAt,
      error,
      source: 'awx',
      ...(errorCode ? { errorCode } : {}),
      // AFD-410: no job was launched: an AWX launch that did not start, not a local run.
      notStarted: 'awx',
    };
    deps.report(run);
    return run;
  };
  const prepared = await prepareRun(document, deps.schema);
  if (!prepared.ok) return fail(prepared.error);
  const { folder, generated, doc } = prepared;
  const name = doc.flow.runtime?.template;
  if (!name)
    return fail(
      'The flow has no AWX job template: run "Set Up AWX Template" first',
      'awx-template',
    );
  if (!vscode.workspace.isTrusted) return fail(AWX_UNTRUSTED, 'environment');
  const awx = await awxClient(document.uri, deps.secrets);
  if ('error' in awx) return fail(awx.error, awx.code);

  const workflow = runtimeKind(modelOf(doc)) === 'awx_workflow';
  const segments = generated.result.segments;
  if (workflow && !segments)
    return fail('The flow has no approvals to split any more: run "Set Up AWX Template" again');
  if (!workflow && segments)
    return fail('The flow has approvals: run "Set Up AWX Template" to create its AWX workflow');
  let template: AwxNamed | undefined;
  try {
    template = await awx.named<AwxNamed>(
      workflow ? 'workflow_job_templates' : 'job_templates',
      name,
    );
  } catch (e) {
    return fail((e as Error).message);
  }
  if (!template)
    return fail(
      `AWX has no ${workflow ? 'workflow' : 'job'} template "${name}": run "Set Up AWX Template"`,
    );
  const inputs = await collectInputs(doc, options.inputs, deps.state);
  if (!inputs) return fail(CANCELLED, 'cancelled');
  const targets = targetsOf(doc, inputs);
  if (targets.length === 0) return fail('No target hosts: the targets input is empty');

  const flowDir = relativeTo(folder.uri, vscode.Uri.joinPath(document.uri, '..'));
  const git = await gitState(folder.uri, (p) => p.startsWith(`${flowDir}/`));
  if (signal.aborted) return fail(CANCELLED, 'cancelled');
  // Nodes with an inventory_target run there, in AWX's inventory (AFD-14).
  const uses = targetUses(buildModel(doc));
  if (!(deps.testMode && options.yes)) {
    const detail = [
      'AWX runs the flow for real (not check mode) with its own inventory and credentials.',
      `Template: ${name} (${awx.base})`,
      `Targets: ${targets.length} (${targets.slice(0, 8).join(', ')}${targets.length > 8 ? ', …' : ''})`,
      ...uses.map(
        (u) =>
          `Also on inventory_target ${resolvePattern(u.target, inputs) ?? u.target} (${u.nodes.map((k) => `[${k}]`).join(', ')}), in AWX's inventory`,
      ),
      ...delegatedTo(buildModel(doc)).map(
        (u) =>
          `Also on ${resolvePattern(u.target, inputs) ?? u.target}, delegated to by ${u.nodes.map((k) => `[${k}]`).join(', ')}`,
      ),
      ...(segments ?? [])
        .filter((s) => s.gate)
        .map((s) => {
          const gate = buildModel(doc).nodes.get(s.gate as string)?.node;
          return `Approval in AWX: [${gate?.key}] ${gate?.title} (approve, deny or let it time out)`;
        }),
      commitLine(git),
    ];
    const go = 'Launch in AWX';
    const choice = await vscode.window.showWarningMessage(
      `Launch "${doc.flow.name}" in AWX?`,
      { modal: true, detail: detail.join('\n') },
      go,
    );
    if (choice !== go) return fail(CANCELLED, 'cancelled');
  }

  const launched = { id: template.id, name, workflow: !!workflow };
  const vars = launchVars(doc, inputs);
  // AFD-564: what is there now tells this launch's job from earlier ones when no answer comes.
  const before = await newestJob(awx, launched);
  if (signal.aborted) return fail(CANCELLED, 'cancelled');
  const lost = async (e: Error): Promise<RunView> => {
    const error = await lostLaunchWords(awx, launched, vars, before, e.message);
    const run: RunView = { id, mode: 'real', state: 'error', startedAt, error, source: 'awx' };
    deps.report(run);
    return run;
  };

  if (workflow && segments) {
    const audited = {
      run: id,
      ...(await auditHeader(document, doc)),
      mode: 'real',
      source: 'awx',
      awx: { url: awx.base, workflow: name },
      hosts: targets.length,
      targets: uses,
    };
    await appendAudit(deps.storage, { event: 'launch', ...audited });
    const base: AwxRunBase = {
      id,
      mode: 'real',
      startedAt,
      source: 'awx',
      flowVersion: doc.flow.version,
      design: nodeDesigns(doc),
      environment: `AWX workflow: ${name}`,
    };
    deps.report({ ...base, state: 'running' });
    const routes = generated.result.routes;
    // Stop Run (AFD-39) cancels the workflow in AWX; following then ends with it.
    let stopping: vscode.Disposable | undefined;
    let end: Awaited<ReturnType<typeof runWorkflow>>;
    followed.add(id);
    try {
      end = await following(`Following AWX workflow ${name}`, (stop) =>
        runWorkflow(
          {
            awx,
            doc,
            segments,
            routes,
            sha: git?.sha,
            stop,
            launched: (workflowJob) => {
              stopping = runStarted(document.uri, () => awx.cancelWorkflow(workflowJob));
              // Stopped while AWX started it.
              if (signal.aborted) void awx.cancelWorkflow(workflowJob).catch(notStopped);
              // AFD-399: kept as unfinished, so a reload follows it again.
              void keepAwxRun(
                deps,
                document,
                doc,
                unfinishedView(base, {
                  jobId: workflowJob,
                  url: `${awx.base}/#/jobs/workflow/${workflowJob}/output`,
                  template: name,
                  status: 'pending',
                  workflow: true,
                }),
              );
            },
            update: (s) =>
              deps.report({ ...base, state: 'running', awx: s.info, summary: s.summary }),
          },
          template.id,
          vars,
        ),
      );
    } catch (e) {
      stopping?.dispose();
      followed.delete(id);
      // No `stopping`: the launch itself failed.
      if (!stopping) return maybeLaunched(e) ? await lost(e) : fail((e as Error).message);
      // Stopped following: the person let it go, so a reload does not pick it up again. AWX
      // dropping out leaves it unfinished, followed again on the next open.
      if (e instanceof StoppedFollowing) {
        offerCancel(awx, e);
        await forgetRun(deps.storage.fsPath, doc.flow.id, id);
      }
      const run: RunView = { ...base, state: 'error', error: (e as Error).message };
      deps.report(run);
      return run;
    }
    stopping?.dispose();
    followed.delete(id);
    return finishAwxRun(deps, document, doc, workflowEnd(base, end), git?.commit);
  }

  let job: AwxJob;
  try {
    // A survey takes a host list as text (AFD-59).
    job = await awx.launch(template.id, vars);
  } catch (e) {
    if (!maybeLaunched(e)) return fail((e as Error).message);
    await appendAudit(deps.storage, {
      event: 'launch',
      run: id,
      ...(await auditHeader(document, doc)),
      mode: 'real',
      source: 'awx',
      awx: { url: awx.base, template: name },
      hosts: targets.length,
      targets: uses,
      started: 'not known',
    });
    return lost(e);
  }
  // Stop Run (AFD-39) cancels the job in AWX; following then ends with it as canceled.
  const stopping = runStarted(document.uri, () => awx.cancel(job.id));
  if (signal.aborted) void awx.cancel(job.id).catch(notStopped);
  const audit = {
    run: id,
    ...(await auditHeader(document, doc)),
    mode: 'real',
    source: 'awx',
    awx: { url: awx.base, template: name, job: job.id },
    hosts: targets.length,
    targets: uses,
  };
  await appendAudit(deps.storage, { event: 'launch', ...audit });

  const base: AwxRunBase = {
    id,
    mode: 'real',
    startedAt,
    source: 'awx',
    flowVersion: doc.flow.version,
    design: nodeDesigns(doc),
    environment: `AWX: ${name}`,
  };
  const routes = generated.result.routes;
  const tracked: FollowedJob = { job, events: [] };
  const view = (state: RunView['state']): RunView =>
    jobView(base, awx, tracked, { doc, routes, template: name, sha: git?.sha }, state);
  const first = view('running');
  deps.report(first);
  followed.add(id);
  // AFD-399: kept as unfinished, so a reload follows it again.
  if (first.awx) await keepAwxRun(deps, document, doc, unfinishedView(base, first.awx));
  const stopped = await following(`Following AWX job ${job.id}`, (stop) =>
    followJob(awx, tracked, { stop, changed: () => deps.report(view('running')) }),
  );
  stopping.dispose();
  followed.delete(id);
  if (stopped) {
    if (stopped instanceof StoppedFollowing) {
      offerCancel(awx, stopped);
      await forgetRun(deps.storage.fsPath, doc.flow.id, id);
    }
    const run = { ...view('error'), error: stopped.message };
    deps.report(run);
    return run;
  }
  const status = tracked.job.status;
  return finishAwxRun(
    deps,
    document,
    doc,
    view(status === 'error' || status === 'canceled' ? 'error' : 'done'),
    git?.commit,
  );
}

/** AFD-399: the runs this window follows now, so opening their flow again does not follow twice. */
const followed = new Set<string>();

/** The end of an AWX run: audited, kept in place of its unfinished record, then shown. */
async function finishAwxRun(
  deps: AwxDeps,
  document: vscode.TextDocument,
  doc: FlowDocument,
  final: RunView,
  head?: string,
): Promise<RunView> {
  await appendAudit(deps.storage, {
    event: 'finish',
    run: final.id,
    source: 'awx',
    job: final.awx?.jobId,
    status: final.awx?.status,
    hosts: final.summary?.hosts.length ?? 0,
  });
  await keepAwxRun(deps, document, doc, final);
  deps.report(final);
  if (final.awx?.revisionMismatch)
    void vscode.window.showWarningMessage(
      `AWX ran commit ${final.awx.revision?.slice(0, 7)}, not your HEAD ${head ?? 'unknown'}: push your changes to the AWX project's remote.`,
    );
  return final;
}

/**
 * AFD-399: when a flow opens, an AWX run of it still going when VS Code reloaded (waiting at an
 * approval, say) is followed again from AWX until it ends. Where AWX cannot be reached, the run
 * says so and stays unfinished, so the next open tries again.
 */
export async function followUnfinishedAwx(
  document: vscode.TextDocument,
  deps: AwxDeps,
): Promise<RunView | undefined> {
  const doc = parseFlow(document.getText()).doc;
  if (!doc) return undefined;
  const runs = await unfinishedRuns(deps.storage.fsPath, doc.flow.id, isUnfinishedAwx);
  const waiting = runs.filter((r) => !followed.has(r.id));
  if (waiting.length === 0) return undefined;
  const awx = await awxClient(document.uri, deps.secrets);
  // AFD-564: the ones of the AWX in use first; one of another AWX is only said.
  const here = 'error' in awx ? undefined : waiting.find((r) => isOfAwx(r, awx.base));
  const run = here ?? (waiting[0] as RunView);
  // Another opening of the flow took it while the token was read.
  if (followed.has(run.id)) return undefined;
  followed.add(run.id);
  let stopping: vscode.Disposable | undefined;
  try {
    if ('error' in awx) {
      const view: RunView = { ...run, state: 'error', error: unreachableWords(run, awx.error) };
      deps.report(view);
      return view;
    }
    if (!here) {
      const view: RunView = { ...run, state: 'error', error: otherAwxWords(run, awx.base) };
      deps.report(view);
      return view;
    }
    // AFD-405: Stop Run (the top bar, the Command Palette) cancels it in AWX, as after a launch.
    stopping = runStarted(document.uri, cancelOf(awx, run));
    deps.report(run);
    const plan = engineFor(doc).generate(doc, {
      source: document.uri.path.split('/').pop() ?? '',
    });
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const flowDir = folder
      ? relativeTo(folder.uri, vscode.Uri.joinPath(document.uri, '..'))
      : undefined;
    const git =
      folder && flowDir
        ? await gitState(folder.uri, (p) => p.startsWith(`${flowDir}/`))
        : undefined;
    const kind = run.awx?.workflow ? 'workflow' : 'job';
    const outcome = await following(`Following AWX ${kind} ${run.awx?.jobId} again`, (stop) =>
      followAgain({
        awx,
        doc,
        run,
        routes: plan.routes,
        segments: plan.segments,
        sha: git?.sha,
        stop,
        report: deps.report,
      }),
    );
    if (outcome.ended) return await finishAwxRun(deps, document, doc, outcome.run, git?.commit);
    if ('stopped' in outcome) {
      offerCancel(awx, outcome.stopped);
      await forgetRun(deps.storage.fsPath, doc.flow.id, run.id);
    }
    deps.report(outcome.run);
    return outcome.run;
  } finally {
    stopping?.dispose();
    followed.delete(run.id);
  }
}
