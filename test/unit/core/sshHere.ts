// An SSH host that is a folder here (its $HOME): this machine's sh runs the real scripts of the
// product. Used in vi.mock of node/ssh/exec.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Exec = typeof import('../../../src/node/ssh/exec');

export const base = mkdtempSync(join(tmpdir(), 'afd-ssh-here-'));
export const HOST = join(base, 'host').replaceAll('\\', '/');
// The notes of who has a copy, and this installation's id, go there too.
for (const name of ['TMPDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) process.env[name] = base;

/** What each sync sent: the names in its archive. */
export const wire: string[][] = [];
/** For a test: what happens to the connection (`cutAfter`: bytes, or before the end when < 0). */
export const net: { cutAfter?: number; down?: boolean } = {};

/** The names in a tar archive, after the line and the list before it. */
function names(sent: Buffer): string[] {
  const line = sent.indexOf('\n');
  if (line < 0) return [];
  let at = line + 1 + Number(sent.subarray(0, line).toString().split(' ')[1]);
  const out: string[] = [];
  let long = '';
  while (at + 512 <= sent.length && sent[at]) {
    const text = (from: number, n: number) =>
      sent
        .subarray(at + from, at + from + n)
        .toString()
        .replace(/\0[\s\S]*$/, '');
    const size = Number.parseInt(text(124, 12), 8);
    if (text(156, 1) === 'L') long = sent.subarray(at + 512, at + 511 + size).toString();
    else if (text(156, 1) !== 'K') {
      out.push(long || text(0, 100));
      long = '';
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

export function here(real: Exec): Exec {
  const local = (c: { args: string[] }) => ({
    command: 'sh',
    args: ['-c', `HOME='${HOST}'; export HOME; ${c.args.at(-1)}`],
  });
  const lost = { code: 255, stdout: '', stderr: 'ssh: connect to host ops1: timed out' };
  return {
    ...real,
    run: async (c, o) =>
      net.down ? { ...lost, out: Buffer.alloc(0) } : real.run(local(c as never), o),
    pipe: (from, to, o) => real.pipe(from, local(to as never), o),
    talk: async (c, ms, answer) => {
      if (net.down) return lost;
      const sent: Buffer[] = [];
      const r = await real.talk(local(c as never), ms, (...said) => {
        const parts = answer(...said);
        return (
          parts &&
          (async function* () {
            for await (const p of parts) {
              sent.push(p);
              if (net.cutAfter === undefined) yield p;
            }
            if (net.cutAfter !== undefined) yield Buffer.concat(sent).subarray(0, net.cutAfter);
          })()
        );
      });
      wire.push(names(Buffer.concat(sent)).filter((n) => n !== '.afd-done'));
      return r;
    },
  };
}
