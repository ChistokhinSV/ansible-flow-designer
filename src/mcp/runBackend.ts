// AFD-398 (ADR-0041): runs for the run tools of the stdio MCP server, without VS Code. The flow's
// code is generated into a folder of the run's own beside generated/ (the flow's generated/ is not
// touched), the Ansible environment and the inventory come from the user's settings as for
// flow_scenarios verify, the inventory is asked through a probe of that environment, and the run
// goes through the shared runFlow with a plain child process. Runs are kept in the extension's
// storage the server was installed in, so VS Code lists them with its own.
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type { PartialArg } from '../core/ai/runTools';
import type { GenerateResult } from '../core/engine/types';
import type { SchemaValidator } from '../core/flow/schema';
import type { FlowDocument } from '../core/flow/types';
import type { RunView } from '../core/protocol';
import { stripAnsi } from '../core/run/ansi';
import { insidePaths, type ProcessSpec, probeProcess } from '../core/run/command';
import { type Environment, resolveEnvironment, settingsFromJson } from '../core/run/environment';
import { targetsOf } from '../core/run/launch';
import { REDACTED, secretValues } from '../core/run/redact';
import type { Scenario, ScenarioResult } from '../core/scenario/scenarios';
import { makeCodeDir, sweepCodeDirs } from '../node/ai/agentCode';
import {
  type AgentRunBackend,
  AgentRuns,
  mcpStorage,
  type PreparedRun,
  type StartHooks,
  type StartRequest,
} from '../node/ai/agentRuns';
import { readForRun } from '../node/ai/runPrepare';
import { ProbeClient } from '../node/env/probeClient';
import { agentRunSettings, environmentSettings, runInventory } from '../node/env/userSettings';
import type { Execution } from '../node/run/exec';
import { launchFacts, type RunProbe, repositoryCallbacks } from '../node/run/facts';
import { playbookHosts } from '../node/run/prompts';
import { runFlow } from '../node/run/runFlow';
import { keepAgentVerdicts } from '../node/scenario/verdictFile';
import { copiesOf } from '../node/ssh/copies';
import { syncWorkspace } from '../node/ssh/remote';
import type { FsFlowIO } from './fsIO';

interface Context {
  file: string;
  root: string;
  env: Environment;
  code?: GenerateResult;
  inventory?: string;
  probe?: RunProbe;
}

const posix = (p: string) => p.replaceAll('\\', '/');

// AFD-416: FsFlowIO.repoFindings loads the repository file checks from this bundle. AFD-418: and
// its scenario checks in Ansible the scenario runner (with the process start and stop).
export { sameKeyBeside, sameKeyFindings, sameKeyText } from '../node/flowSiblings';
export { repoFileFindings } from '../node/repoFiles';
export { runScenarios } from '../node/scenario/runner';

/**
 * AFD-419: keeps a verify's verdicts where VS Code reads them (the storage the server was installed
 * in), so its Scenarios tab shows the assistant's verify. Best effort: a verdict not kept is only
 * missing from the tab.
 */
export async function keepScenarioVerdicts(
  flowFile: string,
  doc: FlowDocument,
  scenarios: readonly Scenario[],
  results: readonly ScenarioResult[],
  at: string,
): Promise<void> {
  const storage = mcpStorage(__dirname, process.env, tmpdir());
  await keepAgentVerdicts(storage, flowFile, doc, scenarios, results, at).catch(() => undefined);
}

export interface HeadlessOptions {
  storage: string;
  /** The probe folder shipped beside mcp.js. */
  probeDir: string;
  schema: SchemaValidator;
  client: () => { name: string; version?: string } | undefined;
  log?: (line: string) => void;
  /** Tests: the inventory's answers without a probe process. */
  probe?: (root: string, env: Environment & { label: string }) => RunProbe;
  /** Tests: the run's process, with where its output goes. */
  execute?: (
    spec: ProcessSpec,
    env: Record<string, string>,
    log: (line: string) => void,
  ) => Execution | Promise<Execution>;
}

export class HeadlessRuns implements AgentRunBackend {
  readonly source = 'mcp' as const;
  private readonly probes = new Map<string, ProbeClient>();

