// The production bundles (`just test-mcp` builds them): extension.js and mcp.js start without ajv
// and load dist/ajv.js when the first flow is checked.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, beforeEach, expect, it } from 'vitest';

const ROOT = join(__dirname, '../..');
const DIST = join(ROOT, 'dist');
const FLOW = 'edge-baseline.flow.yaml';
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'afd-bundles-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('mcp.js without ajv.js starts and lists, refuses to check or change a flow, and loads the file once it is there', async () => {
  const server = join(dir, 'server');
  const repo = join(dir, 'repo');
  mkdirSync(server);
  mkdirSync(repo);
  copyFileSync(join(DIST, 'mcp.js'), join(server, 'mcp.js'));
  const flow = join(repo, FLOW);
  copyFileSync(join(ROOT, 'examples', FLOW), flow);
  const before = readFileSync(flow, 'utf8');
  const client = new Client({ name: 'afd-bundles-test', version: '0.0.0' });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    return { text: r.content.map((c) => c.text).join('\n'), isError: r.isError === true };
  };
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(server, 'mcp.js')],
        cwd: repo,
        stderr: 'pipe',
      }),
    );
    expect((await call('flow_list', {})).text).toContain(FLOW);
    const ops = [{ op: 'set_flow', title: 'Edge baseline, renamed' }];
    for (const [name, args] of [
      ['flow_validate', { path: FLOW }],
      ['flow_edit', { path: FLOW, ops }],
    ] as const)
      expect(await call(name, args)).toMatchObject({
        isError: true,
        text: expect.stringContaining('ajv.js is missing'),
      });
    expect(readFileSync(flow, 'utf8')).toBe(before);

    // The same server goes on when the file arrives: it is looked for at each first use.
    copyFileSync(join(DIST, 'ajv.js'), join(server, 'ajv.js'));
    expect(await call('flow_validate', { path: FLOW })).toMatchObject({ isError: false });

    // The words of the problem codes are a file too: without it the reference still answers.
    const reference = await call('flow_reference', { topic: 'problems' });
    expect(reference.isError).toBe(false);
    expect(reference.text).not.toContain('| input-default-type |');
  } finally {
    await client.close();
  }
});

it('extension.js loads neither ajv.js nor elk.js at start', () => {
  // Any property of this vscode module is a class and a function. The proxy is its prototype:
  // the bundle copies a module's own properties and keeps the prototype.
  const script = join(dir, 'load.cjs');
  writeFileSync(
    script,
    `const Module = require('node:module');
const any = new Proxy(function () {}, {
  get: (t, k) => (k in t || typeof k === 'symbol' ? t[k] : any),
  apply: () => any,
});
const load = Module._load;
const vscode = Object.create(any);
Module._load = (id, ...rest) => (id === 'vscode' ? vscode : load(id, ...rest));
const { activate } = require(process.argv[2]);
const parts = Object.keys(require.cache).map((f) => require('node:path').basename(f));
console.log(JSON.stringify({ activate: typeof activate, parts }));
process.exit(0);`,
  );
  const out = execFileSync(process.execPath, [script, join(DIST, 'extension.js')], {
    encoding: 'utf8',
  });
  expect(JSON.parse(out)).toEqual({ activate: 'function', parts: ['load.cjs', 'extension.js'] });
  expect(readFileSync(join(DIST, 'extension.js'), 'utf8')).toMatch(
    /require\(["']\.\/ajv\.js["']\)/,
  );
});

it('mcp.js explains the problem codes from finding-codes.js', async () => {
  const client = new Client({ name: 'afd-bundles-test', version: '0.0.0' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(DIST, 'mcp.js')],
        cwd: dir,
        stderr: 'pipe',
      }),
    );
    const r = (await client.callTool({
      name: 'flow_reference',
      arguments: { topic: 'problems' },
    })) as {
      content: { text: string }[];
    };
    const { FINDING_CODES } = require(join(DIST, 'finding-codes.js'));
    const text = r.content.map((c) => c.text).join('\n');
    const codes = Object.keys(FINDING_CODES);
    expect(codes.length).toBeGreaterThan(50);
    expect(codes.filter((code) => !text.includes(`| ${code} |`))).toEqual([]);
  } finally {
    await client.close();
  }
});

it('the command line files people copy on their own need no file beside them', () => {
  const alone = readdirSync(DIST).filter((f) => /^afd-.*\.js$/.test(f));
  expect(alone).toContain('afd-scenarios.js');
  for (const f of alone)
    expect(readFileSync(join(DIST, f), 'utf8')).not.toMatch(/require\(["']\.\/[^"']+["']\)/);
});
