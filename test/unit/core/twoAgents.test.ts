// AFD-491: two agents, each with an MCP server of its own, write the same files at the same
// moment. Every edit is on disk or refused: none is answered "written" and lost. The servers are
// two FsFlowIO here; test/mcp does it with two processes.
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
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { inventoryTool } from '../../../src/core/ai/inventory';
import type { SchemaValidator } from '../../../src/core/flow/schema';
import { FsFlowIO } from '../../../src/mcp/fsIO';
import { lockPath, withFileLock } from '../../../src/node/fileLock';

let root: string;
let agents: FsFlowIO[];
const schema = (() => []) as unknown as SchemaValidator;
const flow = 'a.flow.yaml';
const at = (name: string) => join(root, name);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afd-two-'));
  // generated/ is not what is tested here.
  mkdirSync(at('.vscode'));
  writeFileSync(at('.vscode/settings.json'), '{"afd.codegen.onSave": false}');
  agents = [1, 2].map(() => new FsFlowIO([root], schema, () => '01J0000000000000000000000A'));
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const both = (work: (io: FsFlowIO, i: number) => Promise<unknown>) =>
  Promise.allSettled(agents.map(work));
const count = (r: PromiseSettledResult<unknown>[], status: string) =>
  r.filter((x) => x.status === status).length;
const noLocksLeft = () =>
  expect(readdirSync(root, { recursive: true }).filter((f) => /afd-/.test(String(f)))).toEqual([]);

it('a flow: one of two edits of the same text is written, the other refused', async () => {
  for (let round = 0; round < 5; round++) {
    const before = `# round ${round}\n`;
    writeFileSync(at(flow), before);
    const r = await both((io, i) => io.write(flow, before, `${before}# agent ${i}\n`));
    expect([count(r, 'fulfilled'), count(r, 'rejected')]).toEqual([1, 1]);
    const won = r.findIndex((x) => x.status === 'fulfilled');
    expect(readFileSync(at(flow), 'utf8')).toContain(`# agent ${won}`);
  }
  noLocksLeft();
});

it('a new flow and its scenarios: made once', async () => {
  const made = await both((io, i) => io.create('new/b.flow.yaml', `# agent ${i}\n`));
  expect(count(made, 'fulfilled')).toBe(1);
  const s = await both((io, i) => io.writeScenarios('new/b.flow.yaml', 'b', undefined, `# ${i}\n`));
  expect(count(s, 'fulfilled')).toBe(1);
  noLocksLeft();
});

it('the inventory: an edit made from an older text is refused', async () => {
  writeFileSync(at('hosts.yml'), 'all:\n  hosts:\n    fw-01:\n');
  const add = (io: FsFlowIO, host: string) =>
    inventoryTool(io.inventory, {
      action: 'edit',
      inventory: 'hosts.yml',
      ops: [{ op: 'add_host', host, group: 'all' }],
    }).catch((e: Error) => ({ text: e.message, isError: true }));
  for (let round = 0; round < 5; round++) {
    const names = [`sw-${round}a`, `sw-${round}b`];
    const answers = await Promise.all(agents.map((io, i) => add(io, names[i] as string)));
    const now = readFileSync(at('hosts.yml'), 'utf8');
    answers.forEach((a, i) => {
      expect(now.includes(names[i] as string), a.text).toBe(!a.isError);
    });
    expect(answers.some((a) => !a.isError)).toBe(true);
  }
  noLocksLeft();
});

it('a variables file the inventory reader did not see is not written over', async () => {
  writeFileSync(at('hosts.yml'), 'all:\n  hosts:\n    fw-01:\n');
  mkdirSync(at('host_vars'));
  writeFileSync(at('host_vars/fw-01.yml'), `note: ${'x'.repeat(2 * 1024 * 1024)}\n`);
  const r = await inventoryTool((agents[0] as FsFlowIO).inventory, {
    action: 'edit',
    inventory: 'hosts.yml',
    ops: [{ op: 'set_var', host: 'fw-01', key: 'site', value: 'lab', where: 'file' }],
  });
  expect(r).toMatchObject({ isError: true, text: expect.stringContaining('was not read') });
  expect(readFileSync(at('host_vars/fw-01.yml'), 'utf8')).toMatch(/^note: x/);
});

it('the lock of a program that died is taken over; one that lives is waited for', async () => {
  const lock = lockPath(at(flow));
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  writeFileSync(lock, JSON.stringify({ pid: dead, host: hostname(), token: 'x' }));
  let inside = 0;
  await Promise.all(
    Array.from({ length: 8 }, () =>
      withFileLock(at(flow), async () => {
        inside++;
        expect(inside).toBe(1);
        await new Promise((r) => setTimeout(r, 5));
        inside--;
      }),
    ),
  );
  expect(existsSync(lock)).toBe(false);

  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), token: 'x' }));
  await expect(withFileLock(at(flow), async () => 'wrote', 100)).rejects.toThrow(
    /another program is writing a\.flow\.yaml now; nothing was changed/,
  );
  expect(existsSync(lock)).toBe(true);
});
