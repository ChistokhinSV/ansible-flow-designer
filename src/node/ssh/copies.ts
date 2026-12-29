import { hostname, userInfo } from 'node:os';

/** CR-C5: whose copies the ones on an SSH host are: this person on this machine. */
export function copiesOf(): string {
  try {
    return `${userInfo().username}@${hostname()}`;
  } catch {
    // An account without a name (a container's numeric user).
    return hostname();
  }
}
