// AFD-446: a debug run on Ansible Flow Server, from this side: the client's step, inspect and
// event stream calls against a small server, and the driver the debug adapter talks to.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunStep } from '../../../src/core/run/step';
import { type RunEvent, RunnerClient } from '../../../src/node/runner/client';
import { remoteStepDriver } from '../../../src/node/runner/remoteStep';

let server: Server;
let base: string;
const asked: { method: string; url: string; body?: unknown }[] = [];
/** What the next stream answers: event blocks, or a status. */
let stream: { status?: number; events?: [string, unknown][] } = {};
let answer: (url: string) => { status: number; body: unknown } = () => ({ status: 200, body: {} });
const open = new Set<ServerResponse>();

beforeEach(async () => {
  asked.length = 0;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      // AFD-473: the client reads what the server speaks first; not part of what is asked here.
      if (req.url === '/api/meta') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'Ansible Flow Server',
            version: '2.0.0',
            apis: { v2: { features: ['operations'] } },
          }),
        );
        return;
      }
      asked.push({
        method: req.method ?? '',
        url: req.url ?? '',
        ...(text ? { body: JSON.parse(text) } : {}),
      });
      if (req.url?.includes('/events')) {
        if (stream.status) {
          res.writeHead(stream.status).end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        open.add(res);
        for (const [event, data] of stream.events ?? [])
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        return;
      }
      const a = answer(req.url ?? '');
      res.writeHead(a.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const res of open) res.destroy();
  open.clear();
  await new Promise((r) => server.close(r));
});

const client = () => new RunnerClient(base, 'a-test-token', { allowHttp: true });
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(done()).toBe(true);
};
const paused = { id: 'p-1', node: 'N1', play: '[backup] Back up', hosts: ['fw-01'] };

describe('AFD-446: a run on the server as it happens', () => {
  it('brings the record, the view with its pause, and the end; output only moves the place', async () => {
    stream = {
      events: [
        ['run', { id: 'r1', number: 7, state: 'running' }],
        ['view', { step: { paused } }],
        ['output', { text: 'TASK [backup]\n', next: 14 }],
        ['view', { step: {} }],
        ['end', { state: 'succeeded' }],
      ],
    };
    const got: RunEvent[] = [];
    client().watch('r1', (e) => got.push(e));
    await until(() => got.some((e) => e.type === 'end'));
    expect(got.map((e) => e.type)).toEqual(['run', 'view', 'view', 'end']);
    expect(got[1]).toEqual({ type: 'view', view: { step: { paused } } });
    expect(got.at(-1)).toEqual({ type: 'end', state: 'succeeded' });
    expect(asked[0]).toMatchObject({ method: 'GET', url: '/api/v2/runs/r1/events' });
  });

  it('a run that is not there, or a token refused, ends the stream and says so', async () => {
    stream = { status: 404 };
    const got: RunEvent[] = [];
    client().watch('gone', (e) => got.push(e));
    await until(() => got.length > 0);
    expect(got).toEqual([{ type: 'gone', status: 404 }]);
  });

  it('nothing is told after the watcher stopped', async () => {
    stream = { events: [['run', { id: 'r1', number: 7, state: 'running' }]] };
    const got: RunEvent[] = [];
    const stop = client().watch('r1', (e) => got.push(e));
    await until(() => got.length === 1);
    stop();
    for (const res of open) res.write(`event: view\ndata: {}\n\n`);
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toHaveLength(1);
  });
});

