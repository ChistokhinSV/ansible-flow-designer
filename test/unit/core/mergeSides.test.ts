// AFD-561: whose the two sides of a waiting merge are, in real git, however the merge started. In a
// rebase and for changes put back from a stash git's "ours" is the other person's: the note called
// it Mine, and one's own work was gone after Finish merge.
// AFD-561: what git still waits for is neither committed nor pushed.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MergeSide } from '../../../src/core/flow/merge';
import { sideName } from '../../../src/core/flow/mergeWords';
import type { MergeView } from '../../../src/core/protocol';
import { finish, git as gitIn, keepChoice, waitingMerge } from '../../../src/extension/flowMerge';
import { mergeView, notReady, withChoice } from '../../../src/extension/mergeParts';
import { setUpRepository } from '../../../src/node/flowMerge';
import { devBundle } from '../../../src/node/runner/devBundle';
import { commitAndPush, pullBranch } from '../../../src/node/runner/projectGit';
import { readExample } from './helpers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const FLOW = 'flows/edge.flow.yaml';
const BASE = readExample('edge-baseline.flow.yaml');
const titled = (title: string, text = BASE) =>
  text.replace(/( {2}title: )(Validate|Mine .*|Lee .*)\n/, `$1${title}\n`);
const titleIn = (text: string) => / {2}title: (Validate|Mine .*|Lee .*)\n/.exec(text)?.[1];

const top = mkdtempSync(join(tmpdir(), 'afd-sides-'));
const script = join(top, 'afd-merge.js');
beforeAll(async () => {
  await build({
    entryPoints: [resolve(__dirname, '../../../src/cli/merge.ts')],
    outfile: script,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent',
  });
});
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

const DANA = { name: 'Dana Whitfield', email: 'dana@example.com' };
const LEE = { name: 'Lee Okafor', email: 'lee@example.com' };

class Clone {
  constructor(
    readonly dir: string,
    who: typeof DANA,
  ) {
    this.git('config', 'user.name', who.name);
    this.git('config', 'user.email', who.email);
    this.git('config', 'commit.gpgsign', 'false');
  }
  git(...args: string[]) {
    return execFileSync('git', args, { cwd: this.dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  }
  /** As in a terminal: it stops at the conflict. */
  stops(...args: string[]) {
    const env = { ...process.env, GIT_SEQUENCE_EDITOR: ':', GIT_EDITOR: ':' };
    const r = spawnSync('git', args, { cwd: this.dir, encoding: 'utf8', env });
    return `${r.stdout}${r.stderr}`;
  }
  put(title: string) {
    writeFileSync(join(this.dir, FLOW), titled(title));
  }
  commit(title: string, subject: string) {
    this.put(title);
    this.git('commit', '-qam', subject);
  }
  text = () => readFileSync(join(this.dir, FLOW), 'utf8');
}

let count = 0;
/** Dana's clone and Lee's, of one server; both have the flow. */
async function team() {
  const at = join(top, `team${++count}`);
  mkdirSync(at);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(at, 'server.git')]);
  const clone = async (name: string, who: typeof DANA) => {
    execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', 'server.git', name], {
      cwd: at,
      stdio: 'pipe',
    });
    const c = new Clone(join(at, name), who);
    expect(await setUpRepository(c.dir, script)).toHaveProperty('root');
    return c;
  };
  const lee = await clone('lee', LEE);
  mkdirSync(join(lee.dir, 'flows'));
  lee.git('checkout', '-q', '-B', 'main');
  writeFileSync(join(lee.dir, FLOW), BASE);
  lee.git('add', '-A');
  lee.git('commit', '-qm', 'The flow');
  lee.git('push', '-q', '-u', 'origin', 'main');
  const dana = await clone('dana', DANA);
  return { lee, dana };
}

/** Lee changed the title and pushed; Dana did her own way. */
async function apart(dana?: 'committed' | 'not committed') {
  const t = await team();
  t.lee.commit('Lee resets', 'Factory reset');
  t.lee.git('push', '-q');
  if (dana) t.dana.put('Mine keeps');
  if (dana === 'committed') t.dana.git('commit', '-qam', 'Keep the config');
  return t;
}

