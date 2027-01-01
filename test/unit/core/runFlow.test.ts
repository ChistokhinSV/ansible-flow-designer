// AFD-271: a run without VS Code. The shared runFlow writes the run's folder, hands the process
// to its host, follows the events and keeps a redacted result; startProcess is the process a host
// without a terminal uses.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { RunView } from '../../../src/core/protocol';
import type { ProcessSpec } from '../../../src/core/run/command';
import type { Environment } from '../../../src/core/run/environment';
import { summarizeRun } from '../../../src/core/run/events';
import { reasonOf } from '../../../src/core/run/reason';
import { redactPlain } from '../../../src/core/run/redact';
import { runPassed, runVerdict } from '../../../src/core/run/view';
import { auditFile } from '../../../src/node/run/audit';
import { type Execution, lineReader, processAlive, startProcess } from '../../../src/node/run/exec';
import { stamp } from '../../../src/node/run/ids';
import { listRuns, loadRun, runsDir } from '../../../src/node/run/pastRuns';
import { type RunFlowRequest, runFlow } from '../../../src/node/run/runFlow';

const fixtures = join(__dirname, '../../fixtures/engine');
const doc = parse(readFileSync(join(fixtures, 'routing-ports.flow.yaml'), 'utf8')) as FlowDocument;
const code = optionA.generate(doc, { source: 'routing-ports.flow.yaml' });
const events = readFileSync(join(fixtures, 'routing-ports.events.jsonl'), 'utf8');
const env: Environment = { kind: 'local', python: 'python3', source: 'default', label: 'local' };

