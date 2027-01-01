// AFD-302: a folder and a project of Ansible Flow Server over git. Getting the project's flows
// makes the folder a copy of the project (init, fetch, check out its branch from the server's git
// address); sending the folder makes it the history of a new hosted project (push). The token goes
// to git in its environment (GIT_CONFIG_*), never on the command line or into .git/config, and is
// taken out of whatever git says. It is for the server's own address only (AFD-529).
import { execFile } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { porcelainPaths } from '../../core/view/serverFlows';
import { GitNotTrusted, needGitTrust } from '../gitTrusted';
import { needFinished, unmerged } from './unfinished';

export interface GitAuth {
  token: string;
  /**
   * AFD-529: the server's address: the token goes to its scheme, host and port only. Absent: those
   * of the remote's fetch address.
   */
  server?: string;
  /** False for a lab server with a self-signed certificate (afd.runner.verifyTls). */
  verifyTls: boolean;
}

export class ProjectGitError extends Error {
  constructor(
    message: string,
    /** All git said, where the message is a part of it. */
    readonly said = message,
  ) {
    super(message);
    this.name = 'ProjectGitError';
  }
}

/** AFD-561: the new commits came, the changes not committed did not fit on top of them. */
export class PullConflict extends ProjectGitError {}

/** `https://host:port`, or undefined for what is no http(s) address. */
function originOf(url: string): string | undefined {
  try {
    const { protocol, origin } = new URL(url);
    return /^https?:$/.test(protocol) ? origin : undefined;
  } catch {
    // `git@host:path`, or a folder.
    return undefined;
  }
}

/** AFD-529: both are addresses of one server: the scheme, the host and the port are the same. */
export function sameOrigin(a: string, b: string): boolean {
  const origin = originOf(a);
  return origin !== undefined && origin === originOf(b);
}

/**
 * AFD-529: git's settings for one call, named for the server's address, so git itself keeps the
 * token from any other place it goes to: a second push address, or one `url.<base>.insteadOf`
 * makes. A redirect is not followed: git sends its headers on to where a redirect led.
 */
function serverSettings(auth: GitAuth): [key: string, value: string][] {
  const origin = originOf(auth.server ?? '');
  if (!origin) throw new ProjectGitError('The address of the server is not an http(s) address');
  const at = `http.${origin}/`;
  return [
    [`${at}.extraHeader`, `Authorization: Bearer ${auth.token}`],
    [`${at}.followRedirects`, 'false'],
    ...(auth.verifyTls ? [] : [[`${at}.sslVerify`, 'false'] as [string, string]]),
  ];
}

export function git(
  cwd: string,
  args: string[],
  auth?: GitAuth,
  timeoutMs = 120_000,
  /** As git wrote it: `-z` output starts with a status that may be a space. */
  raw = false,
): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (auth) {
    const settings = serverSettings(auth);
    env.GIT_CONFIG_COUNT = String(settings.length);
    settings.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    // AFD-323: a check asks git with its own settings, whatever the environment says.
    if (auth.verifyTls) delete env.GIT_SSL_NO_VERIFY;
  }
  return new Promise((done, fail) => {
    needGitTrust();
    execFile(
      'git',
      args,
      { cwd, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return done(raw ? stdout : stdout.trim());
        let said = `${stderr || error.message}`.trim();
        if (auth) {
          said = said.split(auth.token).join('***');
          if (/returned error: 30[1-8]\b/.test(said))
            said +=
              " (the server sends git on to another address, and the token does not go there: correct the remote's address)";
        }
        const last = said.split('\n').filter((l) => !l.startsWith('hint: '));
        fail(new ProjectGitError((last.length ? last : [said]).slice(-3).join(' '), said));
      },
    );
  });
}

/** Where the folder's git repository is: `none`, the folder itself, or a folder above it. */
export async function repositoryOf(folder: string): Promise<'none' | 'self' | { above: string }> {
  try {
    const top = await git(folder, ['rev-parse', '--show-toplevel']);
    return resolve(top).toLowerCase() === resolve(folder).toLowerCase() ? 'self' : { above: top };
  } catch (e) {
    if (e instanceof GitNotTrusted) throw e;
    return 'none';
  }
}

