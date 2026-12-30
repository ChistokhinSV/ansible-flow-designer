// AFD-529: the server's token goes to the server's own address (scheme, host and port) and nowhere
// else git may go: a push address of its own, an address git rewrites, a redirect.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commitAndPush,
  fastForward,
  getProjectFlows,
  pullBranch,
  pushUrls,
  sameOrigin,
  sendFolder,
} from '../../../src/node/runner/projectGit';

// Several git processes a test: slow on a busy Windows PC.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const TOKEN = 'test-token-for-fw-01';
const PATH = '/git/lab/edge.git';

/** An address git is sent to: what it asked, and whether the token came with it. */
interface Place {
  url: string;
  asked: { path: string; token: boolean }[];
}

let folder = '';
let servers: Server[] = [];
const sh = (...args: string[]) =>
  execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: 'pipe' }).trim();

async function place(answer?: RequestListener): Promise<Place> {
  const asked: Place['asked'] = [];
  const server = createServer((req, res) => {
    asked.push({
      path: req.url ?? '',
      token: (req.headers.authorization ?? '').includes(TOKEN),
    });
    if (answer) answer(req, res);
    else res.writeHead(404).end();
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

/** What git says of a push or a pull that the places above do not serve. */
const failed = (work: Promise<unknown>) =>
  work.then(
    () => 'no error',
    (e: Error) => e.message,
  );
const withToken = (p: Place) => p.asked.filter((a) => a.token).length;

describe('the token and the addresses git goes to', () => {
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'afd-token-'));
    sh('init', '-q', '-b', 'main');
    sh('config', 'user.name', 'Dana Whitfield');
    sh('config', 'user.email', 'dana@example.com');
    writeFileSync(join(folder, 'site.yml'), 'forks: 5\n');
    sh('add', '.');
    sh('commit', '-qm', 'one');
  });
  afterEach(async () => {
    for (const s of servers) s.close();
    servers = [];
    rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('a push address elsewhere does not get it; the server on plain http does', async () => {
    const server = await place();
    const other = await place();
    const auth = { token: TOKEN, server: server.url, verifyTls: true };
    sh('remote', 'add', 'origin', `${server.url}${PATH}`);
    await failed(commitAndPush(folder, 'x', { auth }));
    expect(withToken(server)).toBeGreaterThan(0);

    sh('remote', 'set-url', '--push', 'origin', `${other.url}${PATH}`);
    const said = await failed(commitAndPush(folder, 'x', { auth }));
    expect(other.asked.length).toBeGreaterThan(0);
    expect(withToken(other)).toBe(0);
    expect(said).not.toContain(TOKEN);
  });

  it('of two push addresses only the server gets it', async () => {
    const server = await place();
    const other = await place();
    sh('remote', 'add', 'origin', `${server.url}${PATH}`);
    sh('remote', 'set-url', '--push', 'origin', `${server.url}${PATH}`);
    sh('remote', 'set-url', '--add', '--push', 'origin', `${other.url}${PATH}`);
    const auth = { token: TOKEN, server: server.url, verifyTls: true };
    await failed(commitAndPush(folder, 'x', { auth }));
    expect(withToken(server)).toBeGreaterThan(0);
    expect(withToken(other)).toBe(0);
  });

  it('an address git rewrites (insteadOf) does not get it', async () => {
    const server = await place();
    const other = await place();
    sh('config', `url.${other.url}/.insteadOf`, `${server.url}/`);
    sh('remote', 'add', 'origin', `${server.url}${PATH}`);
    const auth = { token: TOKEN, server: server.url, verifyTls: true };
    await failed(pullBranch(folder, auth));
    await failed(commitAndPush(folder, 'x', { auth }));
    expect(other.asked.length).toBeGreaterThan(1);
    expect(withToken(other)).toBe(0);
  });

  it.each([
    ['Pull', pullBranch],
    ['Update', fastForward],
  ])('%s does not follow the server to another address with it', async (_name, pull) => {
    // A repository git can go on with: it asks again there, after the redirect.
    const line = (text: string) => (text.length + 4).toString(16).padStart(4, '0') + text;
    const other = await place((req, res) => {
      if (req.method === 'POST') return void res.writeHead(500).end();
      res.setHeader('content-type', 'application/x-git-upload-pack-advertisement');
      const ref = `${'a'.repeat(40)} refs/heads/main\0 ofs-delta\n`;
      res.end(`${line('# service=git-upload-pack\n')}0000${line(ref)}0000`);
    });
    const server = await place((req, res) =>
      res.writeHead(302, { location: `${other.url}${req.url}` }).end(),
    );
    sh('remote', 'add', 'origin', `${server.url}${PATH}`);
    const said = await failed(pull(folder, { token: TOKEN, server: server.url, verifyTls: true }));
    expect(withToken(server)).toBeGreaterThan(0);
    expect(withToken(other)).toBe(0);
    expect(said).toMatch(/sends git on to another address/);
    expect(said).not.toContain(TOKEN);
  });

  it("a new project is not said to be sent when git pushes the server's address elsewhere", async () => {
    const server = await place();
    const other = await place();
    sh('config', `url.${other.url}/.pushInsteadOf`, `${server.url}/`);
    const auth = { token: TOKEN, server: server.url, verifyTls: true };
    await expect(sendFolder(folder, `${server.url}${PATH}`, 'main', auth, false)).rejects.toThrow(
      /git pushes it to another address/,
    );
    expect(other.asked).toEqual([]);
  });

  it('without the address of the server, the remote it was given for counts', async () => {
    const server = await place();
    const other = await place();
    const auth = { token: TOKEN, verifyTls: true };
    sh('remote', 'add', 'origin', `${server.url}${PATH}`);
    sh('remote', 'set-url', '--push', 'origin', `${other.url}${PATH}`);
    await failed(pullBranch(folder, auth));
    await failed(commitAndPush(folder, 'x', { auth }));
    expect(withToken(server)).toBeGreaterThan(0);
    expect(withToken(other)).toBe(0);
    const empty = mkdtempSync(join(tmpdir(), 'afd-token-get-'));
    const before = withToken(server);
    await failed(getProjectFlows(empty, `${server.url}${PATH}`, 'main', auth));
    expect(withToken(server)).toBeGreaterThan(before);
    rmSync(empty, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('the addresses of a push are those git resolves', async () => {
    sh('remote', 'add', 'origin', 'https://flows.example.com/git/lab/edge.git');
    expect(await pushUrls(folder, 'origin')).toEqual([
      'https://flows.example.com/git/lab/edge.git',
    ]);
    sh('config', 'url.https://mirror.example.com/.pushInsteadOf', 'https://flows.example.com/');
    expect(await pushUrls(folder, 'origin')).toEqual([
      'https://mirror.example.com/git/lab/edge.git',
    ]);
  });
});

describe('sameOrigin', () => {
  const server = 'https://flows.example.com:8443';
  it.each([
    ['https://flows.example.com:8443/git/lab/edge.git', true],
    ['https://dana@flows.example.com:8443/git/lab/edge.git', true],
    ['https://FLOWS.example.com:8443/git/lab/edge.git', true],
    ['http://flows.example.com:8443/git/lab/edge.git', false],
    ['https://flows.example.com/git/lab/edge.git', false],
    ['https://flows.example.com.example.net:8443/git/lab/edge.git', false],
    ['ssh://flows.example.com:8443/git/lab/edge.git', false],
    ['git@flows.example.com:lab/edge.git', false],
  ])('%s: %s', (remote, same) => {
    expect(sameOrigin(remote, server)).toBe(same);
  });

  it('a port left out is the usual one', () => {
    expect(sameOrigin('https://flows.example.com:443/a.git', 'https://flows.example.com')).toBe(
      true,
    );
  });
});