async function note(c: Clone) {
  const w = await waitingMerge(join(c.dir, FLOW));
  if (!w) throw new Error('no merge waits');
  return { w, view: await mergeView(w, c.text(), (a) => gitIn(w.root, a)) };
}
const button = (view: MergeView, name: string): MergeSide => {
  const side = (['ours', 'theirs'] as const).find((s) => sideName(view, s) === name);
  if (!side) throw new Error(`no ${name}: ${sideName(view, 'ours')}, ${sideName(view, 'theirs')}`);
  return side;
};
/** Picks what the note calls `name`, and finishes: the title that is then in the file and staged. */
async function pick(c: Clone, name: string) {
  const { w, view } = await note(c);
  const [conflict] = view.conflicts;
  const side = button(view, name);
  const next = withChoice(w.state, conflict?.id as string, side, c.text());
  if ('refused' in next) throw new Error(next.refused);
  writeFileSync(join(c.dir, FLOW), next.text);
  keepChoice(w, conflict?.id as string, side);
  const after = await note(c);
  expect(notReady(after.w, after.view, c.text())).toBeUndefined();
  await finish(after.w);
  expect(c.git('show', `:${FLOW}`)).toBe(c.text().trim());
  return titleIn(c.text());
}

type Start = [string, () => Promise<Clone>];
const STARTS: Start[] = [
  [
    'git merge, and a pull that merges',
    async () => {
      const { dana } = await apart('committed');
      dana.stops('pull', '-q', '--no-rebase', '--no-edit');
      return dana;
    },
  ],
  [
    'Pull (rebase)',
    async () => {
      const { dana } = await apart('committed');
      await expect(pullBranch(dana.dir)).rejects.toThrow();
      return dana;
    },
  ],
  [
    'Pull over changes not committed (autostash)',
    async () => {
      const { dana } = await apart('not committed');
      await expect(pullBranch(dana.dir)).rejects.toThrow(/not committed do not fit/);
      return dana;
    },
  ],
  [
    'git stash pop',
    async () => {
      const { dana } = await apart('not committed');
      dana.git('stash');
      dana.git('pull', '-q', '--ff-only');
      dana.stops('stash', 'pop');
      return dana;
    },
  ],
  [
    'git rebase --apply',
    async () => {
      const { dana } = await apart('committed');
      dana.git('fetch', '-q');
      dana.stops('rebase', '--apply', 'origin/main');
      return dana;
    },
  ],
  [
    'git rebase --interactive, at a second commit',
    async () => {
      const { dana } = await apart();
      writeFileSync(join(dana.dir, FLOW), `# Edge team\n${BASE}`);
      dana.git('commit', '-qam', 'Say whose it is');
      dana.git('fetch', '-q');
      writeFileSync(join(dana.dir, FLOW), `# Edge team\n${titled('Mine keeps')}`);
      dana.git('commit', '-qam', 'Keep the config');
      dana.stops('rebase', '--interactive', 'origin/main');
      return dana;
    },
  ],
  [
    'git rebase --onto',
    async () => {
      const { dana } = await apart('committed');
      dana.git('fetch', '-q');
      dana.stops('rebase', '--onto', 'origin/main', 'HEAD~1');
      return dana;
    },
  ],
  [
    "a cherry-pick of Lee's commit",
    async () => {
      const { dana } = await apart('committed');
      dana.git('fetch', '-q');
      dana.stops('cherry-pick', 'origin/main');
      return dana;
    },
  ],
  [
    "a cherry-pick of one's own commit onto Lee's branch",
    async () => {
      const { dana } = await apart('committed');
      dana.git('fetch', '-q');
      dana.git('checkout', '-q', '-b', 'release', 'origin/main');
      dana.stops('cherry-pick', 'main');
      return dana;
    },
  ],
  [
    "one's own branch merged into Lee's",
    async () => {
      const { dana } = await apart('committed');
      dana.git('fetch', '-q');
      dana.git('checkout', '-q', '-b', 'release', 'origin/main');
      dana.stops('merge', '--no-edit', 'main');
      return dana;
    },
  ],
  [
    "git am of Lee's patch",
    async () => {
      const { lee, dana } = await apart('committed');
      const patch = join(lee.dir, 'reset.patch');
      writeFileSync(patch, `${lee.git('format-patch', '-1', '--stdout')}\n`);
      dana.stops('am', '--3way', patch);
      return dana;
    },
  ],
];

