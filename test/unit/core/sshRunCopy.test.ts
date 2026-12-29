// CR-C5: nothing changes or removes what a going run reads on an SSH host: the probe syncs the
// folder before every call, Generate changes playbooks, a second run starts, a run's own window
// is closed. The host is a folder here (its $HOME) and this machine's sh runs the real scripts.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 120_000 });
const base = mkdtempSync(join(tmpdir(), 'afd-run-copy-'));
const HOST = join(base, 'host').replaceAll('\\', '/');
// The notes of who has a copy go there too.
for (const name of ['TMPDIR', 'TEMP', 'TMP']) process.env[name] = base;
/** What the connection carried: the files each sync sent. */
const wire: string[] = [];

vi.mock('../../../src/node/ssh/exec', async (original) => {
  const real = await original<typeof import('../../../src/node/ssh/exec')>();
  const here = (c: { args: string[] }) => ({
    command: 'sh',
    args: ['-c', `HOME='${HOST}'; export HOME; ${c.args.at(-1)}`],
  });
  return {
    ...real,
    pipe: (from: { args: string[] }[], to: { args: string[] }, o: object) => {
      const list = from[1]?.args.at(-1);
      wire.push(list ? readFileSync(list, 'utf8').trim() : '');
      return real.pipe(from as never, here(to), o);
    },
    run: (c: { args: string[] }, o: object) => real.run(here(c), o),
  };
});
vi.mock('../../../src/node/ssh/remote', async (original) => ({
  ...(await original<object>()),
  followRunFile: () => ({ stop: async () => undefined }),
}));

import { optionA } from '../../../src/core/engine/optionA';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { ProcessSpec } from '../../../src/core/run/command';
import { remotePaths } from '../../../src/core/run/ssh';
import { stamp } from '../../../src/node/run/ids';
import { runFlow } from '../../../src/node/run/runFlow';
import { type SshEnv, syncWorkspace } from '../../../src/node/ssh/remote';
import { copyNote } from '../../../src/node/ssh/runCopy';
import { forgetSynced } from '../../../src/node/ssh/sync';

const FLOW = join(__dirname, '../../fixtures/engine/routing-ports.flow.yaml');
const doc = parse(readFileSync(FLOW, 'utf8')) as FlowDocument;
const code = optionA.generate(doc, { source: 'routing-ports.flow.yaml' });
const env = {
  kind: 'ssh',
  host: 'ops1',
  dir: '$HOME/.afd/network',
  who: 'dana@laptop',
  source: 'default',
  label: 'ssh: ops1',
} as unknown as SshEnv;

let root = '';
const probe = join(base, 'probe');
const put = (name: string, text: string) => {
  mkdirSync(join(root, name, '..'), { recursive: true });
  writeFileSync(join(root, name), text);
};
let n = 0;

/** Starts a run; resolves once its process would go, with its folder on the host. */
async function start(part: string, callbacks?: { enabled: string[]; paths: string[] }) {
  put(`flows/${part}/.gitignore`, '*\n');
  put(`flows/${part}/part.yml`, part);
  let end = () => undefined as undefined;
  let began: (s: ProcessSpec) => void = () => undefined;
  const spec = new Promise<ProcessSpec>((r) => {
    began = r;
  });
  const done = runFlow(
    {
      id: `${stamp()}-${++n}`,
      startedAt: new Date().toISOString(),
      mode: 'check',
      doc,
      code,
      env,
      environment: 'ssh: ops1',
      root,
      probeDir: probe,
      playbook: `flows/${part}/part.yml`,
      storage: join(base, 'storage'),
      inputs: { devices: ['fw-01'] },
      syncAlso: [`flows/${part}`],
      ...(callbacks ? { callbacks } : {}),
    },
    {
      report: () => undefined,
      execute: (s) => {
        began(s);
        return {
          exit: new Promise((r) => {
            end = () => void r(0) as undefined;
          }),
          terminate: () => undefined,
        };
      },
    },
  );
  const script = (await spec).args.at(-1) as string;
  const dir = join(HOST, /cd "\$HOME"\/(\S+) &&/.exec(script)?.[1] as string);
  const read = (f: string) =>
    existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : undefined;
  return {
    script,
    dir,
    read,
    end: async () => {
      end();
      await done;
    },
  };
}