let storage: string;
let root: string;
beforeEach(() => {
  storage = mkdtempSync(join(tmpdir(), 'afd-run-storage-'));
  root = mkdtempSync(join(tmpdir(), 'afd-run-root-'));
});
afterEach(() => {
  rmSync(storage, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

function request(extra: Partial<RunFlowRequest> = {}): RunFlowRequest {
  return {
    id: stamp(),
    startedAt: new Date().toISOString(),
    mode: 'check',
    doc,
    code,
    env,
    environment: 'local: python3',
    root,
    probeDir: join(root, 'probe'),
    playbook: 'flows/routing-ports/generated/routing-ports.yml',
    storage,
    inputs: { devices: ['h01', 'h02'], api_token: 'hunter2-secret' },
    audit: { user: 'tester', mode: 'check' },
    ...extra,
  };
}

/** A host's process: writes `lines` as the run's events, then ends with `rc`. */
function writesEvents(lines: string, rc: number | undefined = 0) {
  const seen: { spec?: ProcessSpec; env?: Record<string, string>; varsAtStart?: string } = {};
  const execute = (spec: ProcessSpec, processEnv: Record<string, string>): Execution => {
    seen.spec = spec;
    seen.env = processEnv;
    const runDir = processEnv.AFD_EVENTS?.replace(/[\\/]events\.jsonl$/, '') ?? '';
    seen.varsAtStart = readFileSync(join(runDir, 'vars.json'), 'utf8');
    writeFileSync(join(runDir, 'events.jsonl'), lines);
    return { exit: Promise.resolve(rc), terminate: () => undefined };
  };
  return { execute, seen };
}

describe('AFD-271: runFlow without VS Code', () => {
  it('reports the run as it starts and as it ends, with the summary of its events', async () => {
    const reports: RunView[] = [];
    const host = writesEvents(events);
    const req = request();
    const done = await runFlow(req, { report: (r) => reports.push(r), execute: host.execute });

    expect(reports[0]).toMatchObject({ id: req.id, state: 'running', source: 'local' });
    expect(reports.at(-1)).toBe(done);
    expect(done).toMatchObject({ state: 'done', rc: 0, environment: 'local: python3' });
    expect(done.error).toBeUndefined();
    expect(done.summary).toEqual(summarizeRun(events, code.routes));
    expect(done.flowVersion).toBe(doc.flow.version);
  });

  it('AFD-577: can be found while it goes, and leaves nothing of that when it was followed', async () => {
    const host = writesEvents(events);
    const req = request({ leaves: true });
    const file = join(runsDir(storage, doc.flow.id), req.id, 'followed.json');
    let there = '';
    await runFlow(req, {
      report: () => undefined,
      execute: (spec, env) => {
        there = readFileSync(file, 'utf8');
        return host.execute(spec, env);
      },
    });
    expect(JSON.parse(there)).toMatchObject({ root: req.root, view: { id: req.id } });
    expect(there).not.toContain('hunter2-secret');
    expect(existsSync(file)).toBe(false);
  });

  it('keeps secret inputs out of every file, and takes them out of the kept events', async () => {
    // A task that prints the secret: the kept events must not hold it.
    const leaky = `${events.trimEnd()}\n${JSON.stringify({
      event: 'result',
      status: 'ok',
      host: 'h01',
      task: 'Echo',
      msg: 'token is hunter2-secret',
      ts: 99,
    })}\n`;
    const host = writesEvents(leaky);
    const req = request({ vaultPassword: 'vault-pass-123' });
    await runFlow(req, { report: () => undefined, execute: host.execute });

    // The process gets the secrets in its environment only.
    expect(host.seen.env?.AFD_SECRET_VARS).toBe(
      JSON.stringify({ api_token: { __ansible_unsafe: 'hunter2-secret' } }),
    );
    expect(host.seen.env?.AFD_VAULT_PASSWORD).toBe('vault-pass-123');
    expect(host.seen.varsAtStart).toContain('h01');
    expect(host.seen.varsAtStart).not.toContain('hunter2-secret');
    expect(JSON.stringify(host.seen.spec)).not.toContain('hunter2-secret');
    expect(JSON.stringify(host.seen.spec)).not.toContain('vault-pass-123');

    const runDir = join(runsDir(storage, doc.flow.id), req.id);
    // vars.json went with the run; what is kept names no secret.
    expect(existsSync(join(runDir, 'vars.json'))).toBe(false);
    for (const name of readdirSync(runDir)) {
      const text = readFileSync(join(runDir, name), 'utf8');
      expect(text, name).not.toContain('hunter2-secret');
      expect(text, name).not.toContain('vault-pass-123');
    }
    expect(readFileSync(auditFile(storage), 'utf8')).not.toContain('hunter2-secret');
  });

  // AFD-502 (R1T6-16): Ansible renders every text of an extra vars file as a template, so a typed
  // lookup read the controller's files and environment. A marked text is never rendered.
  it('hands what was typed at launch to Ansible as data, and only the own default as a template', async () => {
    const typed = "{{ lookup('env', 'HOME') }}";
    const withDefault = {
      ...doc,
      flow: {
        ...doc.flow,
        inputs: {
          ...doc.flow.inputs,
          web: { type: 'string', default: "{{ groups['web'] | first }}" },
          names: { type: 'list', default: ['{{ site }}-a'] },
        },
      },
    } as FlowDocument;
    const host = writesEvents(events);
    await runFlow(
      request({
        doc: withDefault,
        inputs: {
          devices: ['h01'],
          text: typed,
          // As the author wrote it, and changed by the person.
          web: "{{ groups['web'] | first }}",
          names: ['{{ site }}-b'],
          deep: { a: [{ b: typed }], n: 5, on: true, none: null },
          flag: 'true',
          api_token: typed,
        },
      }),
      { report: () => undefined, execute: host.execute },
    );
    const data = (text: string) => ({ __ansible_unsafe: text });
    expect(JSON.parse(host.seen.varsAtStart ?? '')).toEqual({
      devices: [data('h01')],
      text: data(typed),
      web: "{{ groups['web'] | first }}",
      names: [data('{{ site }}-b')],
      deep: { a: [{ b: data(typed) }], n: 5, on: true, none: null },
      flag: 'true',
    });
    expect(JSON.parse(host.seen.env?.AFD_SECRET_VARS ?? '')).toEqual({ api_token: data(typed) });
  });

  it('starts nothing when a typed map holds a key Ansible would obey', async () => {
    for (const key of ['__ansible_vault', '__ansible_unsafe']) {
      const host = writesEvents(events);
      const done = await runFlow(
        request({ inputs: { devices: ['h01'], map: { a: [{ [key]: 5 }] } } }),
        {
          report: () => undefined,
          execute: host.execute,
        },
      );
      expect(done).toMatchObject({ state: 'error' });
      expect(done.error).toContain(`the value of map has the key ${key}`);
      expect(host.seen.spec).toBeUndefined();
    }
  });

  it('keeps the run for later and writes the launch and the finish to the audit log', async () => {
    const req = request();
    const done = await runFlow(req, {
      report: () => undefined,
      execute: writesEvents(events).execute,
    });

    expect((await listRuns(storage, doc.flow.id)).map((r) => r.id)).toEqual([req.id]);
    expect(await loadRun(storage, doc.flow.id, req.id)).toEqual(JSON.parse(JSON.stringify(done)));

    const audit = readFileSync(auditFile(storage), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(audit.map((a) => a.event)).toEqual(['launch', 'finish']);
    expect(audit[0]).toMatchObject({ run: req.id, user: 'tester', mode: 'check' });
    expect(audit[1]).toMatchObject({ run: req.id, rc: 0 });
  });

  it('a stop ends the process and the run ends as stopped', async () => {
    let end: (rc: number | undefined) => void = () => undefined;
    let terminated = 0;
    const stoppingSeen: boolean[] = [];
    const done = await runFlow(request(), {
      report: () => undefined,
      execute: (_spec, _env, stopping) => ({
        exit: new Promise<number | undefined>((resolve) => {
          end = resolve;
        }),
        terminate: () => {
          terminated++;
          stoppingSeen.push(stopping());
          end(undefined);
        },
      }),
      started: (stop) => {
        void stop();
        return undefined;
      },
    });
    expect(terminated).toBe(1);
    // The host is told the run is being stopped before its process is ended.
    expect(stoppingSeen).toEqual([true]);
    expect(done).toMatchObject({
      state: 'error',
      error: 'Stopped by the user',
      errorCode: 'cancelled',
    });
  });

  it('AFD-564: a stop while the run is prepared keeps the process from starting', async () => {
    const asked = new AbortController();
    let executed = 0;
    // Stopped before runFlow, and at its last moment: when the run is shown as running.
    for (const when of ['before', 'late']) {
      const signal = when === 'before' ? AbortSignal.abort() : asked.signal;
      const done = await runFlow(request({ signal, id: `${stamp()}-${when}` }), {
        report: () => asked.abort(),
        execute: () => {
          executed++;
          return { exit: Promise.resolve(0), terminate: () => undefined };
        },
      });
      expect(done).toMatchObject({ state: 'error', errorCode: 'cancelled' });
    }
    expect(executed).toBe(0);
  });

  // AFD-418: stopped in a step's first task, before any result: the run names the step it was
  // stopped in and counts the host the step had started on.
  it('a run stopped in a step names that step and counts its host', async () => {
    const step = doc.nodes.find((n) => n.type !== 'start' && n.type !== 'end')?.id as string;
    const lines = [
      { event: 'start', playbook: 'x.yml' },
      { event: 'play', name: '[x] step', node: step },
      { event: 'host', host: 'h01', node: step },
    ].map((e) => JSON.stringify(e));
    let end: (rc: number | undefined) => void = () => undefined;
    const done = await runFlow(request(), {
      report: () => undefined,
      execute: (_spec, processEnv) => {
        writeFileSync(processEnv.AFD_EVENTS as string, lines.map((l) => `${l}\n`).join(''));
        return {
          exit: new Promise<number | undefined>((resolve) => {
            end = resolve;
          }),
          terminate: () => end(undefined),
        };
      },
      started: (stop) => {
        setTimeout(() => void stop(), 300);
        return undefined;
      },
    });
    expect(done).toMatchObject({ errorCode: 'cancelled', stoppedAt: step });
    expect(done.summary?.hosts).toEqual(['h01']);
    // AFD-419: the audit log says it was stopped, by whom and where, not a clean finish.
    const finish = readFileSync(auditFile(storage), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .find((a) => a.event === 'finish');
    expect(finish).toMatchObject({
      stopped: 'user',
      by: 'tester',
      at: step,
      error: 'Stopped by the user',
    });
  });

  it('an abort signal stops the run the same way', async () => {
    const abort = new AbortController();
    let end: (rc: number | undefined) => void = () => undefined;
    const pending = runFlow(request({ signal: abort.signal }), {
      report: (r) => {
        if (r.state === 'running' && !r.summary) setTimeout(() => abort.abort(), 0);
      },
      execute: () => ({
        exit: new Promise<number | undefined>((resolve) => {
          end = resolve;
        }),
        terminate: () => end(undefined),
      }),
    });
    await expect(pending).resolves.toMatchObject({ state: 'error', errorCode: 'cancelled' });
  });

  // AFD-511: Ansible's own reason, without what the run hides.
  it('says why Ansible ended before its first event', () => {
    const of = (...lines: string[]) => {
      const r = reasonOf();
      for (const l of lines) r.take(l);
      return r.reason();
    };
    expect(
      of("[ERROR]: the role 'nope' was not found in /repo/roles", 'Origin: /repo/a.yml:2:11'),
    ).toBe("the role 'nope' was not found in /repo/roles");
    expect(of('ERROR! Unexpected Exception', '[WARNING]: later')).toBe('Unexpected Exception');
    expect(of('sh: 1: ansible-playbook: not found')).toBe('sh: 1: ansible-playbook: not found');
    expect(of('[WARNING]: no inventory', 'PLAY [all] *****')).toBeUndefined();
    expect(redactPlain('bad key s3cret', ['s3cret'])).toBe('bad key ********');
  });

  it('a process that cannot start, or says nothing, is an error with its reason', async () => {
    const none = await runFlow(request(), {
      report: () => undefined,
      execute: () => {
        throw new Error('no terminal');
      },
    });
    expect(none).toMatchObject({
      state: 'error',
      error: 'The run could not be started: no terminal',
    });

    const silent = await runFlow(request({ id: `${stamp()}B` }), {
      report: () => undefined,
      execute: writesEvents('').execute,
    });
    expect(silent).toMatchObject({ state: 'error', rc: 0, error: 'The run produced no events' });
  });
});

describe('AFD-271: startProcess', () => {
  const node = (script: string): ProcessSpec => ({
    command: process.execPath,
    args: ['-e', script],
    env: {},
    cwd: tmpdir(),
  });

  it('feeds the output to the log line by line and resolves with the exit code', async () => {
    const lines: string[] = [];
    const run = startProcess(
      node("console.log('one'); console.error('two'); process.exit(3)"),
      {},
      (line) => lines.push(line),
    );
    await expect(run.exit).resolves.toBe(3);
    expect(lines.sort()).toEqual(['one', 'two']);
  });

  // AFD-548: each chunk was decoded and split by itself.
  it('puts a line, a character and a secret cut between two chunks together again', async () => {
    const lines: string[] = [];
    const run = startProcess(
      node(`
        const text = Buffer.from('site Zürich token fictional-token-1 done\\r\\nlast line');
        const at = [text.indexOf(0xc3) + 1, text.indexOf('token-1') + 2, text.indexOf('\\n')];
        const send = (from, [to, ...more]) => {
          process.stdout.write(text.subarray(from, to));
          process.stderr.write('e');
          if (to !== undefined) setTimeout(() => send(to, more), 100);
        };
        send(0, at);
      `),
      {},
      (line) => lines.push(redactPlain(line, ['fictional-token-1'])),
    );
    await expect(run.exit).resolves.toBe(0);
    expect(lines.sort()).toEqual(['eeee', 'last line', 'site Zürich token ******** done']);
  });

  it('leaves out a line without an end that grows too long, and no piece of a secret in it', () => {
    const lines: string[] = [];
    const reader = lineReader((line) => lines.push(line), 20);
    reader.take('first\n0123456789 fictional-');
    reader.take('token-1');
    for (let i = 0; i < 3; i++) reader.take('0123456789');
    reader.take('\nnext');
    reader.take(' one\n\n');
    reader.end();
    expect(lines).toEqual(['first', '(a line of 58 characters was left out)', 'next one']);
  });

  it('gives the named variables to the input, one base64 line each', async () => {
    const lines: string[] = [];
    const spec = {
      ...node("process.stdin.on('data', (d) => process.stdout.write(d))"),
      input: ['AFD_VAULT_PASSWORD', 'AFD_SECRET_VARS'],
    };
    const run = startProcess(spec, { AFD_VAULT_PASSWORD: 'pw', AFD_SECRET_VARS: '{"a":1}' }, (l) =>
      lines.push(l),
    );
    await expect(run.exit).resolves.toBe(0);
    expect(lines.map((l) => Buffer.from(l, 'base64').toString('utf8'))).toEqual(['pw', '{"a":1}']);
  });

  it('a program that does not exist resolves without a code', async () => {
    const lines: string[] = [];
    const run = startProcess(
      { command: join(tmpdir(), 'afd-no-such-program'), args: [], env: {}, cwd: tmpdir() },
      {},
      (line) => lines.push(line),
    );
    await expect(run.exit).resolves.toBeUndefined();
    expect(lines.join(' ')).toMatch(/ENOENT/);
  });

  // AFD-418: the run's temporary folder goes with a stop (Ansible's files there hold module
  // arguments, a script step's inputs among them).
  it('terminate removes the run temporary folder', async () => {
    const temp = join(root, 'run-tmp');
    mkdirSync(join(temp, 'ansible-local-1'), { recursive: true });
    writeFileSync(join(temp, 'ansible-local-1', 'args'), '{"token": "fictional"}');
    const run = startProcess({ ...node('setInterval(() => {}, 1000)'), temp }, {}, () => undefined);
    setTimeout(() => run.terminate(), 200);
    await run.exit;
    const deadline = Date.now() + 9000;
    while (existsSync(temp) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(temp)).toBe(false);
  }, 15_000);

  it('terminate ends a process that would not end by itself', async () => {
    const run = startProcess(node('setInterval(() => {}, 1000)'), {}, () => undefined);
    setTimeout(() => run.terminate(), 200);
    await expect(run.exit).resolves.not.toBe(0);
  });

  // AFD-415: Ansible's task worker puts itself in a session of its own (setsid, here `detached`)
  // and waits on its parent's pipe; a stop that signals only the run's process group misses it.
  // This one also ignores SIGTERM, so on Linux only the kill after the grace period ends it.
  it('terminate also ends a worker in a session of its own that ignores SIGTERM', async () => {
    const worker =
      "process.on('SIGTERM', () => {}); process.stdin.resume(); setInterval(() => {}, 1000)";
    const parent = [
      "const { spawn } = require('node:child_process');",
      `const c = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });`,
      "console.log('worker ' + c.pid);",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    let pid = 0;
    const seen = new Promise<void>((ready) => {
      const run = startProcess(node(parent), {}, (line) => {
        const m = /^worker (\d+)$/.exec(line);
        if (!m) return;
        pid = Number(m[1]);
        ready();
        // The worker must be under way before the stop, as Ansible's is.
        setTimeout(() => run.terminate(), 300);
      });
    });
    try {
      await seen;
      expect(processAlive(pid)).toBe(true);
      const deadline = Date.now() + 9000;
      while (processAlive(pid) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 200));
      expect(processAlive(pid)).toBe(false);
    } finally {
      if (pid && processAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 15000);
});

describe('a run whose inventory lacks hosts', () => {
  const said = (event: object) => `${JSON.stringify({ event: 'inventory', ...event })}\n`;

  it('asks for the check, with the names the run is started for', async () => {
    const host = writesEvents(events);
    const req = request();
    await runFlow(req, { report: () => undefined, execute: host.execute });
    expect(host.seen.env?.ANSIBLE_CALLBACKS_ENABLED).toMatch(/afd_events,afd_inventory$/);
    expect(JSON.parse(readFileSync(host.seen.env?.AFD_WANTED as string, 'utf8'))).toEqual([
      'h01',
      'h02',
    ]);
  });

  it('did not start when Ansible could not read it to its end, and says the file and why', async () => {
    const unread = [{ file: 'hosts.yml', reason: 'host range must be begin:end' }];
    const host = writesEvents(said({ unread }), 4);
    const done = await runFlow(request(), { report: () => undefined, execute: host.execute });
    expect(done.state).toBe('error');
    expect(done.error).toBe(
      'Not started: Ansible could not read the inventory hosts.yml to its end, so hosts may be missing from it: host range must be begin:end',
    );
    expect(done.summary).toBeUndefined();
    // One of a folder that is no inventory at all: the way out is named.
    const paper = [{ file: 'inv/contacts.yml', reason: 'found a tab.', folder: true }];
    const papers = writesEvents(said({ unread: paper }), 4);
    const stopped = await runFlow(request(), { report: () => undefined, execute: papers.execute });
    expect(stopped.error).toMatch(
      /: found a tab\. If it lists no hosts, move it out of the inventory folder, or give it an ending Ansible skips, such as \.bak$/,
    );
  });

  it('AFD-558: says that nothing ran, and names the vault password when one was given', async () => {
    const start = `${JSON.stringify({ event: 'run', ts: 1 })}\n`;
    const none = async (more: Partial<RunFlowRequest>, rc = 4) =>
      runFlow(request(more), { report: () => undefined, execute: writesEvents(start, rc).execute });
    const wrong = await none({ vaultPassword: 'not-this-one' });
    expect(wrong.error).toMatch(/^Nothing ran: Ansible stopped before the first step \(exit 4\)/);
    expect(wrong.error).toContain('vault password');
    expect((await none({})).error).toMatch(/^Nothing ran/);
    expect((await none({})).error).not.toContain('vault');
    const cutOff = await runFlow(request(), {
      report: () => undefined,
      execute: writesEvents(events, 120).execute,
    });
    expect(cutOff).toMatchObject({ state: 'error', rc: 120 });
    expect(cutOff.error).toContain('later steps may not have run');
    // Not a success either: Ansible's last event is missing.
    expect(await none({}, 0)).toMatchObject({ state: 'error', rc: 0 });
    expect((await none({}, 0)).error).toMatch(/the record of the steps is not complete/);
  }, 20_000);

  it('did not go well when a host it was started for is not there, though Ansible ends with 0', async () => {
    const all = writesEvents(events);
    const fine = await runFlow(request({ mode: 'real' }), {
      report: () => undefined,
      execute: all.execute,
    });
    const host = writesEvents(said({ missing: ['h99'] }) + events);
    const done = await runFlow(request({ mode: 'real' }), {
      report: () => undefined,
      execute: host.execute,
    });
    expect(fine.skippedTargets).toBeUndefined();
    expect(done).toMatchObject({ rc: 0, skippedTargets: ['h99'] });
    const clean = { ...done.summary, outcome: {}, failures: [], stoppedEarly: false } as never;
    const quiet = {
      ...done,
      summary: { ...(clean as object), dropped: [], hosts: ['h01'] },
    } as never;
    expect(runVerdict({ ...(quiet as RunView), skippedTargets: undefined } as never).ok).toBe(true);
    expect(runVerdict(quiet).ok).toBe(false);
    expect(runPassed(quiet)).toBe(false);
  });
});
