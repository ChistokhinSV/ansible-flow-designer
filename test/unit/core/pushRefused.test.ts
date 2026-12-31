// AFD-573: what Commit & Push says of a push that was refused: by a rule of the host a pull changes
// nothing, and what the host says is the answer; when a colleague pushed first, Pull is.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commitAndPush, pullBranch } from '../../../src/node/runner/projectGit';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let base = '';
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
function clone(name: string): string {
  const dir = join(base, name);
  sh(base, 'clone', '-q', '-c', 'core.autocrlf=false', 'server.git', name);
  sh(dir, 'config', 'user.name', 'Dana Whitfield');
  sh(dir, 'config', 'user.email', 'dana@example.com');
  return dir;
}
const change = (dir: string, file: string) => writeFileSync(join(dir, file), `${file} ${dir}\n`);

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'afd-push-'));
  sh(base, 'init', '-q', '--bare', '-b', 'main', 'server.git');
  const first = clone('first');
  change(first, 'readme');
  sh(first, 'add', '.');
  sh(first, 'commit', '-qm', 'first');
  sh(first, 'push', '-q', 'origin', 'HEAD:main');
});
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

it('a protected branch: the words of the host, and no advice to pull', async () => {
  const dana = clone('dana');
  const hook = join(base, 'server.git/hooks/pre-receive');
  writeFileSync(hook, '#!/bin/sh\necho "main is protected: open a merge request" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  change(dana, 'site.yml');
  const said = await commitAndPush(dana, 'x').then(String, (e: Error) => e.message);
  expect(said).toContain('refused the push (the commit is in this folder)');
  expect(said).toContain('main is protected: open a merge request');
  expect(said).not.toContain('Pull first');
});

it('a colleague pushed first: Pull first, and then it goes', async () => {
  const lee = clone('lee');
  change(lee, 'a.yml');
  await commitAndPush(lee, 'a');
  const dana = clone('dana');
  change(lee, 'b.yml');
  await commitAndPush(lee, 'b');
  change(dana, 'c.yml');
  await expect(commitAndPush(dana, 'c')).rejects.toThrow(/Pull first, then push again/);
  await pullBranch(dana);
  expect((await commitAndPush(dana, 'c')).pushed).toBe('origin/main');
});
