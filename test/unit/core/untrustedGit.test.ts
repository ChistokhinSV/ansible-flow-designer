// AFD-561: a repository's own git config can name programs. Reading its history must not start one,
// and before the workspace is trusted no git runs in it at all.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitWaitsForTrust } from '../../../src/node/gitTrusted';
import { readLog, repositoryRoot, textAtCommit } from '../../../src/node/history/gitLog';
import { repositoryOf } from '../../../src/node/runner/projectGit';

let root: string;
let marker: string;
const run = (args: string[], input?: string) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', input }).trim();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afd-untrusted-'));
  marker = join(root, 'started');
  run(['init', '-q']);
  writeFileSync(join(root, 'site.yml'), '- hosts: fw-01\n');
  run(['add', 'site.yml']);
  // A commit with a signature: git asks gpg.program about it when log.showSignature is set.
  const who = 'Dana Whitfield <dana@example.com> 1767000000 +0000';
  const commit = `tree ${run(['write-tree'])}\nauthor ${who}\ncommitter ${who}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----\n\nBaseline\n`;
  run(['update-ref', 'HEAD', run(['hash-object', '-t', 'commit', '-w', '--stdin'], commit)]);
  const program = join(root, 'program.sh');
  writeFileSync(program, `#!/bin/sh\necho x > '${marker.replaceAll('\\', '/')}'\n`, {
    mode: 0o755,
  });
  run(['config', 'log.showSignature', 'true']);
  run(['config', 'gpg.program', program.replaceAll('\\', '/')]);
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

describe('AFD-561: git in a repository that names programs in its config', () => {
  it('the test repository does start its program with a plain git log', () => {
    run(['log', '-1']);
    expect(existsSync(marker)).toBe(true);
  });

  it('the history is read without starting it', async () => {
    expect((await readLog(root)).map((c) => c.subject)).toEqual(['Baseline']);
    expect(existsSync(marker)).toBe(false);
  });

  it('before trust no git runs, and it is not taken for a folder without a repository', async () => {
    const hash = run(['rev-parse', 'HEAD']);
    let trusted = false;
    gitWaitsForTrust(() => trusted);
    try {
      for (const ask of [
        () => readLog(root),
        () => repositoryRoot(root),
        () => repositoryOf(root),
        () => textAtCommit(root, hash, 'site.yml'),
      ])
        await expect(ask()).rejects.toThrow(/once you trust the workspace/);
      trusted = true;
      expect(await textAtCommit(root, hash, 'site.yml')).toBe('- hosts: fw-01\n');
    } finally {
      gitWaitsForTrust(() => true);
    }
  });
});
