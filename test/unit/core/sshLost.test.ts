// What becomes of a run on an SSH host whose connection breaks, and of one that is stopped at any
// moment. `ssh` is a script here that runs the host's side on this machine, in a session of its
// own as sshd does, and `ansible-playbook` one that takes its steps with a shell and sleeps.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { RunView } from '../../../src/core/protocol';
import type { Environment } from '../../../src/core/run/environment';
import { pastRunLabel, pastRunOf } from '../../../src/core/run/pastRuns';
import { stamp } from '../../../src/node/run/ids';
import { sshInspector } from '../../../src/node/run/inspect';
import { type RunFlowHooks, runFlow } from '../../../src/node/run/runFlow';
import { WAITS } from '../../../src/node/run/settle';
import { fetchCache, followRunFile, hostFacts, type SshEnv } from '../../../src/node/ssh/remote';

vi.setConfig({ testTimeout: 60_000 });

const base = mkdtempSync(join(tmpdir(), 'afd-lost-'));
const home = join(base, 'home');
const log = join(home, 'log');
const down = join(base, 'down');
const greets = join(base, 'greets');
const root = join(base, 'network');
const before = { ...process.env };
const fixtures = join(__dirname, '../../fixtures/engine');
const doc = parse(readFileSync(join(fixtures, 'routing-ports.flow.yaml'), 'utf8')) as FlowDocument;
const code = optionA.generate(doc, { source: 'routing-ports.flow.yaml' });
const env = {
  kind: 'ssh',
  host: 'ops1',
  dir: '$HOME/.afd/network',
  who: 'dana@laptop',
  label: 'ssh: ops1',
} as SshEnv;

