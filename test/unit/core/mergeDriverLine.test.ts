// R2T7-4: the merge driver's line in real git. Where Node.js cannot run the script, git took the
// failure as "not merged" and kept our version alone: the other branch's changes were gone.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { build, transformSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  driverRevision,
  MERGE_DRIVER,
  mergeDriverProblem,
  OLD_MERGE_DRIVER,
  OWN_REVISION,
  readMergeState,
  renewDriverFile,
  renewMergeDriver,
} from '../../../src/node/flowMerge';
import { readExample } from './helpers';

const BASE = readExample('edge-baseline.flow.yaml');
const retitle = (from: string, to: string) =>
  BASE.replace(`  title: ${from}\n`, `  title: ${to}\n`);
const FLOW = 'a flow.flow.yaml';
const top = mkdtempSync(join(tmpdir(), 'afd-driver-'));
const script = join(top, 'afd-merge.js');
const noNode = join(top, 'no-node');

const git = (cwd: string, args: string[], path?: string) =>
  spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...(path ? { PATH: `${path}${delimiter}${process.env.PATH}`, Path: undefined } : {}),
    },
  });

/** A clone where main and `mia` changed the flow; with `node` broken or the script missing. */
function merged(
  name: string,
  ours: string,
  theirs: string,
  o: { path?: string; noScript?: boolean; driver?: string } = {},
) {
  const dir = join(top, name);
  mkdirSync(join(dir, '.afd'), { recursive: true });
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  run('init', '-q', '-b', 'main');
  run('config', 'user.name', 'Dana Whitfield');
  run('config', 'user.email', 'dana@example.com');
  run('config', 'core.autocrlf', 'false');
  run('config', 'merge.ansible-flow.driver', o.driver ?? MERGE_DRIVER);
  writeFileSync(join(dir, '.gitattributes'), '*.flow.yaml merge=ansible-flow\n');
  if (!o.noScript) writeFileSync(join(dir, '.afd/afd-merge.js'), readFileSync(script));
  const commit = (text: string) => {
    writeFileSync(join(dir, FLOW), text);
    run('add', '-A');
    run('commit', '-q', '-m', 'x');
  };
  commit(BASE);
  run('checkout', '-q', '-b', 'mia');
  commit(theirs);
  run('checkout', '-q', 'main');
  commit(ours);
  const r = git(dir, ['merge', '--no-edit', 'mia'], o.path);
  return {
    status: r.status,
    said: r.stderr,
    text: readFileSync(join(dir, FLOW), 'utf8'),
    waiting: readMergeState(join(dir, '.git'), FLOW) !== undefined,
  };
}

beforeAll(async () => {
  await build({
    entryPoints: [resolve(__dirname, '../../../src/cli/merge.ts')],
    outfile: script,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'error',
  });
  // First on the path, and as a machine without Node.js answers.
  mkdirSync(noNode);
  writeFileSync(join(noNode, 'node'), '#!/bin/sh\nexit 127\n');
  chmodSync(join(noNode, 'node'), 0o755);
}, 60_000);
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));

describe('the driver line in git', { timeout: 60_000 }, () => {
  const ours = retitle('Validate', 'Validate it');

  it('merges by steps where Node.js runs it, and leaves a conflict without markers', () => {
    const clean = merged('clean', ours, retitle('Backup config', 'Back up the config'));
    expect(clean).toMatchObject({ status: 0, waiting: false });
    expect(clean.text).toContain('title: Validate it\n');
    expect(clean.text).toContain('title: Back up the config\n');
    const both = merged('both', ours, retitle('Validate', 'Check it'));
    expect(both).toMatchObject({ status: 1, waiting: true });
    expect(both.text).not.toContain('<<<<<<<');
  });

  it.each([
    ['without Node.js', { path: noNode }],
    ['without the script in this branch', { noScript: true }],
  ])('%s: the text is merged, and a conflict has markers', (name, o) => {
    const clean = merged(`${name} 1`, ours, retitle('Backup config', 'Back up the config'), o);
    expect(clean.status).toBe(0);
    expect(clean.text).toContain('title: Validate it\n');
    expect(clean.text).toContain('title: Back up the config\n');
    expect(clean.said).toContain('as text');
    const both = merged(`${name} 2`, ours, retitle('Validate', 'Check it'), o);
    expect(both.status).toBe(1);
    expect(both.text).toMatch(
      /<<<<<<< ours\n[\s\S]*Validate it\n[\s\S]*Check it\n>>>>>>> theirs\n/,
    );
  });

  it('a clone with the older line gets this one, another line stays', async () => {
    const dir = join(top, 'renew');
    mkdirSync(dir);
    git(dir, ['init', '-q']);
    const line = () => git(dir, ['config', 'merge.ansible-flow.driver']).stdout.trim();
    expect(await renewMergeDriver(dir)).toBe(false);
    expect(line()).toBe('');
    git(dir, ['config', 'merge.ansible-flow.driver', OLD_MERGE_DRIVER]);
    expect(await renewMergeDriver(dir)).toBe(true);
    expect(line()).toBe(MERGE_DRIVER);
    git(dir, ['config', 'merge.ansible-flow.driver', 'mine %A']);
    expect(await renewMergeDriver(dir)).toBe(false);
    expect(line()).toBe('mine %A');
  });

  it('the guide has the line as it is', () => {
    const guide = readFileSync(
      resolve(__dirname, '../../../docs/guide/how-to/merging-flows.md'),
      'utf8',
    );
    expect(guide).toContain(`git config merge.ansible-flow.driver '${MERGE_DRIVER}'\n`);
  });

  it('setup knows whether git can run it', async () => {
    expect(await mergeDriverProblem(script)).toBeUndefined();
    writeFileSync(join(top, 'new.js'), 'syntax of a later Node.js');
    expect(await mergeDriverProblem(join(top, 'new.js'))).toMatch(/^Node\.js v\d+\S* on the path/);
    const { PATH } = process.env;
    process.env.PATH = dirname(script);
    try {
      expect(await mergeDriverProblem(script)).toBe('Node.js is not on the path');
    } finally {
      process.env.PATH = PATH;
    }
  });
});

