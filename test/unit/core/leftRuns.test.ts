// AFD-577: a window that is reloaded ends the session, not the run. A process of its own plays that
// window here: only its number and what it wrote are left.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RunRequest, runProcess } from '../../../src/core/run/command';
import { auditFile } from '../../../src/node/run/audit';
import {
  goingBeside,
  keepFollowed,
  leftRuns,
  loadLeft,
  settleLeft,
  stopLeft,
} from '../../../src/node/run/leftRuns';
import { listRuns, loadRun, runsDir } from '../../../src/node/run/pastRuns';
import { settle } from '../../../src/node/run/settle';

const FLOW = '01JZ8K6Q0V7W3X9Y2B4C5D6E7F';
const ID = '20270104T101500000Z';
const routes = {};
let storage = '';
let runDir = '';
const root = join(tmpdir(), 'network');

/** The number of a process that has ended. */
const ended = () =>
  new Promise<number>((done) => {
    const p = spawn(process.execPath, ['-e', '0']);
    p.on('close', () => done(p.pid as number));
  });
/** As a window left it: `look` says how the run goes. */
async function leave(says: string, mode: 'real' | 'check' = 'real') {
  await keepFollowed(runDir, {
    root,
    env: { kind: 'local', python: 'python3', source: 'default', label: 'local: python3' },
    look: { command: process.execPath, args: ['-e', `console.log('afd-run ${says}')`] },
    marks: runDir,
    audit: true,
    routes,
    view: { id: ID, mode, state: 'running', startedAt: '2027-01-04T10:15:00.000Z' },
  });
  // Another process wrote it: this one does not know the folder as its own.
  const text = readFileSync(join(runDir, 'followed.json'), 'utf8');
  const pid = await ended();
  runDir = join(runsDir(storage, FLOW), `${ID.slice(0, -4)}999Z`);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, 'followed.json'),
    JSON.stringify({ ...JSON.parse(text), pid, marks: runDir }).replaceAll(ID, idOf()),
  );
}
const idOf = () => runDir.split(/[\\/]/).at(-1) as string;
const event = (e: object) => `${JSON.stringify(e)}\n`;

