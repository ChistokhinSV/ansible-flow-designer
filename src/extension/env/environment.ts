// Settings → environment (ADR-0005, decision 6) and one probe session per repository and
// environment, restarted when the settings change.
import * as vscode from 'vscode';
import { insidePaths, probeProcess } from '../../core/run/command';
import {
  type AfdEnvSettings,
  type EnvironmentResult,
  type RedHatSettings,
  resolveEnvironment,
} from '../../core/run/environment';
import { ProbeClient } from '../../node/env/probeClient';
import { copiesOf } from '../../node/ssh/copies';
import { fetchCache, syncWorkspace } from '../../node/ssh/remote';

/** Why nothing runs in Restricted Mode: the repository's ansible.cfg, plugins and playbooks are code. */
export const UNTRUSTED =
  'This workspace is not trusted, so Ansible Flow does not start Ansible or the probe here: trust the workspace to run flows, lenses and the module catalog';

export function environmentFor(scope: vscode.Uri): EnvironmentResult {
  if (!vscode.workspace.isTrusted) return { ok: false, error: UNTRUSTED };
  const c = vscode.workspace.getConfiguration('afd', scope);
  // AFD-255: set or not matters for this one (not set: 0.83's `image` runs on the host).
  const sshImage = c.inspect<string>('environment.sshImage');
  const afd: AfdEnvSettings = {
    kind: c.get('environment.kind', 'auto'),
    containerEngine: c.get('environment.containerEngine', 'auto'),
    image: c.get('environment.image', ''),
    containerOptions: c.get<string[]>('environment.containerOptions', []),
    python: c.get('environment.python', ''),
    wslDistro: c.get('environment.wslDistro', ''),
    sshHost: c.get('environment.sshHost', ''),
    sshDir: c.get('environment.sshDir', ''),
    sshImage: sshImage?.workspaceFolderValue ?? sshImage?.workspaceValue ?? sshImage?.globalValue,
  };
  // Soft relationship with redhat.ansible: its settings are defaults when ours are unset.
  const a = vscode.workspace.getConfiguration('ansible', scope);
  const redhat: RedHatSettings = {
    eeEnabled: a.get<boolean>('executionEnvironment.enabled'),
    image: a.get<string>('executionEnvironment.image'),
    containerEngine: a.get<string>('executionEnvironment.containerEngine'),
    containerOptions: a.get<string>('executionEnvironment.containerOptions'),
    volumeMounts: a.get<RedHatSettings['volumeMounts']>('executionEnvironment.volumeMounts'),
    interpreterPath: a.get<string>('python.interpreterPath'),
  };
  const folder =
    vscode.workspace.getWorkspaceFolder(scope) ?? vscode.workspace.workspaceFolders?.[0];
  return resolveEnvironment(afd, redhat, process.platform, folder?.name, copiesOf);
}

/**
 * What a probe process is for (AFD-32): catalog dumps can take minutes, so they get their own
 * process and never hold up the lenses, Re-sync or a run's inventory check.
 */
export type ProbePurpose = 'main' | 'catalog';

export class ProbeManager implements vscode.Disposable {
  private readonly clients = new Map<string, ProbeClient>();
  private seq = 0;

  constructor(
    private readonly probeDir: string,
    /** Catalog cache on this machine (global storage), mounted into containers (M5). */
    private readonly cacheDir?: string,
    /** Where probe lifecycle and stderr lines go. */
    private readonly log: (line: string) => void = () => {},
  ) {}

  private keyOf(folder: vscode.Uri, purpose: ProbePurpose, env: unknown): string {
    return `${folder.toString()}|${purpose}|${JSON.stringify(env)}`;
  }

  /**
   * The probe for a repository folder in the configured environment (started lazily); `cache` is
   * the catalog cache as the probe sees it.
   */
  forFolder(
    folder: vscode.Uri,
    purpose: ProbePurpose = 'main',
  ):
    | {
        client: ProbeClient;
        label: string;
        cache?: string;
        /** AFD-247: brings what the probe wrote into its cache to the cache here (an SSH host). */
        fetchCache?: () => Promise<void>;
      }
    | { error: string } {
    const resolved = environmentFor(folder);
    if (!resolved.ok) return { error: resolved.error };
    const env = resolved.env;
    const paths = { root: folder.fsPath, probe: this.probeDir, cache: this.cacheDir };
    const key = this.keyOf(folder, purpose, env);
    let client = this.clients.get(key);
    if (!client) {
      const spec = probeProcess(env, paths, `afd-probe-${process.pid}-${++this.seq}`);
      // AFD-247: an SSH host's paths start at its home folder, which the probe reports.
      const inside =
        env.kind === 'local'
          ? undefined
          : env.kind === 'ssh' && !env.container
            ? 'ready'
            : insidePaths(env, paths).root;
      // An SSH host works on a copy: brought up to date before the probe starts and each call.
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
      client = new ProbeClient(spec, folder.fsPath, inside, this.log, before);
      this.clients.set(key, client);
    }
    // AFD-247: on an SSH host the path starts at `$HOME`, which only a shell expands, and this one
    // goes to the probe as a value: beside the copy it runs in, where it was made at the start.
    const cache =
      this.cacheDir &&
      (env.kind === 'ssh' && !env.container ? '../cache' : insidePaths(env, paths).cache);
    const local = this.cacheDir;
    const fetch =
      env.kind === 'ssh' && local
        ? async () => {
            const error = await fetchCache(env, local);
            if (error) throw new Error(error);
          }
        : undefined;
    return { client, label: env.label, cache, ...(fetch ? { fetchCache: fetch } : {}) };
  }

  /** Stops a folder's probe of this purpose (a catalog probe once its dump is done). */
  release(folder: vscode.Uri, purpose: ProbePurpose): void {
    const prefix = `${folder.toString()}|${purpose}|`;
    for (const [key, client] of this.clients)
      if (key.startsWith(prefix)) {
        client.dispose();
        this.clients.delete(key);
      }
  }

  dispose(): void {
    for (const c of this.clients.values()) c.dispose();
    this.clients.clear();
  }
}
