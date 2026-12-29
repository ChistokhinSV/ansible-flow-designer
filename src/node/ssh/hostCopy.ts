// What a run on an SSH host or in a container needs before it starts: the copies there, and
// whether links lead out of the folder; and what became of one it lost sight of. Bundled apart
// (dist/ssh-copy.js) and loaded only then:
// extension.js loads in every window. One module for all bundles of a process, so what was sent
// and the runs' copies are known to all of them.
import type { Environment } from '../../core/run/environment';
import * as sync from './sync';

export { type Fate, settle } from '../run/settle';
export { copyForRun } from './runCopy';
export { syncFolder } from './sync';

/** Why a local container would not have a file of the folder that is a link, in words. */
export function missingInMount(
  env: Extract<Environment, { kind: 'container' }>,
  root: string,
  snapshot: boolean,
): Promise<string | undefined> {
  // `-v from:to`, `--volume=from:to`, `--mount type=bind,target=to`: what the user mounts too.
  const own = env.options.flatMap(
    (o) =>
      /(?:^|=)[^,=]+:(\/[^:,]*)/.exec(o)?.[1] ??
      /(?:target|destination|dst)=([^,]+)/.exec(o)?.[1] ??
      [],
  );
  return sync.missingInMount(root, '/work', [...env.mounts.map((m) => m.dest), ...own], snapshot);
}