describe('Mine is what the person here wrote (AFD-561)', () => {
  it.each(STARTS)('%s', async (_name, start) => {
    const dana = await start();
    const { w, view } = await note(dana);
    const [c, ...more] = view.conflicts;
    expect(more).toEqual([]);
    expect(c?.[button(view, 'Mine')]).toBe('Mine keeps');
    expect(c?.[button(view, 'Theirs')]).toBe('Lee resets');
    expect(view.names?.[button(view, 'Theirs')].says).toContain('Lee Okafor: ');
    // What is chosen by itself is one's own, and is what the file holds.
    const held = titleIn(dana.text());
    if (c?.chosen) expect([sideName(view, c.chosen), held]).toEqual(['Mine', 'Mine keeps']);
    else expect(notReady(w, view, dana.text())).toMatch(/nothing is chosen yet for .*Mine or/);
    expect(await pick(dana, 'Mine')).toBe('Mine keeps');
  });

  it('a rebase that goes on after Mine keeps the commit', async () => {
    const { dana } = await apart('committed');
    await expect(pullBranch(dana.dir)).rejects.toThrow();
    await pick(dana, 'Mine');
    dana.stops('rebase', '--continue');
    expect(dana.git('log', '--format=%an %s', '-2')).toBe(
      'Dana Whitfield Keep the config\nLee Okafor Factory reset',
    );
    expect(titleIn(dana.git('show', `HEAD:${FLOW}`))).toBe('Mine keeps');
  });

  it('Theirs is taken where Theirs is picked', async () => {
    const { dana } = await apart('committed');
    await expect(pullBranch(dana.dir)).rejects.toThrow();
    expect(await pick(dana, 'Theirs')).toBe('Lee resets');
  });
});

describe('sides git cannot tell apart go by their commits, and nothing is chosen (AFD-561)', () => {
  const unsure = async (c: Clone, ours: RegExp, theirs: RegExp) => {
    const { w, view } = await note(c);
    expect(view.mine).toBeUndefined();
    expect(`${view.names?.ours.id}: ${view.names?.ours.says}`).toMatch(ours);
    expect(`${view.names?.theirs.id}: ${view.names?.theirs.says}`).toMatch(theirs);
    expect(view.conflicts.map((x) => x.chosen)).toEqual([undefined]);
    expect(notReady(w, view, c.text())).toMatch(/nothing is chosen yet/);
    // A value written by hand is an answer.
    expect(notReady(w, view, titled('Mine and Lee', c.text()))).toBeUndefined();
    return view;
  };

  it('two branches of one person', async () => {
    const { dana } = await team();
    dana.git('checkout', '-q', '-b', 'lab');
    dana.commit('Mine lab', 'For the lab');
    dana.git('checkout', '-q', 'main');
    dana.commit('Mine keeps', 'Keep the config');
    dana.stops('merge', '--no-edit', 'lab');
    const view = await unsure(
      dana,
      /^[0-9a-f]{7,}: Dana Whitfield: Keep the config$/,
      /^[0-9a-f]{7,}: Dana Whitfield: For the lab$/,
    );
    expect(await pick(dana, view.names?.theirs.id as string)).toBe('Mine lab');
  });

  it("a revert of Lee's commit, with one's own on top", async () => {
    const { dana } = await apart();
    dana.git('pull', '-q', '--ff-only');
    dana.commit('Mine keeps', 'Keep the config');
    dana.stops('revert', '--no-edit', 'HEAD~1');
    await unsure(dana, /Keep the config$/, /^before [0-9a-f]{7,}: .*Lee Okafor: Factory reset$/);
  });

  it('a merge --squash: git keeps nothing, the commit is found by its content', async () => {
    const { dana } = await apart('committed');
    dana.git('fetch', '-q');
    dana.stops('merge', '--squash', 'origin/main');
    await unsure(dana, /Keep the config$/, /^[0-9a-f]{7,}: Lee Okafor: Factory reset$/);
  });

  it("changes put back over one's own newer commit", async () => {
    const { dana } = await team();
    dana.put('Mine lab');
    dana.git('stash', 'push', '-q', '-m', 'lab');
    dana.commit('Mine keeps', 'Keep the config');
    dana.stops('stash', 'pop');
    await unsure(dana, /Keep the config$/, /^stash@\{0\}: changes not committed \(On main: lab\)$/);
  });
});