/** True when the folder holds nothing but VS Code's own settings. */
export function folderIsEmpty(folder: string): boolean {
  return readdirSync(folder).every((name) => name === '.vscode');
}

/**
 * Makes the folder a copy of the project: a new repository whose `origin` is the project's git
 * address, with the project's branch checked out. Files already in the folder stay; one the
 * project also has stops it with git's reason.
 */
export async function getProjectFlows(
  folder: string,
  remote: string,
  branch: string,
  auth: GitAuth,
): Promise<void> {
  const repo = await repositoryOf(folder);
  if (repo !== 'none')
    throw new ProjectGitError(
      repo === 'self'
        ? 'This folder is already a git repository: clone the project into an empty folder instead'
        : `This folder is inside the git repository ${repo.above}: use an empty folder of its own`,
    );
  await git(folder, ['init', '-q', '-b', branch]);
  try {
    await git(folder, ['remote', 'add', 'origin', remote]);
    try {
      await git(folder, ['fetch', '-q', 'origin', branch], { server: remote, ...auth });
    } catch (e) {
      throw new ProjectGitError(
        /couldn't find remote ref|not found/i.test((e as Error).message)
          ? `The project has nothing on ${branch} yet`
          : (e as Error).message,
      );
    }
    await git(folder, ['checkout', '-q', '-B', branch, '--track', `origin/${branch}`]);
  } catch (e) {
    // Nothing half-made is left behind: the folder is as it was.
    rmSync(join(folder, '.git'), { recursive: true, force: true });
    throw e;
  }
}

/**
 * Sends the folder's history to a new project's branch. A folder that is not a repository is made
 * one with all its files committed, only when `commitAll` says so. The project's address becomes
 * the remote `origin` (or `afs` when `origin` is another one).
 */
export async function sendFolder(
  folder: string,
  remote: string,
  branch: string,
  auth: GitAuth,
  commitAll: boolean,
): Promise<{ remoteName: string; committed: boolean }> {
  const repo = await repositoryOf(folder);
  if (typeof repo === 'object')
    throw new ProjectGitError(
      `This folder is inside the git repository ${repo.above}: open that folder to send it`,
    );
  let committed = false;
  if (repo === 'none') {
    if (!commitAll) throw new ProjectGitError('This folder is not a git repository');
    await git(folder, ['init', '-q', '-b', branch]);
    await git(folder, ['add', '-A']);
    await git(folder, ['commit', '-q', '-m', 'Flows from VS Code']).catch((e: Error) => {
      throw new ProjectGitError(
        /user\.(name|email)|Author identity/i.test(e.message)
          ? 'git does not know who you are: set user.name and user.email (git config --global), then try again'
          : e.message,
      );
    });
    committed = true;
  } else if (!(await git(folder, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => ''))) {
    throw new ProjectGitError('The repository has no commit yet: commit the flows first');
  } else await needFinished(folder);
  const remotes = (await git(folder, ['remote'])).split('\n').filter(Boolean);
  let remoteName = 'origin';
  if (remotes.includes('origin')) {
    const there = await git(folder, ['remote', 'get-url', 'origin']);
    remoteName = there === remote ? 'origin' : 'afs';
  }
  if (!remotes.includes(remoteName)) await git(folder, ['remote', 'add', remoteName, remote]);
  else await git(folder, ['remote', 'set-url', remoteName, remote]);
  const to = { server: remote, ...auth };
  // AFD-529: the history would go to another place than the project just made for it.
  if (!(await pushUrls(folder, remoteName)).some((u) => sameOrigin(u, to.server)))
    throw new ProjectGitError(
      `git pushes it to another address than the server's (a push address of the remote ${remoteName}, or url.<base>.insteadOf or pushInsteadOf in git's settings): take that setting away, then push`,
    );
  await git(folder, ['push', '-q', remoteName, `HEAD:refs/heads/${branch}`], to);
  return { remoteName, committed };
}

