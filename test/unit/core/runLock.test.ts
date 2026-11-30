// AFD-398: one debugger per flow. The run tools' bundle has a copy of the lock module of its own
// (dist/chat-runs.js beside dist/extension.js): a lock one copy holds must hold for the other too.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const FLOW = '01JS5F00000000000000000020';

describe('AFD-398: the debug lock', () => {
  let storage = '';
  beforeEach(() => {
    storage = mkdtempSync(join(tmpdir(), 'afd-lock-'));
  });
  afterEach(() => rmSync(storage, { recursive: true, force: true }));

  it('holds across two copies of the module in one process, and is released', async () => {
    const one = await import('../../../src/node/run/lock');
    vi.resetModules();
    const two = await import('../../../src/node/run/lock');
    expect(two).not.toBe(one);
    const a = await one.takeLock(storage, FLOW, { what: 'a debug run' });
    expect('release' in a).toBe(true);
    const b = await two.takeLock(storage, FLOW, { what: "an agent's run (chat)" });
    expect(b).toEqual({
      held: expect.stringMatching(/^The flow is being run .*a debug run, here/),
    });
    if ('release' in a) a.release();
    const c = await two.takeLock(storage, FLOW, { what: "an agent's run (chat)" });
    expect('release' in c).toBe(true);
    if ('release' in c) c.release();
  });

  it('AFD-405: Stop It asks the holder to stop; the lock is free once its run ends', async () => {
    const { askToStop, lockHolder, takeLock } = await import('../../../src/node/run/lock');
    let asked = 0;
    const lock = await takeLock(storage, FLOW, { what: 'a debug run in VS Code' }, () => {
      asked += 1;
      // As the run does: it stops, then its end releases the lock.
      if ('release' in lock) lock.release();
    });
    expect('release' in lock).toBe(true);
    expect(lockHolder(storage, FLOW)).toMatch(/a debug run in VS Code, here/);
    expect(await askToStop(storage, FLOW, 5000)).toBe(true);
    expect(asked).toBe(1);
    expect(lockHolder(storage, FLOW)).toBeUndefined();
    // Nobody holds it: nothing to ask.
    expect(await askToStop(storage, FLOW, 100)).toBe(true);
  });

  it('AFD-406: Stop It frees the lock of another process whose window is gone', async () => {
    const { askToStop, lockHolder } = await import('../../../src/node/run/lock');
    const child = join(storage, 'holder.mjs');
    buildSync({
      entryPoints: [join(__dirname, 'lockHolder.child.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: child,
      logLevel: 'silent',
    });
    const holder = spawn(process.execPath, [child, storage, FLOW], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    try {
      await new Promise<void>((ready, failed) => {
        holder.stdout.on('data', (d: Buffer) => d.toString().includes('ready') && ready());
        holder.on('exit', (code) => failed(new Error(`the holder exited (${code})`)));
      });
      expect(lockHolder(storage, FLOW)).toMatch(/in another process \(\d+\)/);
      expect(await askToStop(storage, FLOW, 10_000)).toBe(true);
      expect(lockHolder(storage, FLOW)).toBeUndefined();
      // The holder lives on, as a closed tab's extension host does: the lock went with its run.
      expect(holder.exitCode).toBeNull();
    } finally {
      holder.kill();
    }
  }, 20_000);

  it('AFD-405: a stop request left from an earlier lock does not stop the next run', async () => {
    const { takeLock } = await import('../../../src/node/run/lock');
    const { runsDir } = await import('../../../src/node/run/pastRuns');
    const dir = runsDir(storage, FLOW);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'debug.stop'), JSON.stringify({ at: '2026-01-01T00:00:00.000Z' }));
    let asked = 0;
    const lock = await takeLock(storage, FLOW, { what: 'a debug run' }, () => {
      asked += 1;
    });
    await new Promise((r) => setTimeout(r, 1300));
    expect(asked).toBe(0);
    if ('release' in lock) lock.release();
  });
});