describe('the terminal', () => {
  it('neither the words nor the marks of a rebase call the wrong side ours', async () => {
    const { lee, dana } = await apart('committed');
    const said = dana.stops('pull', '--rebase');
    expect(said).toContain('in a rebase, or for changes put back from a stash, that is not yours');
    expect(said).not.toMatch(/\bours\b|\btheirs\b/);
    dana.git('rebase', '--abort');
    // Not a flow any more on one side: merged as text.
    writeFileSync(join(lee.dir, FLOW), titled('Lee resets').replace('nodes:', 'nodes: ]'));
    lee.git('commit', '-qam', 'Broken');
    lee.git('push', '-q');
    dana.stops('pull', '--rebase');
    expect(dana.text()).toMatch(
      /<<<<<<< HEAD\n[\s\S]*Lee resets[\s\S]*Mine keeps\n>>>>>>> incoming\n/,
    );
  });
});

describe('Commit & Push while git waits for a person (AFD-561)', () => {
  const heads = (c: Clone) =>
    `${c.git('rev-parse', 'HEAD')} ${c.git('ls-remote', 'origin', 'main')}`;
  const refused = async (c: Clone, why: RegExp[]) => {
    const [before, index] = [heads(c), c.git('ls-files', '-s')];
    for (const paths of [undefined, [FLOW], ['.gitattributes']]) {
      const e = await commitAndPush(c.dir, 'Change', paths ? { paths } : {}).catch((x) => x);
      for (const w of why) expect(String(e)).toMatch(w);
    }
    await expect(pullBranch(c.dir)).rejects.toThrow(why[0]);
    expect([heads(c), c.git('ls-files', '-s')]).toEqual([before, index]);
  };

  it('a flow whose own changes are only in the stash is not sent; after Finish merge it is', async () => {
    const { dana } = await apart('not committed');
    await expect(pullBranch(dana.dir)).rejects.toThrow(/not committed do not fit/);
    await refused(dana, [
      /flows\/edge\.flow\.yaml: both sides changed.*Finish merge/,
      /only in stash@\{0\} \(".*autostash"\)/,
    ]);
    await expect(devBundle(dana.dir, dana.git('rev-parse', 'HEAD'))).rejects.toThrow(
      /Finish merge/,
    );
    await pick(dana, 'Mine');
    dana.git('add', '-A');
    expect(await commitAndPush(dana.dir, 'Keep')).toMatchObject({ committed: true });
    expect(titleIn(dana.git('show', `origin/main:${FLOW}`))).toBe('Mine keeps');
  });

  it('in a rebase and in a merge, before the choice and after it', async () => {
    for (const how of ['--rebase', '--no-rebase']) {
      const { dana } = await apart('committed');
      dana.stops('pull', '--no-edit', how);
      const op = how === '--rebase' ? /git rebase --abort/ : /git merge --abort/;
      await refused(dana, [/flows\/edge\.flow\.yaml: both sides.*Finish merge/, op]);
      await pick(dana, 'Mine');
      await refused(dana, [how === '--rebase' ? /git rebase --continue/ : /Commit in Source/]);
    }
  });

  it('a file one side removed is not taken either way', async () => {
    const { lee, dana } = await team();
    lee.git('rm', '-q', FLOW);
    lee.git('commit', '-qm', 'Not used');
    lee.git('push', '-q');
    dana.put('Mine keeps');
    await expect(pullBranch(dana.dir)).rejects.toThrow(/not committed do not fit/);
    await refused(dana, [/not resolved in flows\/edge\.flow\.yaml/]);
  });

  it('what an aborted merge left behind stops nothing', async () => {
    const { dana } = await apart('committed');
    dana.stops('pull', '--no-rebase', '--no-edit');
    dana.git('merge', '--abort');
    expect(existsSync(join(dana.dir, '.git/afd-merge'))).toBe(true);
    dana.git('fetch', '-q');
    dana.git('reset', '-q', '--hard', 'origin/main');
    dana.put('Mine later');
    expect(await commitAndPush(dana.dir, 'Later')).toMatchObject({ committed: true });
  });
});