/**
 * AFD-303: the paths of the folder (its own repository) that differ from the server's commit: the
 * working tree, the index, untracked files, and commits made since that commit. `behind`: the
 * server has a commit this repository does not (pull to get it); then only the working tree and
 * the index are compared.
 */
export async function changedSince(
  folder: string,
  serverCommit: string | undefined,
): Promise<{ changed: Set<string>; behind: boolean } | undefined> {
  if ((await repositoryOf(folder)) !== 'self') return undefined;
  const status = await git(
    folder,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    undefined,
    60_000,
    true,
  );
  const changed = new Set(porcelainPaths(status));
  let behind = false;
  if (serverCommit) {
    const known = await git(folder, ['cat-file', '-e', `${serverCommit}^{commit}`]).then(
      () => true,
      () => false,
    );
    if (!known) behind = true;
    else {
      for (const p of (await git(folder, ['diff', '--name-only', serverCommit, 'HEAD']))
        .split('\n')
        .filter(Boolean))
        changed.add(p);
      behind = !(await git(folder, ['merge-base', '--is-ancestor', serverCommit, 'HEAD']).then(
        () => true,
        () => false,
      ));
    }
  }
  return { changed, behind };
}

/** AFD-304: the branch here, the remote it goes to, and that remote's address. */
export interface Upstream {
  branch: string;
  remote: string;
  url: string;
  /** The branch has an upstream already (else the first push sets it). */
  tracked: boolean;
}

export async function upstreamOf(folder: string): Promise<Upstream> {
  if ((await repositoryOf(folder)) === 'none')
    throw new ProjectGitError('This folder is not a git repository');
  const branch = await git(folder, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === 'HEAD')
    throw new ProjectGitError(
      'No branch is checked out (a detached HEAD): check out a branch first',
    );
  const upstream = await git(folder, [
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{u}',
  ]).catch(() => '');
  const remotes = (await git(folder, ['remote'])).split('\n').filter(Boolean);
  const remote = upstream
    ? (upstream.split('/')[0] as string)
    : remotes.includes('origin')
      ? 'origin'
      : (remotes[0] ?? '');
  if (!remote) throw new ProjectGitError('The repository has no remote to push to or pull from');
  const url = await git(folder, ['remote', 'get-url', remote]);
  return { branch, remote, url, tracked: !!upstream };
}

/**
 * AFD-529: the addresses a push to the remote goes to, as git resolves them: its push addresses
 * (there may be several), with `url.<base>.insteadOf` and `pushInsteadOf` applied.
 */
export async function pushUrls(folder: string, remote: string): Promise<string[]> {
  return (await git(folder, ['remote', 'get-url', '--push', '--all', remote]))
    .split('\n')
    .map((u) => u.trim())
    .filter(Boolean);
}

/**
 * AFD-304: commits what changed (all of the folder's changes, or only these paths) with the
 * message, then pushes the branch. `auth` for the connected server's address; another remote uses
 * git's own sign-in. Answers whether there was anything to commit, and where it went.
 */
