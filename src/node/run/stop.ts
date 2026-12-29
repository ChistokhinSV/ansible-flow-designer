// Ends what a run, scenario or probe process started beyond itself (AFD-131): its container. The
// client process can be killed, but its container keeps running the playbook against the hosts.
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProcessSpec } from '../../core/run/command';

/**
 * Runs `spec.stop` when it has one, for `timeoutMs` at the most; never rejects. Resolves with its
 * exit code: 0, the run has ended; 3, something of it that is another user's goes on; none, it did
 * not get through. A mark in the run's folder goes first: a container or a shell in WSL that is
 * only being made ends when it finds it.
 */
export function stopStarted(spec: ProcessSpec, timeoutMs = 30_000): Promise<number | undefined> {
  const stop = spec.stop;
  if (!stop) return Promise.resolve(0);
  try {
    if (spec.marks) writeFileSync(join(spec.marks, 'stop'), '');
  } catch {
    // The folder is gone, and the run with it.
  }
  return new Promise((done) => {
    try {
      execFile(stop.command, stop.args, { timeout: timeoutMs, windowsHide: true }, (e) =>
        done(e ? Number(e.code) || undefined : 0),
      );
    } catch {
      done(undefined);
    }
  });
}
