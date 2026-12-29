// AFD-247: copies a folder of this machine to the SSH host, and keeps the copy current. The files
// are the ones Git would see (tracked, and untracked ones no .gitignore names), as they are on
// disk now: uncommitted work runs. They travel as a tar archive through the connection.
//
// What the host has is asked each time, not remembered: each copy ends with a stamp there, a digest
// of what was sent. The host says on the same connection which copy it holds unchanged; only then
// is just the difference sent, else everything. A copy put back from a backup, deleted by hand,
// changed by a run or half written is so made new.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  promises as fs,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join, posix, relative, resolve } from 'node:path';
import { COPY_BUSY, COPY_USED, type SshTarget, syncCommand } from '../../core/run/ssh';
import { sshWhy, talk } from './exec';
import { advice, linksOut, type Reads } from './linksOut';

interface Entry {
  /** What tells a changed file: its mode, size and times; of a link, where it leads. */
  stamp: string;
  mode: number;
  size: number;
  mtime: number;
  /** Where the link leads, as the host gets it. */
  link?: string;
}

interface Copy {
  digest: string;
  files: Map<string, Entry>;
}

/** What was last sent, per host, folder there and folder here: the base of the next difference. */
const sent = new Map<string, Copy>();

/** Forgets what was sent (tests). */
export function forgetSynced(): void {
  sent.clear();
}

function git(root: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', root, ...args],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

const slashes = (p: string) => (process.platform === 'win32' ? p.replaceAll('\\', '/') : p);
const inside = (rel: string) => !/^\.\.(\/|$)/.test(rel) && !isAbsolute(rel);

/** Every file and link under a folder, for one that is no Git repository; `.git` is never copied. */
function walk(root: string, rel = '', all = false): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.name === '.git' || (e.name === 'node_modules' && !all)) continue;
    if (e.isDirectory()) out.push(...walk(root, path, all));
    else if (e.isFile() || e.isSymbolicLink()) out.push(path);
  }
  return out;
}

export interface Listed {
  /** Relative, with forward slashes. */
  files: string[];
  /** The ones Git marks executable, which Windows has no other way to know. */
  exec: Set<string>;
  /** Links that Git wrote as plain files with their target in it (Windows without links). */
  links: Set<string>;
}

/** The files to copy, those of submodules and of repositories inside this one too. */
export async function listFiles(
  root: string,
  include: readonly string[] = [],
  /** AFD-413: a snapshot, not a checkout: every file under it, Git not asked. */
  snapshot = false,
): Promise<Listed> {
  const exec = new Set<string>();
  const links = new Set<string>();
  if (snapshot) return { files: walk(root, '', true), exec, links };
  const listed = await git(root, ['ls-files', '-co', '--exclude-standard', '-z']);
  // Not a repository, or a folder a repository above it ignores whole: every file under it.
  if (!listed) return { files: walk(root), exec, links };
  // `include`: folders copied whatever .gitignore says (code generated for one run).
  const also = include.flatMap((dir) => {
    try {
      return walk(root, dir.replace(/\/+$/, ''), true);
    } catch {
      return [];
    }
  });
  const files = new Set([...listed.split('\0').filter(Boolean), ...also]);
  // Git names another repository in this one as one entry: with a slash, or as a submodule.
  const nested = [...files].filter((f) => f.endsWith('/'));
  // `100755 <hash> 0\t<path>`: the mode Git keeps.
  const staged = (await git(root, ['ls-files', '-s', '-z'])) ?? '';
  for (const line of staged.split('\0')) {
    const path = line.slice(line.indexOf('\t') + 1);
    if (line.startsWith('100755')) exec.add(path);
    else if (line.startsWith('120000')) links.add(path);
    else if (line.startsWith('160000')) nested.push(path);
  }
  if (links.size && (await git(root, ['config', 'core.symlinks']))?.trim() !== 'false')
    links.clear();
  for (const entry of nested) {
    files.delete(entry);
    const dir = entry.replace(/\/$/, '');
    if (!existsSync(join(root, dir, '.git'))) {
      // Not checked out, or deleted here. Git would answer for the repository around it.
      if (existsSync(join(root, dir))) for (const f of walk(root, dir)) files.add(f);
      continue;
    }
    const its = await listFiles(join(root, dir));
    for (const f of its.files) files.add(`${dir}/${f}`);
    for (const f of its.exec) exec.add(`${dir}/${f}`);
    for (const f of its.links) links.add(`${dir}/${f}`);
  }
  return { files: [...files], exec, links };
}

