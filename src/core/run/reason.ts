// Why Ansible ended before it ran anything (AFD-511), from its own output: with no event there is
// nothing else that says it, and an exit code alone tells nobody what to do.
import { stripAnsi } from './ansi';

/** `[ERROR]: ...` (ansible-core 2.19 on) and `ERROR! ...` (before). */
const ERROR_LINE = /^(?:\[ERROR\]:|ERROR!)\s*(.+)$/;
/** Lines that are no reason: warnings, the links a run goes without (runFlow), and the banners of plays and tasks, and docker's hint after its error. */
const NOISE =
  /^(?:\[(?:WARNING|DEPRECATION WARNING)\]|(?:PLAY|TASK|RUNNING HANDLER|Links that lead out)\b|(?:Run|See) '\w+ run --help'|[*=\s]*$)/;
const MAX = 300;

/**
 * Takes the output line by line, and gives the last error Ansible reported, else the last line that
 * says something (the shell's "ansible-playbook: not found", an engine that has no such image).
 */
export function reasonOf(): { take(line: string): void; reason(): string | undefined } {
  let error: string | undefined;
  let last: string | undefined;
  return {
    take(raw) {
      const line = stripAnsi(raw).trim();
      const found = ERROR_LINE.exec(line)?.[1];
      if (found) error = found;
      else if (!NOISE.test(line)) last = line;
    },
    reason() {
      const text = error ?? last;
      return text && text.length > MAX ? `${text.slice(0, MAX)}...` : text;
    },
  };
}
