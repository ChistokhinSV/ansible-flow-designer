// AFD-494: a run tools' server that is killed leaves its run's code folder in the repository; the
// next server removes it, and never one that is in use or that no run made.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeCodeDir, sweepCodeDirs } from '../../../../src/node/ai/agentCode';

const HOUR = 3600 * 1000;

describe('the code folders of killed servers', () => {
  let root: string;
  let storage: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'afd-code-'));
    storage = join(root, 'storage');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const note = () => join(storage, 'agent-code', readdirSync(join(storage, 'agent-code'))[0] ?? '');
  const change = (over: Record<string, unknown>) =>
    writeFileSync(note(), JSON.stringify({ ...JSON.parse(readFileSync(note(), 'utf8')), ...over }));
  /** The id of a process that has ended. */
  const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

  it('removes the folder of a server that is gone, once its playbook has stopped by itself', async () => {
    const dir = join(root, 'flows', '.afd-agent-r1');
    await makeCodeDir(storage, dir);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('*\n');
    // Its server lives.
    await sweepCodeDirs(storage, Date.now() + HOUR);
    expect(existsSync(dir)).toBe(true);
    change({ pid: deadPid() });
    // The paused playbook may still read it.
    await sweepCodeDirs(storage, Date.now() + 5 * 60_000);
    expect(existsSync(dir)).toBe(true);
    await sweepCodeDirs(storage, Date.now() + HOUR);
    expect(existsSync(dir)).toBe(false);
    expect(readdirSync(join(storage, 'agent-code'))).toEqual([]);
  });

  it('leaves another machine’s for a day, and never removes a folder no run made', async () => {
    const dir = join(root, 'flows', '.afd-agent-r2');
    await makeCodeDir(storage, dir);
    change({ pid: deadPid(), host: 'other.example.com' });
    await sweepCodeDirs(storage, Date.now() + HOUR);
    expect(existsSync(dir)).toBe(true);
    const mine = join(root, 'flows');
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, '.gitignore'), '');
    change({ dir: mine });
    await sweepCodeDirs(storage, Date.now() + 25 * HOUR);
    expect(existsSync(mine)).toBe(true);
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(join(storage, 'agent-code'))).toEqual([]);
  });
});
