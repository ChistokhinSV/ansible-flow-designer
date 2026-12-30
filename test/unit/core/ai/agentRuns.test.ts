// AFD-398 (ADR-0041): the run registry of the run tools. First with a fake backend and a fake
// StepDriver (limits, the lock, waits, the time limit, the stop on close); then the MCP server's
// headless backend end to end through the shared runFlow, with the process faked as the runFlow
// tests fake it (events, a failure pause, inspect requests and control.json answered by the fake).
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { appendFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { AgentRunSettings, RunPreflight } from '../../../../src/core/ai/runTools';
import { createIdFactory } from '../../../../src/core/flow/ids';
import { modelOf } from '../../../../src/core/flow/model';
import { createSchemaValidator } from '../../../../src/core/flow/schema';
import type { FlowDocument } from '../../../../src/core/flow/types';
import type { RunView } from '../../../../src/core/protocol';
import {
  pauseRefusal,
  type StepCommand,
  type StepControl,
  type StepPause,
} from '../../../../src/core/run/step';
import { FsFlowIO } from '../../../../src/mcp/fsIO';
import { HeadlessRuns } from '../../../../src/mcp/runBackend';
import {
  type AgentRunBackend,
  AgentRuns,
  mcpStorage,
  type PreparedRun,
  type StartHooks,
  type StartRequest,
} from '../../../../src/node/ai/agentRuns';
import type { Execution } from '../../../../src/node/run/exec';
import { takeLock } from '../../../../src/node/run/lock';
import { runsDir } from '../../../../src/node/run/pastRuns';
import type { StepDriver } from '../../../../src/node/run/runFlow';

const ULID = /[0-9A-HJKMNP-TV-Z]{26}/;
const FIXTURE = join(__dirname, '../../../fixtures/engine/routing-ports.flow.yaml');
const doc = parse(readFileSync(FIXTURE, 'utf8')) as FlowDocument;
const PROBE = '01JCR1N0000000000000000002';
const WORK = '01JCR1N0000000000000000003';
const line = (e: Record<string, unknown>) => `${JSON.stringify(e)}\n`;
const until = async (ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const pause = (id: string, node: string, over: Partial<StepPause> = {}): StepPause => ({
  id,
  node,
  play: '[x] X',
  hosts: ['fw-01', 'sw-edge-01'],
  since: Date.now() / 1000,
  timeout: 600,
  kind: 'step',
  debug: true,
  ...over,
});

/** A run the test drives through a fake StepDriver. */
class FakeRun {
  paused?: StepPause;
  ended = false;
  sent: StepCommand[] = [];
  stopped = 0;
  stopDelayMs = 0;
  private end!: (v: RunView) => void;
  readonly done = new Promise<RunView>((r) => {
    this.end = r;
  });
  private n = 1;
  constructor(
    readonly req: StartRequest,
    readonly hooks: StartHooks,
  ) {
    const driver: StepDriver = {
      send: async (c, named) => {
        const refused = pauseRefusal(c, named, this.paused);
        if (refused) return refused;
        this.sent.push(c);
        if (c === 'retry' && this.paused?.retryRefused) return this.paused.retryRefused;
        if (c === 'stop') {
          // As the real run: the pause stays in the driver until the run ends.
          if (this.stopDelayMs)
            setTimeout(() => this.finish('stopped at a pause'), this.stopDelayMs);
          else this.finish('stopped at a pause');
          return undefined;
        }
        if (c === 'step' || c === 'retry')
          setTimeout(() => {
            this.n += 1;
            this.paused = pause(`k-${this.n}`, WORK);
          }, 30);
        if (c === 'continue') setTimeout(() => this.finish(), 30);
        this.paused = undefined;
        return undefined;
      },
      setPoints: async () => undefined,
      setFailures: async () => undefined,
      paused: () => this.paused,
      control: () => ({ v: 1, command: 'continue', points: [], reply: null }),
      inspect: async () => ({
        host: 'fw-01',
        children: [{ name: 'api_token', type: 'masked', masked: 'vault' }],
      }),
    };
    hooks.report(this.view('running'));
    hooks.started(
      async () => {
        this.stopped += 1;
        this.finish('Stopped by the user');
      },
      req.debug ? driver : undefined,
    );
    if (req.debug?.every) this.paused = pause('k-1', PROBE);
    req.signal.addEventListener('abort', () => this.finish('aborted'));
  }
  view(state: RunView['state'], error?: string): RunView {
    return { id: this.req.id, mode: 'check', state, startedAt: '', ...(error ? { error } : {}) };
  }
  finish(error?: string) {
    if (this.ended) return;
    this.ended = true;
    this.paused = undefined;
    const v = this.view(error ? 'error' : 'done', error);
    this.hooks.report(v);
    this.end(v);
  }
}

class FakeBackend implements AgentRunBackend {
  readonly source = 'mcp' as const;
  runs: FakeRun[] = [];
  starts = 0;
  preflight: Partial<RunPreflight> = {};
  set: AgentRunSettings = { allowProduction: false, runMinutes: 15 };
  constructor(readonly dir: string) {}
  storage() {
    return this.dir;
  }
  async settings() {
    return this.set;
  }
  async prepare(path: string | undefined): Promise<PreparedRun> {
    const d = structuredClone(doc);
    // Another flow: another id.
    if (path === 'b.flow.yaml') d.flow.id = '01JCR1F0000000000000000009';
    if (path === 'c.flow.yaml') d.flow.id = '01JCR1F000000000000000000C';
    return {
      preflight: {
        path: path ?? 'a.flow.yaml',
        flowName: 'A',
        environment: 'local',
        inputs: {},
        missing: [],
        secretNeeded: [],
        inputProblems: [],
        checkModeFalse: [],
        unchecked: [],
        ...this.preflight,
      },
      doc: d,
      model: modelOf(d),
      flowId: d.flow.id,
    };
  }
  start(_run: PreparedRun, req: StartRequest, hooks: StartHooks) {
    this.starts += 1;
    const r = new FakeRun(req, hooks);
    this.runs.push(r);
    return r.done;
  }
}

describe('AFD-398: the run registry', () => {
  let dir = '';
  let backend: FakeBackend;
  let runs: AgentRuns;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'afd-agent-runs-'));
    backend = new FakeBackend(dir);
    runs = new AgentRuns(backend, { pollMs: 10 });
  });
  afterEach(async () => {
    await runs.stopAll();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses before anything starts: what blocks the run, a real run', async () => {
    backend.preflight = { checkModeFalse: ['probe (check_mode: false)'] };
    const r = await runs.call('flow_run_launch', {});
    expect(r).toMatchObject({ isError: true, text: expect.stringMatching(/^Not run:\n- Steps/) });
    expect((await runs.call('flow_run_launch', { mode: 'real' })).text).toMatch(/check mode only/);
    expect(backend.starts).toBe(0);
  });

  it('one live run per flow, two per process; a run that ended frees its place', async () => {
    const a = await runs.call('flow_run_launch', { debug: true, stop_on_entry: true, wait_s: 1 });
    expect(a.text).toMatch(/^Started run \w+ in check mode as a debug run\./);
    expect(a.text).toContain('Paused before Probe');
    expect((await runs.call('flow_run_launch', {})).text).toMatch(/one run per flow/);
    expect((await runs.call('flow_run_launch', { path: 'b.flow.yaml', wait_s: 0 })).isError).toBe(
      undefined,
    );
    expect((await runs.call('flow_run_launch', { path: 'c.flow.yaml' })).text).toMatch(
      /at most 2 at a time/,
    );
    backend.runs[1]?.finish();
    await until(() => runs.live().length === 1);
    expect((await runs.call('flow_run_launch', { path: 'c.flow.yaml', wait_s: 0 })).isError).toBe(
      undefined,
    );
  });

  it('a flow another process debugs is refused (the lock file); a stale lock is taken over', async () => {
    const lockDir = runsDir(dir, doc.flow.id);
    mkdirSync(lockDir, { recursive: true });
    const lock = join(lockDir, 'debug.lock');
    // The parent of this test process is alive: another process holds the flow.
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, what: 'a debug run', at: 'x' }));
    const r = await runs.call('flow_run_launch', { wait_s: 0 });
    expect(r).toMatchObject({
      isError: true,
      text: expect.stringMatching(/another process/),
    });
    writeFileSync(lock, JSON.stringify({ pid: 999_999_999, what: 'gone', at: 'x' }));
    expect((await runs.call('flow_run_launch', { wait_s: 0 })).isError).toBeUndefined();
    expect(JSON.parse(readFileSync(lock, 'utf8')).pid).toBe(process.pid);
    backend.runs[0]?.finish();
    await until(() => runs.live().length === 0);
    expect(existsSync(lock)).toBe(false);
  });

  it('step answers at the next pause; retry refused with the run’s words; inspect masks', async () => {
    await runs.call('flow_run_launch', { debug: true, stop_on_entry: true, wait_s: 1 });
    const step = await runs.call('flow_run_step', { command: 'step', wait_s: 2 });
    expect(step.text).toContain('Paused before Work');
    expect(step.text).not.toMatch(ULID);
    const run = backend.runs[0] as FakeRun;
    run.paused = pause('k-9', PROBE, {
      kind: 'failure',
      failed: [{ host: 'sw-edge-01', task: 'Ping', msg: 'no route' }],
      retryRefused: 'Ansible took the failed host out of the run.',
    });
    await runs.call('flow_run_status', {});
    const retry = await runs.call('flow_run_step', { command: 'retry' });
    expect(retry).toMatchObject({ isError: true });
    expect(retry.text).toMatch(/^Ansible took the failed host out/);
    const look = await runs.call('flow_run_inspect', { op: 'scopes', host: 'fw-01' });
    expect(look.text).toContain('masked: vault');
    const done = await runs.call('flow_run_step', { command: 'continue', wait_s: 2 });
    expect(done.text).toMatch(/ended/);
    expect(run.sent).toEqual(['step', 'retry', 'continue']);
  });

  it('AFD-559: a command answers the pause the agent was told of, not a later one', async () => {
    await runs.call('flow_run_launch', { debug: true, stop_on_entry: true, wait_s: 2 });
    const run = backend.runs[0] as FakeRun;
    expect((await runs.call('flow_run_status', {})).text).toContain('Pause: k-1');
    // The user pressed Step in VS Code meanwhile.
    run.paused = pause('k-9', WORK);
    const late = await runs.call('flow_run_step', { command: 'continue', wait_s: 0 });
    expect(late).toMatchObject({ isError: true, text: expect.stringMatching(/^Nothing was sent/) });
    // The answer tells of the pause it waits at now; a pause named by hand counts first.
    expect(late.text).toContain('Pause: k-9');
    const named = { command: 'continue', pause: 'k-1', wait_s: 0 };
    expect((await runs.call('flow_run_step', named)).isError).toBe(true);
    expect(run.sent).toEqual([]);
    expect(
      (await runs.call('flow_run_step', { command: 'continue', wait_s: 2 })).isError,
    ).toBeFalsy();
    expect(run.sent).toEqual(['continue']);
  });

  it('a run that is not a debug run: only stop, at any time', async () => {
    await runs.call('flow_run_launch', { wait_s: 0 });
    expect((await runs.call('flow_run_step', { command: 'continue' })).text).toMatch(
      /needs a debug run/,
    );
    expect((await runs.call('flow_run_inspect', { op: 'watch', exprs: ['x'] })).text).toMatch(
      /need a debug run/,
    );
    const stop = await runs.call('flow_run_step', { command: 'stop', wait_s: 2 });
    // AFD-405: a stop the agent asked for reads stopped, not an error.
    expect(stop.text).toMatch(/^Run \w+: stopped/);
    expect(stop.text).not.toMatch(/ended with an error/);
    expect(backend.runs[0]?.stopped).toBe(1);
  });

  it('AFD-405: a misspelt key is refused by name and nothing starts', async () => {
    const point = await runs.call('flow_run_launch', {
      debug: true,
      points: [{ node: 'probe', conditon: "inventory_hostname == 'fw-01'" }],
    });
    expect(point).toMatchObject({ isError: true });
    expect(point.text).toContain('Unknown argument points[0].conditon');
    expect(point.text).toContain('node, condition, hits, log');
    const top = await runs.call('flow_run_launch', { debug: true, stop_on_entr: true });
    expect(top.text).toMatch(/^Unknown argument stop_on_entr/);
    expect((await runs.call('flow_run_step', { command: 'step', wat_s: 5 })).text).toMatch(
      /^Unknown argument wat_s/,
    );
    expect(backend.starts).toBe(0);
    // A real run asked for keeps its own refusal; `flow` is the other name of path.
    expect((await runs.call('flow_run_launch', { mode: 'real' })).text).not.toMatch(/Unknown/);
    expect((await runs.call('flow_run_check', { flow: 'x.flow.yaml' })).text).not.toMatch(
      /Unknown/,
    );
  });

  it('AFD-405: the check names a debug run in VS Code that holds the flow', async () => {
    const lock = await takeLock(dir, doc.flow.id, { what: 'a debug run in VS Code' });
    const check = await runs.call('flow_run_check', {});
    expect(check.text).toMatch(/In the way:\n- The flow is being run .*a debug run in VS Code/);
    expect(check.text).not.toContain('Nothing in the way');
    if ('release' in lock) lock.release();
    expect((await runs.call('flow_run_check', {})).text).toContain('Nothing in the way');
  });

  it('AFD-402: stop at a pause waits for the end and answers it, not the pause it ended', async () => {
    await runs.call('flow_run_launch', { debug: true, stop_on_entry: true, wait_s: 1 });
    const run = backend.runs[0] as FakeRun;
    run.stopDelayMs = 150;
    const stop = await runs.call('flow_run_step', { command: 'stop', wait_s: 5 });
    expect(stop.text).toMatch(/^Run \w+: stopped/);
    expect(stop.text).not.toContain('Paused');
    expect(run.sent).toEqual(['stop']);
    expect(runs.live()).toEqual([]);
  });

  it('AFD-402: a stop that outlasts wait_s says stopping, and refuses step meanwhile', async () => {
    await runs.call('flow_run_launch', { debug: true, stop_on_entry: true, wait_s: 1 });
    const run = backend.runs[0] as FakeRun;
    run.stopDelayMs = 400;
    const stop = await runs.call('flow_run_step', { command: 'stop', wait_s: 0 });
    expect(stop.text).toMatch(/^Run \w+: stopping/);
    expect(stop.text).not.toContain('Paused');
    expect(stop.text).toContain('the run is stopping');
    expect(await runs.call('flow_run_step', { command: 'step' })).toMatchObject({
      isError: true,
      text: expect.stringMatching(/^The run is stopping/),
    });
    await run.done;
    expect(run.sent).toEqual(['stop']);
  });

  it('stops a run at its time limit and says why', async () => {
    backend.set = { ...backend.set, runMinutes: 0.002 };
    await runs.call('flow_run_launch', { wait_s: 0 });
    await backend.runs[0]?.done;
    const s = await runs.call('flow_run_status', {});
    expect(s.text).toContain('Stopped after 0.002 minutes: the limit of a run from the tools');
  });

  it('passes the pause limit, the debug settings and the audit fields; never input values', async () => {
    await runs.call('flow_run_launch', {
      points: ['work', { node: 'probe', condition: "inventory_hostname == 'fw-01'" }],
      failures: { unreachable: true },
      wait_s: 0,
    });
    const req = backend.runs[0]?.req as StartRequest;
    expect(req.pauseTimeoutS).toBe(600);
    expect(req.debug).toEqual({
      every: false,
      points: [WORK, { node: PROBE, condition: "inventory_hostname == 'fw-01'" }],
      failures: { failed: true, unreachable: true },
    });
    expect(req.audit).toEqual({ source: 'mcp', debug: true });
  });

  it('the client goes away: every live run is stopped', async () => {
    await runs.call('flow_run_launch', { debug: true, stop_on_entry: true, wait_s: 1 });
    await runs.call('flow_run_launch', { path: 'b.flow.yaml', wait_s: 0 });
    expect(runs.live()).toHaveLength(2);
    await runs.stopAll();
    expect(runs.live()).toEqual([]);
    // The paused one was stopped at its pause, the other one's process.
    expect(backend.runs[0]?.sent).toEqual(['stop']);
    expect(backend.runs[1]?.stopped).toBe(1);
    expect((await runs.call('flow_run_launch', {})).text).toMatch(/closing/);
  });

  it('the MCP server keeps runs in the extension storage it was installed in', () => {
    expect(mcpStorage(join('gs', 'mcp'), {}, 't')).toBe('gs');
    expect(mcpStorage('dist', {}, 't')).toBe(join('t', 'afd-mcp-storage'));
    expect(mcpStorage('dist', { AFD_MCP_STORAGE: 'x' }, 't')).toBe('x');
  });
});

