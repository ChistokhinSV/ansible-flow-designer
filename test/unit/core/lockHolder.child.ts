// AFD-406: the other process of runLock.test.ts: an extension host whose browser tab closed on a
// paused debug run. It holds the flow's lock and lives on; its run's end never comes from the
// window (no task events), only the run's process ends when the stop is asked for.
import { spawn } from 'node:child_process';
import { exitOrGone } from '../../../src/node/run/exec';
import { takeLock } from '../../../src/node/run/lock';

const [storage = '', flow = ''] = process.argv.slice(2);
const run = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
const fromWindow = new Promise<number | undefined>(() => undefined);
const exit = exitOrGone(fromWindow, Promise.resolve(run.pid), 100, 100);
const lock = await takeLock(storage, flow, { what: 'a debug run in VS Code' }, () => run.kill());
if (!('release' in lock)) process.exit(3);
// As runFlow ends a run: its end releases the lock.
void exit.then(() => lock.release());
process.stdout.write('ready\n');
setInterval(() => undefined, 1000);
