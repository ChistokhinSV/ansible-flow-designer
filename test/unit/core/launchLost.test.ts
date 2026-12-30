// AFD-564: a launch whose answer is lost. The server starts its run and the connection breaks before
// the answer: it is never said that nothing started, and there is never a second run.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AwxError } from '../../../src/node/awx/client';
import { AwxClient } from '../../../src/node/awx/client';
import { lostLaunchWords, maybeLaunched, newestJob } from '../../../src/node/awx/lostLaunch';
import { RunnerClient, UNKNOWN_START } from '../../../src/node/runner/client';
import { TIMEOUTS } from '../../../src/node/timeouts';

const timeouts = TIMEOUTS as { awxPoll: number; runnerResend: readonly number[] };
const { awxPoll, runnerResend } = TIMEOUTS;

/** How a launch is answered, one entry each time; the last one goes on. */
type Way = 'cut' | 'half' | 'ok' | '502' | '422' | '401';
let ways: Way[] = [];
let server: Server;
let base = '';
/** What was started: by key on the server, one job more each time in AWX. */
let runs = new Map<string, string>();
let jobs: { id: number; extra_vars: string }[] = [];
let launches = 0;
let jobReads: 'ok' | '502' = 'ok';

beforeAll(async () => {
  timeouts.awxPoll = 1;
  timeouts.runnerResend = [1, 1];
  server = createServer((req, res) => {
    let text = '';
    req.on('data', (c) => {
      text += c;
    });
    req.on('end', () => {
      const url = new URL(req.url ?? '', 'http://x');
      const json = (status: number, body: unknown) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (url.pathname === '/api/meta')
        return json(200, {
          name: 'Ansible Flow Server',
          version: '2.0.0',
          apis: { v2: { features: ['operations'] } },
        });
      if (url.pathname.endsWith('/launch') || url.pathname.endsWith('/launch/')) {
        launches += 1;
        const way = (ways.length > 1 ? ways.shift() : ways[0]) as Way;
        if (way === '422') return json(422, { error: 'invalid', message: 'No device is named' });
        if (way === '401') return json(401, { error: 'unauthorized' });
        let answer: unknown;
        if (url.pathname.startsWith('/api/v2/operations')) {
          const key = String(req.headers['idempotency-key']);
          if (!runs.has(key)) runs.set(key, `r${runs.size + 1}`);
          answer = { id: runs.get(key), number: 1 };
        } else {
          const id = 501 + jobs.length;
          jobs.push({ id, extra_vars: JSON.stringify(JSON.parse(text).extra_vars) });
          answer = { job: id };
        }
        return answerBy(way, res, answer);
      }
      const read = /\/jobs\/(\d+)\/$/.exec(url.pathname);
      if (read)
        return jobReads === '502'
          ? res.writeHead(502).end('<html>')
          : json(200, { id: Number(read[1]), status: 'running' });
      const after = Number(url.searchParams.get('id__gt') ?? 0);
      return json(200, { results: [...jobs].reverse().filter((j) => j.id > after) });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

function answerBy(way: Way, res: ServerResponse, answer: unknown) {
  if (way === 'cut') return res.destroy();
  if (way === '502') return res.writeHead(502, { 'content-type': 'text/html' }).end('<html>');
  if (way === 'half') {
    res.writeHead(201, { 'content-length': '500' });
    res.write('{"id":');
    return setTimeout(() => res.destroy(), 20);
  }
  return res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
}

afterEach(() => {
  ways = [];
  runs = new Map();
  jobs = [];
  launches = 0;
  jobReads = 'ok';
});
afterAll(async () => {
  timeouts.awxPoll = awxPoll;
  timeouts.runnerResend = runnerResend;
  await new Promise<void>((r) => server.close(() => r()));
});

describe('a launch on Ansible Flow Server', () => {
  const launch = (at = base) =>
    new RunnerClient(at, 'afs_x').launchOnce('op1', { mode: 'real' }).catch((e: unknown) => e);

  it.each(['cut', 'half', '502'] as const)('%s: sent again, it is the one run', async (way) => {
    ways = [way, 'ok'];
    expect(await launch()).toMatchObject({ id: 'r1' });
    expect(launches).toBe(2);
    expect(runs.size).toBe(1);
  });

  it('no answer at all: nobody knows, and the error says it', async () => {
    ways = ['cut'];
    const e = (await launch()) as Error;
    expect(e).toMatchObject({ code: UNKNOWN_START });
    expect(e.message).toMatch(/^It is not known whether the run started: .*\/runs\)/);
    expect(runs.size).toBe(1);
    // A token refused after that is no word on the first launch.
    ways = ['cut', '401'];
    expect(await launch()).toMatchObject({ code: UNKNOWN_START });
  });

  it('a refusal, and a server that is not there, are said as before', async () => {
    ways = ['422'];
    expect(await launch()).toMatchObject({ status: 422, message: 'No device is named' });
    expect(launches).toBe(1);
    const gone = createServer();
    await new Promise<void>((r) => gone.listen(0, '127.0.0.1', r));
    const at = `http://127.0.0.1:${(gone.address() as AddressInfo).port}`;
    await new Promise<void>((r) => gone.close(() => r()));
    const e = await launch(at);
    expect(e).toMatchObject({ lost: false });
    expect((e as Error).message).toMatch(/does not answer/);
  });
});

describe('a launch in AWX', () => {
  const template = { id: 7, name: 'AFD · edge', workflow: false };
  const vars = { devices: 'fw-01,' };

  it.each(['cut', 'half', '502'] as const)(
    '%s: may have started, never sent again',
    async (way) => {
      ways = [way];
      const awx = new AwxClient(base, 't');
      const before = await newestJob(awx, template);
      const e = await awx.launch(7, vars).catch((x: unknown) => x);
      expect(maybeLaunched(e)).toBe(true);
      expect(launches).toBe(1);
      const said = await lostLaunchWords(awx, template, vars, before, (e as AwxError).message);
      expect(said).toMatch(/^It is not known whether AWX started the job: /);
      expect(said).toContain('AWX shows job #501 with the same inputs');
      expect(said).toContain('/#/templates/job_template/7/jobs');
    },
  );

  it("another launch's job is not taken for this one", async () => {
    const awx = new AwxClient(base, 't');
    jobs = [{ id: 501, extra_vars: '{"devices":"fw-09,"}' }];
    const said = await lostLaunchWords(awx, template, vars, 0, 'why');
    expect(said).not.toContain('#501');
    expect(said).toContain('it may be running');
  });

  it('a job that started is followed also when its first read fails', async () => {
    ways = ['ok'];
    jobReads = '502';
    expect(await new AwxClient(base, 't').launch(7, vars)).toMatchObject({
      id: 501,
      status: 'pending',
    });
  });

  it('refused, or never sent: it did not start', async () => {
    ways = ['422'];
    expect(maybeLaunched(await new AwxClient(base, 't').launch(7, vars).catch((e) => e))).toBe(
      false,
    );
    const nowhere = new AwxClient('http://127.0.0.1:1', 't');
    expect(maybeLaunched(await nowhere.launch(7, vars).catch((e) => e))).toBe(false);
  });
});
