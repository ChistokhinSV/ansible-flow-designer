// AFD-441: Run on Server with no operation (AFD-461), or with several: which one is offered
// first, how a new one is named and what is asked for it, and the two calls that make it.
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunnerClient, type RunnerConfig } from '../../../src/node/runner/client';
import {
  configChoices,
  freeConfigName,
  inventoryQuestion,
} from '../../../src/node/runner/configChoice';

const config = (id: string, name: string): RunnerConfig => ({
  id,
  name,
  flowFile: 'flows/hello/hello.flow.yaml',
  mode: 'check',
});

describe('which operation Run on Server uses', () => {
  it('puts the one used last first, and keeps every other in reach', () => {
    const all = [config('a', 'Lab'), config('b', 'Edge'), config('c', 'Core')];
    expect(configChoices(all, 'b').map((c) => [c.config.name, c.lastUsed])).toEqual([
      ['Edge', true],
      ['Lab', false],
      ['Core', false],
    ]);
    // One that was deleted on the server since is not offered, and nothing is marked.
    expect(configChoices(all, 'gone').map((c) => [c.config.name, c.lastUsed])).toEqual([
      ['Lab', false],
      ['Edge', false],
      ['Core', false],
    ]);
  });

  it('names a new one as the server names its own, past the names taken', () => {
    expect(freeConfigName('Hello', [])).toBe('Hello (check)');
    expect(freeConfigName('Hello', ['Hello (check)', 'Hello (check 2)'])).toBe('Hello (check 3)');
  });

  it('asks for an inventory only when the repository has several and ansible.cfg names none', () => {
    expect(inventoryQuestion(undefined)).toEqual({});
    expect(inventoryQuestion({ inventories: ['a.ini', 'b.ini'], cfgInventory: 'a.ini' })).toEqual(
      {},
    );
    expect(inventoryQuestion({ inventories: ['lab.ini'] })).toEqual({ inventory: 'lab.ini' });
    expect(inventoryQuestion({ inventories: ['a.ini', 'b.ini'] })).toEqual({
      pick: ['a.ini', 'b.ini'],
    });
    expect(inventoryQuestion({ inventories: [] })).toEqual({});
  });
});

describe('making an operation on the server', () => {
  const posted: unknown[] = [];
  let offer: { status: number; body: unknown };
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      let text = '';
      req.on('data', (c) => {
        text += c;
      });
      req.on('end', () => {
        const json = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.url === '/api/meta')
          return json(200, {
            name: 'Ansible Flow Server',
            version: '2.0.0',
            apis: { v2: { features: ['operations'] } },
          });
        if (req.method === 'POST' && req.url === '/api/v2/projects/p1/operations') {
          const body = JSON.parse(text);
          posted.push(body);
          return json(201, { id: 'c1', ...body });
        }
        if (req.method === 'GET' && req.url === '/api/v2/projects/p1/first-check')
          return json(offer.status, offer.body);
        json(404, { error: 'not_found', message: 'No such thing' });
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const a = server.address();
    base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('posts the configuration and reads what the server offers for it', async () => {
    const client = new RunnerClient(base, 'afs_omar', { allowHttp: true });
    offer = {
      status: 200,
      body: {
        inventories: ['inventories/lab.yml'],
        credentials: [{ id: 'k1', name: 'edge-ssh', kind: 'ssh_key' }],
      },
    };
    expect(await client.configOffer('p1')).toMatchObject({
      inventories: ['inventories/lab.yml'],
      credentials: [{ id: 'k1' }],
    });
    const made = await client.createConfig('p1', {
      name: 'Hello (check)',
      flowFile: 'flows/hello/hello.flow.yaml',
      mode: 'check',
      inventory: 'inventories/lab.yml',
      credentials: ['k1'],
    });
    expect(made).toMatchObject({ id: 'c1', name: 'Hello (check)' });
    expect(posted).toEqual([
      {
        name: 'Hello (check)',
        flowFile: 'flows/hello/hello.flow.yaml',
        mode: 'check',
        inventory: 'inventories/lab.yml',
        credentials: ['k1'],
      },
    ]);
  });

  it('goes on without the offer when the server does not give it', async () => {
    const client = new RunnerClient(base, 'afs_omar', { allowHttp: true });
    // No edit access on the workspace: the configuration is still made, with the defaults.
    offer = { status: 403, body: { error: 'forbidden', message: 'This needs rw' } };
    expect(await client.configOffer('p1')).toBeUndefined();
    // A server fault is not hidden.
    offer = { status: 500, body: { error: 'internal', message: 'Something broke' } };
    await expect(client.configOffer('p1')).rejects.toThrow();
  });
});