const program = (path: string, lines: string[]) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${lines.join('\n')}\n`);
  chmodSync(path, 0o755);
};
/** How many random stops; more by hand. */
const STOPS = Number(process.env.AFD_STOPS ?? 12);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const said = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 500 && !ok(); i++) await pause(20);
};
const sh = (script: string) => {
  try {
    return execFileSync('sh', ['-c', script], { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim();
  } catch {
    return '';
  }
};
/** The connections of runs break; what they started on the host goes on. */
const cut = () =>
  sh(`for p in ${base}/run.*; do [ ! -e "$p" ] || kill -TERM "\${p##*.}"; rm -f "$p"; done`);
/** The processes of the runs started here (by their PATH), on either side of the connection. */
const going = (also = '') =>
  sh(
    `for p in $(grep -la '[b]in/ansible-playbook\\|[a]fd-run-${also}' /proc/[0-9]*/cmdline); do grep -qa '${base}' "\${p%cmdline}environ" && echo "$p"; done; true`,
  );
const kill = () =>
  sh(
    `kill -9 ${going('\\|[t]ail')
      .replace(/[^\d\n]/g, '')
      .replaceAll('\n', ' ')}`,
  );

const events = readFileSync(join(fixtures, 'routing-ports.events.jsonl'), 'utf8')
  .trim()
  .split('\n');
/** What ansible-playbook does there: `steps` of 60 ms, then its last event and its exit code. */
const ansible = (steps: number, rc = 0, last = events.at(-1)) =>
  program(join(home, 'bin/ansible-playbook'), [
    `head -n ${events.length - 1} ${join(base, 'events')} >> "$AFD_EVENTS"`,
    `i=0; while [ $i -lt ${steps} ]; do i=$((i+1)); sh -c 'sleep 0.06; echo "step $1" >> "${log}"' step $i; done`,
    ...(last ? [`tail -n 1 ${join(base, 'events')} >> "$AFD_EVENTS"`] : []),
    `echo end >> "${log}"; exit ${rc}`,
  ]);

function start(hooks: Partial<RunFlowHooks> = {}, where: Environment = env) {
  const abort = new AbortController();
  const id = stamp();
  const reports: RunView[] = [];
  const done = runFlow(
    {
      id,
      startedAt: new Date().toISOString(),
      mode: 'real',
      doc,
      code,
      env: where,
      environment: 'ssh: ops1',
      root,
      probeDir: join(base, 'probe'),
      playbook: 'site.yml',
      storage: join(base, 'storage'),
      inputs: { devices: ['h01'] },
      signal: abort.signal,
    },
    { report: (r) => void reports.push(r), ...hooks },
  );
  return {
    id,
    done,
    reports,
    stop: () => abort.abort(),
    there: join(home, '.afd/network/runs', id),
  };
}
const label = (run: RunView) => {
  const past = pastRunOf(run);
  return past && pastRunLabel(past, 'en-GB');
};

describe.skipIf(process.platform !== 'linux')('a run on an SSH host', () => {
  beforeEach(() => {
    cut();
    kill();
    // A process just killed can still be writing there for a moment (AFD-570).
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    rmSync(down, { force: true });
    rmSync(greets, { force: true });
    mkdirSync(root, { recursive: true });
    mkdirSync(join(base, 'probe'), { recursive: true });
    writeFileSync(join(root, 'site.yml'), '');
    writeFileSync(join(base, 'events'), `${events.join('\n')}\n`);
    program(join(base, 'bin/ssh'), [
      `[ ! -e ${down} ] || { echo "ssh: connect to host ops1 port 22: No route to host" >&2; exit 255; }`,
      `for c; do :; done; HOME=${home}; export HOME`,
      // What the account's own shell prints first, as sshd starts it.
      `[ ! -e ${greets} ] || cat ${greets}`,
      // Only a run's own connection can be cut here: the stop and the look carry a pattern.
      'case "$c" in *" afd-run-"*) ;; *) exec sh -c "$c";; esac',
      `: > ${base}/run.$$; trap "exit $(cat ${base}/says 2>/dev/null || echo 255)" TERM`,
      `setsid sh -c "$c" > ${base}/out 2>&1 < /dev/null & wait $!`,
    ]);
    ansible(4);
    writeFileSync(join(home, '.profile'), 'PATH="$HOME/bin:$PATH"\n');
    process.env.PATH = `${join(base, 'bin')}:${join(home, 'bin')}:${before.PATH}`;
    process.env.TMPDIR = base;
    Object.assign(WAITS, { everyMs: 50, lostMs: 300 });
  });
  afterAll(() => {
    kill();
    Object.assign(process.env, before);
    if (!before.TMPDIR) delete process.env.TMPDIR;
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('whose connection breaks is followed to its end, and ends as it ended there', async () => {
    const fine = start();
    await until(() => said().length > 1);
    cut();
    const good = await fine.done;
    expect(said()).toEqual(['step 1', 'step 2', 'step 3', 'step 4', 'end']);
    expect(good).toMatchObject({ state: 'done', rc: 0 });
    expect(good.summary?.hosts.length).toBeGreaterThan(0);
    // Its folder with the inputs is gone, as after any run.
    expect(existsSync(fine.there)).toBe(false);

    ansible(4, 2);
    const bad = start();
    await until(() => said().length > 6);
    cut();
    expect(await bad.done).toMatchObject({ rc: 2 });
  });

  // AFD-575: `.bashrc` of the account prints something before every command.
  it.each([
    ['a line', 'Welcome to ops-host. Be careful.\n'],
    ['lines that look like ours', 'exit 0\n2 users here\ntar=no\n'],
    ['words without a line break', 'Welcome to ops-host. '],
  ])('ends as it ended there when the login shell prints %s', async (_, words) => {
    writeFileSync(greets, words);
    ansible(4, 2);
    expect(await start().done).toMatchObject({ state: 'done', rc: 2 });

    // The connection breaks: followed to its end, with every event of it.
    ansible(12);
    const run = start();
    await until(() => said().length > 6);
    cut();
    const good = await run.done;
    expect(good).toMatchObject({ state: 'done', rc: 0 });
    expect(good.summary?.hosts.length).toBeGreaterThan(0);

    ansible(60);
    const stopped = start();
    await until(() => said().length > 20);
    stopped.stop();
    expect(await stopped.done).toMatchObject({ errorCode: 'cancelled' });
    expect(going()).toBe('');
  });

  it.each(['Welcome to ops-host.\n', '3 users here\n', 'Welcome '])(
    'is read right by all that asks the host, after %j',
    async (words) => {
      writeFileSync(greets, words);
      // What the host has.
      expect((await hostFacts('ops1')).facts).toMatchObject({ home, user: expect.any(String) });
      // A file followed, and read whole.
      const there = join(home, '.afd/network/runs/R1');
      mkdirSync(there, { recursive: true });
      writeFileSync(join(there, 'events.jsonl'), '{"event":"play"}\n');
      const file = join(base, 'here.jsonl');
      const follow = followRunFile(env, '/x/R1', 'events.jsonl', file);
      await until(() => !!readFileSync(file, 'utf8'));
      expect(readFileSync(file, 'utf8')).toBe('{"event":"play"}\n');
      writeFileSync(file, '');
      await follow.stop();
      expect(readFileSync(file, 'utf8')).toBe('{"event":"play"}\n');
      // The debugger's questions, over the kept connection and one by one.
      const serve = setInterval(() => {
        for (const n of [3, 4])
          if (existsSync(join(there, `request-${n}.json`))) {
            rmSync(join(there, `request-${n}.json`));
            writeFileSync(join(there, `answer-${n}.json`), `{"n":${n}}`);
          }
      }, 10);
      const relay = sshInspector(env, '/x/R1');
      expect(await relay.ask(3, {})).toEqual({ n: 3 });
      relay.close();
      expect(await relay.ask(4, {})).toEqual({ n: 4 });
      clearInterval(serve);
      // The catalog's dumps, as an archive.
      mkdirSync(join(home, '.afd/network/cache'), { recursive: true });
      writeFileSync(join(home, '.afd/network/cache/a.json'), '{}');
      expect(await fetchCache(env, join(base, 'cache'))).toBeUndefined();
      expect(readFileSync(join(base, 'cache/a.json'), 'utf8')).toBe('{}');
    },
  );

  it('that cannot be seen any more is lost, not done and not passed; the next one says so', async () => {
    ansible(60);
    const run = start();
    await until(() => said().length > 1);
    writeFileSync(down, '');
    cut();
    const lost = await run.done;
    expect(lost).toMatchObject({ state: 'error', errorCode: 'lost' });
    expect(lost.rc).toBeUndefined();
    expect(lost.error).toContain('Connection lost: the run may still go on on ops1');
    expect(lost.error).toContain(`~/.afd/network/runs/${run.id}`);
    // What was seen of it stays, and nothing calls it passed.
    expect(lost.summary?.hosts.length).toBeGreaterThan(0);
    expect(label(lost)).toMatch(/connection lost, may still go on$/);

    rmSync(down);
    const asked: string[] = [];
    const next = await start({
      beside: async (words) => {
        asked.push(words);
        return false;
      },
    }).done;
    expect(asked).toEqual([expect.stringMatching(/earlier run .* still goes on on ops1/)]);
    expect(next).toMatchObject({ state: 'error', errorCode: 'cancelled' });
    // The host says how it ended, where the words say.
    await until(() => said().includes('end'));
    await until(() => existsSync(join(run.there, 'exit')));
    expect(readFileSync(join(run.there, 'exit'), 'utf8').trim()).toBe('0');
  });

  it('that a killed shell here calls done is asked about, and its folder stays while it goes', async () => {
    writeFileSync(join(base, 'says'), '0');
    ansible(30, 2);
    const run = start();
    await until(() => said().length > 1);
    // The run's shell on the host too: its ansible-playbook is known by itself then.
    sh(
      `kill -9 $(grep -la '[a]fd-run-' /proc/[0-9]*/cmdline | xargs grep -L bin/ssh | tr -dc '0-9\\n')`,
    );
    cut();
    const before = said().length;
    await pause(400);
    expect(existsSync(join(run.there, 'vars.json'))).toBe(true);
    const done = await run.done;
    rmSync(join(base, 'says'));
    expect(before).toBeLessThan(30);
    expect(said().at(-1)).toBe('end');
    expect(done.state === 'done' && done.rc === 0).toBe(false);
    expect(existsSync(run.there)).toBe(false);
  });

  it('says in its output which links it goes without', async () => {
    mkdirSync(join(root, 'docs'), { recursive: true });
    symlinkSync('/etc/hosts', join(root, 'docs/hosts'));
    const done = await start().done;
    rmSync(join(root, 'docs'), { recursive: true });
    expect(done).toMatchObject({ state: 'done', rc: 0 });
    expect(readFileSync(join(base, 'out'), 'utf8')).toContain(
      'Links that lead out of this folder, not there for this run: docs/hosts',
    );
  });

  it('that was killed there is no success either', async () => {
    ansible(60);
    const run = start();
    await until(() => said().length > 1);
    kill();
    const gone = await run.done;
    expect(gone.state).toBe('error');
    expect(gone.error).toMatch(/half done/);
    expect(label(gone)).not.toContain('passed');
  });

  it('a stop that does not get through says so', async () => {
    ansible(60);
    const run = start();
    await until(() => said().length > 1);
    writeFileSync(down, '');
    run.stop();
    const lost = await run.done;
    expect(lost).toMatchObject({ state: 'error', errorCode: 'lost' });
    expect(lost.error).toContain('Stop did not get through: the run may still go on on ops1');
  });

  const here: Environment = { kind: 'local', python: 'python3', source: 'default', label: 'local' };
  it.each([
    ['there', env],
    ['on this machine', here],
  ])('ends at Stop, whenever it comes: nothing of it goes on %s', async (_, where) => {
    ansible(60);
    for (let k = 0; k < STOPS; k++) {
      rmSync(log, { force: true });
      const run = start({}, where);
      // From before its process is there to the middle of a step.
      await pause(k % 2 ? 100 + k * 12 : 200 + ((k * 7919) % 500));
      run.stop();
      const { errorCode } = await run.done;
      expect(errorCode, `stop ${k}`).toBe('cancelled');
      const then = said().length;
      expect(going(), `stop ${k}`).toBe('');
      await pause(100);
      expect(said().length, `stop ${k}`).toBe(then);
    }
  });
});
