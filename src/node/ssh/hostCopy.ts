// What a run on an SSH host or in a container needs before it starts: the copies there, and
// whether links lead out of the folder; and what became of one it lost sight of. Bundled apart
// (dist/ssh-copy.js) and loaded only then:
// extension.js loads in every window. One module for all bundles of a process, so what was sent
// and the runs' copies are known to all of them.
import type { Environment } from '../../core/run/environment';
import type { Reads } from './linksOut';
import * as sync from './sync';

export { loadLeft, settleLeft, stopLeft } from '../run/endLeft';
export { type Fate, settle } from '../run/settle';
export { copyForRun } from './runCopy';
export { syncFolder } from './sync';

/** The links of the folder that lead elsewhere in a local container (`sync.missingInMount`). */
export function missingInMount(
  env: Extract<Environment, { kind: 'container' }>,
  root: string,
  snapshot: boolean,
  reads?: Reads,
): ReturnType<typeof sync.missingInMount> {
  // `-v from:to`, `--volume=from:to`, `--mount type=bind,target=to`: what the user mounts too.
  const own = env.options.flatMap(
    (o) =>
      /(?:^|=)[^,=]+:(\/[^:,]*)/.exec(o)?.[1] ??
      /(?:target|destination|dst)=([^,]+)/.exec(o)?.[1] ??
      [],
  );
  const mounted = [...env.mounts.map((m) => m.dest), ...own];
  return sync.missingInMount(root, '/work', mounted, snapshot, reads);
}