describe('AFD-398: the MCP server’s runs, end to end with the process faked', () => {
  const SECRET = 'Sup3r-S3cret-Vault';
  let repo = '';
  let storage = '';
  let settingsFile = '';
  let runs: AgentRuns;
  let seen: { env?: Record<string, string>; controls: StepControl[]; codeDir?: string } = {
    controls: [],
  };
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'afd-agent-repo-'));
    storage = mkdtempSync(join(tmpdir(), 'afd-agent-storage-'));
    mkdirSync(join(repo, 'flows'));
    writeFileSync(join(repo, 'flows/routing-ports.flow.yaml'), readFileSync(FIXTURE));
    const vault = join(storage, 'vault-pass');
    writeFileSync(vault, `${SECRET}\n`);
    settingsFile = join(storage, 'settings.json');
    writeFileSync(
      settingsFile,
      JSON.stringify({
        'afd.environment.kind': 'container',
        'afd.environment.image': 'afd-ee:test',
        'afd.environment.containerEngine': 'docker',
        'afd.ai.vaultPasswordFile': vault,
      }),
    );
    process.env.AFD_USER_SETTINGS = settingsFile;
    seen = { controls: [] };
    const io = new FsFlowIO([repo], createSchemaValidator(), createIdFactory());
    const backend = new HeadlessRuns(io, {
      storage,
      probeDir: join(repo, 'probe'),
      schema: createSchemaValidator(),
      client: () => ({ name: 'test-agent', version: '1.0' }),
      probe: () => ({
        label: 'afd-ee:test (docker)',
        client: {
          call: async <T>(method: string): Promise<T> => {
            if (method !== 'inventory') throw new Error('no answer');
            return {
              sources: ['inventory/hosts.yml'],
              count: 2,
              hosts: ['fw-01', 'sw-edge-01'],
              unknown: [],
              prod_groups: [],
              prod_hosts: [],
              vault: true,
            } as T;
          },
        },
      }),
      execute: (_spec, env, log): Execution => {
        seen.env = env;
        const flowRuns = runsDir(storage, doc.flow.id);
        const runDir = join(flowRuns, readdirSync(flowRuns).find((n) => /^\d/.test(n)) as string);
        seen.codeDir = readdirSync(join(repo, 'flows')).find((n) => n.startsWith('.afd-agent-'));
        const events = join(runDir, 'events.jsonl');
        const control = join(runDir, 'control.json');
        log(`TASK [probe] password was ${SECRET}`);
        writeFileSync(events, '');
        const exit = (async () => {
          await appendFile(
            events,
            line({
              event: 'pause',
              id: 'k-1',
              node: PROBE,
              play: '[probe] Probe',
              hosts: ['fw-01', 'sw-edge-01'],
              kind: 'failure',
              failed: [{ host: 'sw-edge-01', task: 'Ping', msg: 'unreachable network' }],
              attempt: 1,
              debug: true,
              timeout: 600,
              ts: Date.now() / 1000,
            }),
          );
          let answered: StepControl | undefined;
          await until(() => {
            for (const f of readdirSync(runDir).filter((n) => /^request-\d+\.json$/.test(n))) {
              const req = JSON.parse(readFileSync(join(runDir, f), 'utf8'));
              rmSync(join(runDir, f));
              const body = JSON.stringify({
                n: req.n,
                pause: req.pause,
                host: req.host,
                children: [
                  { name: 'vault_api_key', type: 'masked', masked: 'vault' },
                  { name: 'mgmt_ip', type: 'str', value: '192.0.2.10' },
                ],
              });
              writeFileSync(join(runDir, `answer-${req.n}.json.t`), body);
              void rename(
                join(runDir, `answer-${req.n}.json.t`),
                join(runDir, `answer-${req.n}.json`),
              );
            }
            const c = JSON.parse(readFileSync(control, 'utf8')) as StepControl;
            if (c.reply !== 'k-1') return false;
            answered = c;
            return true;
          });
          if (answered) seen.controls.push(answered);
          await appendFile(
            events,
            line({ event: 'resume', id: 'k-1', node: PROBE, command: answered?.command, ts: 3 }),
          );
          await appendFile(events, line({ event: 'stats', hosts: {}, ts: 4 }));
          return 0;
        })();
        return { exit, terminate: () => undefined };
      },
    });
    runs = new AgentRuns(backend, { pollMs: 20 });
  });
  afterEach(async () => {
    await runs.stopAll();
    delete process.env.AFD_USER_SETTINGS;
    rmSync(repo, { recursive: true, force: true });
    rmSync(storage, { recursive: true, force: true });
  });

  it('check, launch with debug, the failure pause, inspect, output, continue, audit', async () => {
    const inputs = { devices: 'fw-01, sw-edge-01' };
    const check = await runs.call('flow_run_check', { inputs });
    expect(check.text).toContain(
      'flows/routing-ports.flow.yaml ("Engine test · ports"), check mode',
    );
    expect(check.text).toContain('Environment: docker: afd-ee:test');
    expect(check.text).toContain('Vault: needed; read from the file of afd.ai.vaultPasswordFile');
    expect(check.text).toContain('Nothing in the way');

    const launch = await runs.call('flow_run_launch', { inputs, debug: true, wait_s: 10 });
    expect(launch.text).toContain('Paused after Probe: 1 of 2 hosts failed (attempt 1) [probe]');
    expect(launch.text).toContain('- sw-edge-01: Ping: unreachable network');
    // The vault password went to the run, never into an answer.
    expect(seen.env?.AFD_VAULT_PASSWORD).toBe(SECRET);
    expect(seen.codeDir).toMatch(/^\.afd-agent-/);
    // AFD-494: noted while it lives, for the next server when this one is killed.
    expect(readdirSync(join(storage, 'agent-code'))).toHaveLength(1);

    const look = await runs.call('flow_run_inspect', { op: 'vars', host: 'fw-01', scope: 'host' });
    expect(look.text).toContain('masked: vault');
    expect(look.text).toContain('192.0.2.10');

    const out = await runs.call('flow_run_status', { output_tail: 2000 });
    expect(out.text).toContain('password was ********');
    for (const r of [check, launch, look, out]) {
      expect(r.text).not.toContain(SECRET);
      expect(r.text).not.toMatch(ULID);
    }

    const end = await runs.call('flow_run_step', { command: 'continue', wait_s: 10 });
    expect(end.text).toMatch(/: ended \(rc 0\)/);
    expect(seen.controls[0]).toMatchObject({ command: 'continue', reply: 'k-1' });
    // The run's own code folder is gone, the lock released, the run kept for VS Code's history.
    expect(readdirSync(join(repo, 'flows')).filter((n) => n.startsWith('.afd-agent-'))).toEqual([]);
    expect(readdirSync(join(storage, 'agent-code'))).toEqual([]);
    expect(existsSync(join(runsDir(storage, doc.flow.id), 'debug.lock'))).toBe(false);
    const audit = readFileSync(join(storage, 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(audit[0]).toMatchObject({
      event: 'launch',
      source: 'mcp',
      client: { name: 'test-agent', version: '1.0' },
      debug: true,
      mode: 'check',
      vault: true,
      hosts: 2,
      flow: { key: 'routing-ports', file: 'flows/routing-ports.flow.yaml' },
    });
    expect(JSON.stringify(audit)).not.toMatch(/sw-edge-01|Sup3r/);
    expect(audit[1]).toMatchObject({ event: 'finish', rc: 0 });
  });

  it('refuses a flow whose vault file is missing, and production-looking hosts', async () => {
    writeFileSync(
      settingsFile,
      JSON.stringify({
        'afd.environment.kind': 'container',
        'afd.environment.image': 'afd-ee:test',
        'afd.ai.vaultPasswordFile': join(storage, 'missing'),
      }),
    );
    const r = await runs.call('flow_run_launch', { inputs: { devices: ['fw-01'] } });
    expect(r).toMatchObject({ isError: true });
    expect(r.text).toMatch(/cannot be read/);
    // A workspace's .vscode/settings.json never allows production for the tools.
    mkdirSync(join(repo, '.vscode'));
    writeFileSync(
      join(repo, '.vscode/settings.json'),
      JSON.stringify({ 'afd.ai.allowProductionHosts': true }),
    );
    expect(
      (await runs.call('flow_run_check', { inputs: { devices: ['fw-01'] } })).text,
    ).not.toMatch(/allowed by afd\.ai\.allowProductionHosts/);
  });
});
