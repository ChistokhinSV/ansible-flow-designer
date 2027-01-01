// Starts the process of a run, a scenario or a check (AFD-271: one copy for the scenario runner
// and for hosts that run flows without a terminal).
import { execFile, spawn } from 'node:child_process';
import { readdir, readFile, rm } from 'node:fs/promises';
import type { ProcessSpec } from '../../core/run/command';

/** A process that was started: how it ended, and how to end it. */
export interface Execution {
  /** The exit code; undefined when the process could not start or ended without one. */
  exit: Promise<number | undefined>;
  /** Ends the process. What it started beyond itself (a container) is ended with `stopStarted`. */
  terminate(): void;
}

/** The longest line of output kept, in characters. */
const LINE_MAX = 4 * 1024 * 1024;

/**
 * AFD-548: one stream's text as whole lines. What a chunk ends with waits for its line break, or
 * the line is two broken ones, and a secret across them is in neither for the one who masks lines.
 * A line over `max` is left out whole and said to be: a piece of it could end inside a secret.
 */
export function lineReader(
  log: (line: string) => void,
  max = LINE_MAX,
): { take(text: string): void; end(): void } {
  let parts: string[] = [];
  let size = 0;
  const add = (text: string) => {
    size += text.length;
    if (size > max) parts = [];
    else parts.push(text);
  };
  const end = () => {
    const line = parts.join('').replace(/\r$/, '');
    if (size > max) log(`(a line of ${size} characters was left out)`);
    else if (line.trim()) log(line);
    parts = [];
    size = 0;
  };
  return {
    take(text) {
      const [rest, ...more] = text.split('\n');
      add(rest ?? '');
      for (const next of more) {
        end();
        add(next);
      }
    },
    end,
  };
}

/**
 * Runs `spec` with `env` on top of this process's environment, feeding its output to `log` line
 * by line. AFD-247: a spec with `input` names the variables whose values go to the process's
 * input, one base64 line each, instead of its arguments (what afd-ssh-run does for a terminal).
 */
export function startProcess(
  spec: ProcessSpec,
  env: Record<string, string>,
  log: (line: string) => void,
): Execution {
  // AFD-131: on Linux and macOS the run gets a process group of its own, so a stop ends
  // ansible-playbook too, not only the shell that started it.
  const group = process.platform !== 'win32';
  const feed = spec.input?.length ? spec.input : undefined;
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...env },
    stdio: [feed ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: group,
  });
  if (feed && child.stdin) {
    child.stdin.on('error', () => undefined);
    for (const name of feed)
      child.stdin.write(`${Buffer.from(env[name] ?? '', 'utf8').toString('base64')}\n`);
    child.stdin.end();
  }
  const out = lineReader(log);
  const err = lineReader(log);
  child.stdout?.setEncoding('utf8').on('data', out.take);
  child.stderr?.setEncoding('utf8').on('data', err.take);
  const exit = new Promise<number | undefined>((resolve) => {
    child.on('error', (e) => {
      log(e.message);
      resolve(undefined);
    });
    child.on('close', (code) => {
      out.end();
      err.end();
      resolve(code ?? undefined);
    });
  });
  return {
    exit,
    terminate() {
      if (child.pid) void endTree(child.pid, { group, temp: spec.temp });
      else child.kill();
    },
  };
}

/** How long the processes of a stopped run get to end on SIGTERM before they are killed. */
const KILL_AFTER_MS = 5000;

/**
 * The processes under `root`, each before what it started (a snapshot): on Linux from /proc,
 * elsewhere from ps. Empty when neither answers.
 */
export async function descendants(root: number): Promise<number[]> {
  // [pid, parent pid] of every process.
  const pairs: number[][] = [];
  try {
    for (const name of await readdir('/proc')) {
      // "pid (comm) state ppid ...": the command name may hold spaces and parentheses. Entries
      // that are not processes read as no parent.
      const stat = await readFile(`/proc/${name}/stat`, 'utf8').catch(() => '');
      pairs.push([Number(name), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])]);
    }
  } catch {
    const text = await new Promise<string>((done) =>
      execFile('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { timeout: 5000 }, (_e, out) =>
        done(String(out ?? '')),
      ),
    );
    for (const line of text.split('\n')) pairs.push(line.trim().split(/\s+/).map(Number));
  }
  const found: number[] = [];
  const walk = (parent: number) => {
    for (const [pid, ppid] of pairs)
      if (ppid === parent && pid) {
        found.push(pid);
        walk(pid);
      }
  };
  walk(root);
  return found;
}