describe('a run whose window was closed', () => {
  beforeEach(() => {
    storage = mkdtempSync(join(tmpdir(), 'afd-left-'));
    runDir = join(runsDir(storage, FLOW), ID);
    mkdirSync(runDir, { recursive: true });
  });
  afterEach(() =>
    rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  );

  it('goes on: it is listed as running, said when shown, and the next real run asks', async () => {
    await leave('going');
    expect(await leftRuns(storage, FLOW)).toMatchObject([{ id: idOf(), running: true }]);
    expect(await settleLeft(storage, FLOW)).toBe(false);
    expect((await loadLeft(storage, FLOW, idOf()))?.error).toMatch(/may still go on/);
    expect(await goingBeside(storage, root)).toMatch(/still goes on/);
    expect(await goingBeside(storage, join(root, 'other'))).toBeUndefined();
  });

  it('a check changes nothing: nothing is asked beside it', async () => {
    await leave('going', 'check');
    expect(await goingBeside(storage, root)).toBeUndefined();
  });

  it('has ended: kept as it ended, once, with its finish in the audit log', async () => {
    await leave('gone');
    writeFileSync(join(runDir, 'exit'), '0\n');
    writeFileSync(join(runDir, 'events.jsonl'), event({ event: 'stats', ts: 9, stats: {} }));
    expect(await goingBeside(storage, root)).toBeUndefined();
    expect(await settleLeft(storage, FLOW)).toBe(true);
    expect(await settleLeft(storage, FLOW)).toBe(false);
    expect(await leftRuns(storage, FLOW)).toEqual([]);
    expect(await loadRun(storage, FLOW, idOf())).toMatchObject({ state: 'done', rc: 0 });
    expect(await listRuns(storage, FLOW)).toHaveLength(1);
    expect(readFileSync(auditFile(storage), 'utf8')).toMatch(/"event":"finish".*"unfollowed":true/);
    expect(existsSync(join(runDir, 'followed.json'))).toBe(false);
  });

  /** A container that goes on, as the files `goes` and `exit` say; its stop runs `code`. */
  async function container(code?: string) {
    await leave('going');
    const file = join(runDir, 'followed.json');
    const kept = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(join(runDir, 'goes'), '');
    writeFileSync(join(runDir, 'events.jsonl'), event({ event: 'start', ts: 1 }));
    const js = (text: string) => ({
      command: process.execPath,
      args: ['-e', `const fs=require('fs');const d=${JSON.stringify(runDir)};${text}`],
    });
    kept.env = { kind: 'wsl', label: 'wsl' };
    kept.look = js(`console.log('afd-run '+(fs.existsSync(d+'/goes')?'going':'gone'))`);
    if (code) kept.stop = js(code);
    writeFileSync(file, JSON.stringify(kept));
  }

  it('is stopped, and then kept as stopped (AFD-585)', async () => {
    await container(`fs.rmSync(d+'/goes')`);
    expect(await stopLeft(storage, FLOW)).toEqual([
      { id: idOf(), stopped: true, text: 'Stopped by the user' },
    ]);
    expect(existsSync(join(runDir, 'stop'))).toBe(true);
    expect(await loadRun(storage, FLOW, idOf())).toMatchObject({
      state: 'error',
      errorCode: 'cancelled',
      error: 'Stopped by the user',
    });
    expect(readFileSync(auditFile(storage), 'utf8')).toMatch(/"stopped":"user"/);
    expect(await stopLeft(storage, FLOW)).toEqual([]);
  });

  it('is not called stopped when it goes on', async () => {
    // The stop says that it went well.
    await container('0');
    const [said] = await stopLeft(storage, FLOW);
    expect(said).toMatchObject({ stopped: false });
    expect(said?.text).toMatch(/did not get through: the run may still go on on WSL.*Try Stop/);
    expect(await leftRuns(storage, FLOW)).toHaveLength(1);
  });

  it('of an earlier version has no stop, and that is said', async () => {
    await container();
    const [said] = await stopLeft(storage, FLOW);
    expect(said).toMatchObject({ stopped: false });
    expect(said?.text).toMatch(/An earlier version started it.*yourself/);
  });

  it('that ended by itself meanwhile is not called stopped', async () => {
    await container(`fs.rmSync(d+'/goes');fs.writeFileSync(d+'/exit','0')`);
    writeFileSync(join(runDir, 'events.jsonl'), event({ event: 'stats', ts: 9, stats: {} }));
    expect((await stopLeft(storage, FLOW))[0]?.text).toBe('The run had ended already');
    expect(await loadRun(storage, FLOW, idOf())).toMatchObject({ state: 'done', rc: 0 });
  });

  it('is left to the window that follows it', async () => {
    await container(`fs.rmSync(d+'/goes')`);
    const other = spawn(process.execPath, ['-e', 'setInterval(()=>0,1000)']);
    const file = join(runDir, 'followed.json');
    const kept = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...kept, pid: other.pid }));
    try {
      expect(await stopLeft(storage, FLOW)).toMatchObject([{ stopped: false }]);
      expect(existsSync(join(runDir, 'goes'))).toBe(true);
    } finally {
      other.kill();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'on this machine, its processes end',
    async () => {
      await leave('going');
      const file = join(runDir, 'followed.json');
      const kept = JSON.parse(readFileSync(file, 'utf8'));
      const spec = runProcess(
        { kind: 'local', python: 'python3', source: 'default', label: 'local' },
        { root, probe: runDir },
        { runDir, playbook: 'site.yml' } as RunRequest,
        'afd-run-1',
      );
      const p = spawn('sh', ['-c', `sleep 60; : ${runDir}/vars.json`], { stdio: 'ignore' });
      const over = new Promise((done) => p.on('close', done));
      writeFileSync(file, JSON.stringify({ ...kept, look: spec.look }));
      expect(await stopLeft(storage, FLOW)).toMatchObject([{ stopped: true }]);
      await over;
      // What does not end by itself gets 5 s before it is killed: that is always waited for.
    },
    20_000,
  );

  it('a host that prints much before its answer is understood', async () => {
    await leave('going');
    const look = {
      command: process.execPath,
      args: ['-e', `console.log(('m'.repeat(99)+'\\n').repeat(20000)+'afd-run exit 0')`],
    };
    expect(await settle({ command: '', args: [], env: {}, look }, { giveUp: () => true })).toEqual({
      is: 'ended',
      rc: 0,
    });
  });

  it('was killed: never a run that went well', async () => {
    await leave('gone');
    writeFileSync(join(runDir, 'events.jsonl'), event({ event: 'start', ts: 1 }));
    expect(await settleLeft(storage, FLOW)).toBe(true);
    const run = await loadRun(storage, FLOW, idOf());
    expect(run).toMatchObject({ state: 'error' });
    expect(run?.error).toMatch(/without saying how/);
  });
});
