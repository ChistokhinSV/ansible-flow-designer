// AFD-398: one debugger per flow. The run tools' bundle has a copy of the lock module of its own
// (dist/chat-runs.js beside dist/extension.js): a lock one copy holds must hold for the other too.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
});
