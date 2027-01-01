// What became of a run whose process ended without saying how: ssh ended with 255 because the
// connection broke, a container's client or wsl.exe was killed, a stop did not reach the host. The
// run itself may still go on. So it is asked: the run leaves its exit code beside its events, and
// `ProcessSpec.look` says whether it still goes. Loaded only then (dist/ssh-copy.js).
import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ProcessSpec } from '../../core/run/command';
import { lookedAt } from '../../core/run/ssh';
import type { SshEnv } from '../ssh/remote';
import { followRunFile } from '../ssh/remote';

/** `ended`: with this exit code. `gone`: it ended, nobody knows how. `lost`: it may go on. */
export type Fate = { is: 'ended'; rc: number } | { is: 'gone' } | { is: 'lost' };

/** How often a run that still goes is asked about, and for how long a lost host is tried. */
export const WAITS = { everyMs: 5000, lostMs: 60_000 };

const codeIn = (text: string): Fate | undefined =>
  /^\d+\s*$/.test(text) ? { is: 'ended', rc: Number(text) } : undefined;

function left(spec: ProcessSpec): Fate | undefined {
  try {
    return spec.marks ? codeIn(readFileSync(join(spec.marks, 'exit'), 'utf8')) : undefined;
  } catch {
    return undefined;
  }
}

/** One look: how the run ended, `going`, or undefined when nothing answered. */
async function look(spec: ProcessSpec): Promise<Fate | 'going' | undefined> {
  const now = left(spec);
  if (now) return now;
  const { look: ask } = spec;
  if (!ask) return { is: 'gone' };
  // Room for what a login shell prints before every command: past it a finished run read as lost.
  const said = await new Promise<string | undefined>((done) =>
    execFile(
      ask.command,
      ask.args,
      { timeout: 40_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
      (error, out) => done(error ? undefined : String(out)),
    ),
  );
  if (said === undefined) return undefined;
  // AFD-575: only the line that is the answer: the account's shell may print more around it.
  const answer = lookedAt(said) ?? (said.trim() ? undefined : 'afd-run gone');
  if (!answer) return undefined;
  if (answer === 'afd-run going') return 'going';
  // It wrote its exit code between the two questions.
  if (answer === 'afd-run gone') return left(spec) ?? { is: 'gone' };
  return codeIn(answer.slice('afd-run exit '.length));
}

/**
 * Asks until the run has ended or `giveUp` says that nobody waits for it any more; its events are
 * followed meanwhile. A host that does not answer for `WAITS.lostMs` leaves it `lost`; an engine or
 * WSL on this machine has no network to come back and gets less.
 */
export async function settle(
  spec: ProcessSpec,
  o: {
    /** On an SSH host: the events to follow into `file` here. */
    events?: { env: SshEnv; runDir: string; file: string };
    giveUp: () => boolean;
    log?: (line: string) => void;
  },
): Promise<Fate> {
  let since = Date.now();
  let follow: ReturnType<typeof followRunFile> | undefined;
  let told = false;
  try {
    for (;;) {
      const now = await look(spec);
      if (now === 'going') {
        since = Date.now();
        if (o.giveUp()) return { is: 'lost' };
        if (!told) o.log?.('The connection to the run was lost. It still goes on: following it.');
        told = true;
        const { events } = o;
        if (events && !follow?.alive())
          follow = followRunFile(
            events.env,
            events.runDir,
            'events.jsonl',
            events.file,
            sizeOf(events.file),
          );
      } else if (now) return now;
      else if (o.giveUp() || Date.now() - since > (o.events ? WAITS.lostMs : WAITS.lostMs / 6))
        return { is: 'lost' };
      await new Promise((r) => setTimeout(r, WAITS.everyMs));
    }
  } finally {
    follow?.end();
  }
}

const sizeOf = (file: string) => statSync(file).size;