  constructor(
    private readonly io: FsFlowIO,
    private readonly o: HeadlessOptions,
  ) {}

  storage(): string {
    return this.o.storage;
  }

  client() {
    return this.o.client();
  }

  settings() {
    return agentRunSettings();
  }

  /** Stops the probes (the server is closing). */
  dispose(): void {
    for (const p of this.probes.values()) p.dispose();
    this.probes.clear();
  }

  private probe(root: string, env: Environment & { label: string }): RunProbe {
    if (this.o.probe) return this.o.probe(root, env);
    const key = `${root}\n${JSON.stringify(env)}`;
    let client = this.probes.get(key);
    if (!client) {
      const paths = { root, probe: this.o.probeDir };
      const spec = probeProcess(env, paths, `afd-probe-mcp-${process.pid}-${this.probes.size + 1}`);
      const inside =
        env.kind === 'local'
          ? undefined
          : env.kind === 'ssh' && !env.container
            ? 'ready'
            : insidePaths(env, paths).root;
      const before =
        env.kind === 'ssh'
          ? async () => {
              let fresh = false;
              const error = await syncWorkspace(env, paths, [], false, () => {
                fresh = true;
              });
              if (error) throw new Error(error);
              return fresh;
            }
          : undefined;
      client = new ProbeClient(spec, root, inside, this.o.log, before);
      this.probes.set(key, client);
    }
    return { client, label: env.label };
  }

  async prepare(
    path: string | undefined,
    inputs: Record<string, unknown>,
    partial?: PartialArg,
  ): Promise<PreparedRun | { error: string }> {
    let target: { file: string; root: string; shown: string };
    try {
      target = await this.io.runTarget(path);
    } catch (e) {
      return { error: (e as Error).message };
    }
    const read = await readForRun({
      text: await fs.readFile(target.file, 'utf8'),
      path: target.shown,
      root: target.root,
      flowDir: dirname(target.file),
      source: basename(target.file),
      inputs,
      ...(partial ? { partial } : {}),
      schema: this.o.schema,
    });
    if ('error' in read) return read;
    const { preflight, doc } = read;
    const settings = await environmentSettings(target.root);
    const { afd, redhat } = settingsFromJson(settings.json);
    const env = resolveEnvironment(afd, redhat, process.platform, basename(target.root), copiesOf);
    const inventory = (await runInventory(target.root)) || undefined;
    preflight.inventory = inventory ?? 'the default of ansible.cfg';
    const context: Context = {
      file: target.file,
      root: target.root,
      env: env.ok ? env.env : ({ kind: 'local' } as unknown as Environment),
      ...(read.code ? { code: read.code } : {}),
      ...(inventory ? { inventory } : {}),
    };
    if (!env.ok) {
      preflight.environmentError = `${env.error}. Set afd.environment.* in your VS Code user settings (Set Up Ansible Environment… does it).${settings.ignoredWorkspace ? ' The workspace’s .vscode/settings.json sets one, which the server uses only when started with AFD_MCP_WORKSPACE_ENVIRONMENT=1.' : ''}`;
    } else {
      preflight.environment = env.env.label;
      const ready =
        !preflight.missing.length &&
        !preflight.inputProblems.length &&
        targetsOf(doc, preflight.inputs).length > 0;
      if (ready) {
        const probe = this.probe(target.root, env.env);
        context.probe = probe;
        const found = await launchFacts(
          doc,
          preflight.inputs,
          probe,
          inventory,
          undefined,
          await playbookHosts(doc, target.root),
        );
        if (found.ok) preflight.facts = found.facts;
        else preflight.factsError = found.error;
      } else if (!preflight.missing.length)
        preflight.factsError = 'No target hosts: the targets input is empty';
    }
    return {
      preflight,
      doc,
      model: read.model,
      flowId: doc.flow.id,
      ...(read.partial ? { partial: read.partial } : {}),
      context,
    };
  }