describe('AFD-446: the driver of a debug run on the server', () => {
  let step: RunStep | undefined;
  const driver = (names = false) => remoteStepDriver(client(), 'r1', () => step, names);
  const waits = (id: string) => {
    step = { every: false, points: [], pauses: 1, paused: { ...paused, id } as RunStep['paused'] };
  };

  it('AFD-559: names the pause it answers where the server takes it, and answers no other', async () => {
    waits('k-1');
    // A server before that refuses a field it does not know: the pause is compared here only.
    expect(await driver().send('continue', 'k-1')).toBeUndefined();
    expect(await driver(true).send('continue', 'k-1')).toBeUndefined();
    expect(await driver(true).send('stop', 'k-1')).toBeUndefined();
    waits('k-2');
    for (const names of [false, true])
      expect(await driver(names).send('retry', 'k-1')).toMatch(/^Nothing was sent: the run waits/);
    step = { every: false, points: [], pauses: 2 };
    expect(await driver().send('step')).toMatch(/^The run is not paused/);
    expect(asked.filter((a) => a.method === 'POST').map((a) => a.body)).toEqual([
      { command: 'continue' },
      { command: 'continue', pause: 'k-1' },
      { command: 'stop' },
    ]);
  });

  it('sends commands, points and failure filters to the run', async () => {
    waits('k-1');
    const d = driver();
    expect(await d.send('step')).toBeUndefined();
    expect(await d.setPoints(['N1', { node: 'N2', condition: 'x > 1' }])).toBeUndefined();
    expect(await d.setFailures({ failed: false, unreachable: true })).toBeUndefined();
    expect(asked.map((a) => [a.method, a.url, a.body])).toEqual([
      ['POST', '/api/v2/runs/r1/step', { command: 'step' }],
      ['POST', '/api/v2/runs/r1/step', { points: ['N1', { node: 'N2', condition: 'x > 1' }] }],
      ['POST', '/api/v2/runs/r1/step', { failures: { failed: false, unreachable: true } }],
    ]);
  });

  it("a refused command comes back in the server's words", async () => {
    answer = () => ({
      status: 403,
      body: { error: 'forbidden', message: 'Only who launched a debug run drives it' },
    });
    waits('k-1');
    expect(await driver().send('continue')).toBe('Only who launched a debug run drives it');
  });

  it('reads the pause and the points from the view, without asking', () => {
    step = { every: false, points: ['N1'], pauses: 1, paused: paused as RunStep['paused'] };
    const d = driver();
    expect(d.paused()?.id).toBe('p-1');
    expect(d.control().points).toEqual(['N1']);
    step = undefined;
    expect(d.paused()).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('asks about the pause; one that ended is gone, another failure is an error in words', async () => {
    answer = () => ({ status: 200, body: { scopes: [{ id: 'host', name: 'Host variables' }] } });
    const d = driver();
    expect(await d.inspect('scopes', { host: 'fw-01' })).toEqual({
      scopes: [{ id: 'host', name: 'Host variables' }],
    });
    expect(asked.at(-1)).toMatchObject({
      url: '/api/v2/runs/r1/inspect',
      body: { op: 'scopes', host: 'fw-01' },
    });
    answer = () => ({ status: 410, body: { message: 'That pause has ended' } });
    expect(await d.inspect('vars', { host: 'fw-01', scope: 'host' })).toEqual({ gone: true });
    answer = () => ({ status: 409, body: { message: 'The run does not wait now' } });
    expect(await d.inspect('eval', { host: 'fw-01', expr: 'x' })).toEqual({ gone: true });
    answer = () => ({ status: 500, body: { message: 'The worker does not answer' } });
    expect(await d.inspect('eval', { host: 'fw-01', expr: 'x' })).toEqual({
      error: 'The worker does not answer',
    });
  });
});

describe('AFD-473: deciding an approval', () => {
  it('sends the version of the evidence shown, and leaves it out when there was none', async () => {
    answer = () => ({ status: 200, body: {} });
    await client().decide('r1', 'gate', 'approved', '  ok  ', 'ev-7');
    await client().decide('r1', 'gate', 'rejected', 'no window');
    // Only the decisions: a stream an earlier test left may still knock.
    const decisions = asked.filter((a) => a.url.includes('/approvals/'));
    expect(decisions.map((a) => [a.method, a.url, a.body])).toEqual([
      [
        'POST',
        '/api/v2/runs/r1/approvals/gate',
        { decision: 'approved', comment: 'ok', evidenceVersion: 'ev-7' },
      ],
      ['POST', '/api/v2/runs/r1/approvals/gate', { decision: 'rejected', comment: 'no window' }],
    ]);
  });
});
