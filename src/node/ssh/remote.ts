// AFD-247: what a run on an SSH host needs around the run itself: its inputs put there, its
// events followed as they are written, the folder removed after, the catalog's dumps fetched, and
// a look at what the host has.
import { type ChildProcess, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Environment } from '../../core/run/environment';
import {
  checkCommand,
  fetchDirCommand,
  followCommand,
  type HostFacts,
  openDirCommand,
  parseHostFacts,
  readFileCommand,
  remotePaths,
  removeCommand,
  SAYS,
  writeFileCommand,
} from '../../core/run/ssh';
import { ownOutput, pipe, run, sshWhy, tarExe } from './exec';

export type SshEnv = Extract<Environment, { kind: 'ssh' }>;

/** The repository and the probe on the host, as they are here now. */
export async function syncWorkspace(
  env: SshEnv,
  paths: { root: string; probe: string },
  /** Folders of the repository copied whatever .gitignore says. */
  include: readonly string[] = [],
  /**
   * AFD-413: the repository is a snapshot (`git archive`), not a checkout: every file of it is
   * copied, without asking Git (a folder above it may be another repository).
   */
  snapshot = false,
  /** Called when one of the two was not there (any more) and is a new folder now. */
  renewed?: () => void,
): Promise<string | undefined> {
  const there = remotePaths(env, undefined, paths);
  const { syncFolder } = await import('./hostCopy');
  // The host is asked each time: both at once, so the wait is one connection's.
  const both = await Promise.all([
    syncFolder(env, paths.probe, there.probe.slice(env.dir.length + 1), [], snapshot),
    syncFolder(env, paths.root, there.root.slice(env.dir.length + 1), include, snapshot),
  ]);
  if (both.some((r) => r.fresh)) renewed?.();
  return both.find((r) => !r.ok)?.error;
}

/** Puts a file of the run folder on the host (its inputs, a generated config). */
export async function putRunFile(
  env: SshEnv,
  runDir: string,
  name: string,
  text: string,
  /** AFD-346: replace the file whole (control.json, read by the run while it waits). */
  whole = false,
): Promise<string | undefined> {
  const there = remotePaths(env, runDir).run;
  // A container's own user writes the events beside it.
  const r = await run(writeFileCommand(env, `${there}/${name}`, !!env.container, whole), {
    input: text,
  });
  return r.code === 0 ? undefined : `Could not write ${name} on ${env.host}: ${sshWhy(r.stderr)}`;
}

/** A file on the host, whole; undefined when it could not be read. */
async function readThere(env: SshEnv, path: string): Promise<Buffer | undefined> {
  const r = await run(readFileCommand(env, path), { binary: true, timeoutMs: 60_000 });
  const mark = `${SAYS}\n`;
  const at = r.out.indexOf(mark);
  return r.code === 0 && at >= 0 ? r.out.subarray(at + mark.length) : undefined;
}

/**
 * Follows a file of the run folder on the host into the same file here, so what reads the local
 * one (the live summary on the canvas) sees the run as it goes. `stop` ends the following and
 * then writes the whole file once more: nothing the last moments wrote is lost. `from`: go on
 * with what is here already (after a lost connection), at this size of it.
 */
export function followRunFile(
  env: SshEnv,
  runDir: string,
  name: string,
  local: string,
  from = 0,
): { stop(): Promise<void>; end(): void; alive(): boolean } {
  const there = `${remotePaths(env, runDir).run}/${name}`;
  if (!from) {
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, '');
  }
  const c = followCommand(env, there, from);
  let proc: ChildProcess | undefined;
  try {
    proc = spawn(c.command, c.args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    proc.stdout?.pipe(ownOutput()).on('data', (d: Buffer) => {
      try {
        appendFileSync(local, d);
      } catch {
        // The run folder went away (pruned): the final read below has nowhere to write either.
      }
    });
    proc.on('error', () => undefined);
  } catch {
    proc = undefined;
  }
  return {
    end: () => void proc?.kill(),
    alive: () => proc?.exitCode === null && proc.signalCode === null,
    async stop() {
      proc?.kill();
      const whole = await readThere(env, there);
      if (whole?.length) {
        try {
          writeFileSync(local, whole);
        } catch {
          // As above.
        }
      }
    },
  };
}

/**
 * AFD-247: a scenario's folder (its build of the flow, inventory and vars) on the host, as the
 * run folder `runDir`. `events`: a folder in it for an image's own user to write the events to.
 */
export async function putRunFolder(
  env: SshEnv,
  runDir: string,
  events?: string,
): Promise<string | undefined> {
  const there = remotePaths(env, runDir).run as string;
  const { syncFolder } = await import('./hostCopy');
  const r = await syncFolder(env, runDir, there.slice(env.dir.length + 1));
  if (!r.ok) return r.error;
  if (!events) return undefined;
  const made = await run(openDirCommand(env, `${remotePaths(env, runDir).run}/${events}`));
  return made.code === 0
    ? undefined
    : `Could not prepare the run on ${env.host}: ${sshWhy(made.stderr)}`;
}

/** A file of the run folder on the host, read whole into the same file here. */
export async function fetchRunFile(
  env: SshEnv,
  runDir: string,
  name: string,
  local: string,
): Promise<void> {
  const whole = await readThere(env, `${remotePaths(env, runDir).run}/${name}`);
  if (!whole) return;
  mkdirSync(dirname(local), { recursive: true });
  writeFileSync(local, whole);
}

/** Removes the run's folder on the host (its inputs are not kept there). */
export async function removeRunDir(env: SshEnv, runDir: string): Promise<void> {
  const there = remotePaths(env, runDir).run;
  if (there) await run(removeCommand(env, there, true), { timeoutMs: 30_000 });
}

/** Brings the catalog dumps the probe wrote on the host into the cache here. */
export async function fetchCache(env: SshEnv, localCache: string): Promise<string | undefined> {
  mkdirSync(localCache, { recursive: true });
  const r = await pipe(
    { ...fetchDirCommand(env, remotePaths(env).cache), own: true },
    { command: tarExe(), args: ['-xf', '-', '-C', localCache] },
    { timeoutMs: 600_000 },
  );
  return r.from === 0 && r.to === 0
    ? undefined
    : `Could not fetch the catalog from ${env.host}: ${sshWhy(r.stderr)}`;
}

/** What the host has; an error when it cannot be reached. */
export async function hostFacts(host: string): Promise<{ facts?: HostFacts; error?: string }> {
  const r = await run(checkCommand(host), { timeoutMs: 30_000 });
  if (r.code !== 0) return { error: `Could not connect to ${host}: ${sshWhy(r.stderr)}` };
  return { facts: parseHostFacts(r.stdout) };
}

/** Copies one file to the host, readable by the account alone (a vault password file). */
export async function copyFile(
  env: Pick<SshEnv, 'host' | 'dir'>,
  content: Buffer,
  remotePath: string,
): Promise<string | undefined> {
  const r = await run(writeFileCommand(env, remotePath), { input: content });
  return r.code === 0 ? undefined : `Could not copy the file to ${env.host}: ${sshWhy(r.stderr)}`;
}