/** A link in a Python environment of this machine (`bin/python3`): it never leads anywhere there. */
const ofVenv = (root: string, f: string) =>
  existsSync(join(root, posix.dirname(posix.dirname(f)), 'pyvenv.cfg'));

/**
 * What the copy holds, and the links left out of it. Throws, with its name, when something in the
 * folder cannot be copied, or a link that the run needs leads out of it.
 */
async function filesOf(
  root: string,
  listed: Listed,
  reads?: Reads,
): Promise<{ files: Map<string, Entry>; left: string[] }> {
  const outs = new Map<string, string>();
  const ins: [string, string][] = [];
  const base = realpathSync.native(root);
  const { files, exec, links } = listed;
  const out = new Map<string, Entry>();
  const known = new Set(files);
  const todo = [...files];
  let folders: Set<string> | undefined;
  // What a link leads to comes too, also where .gitignore names it.
  const bring = (path: string) => {
    if (known.has(path)) return;
    const st = lstatSync(join(base, path), { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isDirectory()) {
      known.add(path);
      todo.push(path);
      return;
    }
    if (!folders) {
      folders = new Set(['']);
      for (const f of files)
        for (let d = posix.dirname(f); d !== '.' && !folders.has(d); d = posix.dirname(d))
          folders.add(d);
    }
    if (folders.has(path)) return;
    folders.add(path);
    for (const f of walk(base, path))
      if (!known.has(f)) {
        known.add(f);
        todo.push(f);
      }
  };
  const link = (f: string, to: string) =>
    out.set(f, { stamp: `l${to}`, mode: 0o777, size: 0, mtime: 0, link: to });
  for (let i = 0; i < todo.length; i++) {
    const f = todo[i] as string;
    const path = join(root, f);
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) {
        let real: string | undefined;
        try {
          real = realpathSync.native(path);
        } catch {
          // It leads nowhere here.
        }
        const said = slashes(readlinkSync(path));
        if (real === undefined) {
          // A lock of an editor, a file not made yet: as here. Not where the host may have one.
          if (!isAbsolute(said) && inside(posix.join(posix.dirname(f), said))) link(f, said);
          continue;
        }
        const to = slashes(relative(base, real));
        if (inside(to)) {
          bring(to);
          ins.push([f, to]);
          link(f, posix.relative(posix.dirname(f), to || '.') || '.');
        } else if (ofVenv(root, f)) link(f, said);
        else outs.set(f, real);
      } else if (st.isFile()) {
        const said = links.has(f) && st.size < 4096 ? readFileSync(path, 'utf8') : '';
        if (said && !/[\r\n]/.test(said)) {
          const to = posix.join(posix.dirname(f), said);
          if (!said.startsWith('/') && inside(to)) {
            bring(to.replace(/\/$/, ''));
            ins.push([f, to.replace(/\/$/, '')]);
            link(f, said);
          } else if (existsSync(resolve(path, '..', said))) outs.set(f, said);
          continue;
        }
        const own = process.platform === 'win32' ? (exec.has(f) ? 0o755 : 0o644) : st.mode & 0o755;
        // The time of the last change of any kind tells a file put in its place with the same time.
        const stamp = `${own}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
        out.set(f, { stamp, mode: own, size: st.size, mtime: Math.max(0, st.mtimeMs / 1000) });
      }
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      if (!code) throw e;
      // Listed by Git, gone from disk (deleted, not committed yet): not copied.
      if ((code === 'ENOENT' || code === 'ENOTDIR') && !f.includes('\ufffd')) continue;
      throw new Error(
        f.includes('\ufffd') ? `the name of ${f} is not UTF-8` : `${f} cannot be read (${code})`,
      );
    }
  }
  const { matters, left } = linksOut(root, [...outs.keys()], ins, reads);
  if (matters)
    throw new Error(
      `${matters} is a link to ${outs.get(matters)}, outside of this folder, and would be missing there. ${advice(matters)}`,
    );
  return { files: out, left };
}

/**
 * The links of the folder that lead elsewhere in a container that has it mounted at `at`: why the
 * run cannot start, or the names of those it does not need. `mounted`: the paths in the container
 * something else is mounted at.
 */
export async function missingInMount(
  root: string,
  at: string,
  mounted: readonly string[],
  snapshot = false,
  reads?: Reads,
): Promise<{ error?: string; left: string[] }> {
  const outs = new Map<string, string>();
  const ins: [string, string][] = [];
  const base = realpathSync.native(root);
  for (const f of (await listFiles(root, [], snapshot)).files) {
    const path = join(root, f);
    try {
      if (!lstatSync(path).isSymbolicLink() || !existsSync(path)) continue;
      const said = slashes(readlinkSync(path));
      // A Windows path: Docker Desktop has its own ways with these.
      if (/^([A-Za-z]:|\/\/)/.test(said)) continue;
      const to = posix.resolve(at, posix.dirname(f), said);
      if ([at, ...mounted].some((m) => to === m || to.startsWith(`${m.replace(/\/$/, '')}/`))) {
        const real = slashes(relative(base, realpathSync.native(path)));
        if (inside(real)) ins.push([f, real]);
      } else if (!ofVenv(root, f)) outs.set(f, said);
    } catch {
      // Gone meanwhile.
    }
  }
  const { matters, left } = linksOut(root, [...outs.keys()], ins, reads);
  if (!matters) return { left };
  // An absolute link to the folder's own inside: only the way it is written is wrong.
  const own = inside(slashes(relative(base, realpathSync.native(join(root, matters)))));
  return {
    left,
    error: `${matters} is a link to ${outs.get(matters)}. The container has only this folder, at ${at}: there the link leads to another file, or to none. ${own ? 'Make it a relative link' : advice(matters)}`,
  };
}

const BLOCK = 512;

/** One tar header, with GNU's entry for a name or a link too long for it before. */
function header(name: string, e: Pick<Entry, 'mode' | 'size' | 'mtime' | 'link'>, type?: string) {
  const long = (text: string, kind: string): Buffer[] => {
    const data = Buffer.from(`${text}\0`);
    if (data.length <= 100) return [];
    const size = data.length;
    return [...header('././@LongLink', { mode: 0, size, mtime: 0 }, kind), data, pad(size)];
  };
  const h = Buffer.alloc(BLOCK);
  const octal = (n: number, at: number, width: number) =>
    h.write(Math.floor(n).toString(8).padStart(width, '0'), at);
  h.write(name, 0, 100);
  octal(e.mode, 100, 7);
  octal(0, 108, 7);
  octal(0, 116, 7);
  if (e.size < 8 ** 11) octal(e.size, 124, 11);
  else {
    // 8 GB and more: GNU's binary form.
    h[124] = 0x80;
    h.writeBigUInt64BE(BigInt(e.size), 128);
  }
  octal(e.mtime, 136, 11);
  h.write(type ?? (e.link === undefined ? '0' : '2'), 156);
  if (e.link !== undefined) h.write(e.link, 157, 100);
  h.write('ustar  ', 257);
  h.write('        ', 148);
  octal(
    h.reduce((a, b) => a + b, 0),
    148,
    6,
  );
  h[154] = 0;
  return [...(type ? [] : [...long(e.link ?? '', 'K'), ...long(name, 'L')]), h];
}
const pad = (size: number) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** What the host reads after its answer: what to do, the paths to delete, the archive. */
async function* archive(
  root: string,
  how: string,
  gone: string[],
  files: [string, Entry][],
  digest: string,
): AsyncGenerator<Buffer> {
  const paths = Buffer.from(gone.map((f) => `${f}\0`).join(''));
  yield Buffer.from(`${how} ${paths.length}\n`);
  yield paths;
  let small: Buffer[] = [];
  let size = 0;
  for (const [f, e] of files) {
    small.push(...header(f, e));
    if (e.link === undefined) {
      const file = await fs.open(join(root, f)).catch((x: NodeJS.ErrnoException) => {
        throw new Error(`${f} cannot be read (${x.code})`);
      });
      try {
        for (let left = e.size; left > 0; ) {
          const part = Buffer.allocUnsafe(Math.min(left, 1 << 18));
          const { bytesRead } = await file.read(part, 0, part.length);
          if (!bytesRead) throw new Error(`${f} changed while it was copied: try again`);
          left -= bytesRead;
          size += bytesRead;
          small.push(part.subarray(0, bytesRead));
          if (size > 1 << 18) {
            yield Buffer.concat(small);
            small = [];
            size = 0;
          }
        }
      } finally {
        await file.close();
      }
      small.push(pad(e.size));
    }
    if (small.length > 500) {
      yield Buffer.concat(small);
      small = [];
      size = 0;
    }
  }
  // Last: an archive cut off between two files has no digest, and the copy no stamp.
  const last = Buffer.from(`${digest}\n`);
  yield Buffer.concat([
    ...small,
    ...header('.afd-done', { mode: 0o644, size: last.length, mtime: 0 }),
    last,
    pad(last.length),
    Buffer.alloc(2 * BLOCK),
  ]);
}

export interface SyncResult {
  ok: boolean;
  /** Files sent and files deleted on the host. */
  sent: number;
  removed: number;
  error?: string;
  /** A run on the host still uses the folder: nothing was changed (`unlessUsed`). */
  used?: boolean;
  /** An earlier copying into it, whose connection was cut, still waits there: nothing changed. */
  busy?: boolean;
  /** The links that lead out of the folder and are not in the copy. */
  left?: string[];
  /** What the copy's stamp on the host says then. */
  digest?: string;
  /** There was no such folder on the host: what runs in the old one does not see this one. */
  fresh?: boolean;
}

export interface SyncOptions {
  /** Where the copy itself cannot be brought up to date: start from this one beside it. */
  seed?: string;
  /** Change nothing in a folder a run on the host still uses. */
  unlessUsed?: boolean;
  /** What the run reads: a link out of the folder that is part of it refuses the copy. */
  reads?: Reads;
}

/** One sync at a time per folder on the host. */
const queue = new Map<string, Promise<unknown>>();
/** The ones that wait for their turn: they will read the folder as it is then. */
const waiting = new Map<string, Promise<SyncResult>>();

/** Makes `<target.dir>/<into>` on the host hold the files of `root`. */
export function syncFolder(
  target: SshTarget,
  root: string,
  into: string,
  /** Folders of `root` copied whatever .gitignore says. */
  include: readonly string[] = [],
  /** AFD-413: `root` is a snapshot, not a checkout: every file of it, Git not asked. */
  snapshot = false,
  options: SyncOptions = {},
): Promise<SyncResult> {
  const at = (name: string) => `${target.host}|${target.dir}|${name}`;
  const same = JSON.stringify([at(into), root, include, snapshot, options]);
  const soon = waiting.get(same);
  if (soon) return soon;
  // A copy taken from another waits for that one's turn too: it is not read half written.
  const keys = [at(into), ...(options.seed ? [at(options.seed)] : [])];
  const go = async (): Promise<SyncResult> => {
    waiting.delete(same);
    try {
      return await syncNow(target, root, into, include, snapshot, options);
    } catch (e) {
      const error = `Could not copy the files to ${target.host}: ${(e as Error).message}`;
      return { ok: false, sent: 0, removed: 0, error };
    }
  };
  const turn = Promise.all(keys.map((k) => queue.get(k))).then(go);
  waiting.set(same, turn);
  for (const k of keys) queue.set(k, turn);
  return turn;
}

async function syncNow(
  target: SshTarget,
  root: string,
  into: string,
  include: readonly string[],
  snapshot: boolean,
  { reads, ...options }: SyncOptions,
): Promise<SyncResult> {
  const keyOf = (name: string) => `${target.host}|${target.dir}|${name}|${root}`;
  const { files, left } = await filesOf(root, await listFiles(root, include, snapshot), reads);
  const lines = [...files].map(([f, e]) => `${f}\0${e.stamp}\0`).sort();
  const digest = createHash('sha256').update(lines.join('')).digest('hex').slice(0, 32);
  const now: Copy = { digest, files };
  const known = (name: string, said: string | undefined) =>
    [now, sent.get(keyOf(name))].find((c) => c?.digest === said);
  let count = 0;
  let fresh = false;
  let removed = 0;
  let broken: Error | undefined;
  const r = await talk(syncCommand(target, { into, ...options }), 600_000, (own, seed, isNew) => {
    fresh = isNew;
    let how = 'own';
    let base = known(into, own);
    if (base === now) return undefined;
    if (!base && options.seed) {
      how = 'seed';
      base = known(options.seed, seed);
    }
    if (!base) how = 'full';
    const was = base?.files ?? new Map<string, Entry>();
    const send = [...files].filter(([f, e]) => was.get(f)?.stamp !== e.stamp);
    const old = [...was.keys()].filter((f) => !files.has(f));
    count = send.length;
    removed = old.length;
    // What is new makes room for itself first: a folder where a file was, a file for a folder.
    const gone = base ? [...old, ...send.map(([f]) => f).filter((f) => !was.has(f))] : [];
    return archive(root, how, gone, send, digest);
  }).catch((e: Error) => {
    broken = e;
    return undefined;
  });
  if (r?.code === COPY_USED) return { ok: false, sent: 0, removed: 0, used: true };
  if (r?.code === COPY_BUSY) return { ok: false, sent: 0, removed: 0, busy: true };
  if (broken || r?.code !== 0) throw broken ?? new Error(sshWhy(r?.stderr ?? ''));
  sent.set(keyOf(into), now);
  return { ok: true, sent: count, removed, digest, fresh, left };
}
