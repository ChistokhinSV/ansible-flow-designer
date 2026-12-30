// AFD-561: the merge driver's line in real git. Where Node.js cannot run the script, git took the
// failure as "not merged" and kept our version alone: the other branch's changes were gone.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { build, transformSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { waitingMerge } from '../../../src/extension/flowMerge';
import {
  ANCESTOR_DRIVER,
  driverRevision,
  MERGE_ATTRIBUTES,
  MERGE_DRIVER,
  mergeDriverProblem,
  mergeFlowTexts,
  OLD_MERGE_DRIVER,
  OWN_REVISION,
  readMergeState,
  renewDriverFile,
  renewMergeDriver,
  setUpRepository,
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
      /<<<<<<< HEAD\n[\s\S]*Validate it\n[\s\S]*Check it\n>>>>>>> incoming\n/,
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
    // AFD-561: a clone that had this line already lacks how common versions are merged.
    const more = () =>
      ['ansible-flow.recursive', 'ansible-flow-ancestor.driver'].map((k) =>
        git(dir, ['config', `merge.${k}`]).stdout.trim(),
      );
    expect(more()).toEqual(['ansible-flow-ancestor', ANCESTOR_DRIVER]);
    git(dir, ['config', '--unset', 'merge.ansible-flow.recursive']);
    expect(await renewMergeDriver(dir)).toBe(true);
    expect(more()[0]).toBe('ansible-flow-ancestor');
    git(dir, ['config', 'merge.ansible-flow.recursive', 'text']);
    expect(await renewMergeDriver(dir)).toBe(false);
    expect(more()[0]).toBe('text');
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
    expect(guide).toContain(
      `git config merge.ansible-flow-ancestor.driver '${ANCESTOR_DRIVER}'\ngit config merge.ansible-flow.recursive ansible-flow-ancestor\n`,
    );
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

describe('branches that were merged both ways (AFD-561)', { timeout: 120_000 }, () => {
  const file = 'edge.flow.yaml';
  const titled = (text: string, from: string, to: string) => {
    const out = text.replace(`  title: ${from}\n`, `  title: ${to}\n`);
    expect(out).not.toBe(text);
    return out;
  };
  /**
   * prod and lab each change the flow, are merged into each other, and each settles the merge as
   * `settle` says; then each goes on. Both merges after that.
   */
  function crossed(
    name: string,
    o: {
      set: (run: (...a: string[]) => void, dir: string) => unknown;
      first: [string, string];
      settle?: [string, string];
      last?: [string, string];
      keepDriver?: boolean;
    },
  ) {
    const dir = join(top, name);
    mkdirSync(join(dir, '.afd'), { recursive: true });
    const run = (...a: string[]) => void execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
    run('init', '-q', '-b', 'main');
    run('config', 'user.name', 'Dana Whitfield');
    run('config', 'user.email', 'dana@example.com');
    run('config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, '.gitattributes'), '*.flow.yaml merge=ansible-flow\n');
    if (!o.keepDriver) writeFileSync(join(dir, '.afd/afd-merge.js'), readFileSync(script));
    const put = (text: string) => writeFileSync(join(dir, file), text);
    const commit = (text: string) => {
      put(text);
      run('add', '-A');
      run('commit', '-q', '--allow-empty', '-m', 'x');
    };
    const go = async () => {
      await o.set(run, dir);
      commit(BASE);
      run('checkout', '-q', '-b', 'prod');
      commit(o.first[0]);
      run('checkout', '-q', '-b', 'lab', 'main');
      commit(o.first[1]);
      run('branch', 'prod1', 'prod');
      const settle = o.settle ?? o.first;
      for (const [i, [here, other]] of [
        ['prod', 'lab'],
        ['lab', 'prod1'],
      ].entries()) {
        run('checkout', '-q', here as string);
        git(dir, ['merge', '-q', '--no-commit', other as string]);
        commit(settle[i] as string);
      }
      if (o.last)
        for (const [i, b] of ['prod', 'lab'].entries()) {
          run('checkout', '-q', b);
          commit(o.last[i] as string);
        }
      return ['prod lab', 'lab prod'].map((pair) => {
        const [here = '', other = ''] = pair.split(' ');
        run('checkout', '-q', '-B', 'try', here);
        rmSync(join(dir, '.git/afd-merge'), { recursive: true, force: true });
        const r = git(dir, ['merge', '--no-edit', other]);
        const out = {
          status: r.status,
          said: r.stderr,
          text: readFileSync(join(dir, file), 'utf8'),
          waiting: readMergeState(join(dir, '.git'), file),
        };
        if (r.status !== 0) run('merge', '--abort');
        return out;
      });
    };
    return go();
  }
  const [keep, reset] = [
    retitle('Validate', 'Install, keep the config'),
    retitle('Validate', 'Install, factory reset'),
  ];
  const setUp = (_run: unknown, dir: string) => setUpRepository(dir, script);
  /** As a clone was set up before: the driver line alone. */
  const before = (run: (...a: string[]) => void) =>
    run('config', 'merge.ansible-flow.driver', MERGE_DRIVER);

  it('what each branch settled its own way is a conflict, in both directions', async () => {
    const out = await crossed('crossed', { set: setUp, first: [keep, reset] });
    for (const [i, own] of [keep, reset].entries()) {
      expect(out[i]).toMatchObject({ status: 1, text: own });
      const state = out[i]?.waiting;
      expect(state).toBeDefined();
      if (!state) continue;
      const again = mergeFlowTexts(state.base, state.ours, state.theirs);
      expect(again.kind === 'merged' && again.merge.conflicts.map((c) => c.field)).toEqual([
        'title',
      ]);
    }
  });

  it('the rest still merges by steps, without a question', async () => {
    const out = await crossed('crossed, agreed', {
      set: setUp,
      first: [keep, reset],
      settle: [keep, keep],
      last: [titled(keep, 'Backup config', 'Back up'), titled(keep, 'Push baseline', 'Push it')],
    });
    for (const m of out) {
      expect(m).toMatchObject({ status: 0, waiting: undefined });
      expect(m.text).toContain('title: Back up\n');
      expect(m.text).toContain('title: Push it\n');
    }
  });

  it('one branch going back to the version before both is no answer for the other', async () => {
    const out = await crossed('crossed, back', {
      set: setUp,
      first: [keep, reset],
      settle: [BASE, reset],
    });
    for (const [i, own] of [BASE, reset].entries()) {
      expect(out[i]).toMatchObject({ status: 1, text: own });
      expect(out[i]?.waiting).toBeDefined();
    }
  });

  it.each([
    ['a clone set up before, with this driver', before, false],
    ['a clone set up now, with the driver of 1.x', setUp, true],
  ])('%s stops too', async (name, set, old) => {
    const out = await crossed(name, {
      set: async (run, dir) => {
        await set(run, dir);
        // What an earlier driver did: ours at every conflict, and text where one is no flow.
        if (old)
          writeFileSync(
            join(dir, '.afd/afd-merge.js'),
            "const a=process.argv.slice(2);if(!a[2])process.exit(2);const r=(p)=>require('fs').readFileSync(p,'utf8');const b=r(a[0]);r(a[1]);r(a[2]);process.exit(b.includes('<<<<<<<')?require('child_process').spawnSync('git',['merge-file','-L','ours','-L','base','-L','theirs',a[1],a[0],a[2]]).status:1);\n",
          );
      },
      first: [keep, reset],
      keepDriver: old,
    });
    for (const m of out) expect(m.status).toBe(1);
    for (const m of out) expect(m.text).toMatch(/<<<<<<< (HEAD|ours)\n/);
  });
});

describe('the repository and the merge that waits', { timeout: 60_000 }, () => {
  it('is set up at its top when a folder inside is open', async () => {
    const dir = join(top, 'inside');
    mkdirSync(join(dir, 'ansible/flows'), { recursive: true });
    const no = await setUpRepository(join(dir, 'ansible'), script);
    expect(no).toEqual({ failed: 'the folder is not in a git repository' });
    expect(existsSync(join(dir, 'ansible/.afd'))).toBe(false);
    git(dir, ['init', '-q']);
    writeFileSync(join(dir, '.gitattributes'), '*.png binary\n');
    expect(await setUpRepository(join(dir, 'ansible'), script)).toMatchObject({ later: false });
    expect(readFileSync(join(dir, '.afd/afd-merge.js'), 'utf8')).toBe(readFileSync(script, 'utf8'));
    expect(existsSync(join(dir, 'ansible/.afd'))).toBe(false);
    const attributes = readFileSync(join(dir, '.gitattributes'), 'utf8');
    for (const line of ['*.png binary', ...MERGE_ATTRIBUTES]) expect(attributes).toContain(line);
  });

  it('waits no longer after git merge --abort, or once the file is added', async () => {
    const both = [retitle('Validate', 'Validate it'), retitle('Validate', 'Check it')] as const;
    for (const end of [
      ['merge', '--abort'],
      ['add', FLOW],
    ]) {
      const name = `ended by ${end[0]}`;
      expect(merged(name, ...both).waiting).toBe(true);
      const dir = join(top, name);
      expect((await waitingMerge(join(dir, FLOW)))?.file).toBe(FLOW);
      git(dir, end);
      expect(await waitingMerge(join(dir, FLOW))).toBeUndefined();
    }
  });
});

describe('the driver file of an earlier version (AFD-561)', { timeout: 60_000 }, () => {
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
    const code = ['merge', 'mergeWires', 'mergeCopies', 'mergeComments', 'mergeText', 'mergeFormat']
      .map((f) => readFileSync(resolve(__dirname, `../../../src/core/flow/${f}.ts`), 'utf8'))
      .map((t) => transformSync(t, { loader: 'ts', minifyWhitespace: true }).code)
      .join('\n');
    // Not the hash you see here: the merge code changed. If flows can now merge otherwise and this
    // number was in a release, raise MERGE_DRIVER_MARK, so that repositories get the new driver.
    // Then put the new hash here.
    expect(`r${OWN_REVISION} ${createHash('sha256').update(code).digest('hex').slice(0, 12)}`).toBe(
      'r3 e799c6097beb',
    );
  });
});