describe('what a going run reads on an SSH host', () => {
  beforeEach(() => {
    forgetSynced();
    wire.length = 0;
    root = join(base, `w${++n}`, 'network');
    mkdirSync(root, { recursive: true });
    mkdirSync(probe, { recursive: true });
    mkdirSync(HOST, { recursive: true });
    writeFileSync(join(probe, 'afd.py'), '');
    execFileSync('git', ['init', '-q'], { cwd: root });
    put('roles/ntp/tasks/main.yml', 'one');
  });
  afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  it('a probe call, Generate and a second run change nothing of it', async () => {
    const a = await start('.afd-run-a');
    // A lens, the inventory or the launch dialog: the probe syncs before every call.
    expect(await syncWorkspace(env, { root, probe })).toBeUndefined();
    expect(a.read('flows/.afd-run-a/part.yml')).toBe('.afd-run-a');
    put('roles/ntp/tasks/main.yml', 'two, changed by Generate');
    put('host_vars/fw-01.yml', 'new: 1');
    expect(await syncWorkspace(env, { root, probe })).toBeUndefined();
    const b = await start('.afd-run-b');
    expect(a.read('roles/ntp/tasks/main.yml')).toBe('one');
    expect(a.read('host_vars/fw-01.yml')).toBeUndefined();
    expect(a.read('flows/.afd-run-a/part.yml')).toBe('.afd-run-a');
    // The second run has the files as they are now.
    expect(b.read('roles/ntp/tasks/main.yml')).toBe('two, changed by Generate');
    await a.end();
    await b.end();
    // One after the other they use one copy, brought up to date.
    rmSync(join(root, 'host_vars'), { recursive: true });
    const c = await start('.afd-run-c');
    expect(c.dir).toBe(a.dir);
    expect(c.read('roles/ntp/tasks/main.yml')).toBe('two, changed by Generate');
    expect(c.read('host_vars/fw-01.yml')).toBeUndefined();
    await c.end();
  });

  it('two runs started at once have their own files', async () => {
    const [a, b] = await Promise.all([start('.afd-run-a'), start('.afd-run-b')]);
    expect(a.dir).not.toBe(b.dir);
    expect(a.read('flows/.afd-run-a/part.yml')).toBe('.afd-run-a');
    expect(b.read('flows/.afd-run-b/part.yml')).toBe('.afd-run-b');
    await Promise.all([a.end(), b.end()]);
  });

  it('a first run after a probe call sends its own files only, and loads plugins from its copy', async () => {
    expect(await syncWorkspace(env, { root, probe })).toBeUndefined();
    const theirs = (await start('.afd-run-a')).dir.split(/[\\/]/).at(-1) as string;
    const shared = `/home/dana/.afd/network/${theirs.replace(/-run\d+$/, '')}`;
    expect(wire.at(-2)?.split('\n').sort()).toEqual([
      'flows/.afd-run-a/.gitignore',
      'flows/.afd-run-a/part.yml',
    ]);
    const b = await start('.afd-run-b', { enabled: ['audit'], paths: [`${shared}/callbacks`] });
    expect(b.read('roles/ntp/tasks/main.yml')).toBe('one');
    expect(b.script).toContain(`${b.dir.split(/[\\/]/).at(-1)}/callbacks`);
    expect(b.script).not.toContain(`${shared}/callbacks`);
  });

  it('another process that has a copy keeps it, one that is gone does not', async () => {
    const a = await start('.afd-run-a');
    await a.end();
    const there = remotePaths({ ...env, copy: 'run1' }, undefined, { root, probe }).root;
    expect(there.split('/').at(-1)).toBe(a.dir.split(/[\\/]/).at(-1));
    expect(readFileSync(copyNote(`ops1|${there}`), 'utf8')).toBe(String(process.pid));
    // The same for a folder this process has no copy of yet: the MCP server runs it.
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
    const gone = new Promise((r) => other.once('exit', r));
    root = join(base, `w${++n}`, 'network');
    const theirs = remotePaths({ ...env, copy: 'run1' }, undefined, { root, probe }).root;
    writeFileSync(copyNote(`ops1|${theirs}`), String(other.pid));
    const b = await start('.afd-run-b');
    expect(b.dir).toMatch(/-run2$/);
    await b.end();
    other.kill('SIGKILL');
    await gone;
    const c = await start('.afd-run-c');
    expect(c.dir).toMatch(/-run1$/);
    await c.end();
  });

  // Reads /proc: Linux, and Git's sh on Windows; not macOS (a host is always Linux).
  it.skipIf(process.platform === 'darwin')(
    'a run nobody follows any more keeps its copy',
    async () => {
      const a = await start('.afd-run-a');
      const left = spawn('sh', ['-c', 'echo up; sleep 60; : ansible-playbook'], { cwd: a.dir });
      try {
        await new Promise((r) => left.stdout.once('data', r));
        // Its connection broke: the run has ended for this side only.
        await a.end();
        put('roles/ntp/tasks/main.yml', 'two');
        const b = await start('.afd-run-b');
        expect(b.dir).not.toBe(a.dir);
        expect(b.read('roles/ntp/tasks/main.yml')).toBe('two');
        expect(a.read('roles/ntp/tasks/main.yml')).toBe('one');
        await b.end();
      } finally {
        left.kill('SIGKILL');
      }
    },
  );
});