const signal = (pid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(pid, sig);
  } catch {
    // It ended already.
  }
};

/**
 * AFD-418: the folders of Ansible's remote temp (`ansible-tmp-*`, which hold a module's arguments)
 * that the command lines of processes name: a task's module runs from one. Ansible removes it when
 * the task ends, which a stopped task never does.
 */
export const ansibleTemps = (lines: string[]): string[] => [
  ...new Set(
    lines.flatMap((l) =>
      // One argument each (NUL-separated): the module's own path, never a shell line around it.
      l.split('\0').flatMap((a) => /^(\/.*\/ansible-tmp-[^/\s]+)\/\S*$/.exec(a)?.[1] ?? []),
    ),
  ),
];

/**
 * AFD-415: ends process `root` and every process under it. Ansible runs each task in a worker
 * that puts itself in a session of its own, so a signal to the run's process group misses it;
 * once ansible-playbook is gone the worker waits on its parent's pipe for good. The tree is read
 * before anything is ended (an orphan is no longer under the root), each process gets
 * SIGTERM, and what is left after a grace period gets SIGKILL. `group`: `root` leads a process
 * group of its own, signalled as a whole too. `first` runs once the tree is known (a VS Code
 * task's own terminate). On Windows taskkill ends the tree. AFD-418: then the run's `temp` folder
 * and the Ansible temp folders its processes ran modules from are removed.
 */
export async function endTree(
  root: number,
  options: { group?: boolean; graceMs?: number; first?: () => void; temp?: string } = {},
): Promise<void> {
  const { group = false, graceMs = KILL_AFTER_MS, first, temp } = options;
  const gone = [temp];
  if (process.platform === 'win32') {
    await new Promise<void>((done) =>
      execFile('taskkill', ['/PID', String(root), '/T', '/F'], { windowsHide: true }, () => done()),
    );
    first?.();
    signal(root, 'SIGTERM');
  } else {
    // Held first, a shell before what it runs, until no new one is found: a shell whose `sleep`
    // ended before it went on to its next command.
    let all: number[] = [];
    for (let found = [root]; found.length > all.length; ) {
      for (const pid of found) if (!all.includes(pid)) signal(pid, 'SIGSTOP');
      all = found;
      const now = await descendants(root).catch(() => [] as number[]);
      found = [...new Set([...all, ...now])];
    }
    // Read before the signals: a module that ended takes its command line with it.
    const lines = await Promise.all(
      all.map((p) => readFile(`/proc/${p}/cmdline`, 'utf8').catch(() => '')),
    );
    gone.push(...ansibleTemps(lines));
    first?.();
    if (group) signal(-root, 'SIGTERM');
    for (const pid of all) signal(pid, 'SIGTERM');
    for (const pid of all) signal(pid, 'SIGCONT');
    await new Promise((r) => setTimeout(r, graceMs));
    if (group) signal(-root, 'SIGKILL');
    for (const pid of all) if (processAlive(pid)) signal(pid, 'SIGKILL');
  }
  for (const dir of gone)
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

/** Whether process `pid` runs (EPERM: it does, as another user's). */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * AFD-406: how a run's process ended when its host may never say. A VS Code task's end comes
 * from the window: a browser tab closed on a paused run leaves its extension host running the
 * run with no window, so a stopped run never ended, kept its debug lock and was not kept. The
 * exit code `reported`, or undefined once process `pid` has gone and `graceMs` passed with no
 * word from the host.
 */
export function exitOrGone(
  reported: Promise<number | undefined>,
  pid: Promise<number | undefined>,
  everyMs = 1000,
  graceMs = 3000,
): Promise<number | undefined> {
  return new Promise((resolve) => {
    let watch: ReturnType<typeof setInterval> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const end = (rc: number | undefined) => {
      if (done) return;
      done = true;
      clearInterval(watch);
      clearTimeout(grace);
      resolve(rc);
    };
    void reported.then(end, () => end(undefined));
    void pid.then((p) => {
      if (done || !p) return;
      watch = setInterval(() => {
        if (processAlive(p)) return;
        clearInterval(watch);
        grace = setTimeout(() => end(undefined), graceMs);
      }, everyMs);
    });
  });
}
