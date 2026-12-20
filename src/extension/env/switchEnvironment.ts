// AFD-255: Switch Ansible Environment…, from the Inventory view, the launch dialog and the Command
// Palette. The environments the settings already describe are one click away; anything else is
// Set Up Ansible Environment…. A switch is this workspace's (the user settings without a folder).
import * as vscode from 'vscode';
import { type ServerChoice, serverChoices } from '../../core/run/serverEnvironment';
import { environmentSwitches, type SwitchChoice, switchWrites } from '../../core/run/switch';
import { programsOnPath } from '../ai/launcher';
import { runnerConfigured } from '../runner/runnerRun';
import { serverEnvironment, serverEnvironments } from '../runner/serverEnvironments';
import { environmentFor } from './environment';
import { setUpEnvironment, wslDistros } from './setupEnvironment';

type Pick = vscode.QuickPickItem & { choice?: SwitchChoice; server?: ServerChoice; setup?: true };

/**
 * Resolves true when the environment was changed. `secrets` (AFD-438): the connected Ansible Flow
 * Server's environments are offered too.
 */
export async function switchEnvironment(
  scope?: vscode.Uri,
  secrets?: vscode.SecretStorage,
): Promise<boolean> {
  const folder =
    (scope && vscode.workspace.getWorkspaceFolder(scope)) ?? vscode.workspace.workspaceFolders?.[0];
  const afd = vscode.workspace.getConfiguration('afd', folder?.uri);
  const redhat = vscode.workspace.getConfiguration('ansible', folder?.uri);
  const [found, distros] = await Promise.all([programsOnPath(['docker', 'podman']), wslDistros()]);
  const at = folder?.uri ?? vscode.Uri.file('/');
  const now = environmentFor(at);
  const sshImage = afd.inspect<string>('environment.sshImage');
  const image =
    afd.get('environment.image', '') ||
    (redhat.get<boolean>('executionEnvironment.enabled')
      ? (redhat.get<string>('executionEnvironment.image') ?? '')
      : '');
  const choices = environmentSwitches(
    {
      image,
      containerEngine: afd.get('environment.containerEngine', 'auto'),
      wslDistro: afd.get('environment.wslDistro', ''),
      sshHost: afd.get('environment.sshHost', ''),
      sshImage:
        sshImage?.workspaceFolderValue ??
        sshImage?.workspaceValue ??
        sshImage?.globalValue ??
        afd.get('environment.image', ''),
      python: afd.get('environment.python', ''),
    },
    {
      platform: process.platform,
      docker: found.has('docker'),
      podman: found.has('podman'),
      distros,
    },
    now.ok ? now.env : undefined,
  );
  // AFD-438: the server's environments: their modules for pickers and checks, and their image
  // for local runs when this machine can pull it.
  const serverItems: Pick[] = [];
  if (folder && secrets && runnerConfigured(folder.uri)) {
    const listed = await serverEnvironments(folder.uri, secrets);
    // AFD-465: a second tick here is not where runs go: the header says so.
    serverItems.push({
      label: 'Modules and checks from Ansible Flow Server (runs stay here)',
      kind: vscode.QuickPickItemKind.Separator,
    });
    if ('error' in listed)
      serverItems.push({
        label: "The server's environments are not offered",
        detail: listed.error,
        iconPath: new vscode.ThemeIcon('warning'),
      });
    else
      for (const server of serverChoices(
        listed.environments,
        { environment: serverEnvironment(folder.uri), image },
        found.has('docker') || found.has('podman'),
      ))
        serverItems.push({
          label: server.label,
          detail: server.detail,
          description: server.current ? 'in use' : undefined,
          iconPath: new vscode.ThemeIcon(server.current ? 'check' : 'blank'),
          server,
        });
  }
  const items: Pick[] = [
    // AFD-465: where Run goes; Run on Server, in the run menu, goes to the server.
    ...(serverItems.length
      ? [{ label: 'Runs here', kind: vscode.QuickPickItemKind.Separator } as Pick]
      : []),
    ...choices.map(
      (choice): Pick => ({
        label: choice.label,
        detail: choice.detail,
        description: choice.current ? 'in use' : undefined,
        iconPath: new vscode.ThemeIcon(choice.current ? 'check' : 'blank'),
        choice,
      }),
    ),
    ...serverItems,
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    {
      label: 'Set Up Another…',
      detail: 'Docker or Podman with an image, another SSH host: the setup asks what it needs',
      iconPath: new vscode.ThemeIcon('add'),
      setup: true,
    },
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Switch Ansible Environment',
    placeHolder: now.ok ? `Now: ${now.env.label}` : 'No environment is set',
  });
  if (!picked) return false;
  if (picked.setup) return setUpEnvironment();
  if (picked.server) {
    if (picked.server.current) return false;
    await afd.update(
      'runner.environment',
      picked.server.environment || undefined,
      vscode.ConfigurationTarget.Workspace,
    );
    if (picked.server.image) {
      await afd.update('environment.kind', 'container', vscode.ConfigurationTarget.Workspace);
      await afd.update(
        'environment.image',
        picked.server.image,
        vscode.ConfigurationTarget.Workspace,
      );
    }
    vscode.window.setStatusBarMessage(
      picked.server.environment
        ? `Modules of the server environment ${picked.server.environment}`
        : 'Modules of the local environment',
      5000,
    );
    return true;
  }
  const choice = picked.choice;
  if (!choice || choice.current) return false;
  const target = folder ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  const workspaceImage = afd.inspect<string>('environment.image')?.workspaceValue;
  for (const [key, value] of Object.entries(switchWrites(choice, workspaceImage)))
    await afd.update(`environment.${key}`, value, target);
  const after = environmentFor(at);
  if (after.ok) vscode.window.setStatusBarMessage(`Ansible environment: ${after.env.label}`, 5000);
  else void vscode.window.showErrorMessage(after.error);
  return true;
}
