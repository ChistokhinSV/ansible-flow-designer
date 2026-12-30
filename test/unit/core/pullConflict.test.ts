// AFD-561: git ends a pull well (exit 0) when the changes not committed do not fit the new commits:
// Pull and Update must say so, and Commit & Push must not send the conflict marks.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commitAndPush, fastForward, pullBranch } from '../../../src/node/runner/projectGit';

// Some twenty git processes a test: slow on a busy Windows PC.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let base = '';
let mine = '';
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const write = (dir: string, text: string) => writeFileSync(join(dir, 'site.yml'), text);

function clone(name: string): string {
  const dir = join(base, name);
  sh(base, 'clone', '-q', '-c', 'core.autocrlf=false', 'server.git', name);
  sh(dir, 'config', 'user.name', 'Dana Whitfield');
  sh(dir, 'config', 'user.email', 'dana@example.com');
  return dir;
}

describe('a pull over changes that are not committed', () => {
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'afd-pull-'));
    sh(base, 'init', '-q', '--bare', '-b', 'main', 'server.git');
    const theirs = clone('theirs');
    write(theirs, 'forks: 5\n');
    writeFileSync(join(theirs, 'other.yml'), 'a: 1\n');
    sh(theirs, 'add', '.');
    sh(theirs, 'commit', '-qm', 'one');
    sh(theirs, 'push', '-q', 'origin', 'HEAD:main');
    mine = clone('mine');
    write(theirs, 'forks: 10\n');
    sh(theirs, 'commit', '-qam', 'two');
    sh(theirs, 'push', '-q', 'origin', 'HEAD:main');
  });
  // Windows: git's objects are read-only, and a git that just ended may hold them.
  afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  it.each([
    ['Pull', pullBranch],
    ['Update, with merge.autoStash', fastForward],
  ])('%s says that they conflict, and the marks are not sent', async (_name, pull) => {
    sh(mine, 'config', 'merge.autoStash', 'true');
    write(mine, 'forks: 20\n');
    await expect(pull(mine)).rejects.toThrow(/not committed do not fit.*site\.yml.*stash/);
    expect(sh(mine, 'show', 'stash@{0}:site.yml')).toBe('forks: 20');
    expect(readFileSync(join(mine, 'site.yml'), 'utf8')).toContain('<<<<<<<');
    await expect(commitAndPush(mine, 'x')).rejects.toThrow(/Conflicts are not resolved in site/);
    // Resolved in the editor, not staged: Commit & Push takes it.
    write(mine, 'forks: 20\n');
    expect(await commitAndPush(mine, 'x')).toMatchObject({ committed: true });
  });

  it('changes that fit stay, and it is up to date', async () => {
    writeFileSync(join(mine, 'other.yml'), 'a: 2\n');
    expect(await pullBranch(mine)).toBe('origin/main');
    expect(readFileSync(join(mine, 'site.yml'), 'utf8')).toBe('forks: 10\n');
    expect(readFileSync(join(mine, 'other.yml'), 'utf8')).toBe('a: 2\n');
  });
});
