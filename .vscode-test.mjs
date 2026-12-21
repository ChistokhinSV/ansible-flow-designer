import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig } from '@vscode/test-cli';

const version = process.env.AFD_VSCODE_VERSION ?? 'stable';

// M7: the lab AWX for the `m7` suite (AFD_AWX_URL, AFD_AWX_TOKEN, AFD_AWX_GIT_REMOTE,
// AFD_AWX_GIT_SSH), and AFD-276's server for the `runner` suite (AFD_RUNNER_URL, AFD_RUNNER_TOKEN,
// AFD_RUNNER_WORKSPACE), may come from the gitignored .env; nothing else is read from it.
if (existsSync('.env'))
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(AFD_(?:AWX|RUNNER)_[A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }

// A fresh Git repository with the examples as committed flows, so tests can edit and save freely
// and the version bump can be checked against HEAD (ADR-0006).
const workspace = resolve('out/test-workspace');
rmSync(workspace, { recursive: true, force: true });
for (const key of ['edge-baseline', 'os-upgrade']) {
  mkdirSync(join(workspace, 'flows', key), { recursive: true });
  copyFileSync(
    join('examples', `${key}.flow.yaml`),
    join(workspace, 'flows', key, `${key}.flow.yaml`),
  );
}
// AFD-74: the Hello sample, as Open Sample Flow… copies it.
mkdirSync(join(workspace, 'flows', 'hello'), { recursive: true });
copyFileSync(
  join('samples', 'hello.flow.yaml'),
  join(workspace, 'flows', 'hello', 'hello.flow.yaml'),
);
// AFD-316: a flow with no layout block, as a server's lab project has it.
mkdirSync(join(workspace, 'flows', 'lab-routing'), { recursive: true });
copyFileSync(
  join('test', 'fixtures', 'editor', 'lab-routing.flow.yaml'),
  join(workspace, 'flows', 'lab-routing', 'lab-routing.flow.yaml'),
);
// M3: an Ansible repository around the flows (fictional inventory, stub roles), and the Docker
// image for runs when AFD_TEST_IMAGE is set (run tests are skipped without it).
cpSync('test/fixtures/engine/content', workspace, { recursive: true });
// M6: a repository with drift (mockup 04): its flow, roles and playbook.
for (const dir of ['flows', 'roles', 'playbooks'])
  cpSync(join('test/fixtures/drift', dir), join(workspace, dir), { recursive: true });
// M7: the flow the lab AWX runs (its generated code is committed, as AWX needs it).
cpSync('test/fixtures/awx/repo/flows', join(workspace, 'flows'), { recursive: true });
// M8: the lens fixture flow and the requirements pins. Its inventory (with a vaulted variable) is
// copied by the lens test itself: in the workspace from the start, the vault check of the M3 runs
// (which scans the repository) would make them ask for a vault password.
cpSync('test/fixtures/lens/flows', join(workspace, 'flows'), { recursive: true });
cpSync('test/fixtures/lens/collections', join(workspace, 'collections'), { recursive: true });
writeFileSync(
  join(workspace, 'ansible.cfg'),
  [
    '[defaults]',
    'inventory = inventory.ini',
    'roles_path = roles',
    'collections_path = collections:~/.ansible/collections:/usr/share/ansible/collections',
    'host_key_checking = False',
    '',
  ].join('\n'),
);
// AFD-75: or in the WSL distribution AFD_TEST_WSL (just test-wsl <distro>).
const settings = {
  ...(process.env.AFD_TEST_IMAGE ? { 'afd.environment.image': process.env.AFD_TEST_IMAGE } : {}),
  ...(process.env.AFD_TEST_WSL
    ? { 'afd.environment.kind': 'wsl', 'afd.environment.wslDistro': process.env.AFD_TEST_WSL }
    : {}),
  // AFD-247: or on the SSH host AFD_TEST_SSH (with AFD_TEST_IMAGE: in that image there).
  ...(process.env.AFD_TEST_SSH
    ? {
        'afd.environment.kind': 'ssh',
        'afd.environment.sshHost': process.env.AFD_TEST_SSH,
        'afd.environment.sshDir': `.afd/test-int-${process.pid}`,
      }
    : {}),
  ...(process.env.AFD_AWX_URL ? { 'afd.awx.url': process.env.AFD_AWX_URL } : {}),
  ...(process.env.AFD_RUNNER_URL ? { 'afd.runner.url': process.env.AFD_RUNNER_URL } : {}),
};
if (Object.keys(settings).length > 0) {
  mkdirSync(join(workspace, '.vscode'), { recursive: true });
  writeFileSync(join(workspace, '.vscode', 'settings.json'), JSON.stringify(settings, null, 2));
}
// AFD-161: the lab AWX is plain http, which the token goes to only with afd.awx.allowHttp in the
// user settings (a workspace cannot turn it on). The test profile is test-electron's default one.
{
  const userDir = join(import.meta.dirname, '.vscode-test', 'user-data', 'User');
  const file = join(userDir, 'settings.json');
  let user = {};
  try {
    user = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // No profile yet, or not JSON: start from nothing.
  }
  const lab = process.env.AFD_AWX_URL?.startsWith('http:') ?? false;
  if (lab) user['afd.awx.allowHttp'] = true;
  else delete user['afd.awx.allowHttp'];
  mkdirSync(userDir, { recursive: true });
  writeFileSync(file, JSON.stringify(user, null, 2));
}
const git = (...args) => execFileSync('git', args, { cwd: workspace, stdio: 'ignore' });
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'AFD Test');
git('config', 'user.email', 'afd-test@example.net');
git('config', 'core.autocrlf', 'false');
git('add', '-A');
git('commit', '-q', '-m', 'fixtures');