  async start(run: PreparedRun, req: StartRequest, hooks: StartHooks): Promise<RunView> {
    const ctx = run.context as Context;
    const code = ctx.code as GenerateResult;
    const facts = run.preflight.facts;
    // A folder of the run's own at generated/'s depth, so the code reaches the repository the
    // same way; never committed (it ignores itself), removed when the run ends.
    const codeDir = join(dirname(ctx.file), `.afd-agent-${req.id.toLowerCase()}`);
    await sweepCodeDirs(this.o.storage);
    const removeCode = await makeCodeDir(this.o.storage, codeDir);
    for (const f of code.files) await fs.writeFile(join(codeDir, f.name), f.text, 'utf8');
    const callbacks = ctx.probe ? await repositoryCallbacks(ctx.probe) : undefined;
    const hidden = secretValues(req.vaultPassword ? { '': req.vaultPassword } : {});
    const rel = (p: string) => posix(relative(ctx.root, p));
    // The output is plain text, not events (redactLine drops what is not JSON): the vault password
    // is replaced wherever it shows, and the terminal colours go.
    const log = (line: string) =>
      hooks.output?.(hidden.reduce((s, x) => s.split(x).join(REDACTED), stripAnsi(line)));
    const test = this.o.execute;
    const author = await Promise.resolve()
      .then(() => this.io.ops(run.preflight.path).author?.())
      .catch(() => undefined);
    return runFlow(
      {
        id: req.id,
        startedAt: new Date().toISOString(),
        mode: 'check',
        doc: run.doc,
        code,
        env: ctx.env,
        environment: run.preflight.environment ?? '',
        root: ctx.root,
        probeDir: this.o.probeDir,
        playbook: rel(join(codeDir, code.files[0]?.name ?? 'flow.yml')),
        ...(ctx.inventory ? { inventory: ctx.inventory } : {}),
        storage: this.o.storage,
        inputs: run.preflight.inputs,
        ...(req.vaultPassword !== undefined ? { vaultPassword: req.vaultPassword } : {}),
        ...(callbacks ? { callbacks } : {}),
        ...(run.partial
          ? {
              partial: {
                ...run.partial,
                line: run.preflight.partialLine ?? '',
                stubbed: [],
              },
            }
          : {}),
        syncAlso: [rel(codeDir)],
        ...(req.debug
          ? {
              step: {
                every: req.debug.every,
                points: req.debug.points,
                timeoutS: req.pauseTimeoutS,
                debug: true,
                failures: req.debug.failures,
              },
            }
          : {}),
        audit: {
          ...(author ? { user: author } : {}),
          flow: {
            id: run.doc.flow.id,
            key: run.doc.flow.key,
            version: run.doc.flow.version,
            file: run.preflight.path,
          },
          mode: 'check',
          environment: run.preflight.environment,
          inventory: facts?.sources ?? [],
          hosts: facts?.count ?? 0,
          targets: (facts?.uses ?? []).map((u) => ({
            target: u.declared,
            nodes: u.nodes,
            hosts: u.count,
          })),
          prod: facts?.prod ?? [],
          vault: req.vaultPassword !== undefined,
          ...(run.partial ? { partial: true } : {}),
          ...req.audit,
        },
        signal: req.signal,
      },
      {
        report: hooks.report,
        ...(test ? { execute: (spec, env) => test(spec, env, log) } : {}),
        log,
        started: (stop, driver) => {
          hooks.started(stop, driver);
          return undefined;
        },
        ended: removeCode,
      },
    );
  }
}

/**
 * The run tools of the MCP server (the lazily loaded bundle's export): the registry over the
 * headless backend, with the storage of the extension the server was installed in. `stopAll`
 * also stops the probes.
 */
export function createHeadlessRuns(
  io: FsFlowIO,
  o: Omit<HeadlessOptions, 'storage'> & { serverDir: string; env: NodeJS.ProcessEnv; tmp: string },
) {
  const { serverDir, env, tmp, ...rest } = o;
  const backend = new HeadlessRuns(io, { ...rest, storage: mcpStorage(serverDir, env, tmp) });
  const runs = new AgentRuns(backend);
  return {
    call: runs.call.bind(runs),
    live: () => runs.live(),
    stopAll: async () => {
      await runs.stopAll();
      backend.dispose();
    },
  };
}