describe('the driver file of an earlier version (R4T7-3)', { timeout: 60_000 }, () => {
  // What every driver before this one says when it is called without a flow.
  const OLD = 'console.error("Usage: afd-merge.js <base> <ours> <theirs> [<path>]");\n';
  const own = () => readFileSync(script, 'utf8');
  /** A repository with this driver file, and whether somebody was asked. */
  const repo = (name: string, text: string, tracked: boolean) => {
    const dir = join(top, name);
    const file = join(dir, '.afd/afd-merge.js');
    mkdirSync(join(dir, 'flows'), { recursive: true });
    mkdirSync(join(dir, '.afd'));
    writeFileSync(file, text);
    git(dir, ['init', '-q']);
    if (tracked) git(dir, ['add', '-A']);
    const asked: string[] = [];
    return {
      file,
      asked,
      text: () => readFileSync(file, 'utf8'),
      // From a folder inside: git starts the driver at the top.
      renew: (answer = true, during?: () => void) =>
        renewDriverFile(join(dir, 'flows'), script, async (root) => {
          asked.push(root);
          during?.();
          return answer;
        }),
    };
  };

  it('the built driver says which it is, also minified', async () => {
    expect(driverRevision(own())).toBe(OWN_REVISION);
    const small = transformSync(own(), { minify: true }).code;
    expect(driverRevision(small)).toBe(OWN_REVISION);
    expect(driverRevision(OLD.replaceAll('\n', '\r\n'))).toBe(1);
    expect(driverRevision('// our own merge script\n')).toBeUndefined();
  });

  it('one in the repository is renewed only when a person says so', async () => {
    const r = repo('tracked', OLD, true);
    expect(await r.renew(false)).toBe('left');
    expect(r.text()).toBe(OLD);
    expect(await r.renew()).toEqual({ renewed: expect.stringContaining('afd-merge.js') });
    expect(r.text()).toBe(own());
    expect(await r.renew()).toBe('current');
    expect(r.asked).toHaveLength(2);
  });

  it('one git does not track is renewed at once', async () => {
    const r = repo('untracked', OLD, false);
    expect(await r.renew(false)).toHaveProperty('renewed');
    expect(r.asked).toEqual([]);
    expect(r.text()).toBe(own());
  });

  it("a later driver and somebody else's script stay, unasked", async () => {
    const later = `// ansible-flow merge driver r${OWN_REVISION + 1}\n${OLD}`;
    for (const [name, text] of Object.entries({ later, other: '// our own\n' })) {
      const r = repo(name, text, true);
      expect(await r.renew()).toBe('current');
      expect(r.asked).toEqual([]);
      expect(r.text()).toBe(text);
    }
    const r = repo('pulled', OLD, true);
    expect(await r.renew(true, () => writeFileSync(r.file, later))).toBe('current');
    expect(r.text()).toBe(later);
  });

  it('a file that cannot be written, or a Node.js that cannot run the new one, is said', async () => {
    const r = repo('read-only', OLD, true);
    chmodSync(r.file, 0o444);
    // Root writes a read-only file all the same.
    if (process.getuid?.() !== 0)
      expect(await r.renew()).toMatchObject({ why: expect.stringMatching(/cannot be written/) });
    chmodSync(r.file, 0o644);
    const bad = join(top, 'later-node.js');
    writeFileSync(bad, 'syntax of a later Node.js');
    expect(await renewDriverFile(dirname(r.file), bad, async () => true)).toMatchObject({
      why: expect.stringMatching(/cannot run it\. The new one needs Node\.js 22/),
    });
    expect([OLD, own()]).toContain(r.text());
  });

  it('its number goes up when merging changes', () => {
    const code = ['merge', 'mergeWires', 'mergeCopies', 'mergeComments', 'mergeText']
      .map((f) => readFileSync(resolve(__dirname, `../../../src/core/flow/${f}.ts`), 'utf8'))
      .map((t) => transformSync(t, { loader: 'ts', minifyWhitespace: true }).code)
      .join('\n');
    // Not the hash you see here: the merge code changed. If flows can now merge otherwise and this
    // number was in a release, raise MERGE_DRIVER_MARK, so that repositories get the new driver.
    // Then put the new hash here.
    expect(`r${OWN_REVISION} ${createHash('sha256').update(code).digest('hex').slice(0, 12)}`).toBe(
      'r2 46e34224ccc8',
    );
  });
});