const common = {
  // AFD-171: AFD_EDITOR_PATH runs the suites in an installed editor built on VS Code (a fork's
  // executable), as a developer check; otherwise test-electron downloads the version. Not Cursor 3:
  // it moves a new profile into its agent window (Glass), where the runner does not find the extension.
  ...(process.env.AFD_EDITOR_PATH
    ? { useInstallation: { fromPath: process.env.AFD_EDITOR_PATH } }
    : { version }),
  workspaceFolder: workspace,
  launchArgs: [
    '--disable-extensions',
    '--disable-workspace-trust',
    // AFD-172: Kiro's sign-in and settings-import screens wait for a click in a fresh profile.
    ...(/kiro/i.test(process.env.AFD_EDITOR_PATH ?? '') ? ['--skip-onboarding'] : []),
    // Electron as root in a throwaway CI container.
    ...(process.env.AFD_TEST_NO_SANDBOX ? ['--no-sandbox', '--disable-gpu'] : []),
  ],
  mocha: { ui: 'bdd', timeout: 60_000 },
};

export default defineConfig([
  {
    ...common,
    label: 'integration',
    files: [
      'out/test/integration/editor.test.js',
      'out/test/integration/codegen.test.js',
      'out/test/integration/subflow.test.js',
      'out/test/integration/catalog.test.js',
      'out/test/integration/drift.test.js',
      'out/test/integration/lens.test.js',
      'out/test/integration/history.test.js',
      'out/test/integration/roleFlow.test.js',
      'out/test/integration/awxImport.test.js',
      'out/test/integration/playbookImport.test.js',
      'out/test/integration/extract.test.js',
      'out/test/integration/notAFlow.test.js',
      'out/test/integration/clipboard.test.js',
      'out/test/integration/edit.test.js',
      'out/test/integration/ai.test.js',
      'out/test/integration/help.test.js',
      'out/test/integration/export.test.js',
      'out/test/integration/scenarios.test.js',
      'out/test/integration/scenarioFollow.test.js',
      'out/test/integration/shared.test.js',
      'out/test/integration/diagnostics.test.js',
      'out/test/integration/hostAi.test.js',
      'out/test/integration/inventoryView.test.js',
      'out/test/integration/merge.test.js',
      'out/test/integration/stepRun.test.js',
      'out/test/integration/debugRun.test.js',
    ],
  },
  // AFD-346: the Hello sample run step by step (skipped without a run environment).
  { ...common, label: 'step', files: 'out/test/integration/stepRun.test.js' },
  // AFD-369: a flow debugged through VS Code's debugger (skipped without a run environment).
  { ...common, label: 'debug', files: 'out/test/integration/debugRun.test.js' },
  // AFD-283: flows merge in git by their steps.
  { ...common, label: 'merge', files: 'out/test/integration/merge.test.js' },
  // AFD-172: the AI integration diagnostics report, kept in out/diagnostics/ per editor.
  { ...common, label: 'diag', files: 'out/test/integration/diagnostics.test.js' },
  // AFD-174: the agent built into the editor, into a temporary home.
  { ...common, label: 'host-ai', files: 'out/test/integration/hostAi.test.js' },
  { ...common, label: 'm3', files: 'out/test/integration/codegen.test.js' },
  { ...common, label: 'm4', files: 'out/test/integration/subflow.test.js' },
  { ...common, label: 'm5', files: 'out/test/integration/catalog.test.js' },
  { ...common, label: 'm6', files: 'out/test/integration/drift.test.js' },
  // M7: the lab AWX (skipped without AFD_AWX_URL and AFD_AWX_TOKEN).
  {
    ...common,
    label: 'm7',
    // AFD-11: the AWX workflow with an approval runs after the M7 job tests.
    files: ['out/test/integration/awx.test.js', 'out/test/integration/awxWorkflow.test.js'],
  },
  { ...common, label: 'm8', files: 'out/test/integration/lens.test.js' },
  // AFD-320: History (a repository made by the test, in the temporary folder).
  { ...common, label: 'history', files: 'out/test/integration/history.test.js' },
  { ...common, label: 'role', files: 'out/test/integration/roleFlow.test.js' },
  // AFD-276: Run on Server against an Ansible Flow Server (skipped without AFD_RUNNER_*).
  { ...common, label: 'runner', files: 'out/test/integration/runner.test.js' },
  // M9: import from the export fixture; the skeleton run needs AFD_TEST_IMAGE, the API import the lab AWX.
  { ...common, label: 'm9', files: 'out/test/integration/awxImport.test.js' },
  // AFD-26: playbooks, folders and AWX job templates imported as is.
  {
    ...common,
    label: 'import',
    files: [
      'out/test/integration/awxImport.test.js',
      'out/test/integration/playbookImport.test.js',
    ],
  },
  // AFD-7: extract a selection into a subflow.
  { ...common, label: 'extract', files: 'out/test/integration/extract.test.js' },
  // AFD-16: an empty or broken *.flow.yaml.
  { ...common, label: 'not-a-flow', files: 'out/test/integration/notAFlow.test.js' },
  // AFD-17: copy and paste of nodes through the system clipboard.
  { ...common, label: 'clipboard', files: 'out/test/integration/clipboard.test.js' },
  // AFD-18: one undo step per selection edit.
  { ...common, label: 'edit', files: 'out/test/integration/edit.test.js' },
  // AFD-19: AI assistants (Complete IDs, Copilot tools, setup, MCP on VS Code's runtime).
  { ...common, label: 'ai', files: 'out/test/integration/ai.test.js' },
  // AFD-22: samples, the user guide, the walkthrough and its tour keys.
  { ...common, label: 'help', files: 'out/test/integration/help.test.js' },
  { ...common, label: 'export', files: 'out/test/integration/export.test.js' },
  // AFD-258: the Inventory view's Open in Editor and New Inventory… (files only).
  { ...common, label: 'inventory', files: 'out/test/integration/inventoryView.test.js' },
  // AFD-250: the SSH setup and Copy a File to the SSH Host… (skipped without AFD_TEST_SSH_SETUP).
  { ...common, label: 'ssh-setup', files: 'out/test/integration/sshSetup.test.js' },
  { ...common, label: 'perf', files: 'out/test/integration/perf.test.js' },
  {
    ...common,
    label: 'scenarios',
    files: [
      'out/test/integration/scenarios.test.js',
      'out/test/integration/scenarioFollow.test.js',
    ],
  },
  { ...common, label: 'shared', files: 'out/test/integration/shared.test.js' },
  // AFD-5: with the Red Hat YAML extension (so no --disable-extensions); opt-in, needs the network.
  {
    ...common,
    label: 'yaml',
    files: 'out/test/integration/yaml.test.js',
    launchArgs: ['--disable-workspace-trust'],
    installExtensions: ['redhat.vscode-yaml@2.0.0'],
  },
]);