export async function commitAndPush(
  folder: string,
  message: string,
  options: { paths?: string[]; auth?: GitAuth } = {},
): Promise<{ committed: boolean; pushed: string }> {
  // `add` would take what git left for a person as settled, and the push would send it.
  await needFinished(folder);
  const up = await upstreamOf(folder);
  let paths = options.paths;
  if (paths) {
    // Only paths git knows here or that exist: a pathspec that matches nothing stops git.
    const known: string[] = [];
    for (const p of paths)
      if (await git(folder, ['ls-files', '-c', '-o', '--exclude-standard', '--', p])) known.push(p);
    paths = known;
  }
  if (paths && paths.length === 0) throw new ProjectGitError('Nothing of this flow is in git here');
  await git(folder, ['add', '-A', '--', ...(paths ?? ['.'])]);
  const staged = await git(folder, ['diff', '--cached', '--quiet', '--', ...(paths ?? ['.'])]).then(
    () => false,
    () => true,
  );
  if (staged)
    await git(folder, ['commit', '-q', '-m', message, '--', ...(paths ?? ['.'])]).catch(
      (e: Error) => {
        throw new ProjectGitError(
          /user\.(name|email)|Author identity/i.test(e.message)
            ? 'git does not know who you are: set user.name and user.email (git config --global), then try again'
            : e.message,
        );
      },
    );
  await git(
    folder,
    ['push', '-q', ...(up.tracked ? [] : ['-u']), up.remote, `HEAD:refs/heads/${up.branch}`],
    options.auth && { server: up.url, ...options.auth },
  ).catch((e: Error) => {
    const said = e instanceof ProjectGitError ? e.said : e.message;
    // AFD-573: "[remote rejected]" is a rule of the host (a protected branch, a hook): a pull
    // changes nothing there, and what the host says about it is in its "remote:" lines.
    const theirs = said.split('\n').filter((l) => /^remote: *\S/.test(l));
    throw new ProjectGitError(
      /\[remote rejected\]/.test(said)
        ? `The server refused the push${staged ? ' (the commit is in this folder)' : ''}: ${[
            ...theirs.map((l) => l.replace(/^remote: */, '').trim()).slice(0, 5),
            /\[remote rejected\].*\((.*)\)\s*$/m.exec(said)?.[1] ?? '',
          ]
            .filter(Boolean)
            .join(' · ')}`
        : /\[rejected\]|non-fast-forward|fetch first/i.test(said)
          ? `The server has changes this folder has not: Pull first, then push again (${e.message})`
          : e.message,
    );
  });
  return { committed: staged, pushed: `${up.remote}/${up.branch}` };
}

/**
 * AFD-561: a pull puts the changes not committed aside and back on top. When they do not fit any
 * more git only warns and ends well (exit 0): conflict marks are in the files, and the changes
 * are kept in the stash. A new stash entry is how that shows, whatever language git speaks.
 */
async function pullKeeping(folder: string, from: string, pull: () => Promise<unknown>) {
  const stash = () => git(folder, ['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '');
  const before = await stash();
  await pull();
  if ((await stash()) === before) return;
  const files = await unmerged(folder);
  throw new PullConflict(
    `Pulled from ${from}, but your changes that are not committed do not fit the new commits${files.length ? ` (${files.slice(0, 4).join(', ')}${files.length > 4 ? ', …' : ''})` : ''}: choose in the flow's Merge note, or resolve the conflicts in Source Control. Your changes as they were are kept in the stash ("autostash")`,
  );
}

/**
 * AFD-304: the branch's new commits from its remote, with this folder's own commits put on top
 * (rebase) and changes not committed kept (autostash). A conflict is left for Source Control.
 */
export async function pullBranch(folder: string, auth?: GitAuth): Promise<string> {
  await needFinished(folder);
  const up = await upstreamOf(folder);
  const from = `${up.remote}/${up.branch}`;
  await pullKeeping(folder, from, () =>
    git(
      folder,
      ['pull', '-q', '--rebase', '--autostash', up.remote, up.branch],
      auth && { server: up.url, ...auth },
    ).catch((e: Error) => {
      throw new ProjectGitError(
        /conflict/i.test(e instanceof ProjectGitError ? e.said : e.message)
          ? `Pulling stopped at a conflict: open the flow and choose in its Merge note, or resolve it in Source Control; then git rebase --continue (${e.message})`
          : e.message,
      );
    }),
  );
  return from;
}

/**
 * AFD-305: the branch's new commits from its remote when this folder has none of its own (fast
 * forward only), as Update in the designer does. Answers the remote branch.
 */
export async function fastForward(folder: string, auth?: GitAuth): Promise<string> {
  await needFinished(folder);
  const up = await upstreamOf(folder);
  const from = `${up.remote}/${up.branch}`;
  // Git's own merge.autoStash puts changes aside here too.
  await pullKeeping(folder, from, () =>
    git(
      folder,
      ['pull', '-q', '--ff-only', up.remote, up.branch],
      auth && { server: up.url, ...auth },
    ),
  );
  return from;
}
