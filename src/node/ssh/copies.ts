import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';

let id: string | undefined;

/**
 * The random id of this installation (`~/.afd/installation-id`): cloned machines and dev
 * containers often have one user, host name and path. Without a place for it, one per process:
 * the copies are then made anew, and never shared.
 */
function installation(): string {
  if (id) return id;
  const file = join(homedir(), '.afd', 'installation-id');
  const read = () => {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch {
      return '';
    }
  };
  id = read();
  if (id) return id;
  const made = randomUUID();
  try {
    mkdirSync(join(homedir(), '.afd'), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${made}\n`, { flag: 'wx', mode: 0o600 });
  } catch {
    // Another process made it just now, or it cannot be written.
    id = read();
  }
  id ||= made;
  return id;
}

/** AFD-564: whose copies the ones on an SSH host are: this person's on this machine. */
export function copiesOf(): string {
  let who = '';
  try {
    who = userInfo().username;
  } catch {
    // An account without a name (a container's numeric user).
  }
  return `${who}@${hostname()} ${installation()}`;
}
