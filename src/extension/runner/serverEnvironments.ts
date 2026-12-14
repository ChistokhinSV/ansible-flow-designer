// AFD-438: the connected Ansible Flow Server's execution environments, for Switch Ansible
// Environment…, the module catalog and a dev run. `afd.runner.environment` names the one in use.
import * as vscode from 'vscode';
import type { ServerCatalogSource } from '../../node/catalog/serverCatalog';
import type { RunnerClient, RunnerEnvironment } from '../../node/runner/client';
import { projectOf, runnerClient, runnerConfigured } from './runnerRun';

/** The server environment this folder uses ('' for none). */
export const serverEnvironment = (scope: vscode.Uri): string =>
  runnerConfigured(scope)
    ? vscode.workspace.getConfiguration('afd', scope).get('runner.environment', '').trim()
    : '';

export interface ServerEnvironments {
  client: RunnerClient;
  environments: RunnerEnvironment[];
}

/** The environments of the project's workspace; `error` says why there are none to offer. */
export async function serverEnvironments(
  scope: vscode.Uri,
  secrets: vscode.SecretStorage,
): Promise<ServerEnvironments | { error: string }> {
  if (!vscode.workspace.isTrusted) return { error: 'The workspace is not trusted' };
  const client = await runnerClient(scope, secrets);
  if ('error' in client) return { error: client.error };
  const folder = vscode.workspace.getWorkspaceFolder(scope)?.uri ?? scope;
  try {
    if (!(await client.meta()).features?.includes('environments'))
      return { error: 'This server does not offer its environments to the designer: update it' };
    const project = await projectOf(client, folder);
    if (!project) return { error: `${client.base} has no project for this repository` };
    return { client, environments: await client.environments(project.workspace) };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Where the catalog of the folder's server environment comes from; undefined: none is in use. */
export async function serverCatalogSource(
  folder: vscode.Uri,
  secrets: vscode.SecretStorage,
): Promise<ServerCatalogSource | undefined> {
  const name = serverEnvironment(folder);
  if (!name) return undefined;
  const found = await serverEnvironments(folder, secrets);
  if ('error' in found)
    throw new Error(
      `The modules of the server environment ${name} could not be read: ${found.error}`,
    );
  const env = found.environments.find((e) => e.name === name);
  if (!env)
    throw new Error(
      `The server has no environment ${name}: choose another with Switch Ansible Environment…`,
    );
  return {
    name,
    catalog: () => found.client.environmentCatalog(env.id),
    docs: (collection) => found.client.collectionDocs(env.id, collection),
  };
}
