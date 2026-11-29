// AFD-397: runs put the repository's top collections/ on ANSIBLE_COLLECTIONS_PATH after what its
// ansible.cfg gives, as AFS-210 did for roles/; only from a probe that reports collections_path:
// the variable replaces the config's value, so without it the path is left alone.
import { describe, expect, it } from 'vitest';
import { runProcess } from '../../../src/core/run/command';
import { type AfdEnvSettings, resolveEnvironment } from '../../../src/core/run/environment';

const settings: AfdEnvSettings = {
  kind: 'auto',
  containerEngine: 'auto',
  image: '',
  containerOptions: [],
  python: '',
  wslDistro: '',
};
const local = resolveEnvironment(settings, {}, 'linux');
const env = local.ok ? local.env : (undefined as never);
const run = (plugins: Record<string, string[]>) =>
  runProcess(
    env,
    { root: '/repo', probe: '/ext/probe' },
    {
      playbook: 'flows/edge/generated/main.yml',
      check: true,
      runDir: '/tmp/r',
      vault: false,
      hasConfig: true,
      callbacks: { enabled: [], paths: [], plugins, varsEnabled: [] },
    },
    'n',
  ).env;

describe('the collections path of a run', () => {
  it("the repository's collections/ after the config's collections_path", () => {
    expect(
      run({ collections: ['/root/.ansible/collections', '/usr/share/ansible/collections'] })
        .ANSIBLE_COLLECTIONS_PATH,
    ).toBe('/root/.ansible/collections:/usr/share/ansible/collections:/repo/collections');
    // A path with a colon would split the list: left out.
    expect(run({ collections: ['a:b', '/opt/c'] }).ANSIBLE_COLLECTIONS_PATH).toBe(
      '/opt/c:/repo/collections',
    );
  });

  it('an older probe that does not say collections_path: the path is left alone', () => {
    expect(run({ roles: ['/usr/share/ansible/roles'] }).ANSIBLE_COLLECTIONS_PATH).toBeUndefined();
  });
});
