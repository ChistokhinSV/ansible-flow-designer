// AFD-413 (server ADR-0041 D1, D2, D4): what a server and its workers need of the scenario runner:
// a key that says when a verdict still holds, each result as it ends, masked, and runs from a
// snapshot of a commit that has no .git folder.
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { sha256 } from '../../../src/core/engine/util';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { ProcessSpec } from '../../../src/core/run/command';
import type { Environment } from '../../../src/core/run/environment';
import {
  parseScenarios,
  type ScenarioFile,
  type ScenarioResult,
  scenarioDesign,
  scenarioKey,
} from '../../../src/core/scenario/scenarios';
import type { Execution } from '../../../src/node/run/exec';
import { runScenarios } from '../../../src/node/scenario/runner';
import { listFiles } from '../../../src/node/ssh/sync';

const FIX = join(__dirname, '../../fixtures/engine');
const flowText = readFileSync(join(FIX, 'routing-levels.flow.yaml'), 'utf8');
const scenariosText = readFileSync(join(FIX, 'routing-levels.scenarios.yaml'), 'utf8');
const doc = () => parse(flowText) as FlowDocument;
const file = () => parseScenarios(scenariosText).file as ScenarioFile;
const IMAGE = 'registry.example.com/afd-ee:2.19';

describe('scenarioKey (D1)', () => {
  it('is SHA-256 underneath', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('is the same for the same flow, file and image, whatever the key order or comments', () => {
    const key = scenarioKey(doc(), file(), IMAGE);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(scenarioKey(doc(), file(), IMAGE)).toBe(key);
    const reordered = parseScenarios(
      `# reordered\nscenarios:\n${file()
        .scenarios.map(
          (s) =>
            `  - expect: ${JSON.stringify(s.expect)}\n    name: ${JSON.stringify(s.name)}\n` +
            `    inputs: ${JSON.stringify(s.inputs)}\n` +
            (s.force ? `    force: ${JSON.stringify(s.force)}\n` : ''),
        )
        .join('')}flow: routing-levels\n`,
    ).file as ScenarioFile;
    expect(scenarioKey(doc(), reordered, IMAGE)).toBe(key);
  });

  it('changes with the scenarios, the image and the routing, not with a binding the stubs skip', () => {
    const key = scenarioKey(doc(), file(), IMAGE);
    const fewer = { ...file(), scenarios: file().scenarios.slice(1) };
    expect(scenarioKey(doc(), fewer, IMAGE)).not.toBe(key);
    expect(scenarioKey(doc(), file(), 'registry.example.com/afd-ee:2.20')).not.toBe(key);
    expect(scenarioKey(doc(), file())).not.toBe(key);

    // A gate's limit is routing the scenario build keeps.
    const limit = doc();
    const gate = limit.nodes.find((n) => n.key === 'gate');
    if (gate) gate.settings = { max_fail_percentage: 10 };
    expect(scenarioKey(limit, file(), IMAGE)).not.toBe(key);

    // A step's module arguments never run in the scenario build: the verdict still holds.
    const binding = doc();
    const handle = binding.nodes.find((n) => n.key === 'handle');
    if (handle)
      handle.impl = { kind: 'module', ref: 'ansible.builtin.ping', params: { data: 'x' } };
    const bare = doc();
    const bareHandle = bare.nodes.find((n) => n.key === 'handle');
    if (bareHandle) bareHandle.impl = { kind: 'module', ref: 'ansible.builtin.ping' };
    expect(scenarioKey(binding, file(), IMAGE)).toBe(scenarioKey(bare, file(), IMAGE));
    // AFD-416: nor does binding a step at all, a script included (whose code reads the
    // repository root in a real build only).
    const unbound = doc();
    const plain = unbound.nodes.find((n) => n.key === 'handle');
    if (plain) delete plain.impl;
    const scripted = doc();
    const script = scripted.nodes.find((n) => n.key === 'handle');
    if (script) script.impl = { kind: 'script', ref: 'scripts/check.sh', params: { args: '-v' } };
    expect(scenarioKey(scripted, file(), IMAGE)).toBe(scenarioKey(unbound, file(), IMAGE));
    // AFD-418: nor the version an edit through the agents' tools bumps (the Binding tab's same
    // edit did not): only the generated files' header says it.
    const bumped = doc();
    bumped.flow.version = Number(bumped.flow.version ?? 1) + 1;
    expect(scenarioKey(bumped, file(), IMAGE)).toBe(key);
    expect(scenarioDesign(bumped)).toBe(scenarioDesign(doc()));
  });

  it('a key of one scenario is the key of a file holding it alone', () => {
    const one = { scenarios: [file().scenarios[0]] } as ScenarioFile;
    expect(scenarioKey(doc(), one, IMAGE)).not.toBe(scenarioKey(doc(), file(), IMAGE));
    expect(scenarioKey(doc(), one, IMAGE)).toBe(
      scenarioKey(doc(), { scenarios: [file().scenarios[0]] } as ScenarioFile, IMAGE),
    );
  });
});

describe('runScenarios on a snapshot (D2, D4)', () => {
  let root: string;
  let work: string;
  beforeEach(() => {
    // A worker's unpacked `git archive`: the repository's files, no .git folder.
    root = mkdtempSync(join(tmpdir(), 'afd-snapshot-'));
    work = mkdtempSync(join(tmpdir(), 'afd-scenario-work-'));
    mkdirSync(join(root, 'flows', 'routing-levels'), { recursive: true });
    writeFileSync(join(root, 'flows', 'routing-levels', 'routing-levels.flow.yaml'), flowText);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  const env: Environment = { kind: 'local', python: 'python3', source: 'default', label: 'local' };

  it('reports each result as it ends, masked, and resolves with the same results', async () => {
    const events: string[] = [];
    const reported: ScenarioResult[] = [];
    const logged: string[] = [];
    let started = 0;
    const execute = (
      _spec: ProcessSpec,
      processEnv: Record<string, string>,
      log: (line: string) => void,
    ): Execution => {
      started += 1;
      // The result of the scenario before is out before this one starts.
      events.push(`start ${started} after ${reported.length} reported`);
      log('connecting with token hunter2-secret');
      const failed = {
        event: 'result',
        status: 'failed',
        host: 'h01',
        task: 'Prepare',
        node: '01JCR2N0000000000000000007',
        msg: 'refused: token hunter2-secret',
      };
      writeFileSync(
        processEnv.AFD_EVENTS as string,
        `${JSON.stringify({ event: 'start', playbook: 'routing-levels.yml' })}\n${JSON.stringify(failed)}\n`,
      );
      return { exit: Promise.resolve(2), terminate: () => undefined };
    };
    const results = await runScenarios({
      env,
      root,
      probeDir: join(root, 'probe'),
      flowFile: join(root, 'flows', 'routing-levels', 'routing-levels.flow.yaml'),
      doc: doc(),
      file: file(),
      workDir: work,
      commit: 'a1b2c3d',
      execute,
      log: (line) => logged.push(line),
      mask: (text) => text.replaceAll('hunter2-secret', '********'),
      onResult: (r) => reported.push(r),
    });

    expect(results).toHaveLength(file().scenarios.length);
    expect(reported).toEqual(results);
    expect(events).toEqual(file().scenarios.map((_, i) => `start ${i + 1} after ${i} reported`));
    expect(results.every((r) => r.engine === 'ansible')).toBe(true);
    expect(JSON.stringify(results)).toContain('********');
    expect(JSON.stringify(results)).not.toContain('hunter2-secret');
    expect(logged[0]).toBe('# Scenarios at a1b2c3d');
    expect(logged.join('\n')).toContain('connecting with token ********');
    expect(logged.join('\n')).not.toContain('hunter2-secret');
  });

  // AFD-511: ansible-core 2.21 does not start in a temporary folder with a path of 76 characters.
  it('names the folders short, whatever the scenario is called, and each run its own', async () => {
    const at: string[] = [];
    const old = join(work, '1-aBc123');
    mkdirSync(old);
    utimesSync(old, new Date(0), new Date(0));
    mkdirSync(join(work, 'kept by hand'));
    utimesSync(join(work, 'kept by hand'), new Date(0), new Date(0));
    const scenario = file().scenarios[0] as ScenarioFile['scenarios'][number];
    const run = (name: string) =>
      runScenarios({
        env,
        root,
        probeDir: join(root, 'probe'),
        flowFile: join(root, 'flows', 'routing-levels', 'routing-levels.flow.yaml'),
        doc: doc(),
        file: { scenarios: [{ ...scenario, name }] },
        workDir: work,
        execute: (_spec, vars, log) => {
          at.push(vars.TMPDIR as string);
          log('[WARNING]: Found variable using reserved name');
          log('\u001b[0;31m[ERROR]: Local RPC server did not start.\u001b[0m');
          log('Traceback (most recent call last):');
          log('TimeoutError: late words');
          return { exit: Promise.resolve(250), terminate: () => undefined };
        },
      });
    const name = 'A device that does not answer is not read, and says why';
    const [a, b] = await Promise.all([run(name), run(name)]);
    const names = at.map((p) => p.replaceAll('\\', '/').split('/').at(-2));
    for (const n of names) expect(n).toMatch(/^1-[A-Za-z0-9]{6}$/);
    expect(new Set(names).size).toBe(2);
    expect(readdirSync(work)).toEqual(['kept by hand']);
    for (const r of [a, b])
      expect(r?.[0]).toMatchObject({
        passed: false,
        error:
          'ansible-playbook ended with 250 before any step ran: Local RPC server did not start.',
      });
  });

  it('a host whose onResult throws still gets every result at the end', async () => {
    const execute = (): Execution => ({ exit: Promise.resolve(1), terminate: () => undefined });
    const logged: string[] = [];
    const results = await runScenarios({
      env,
      root,
      probeDir: join(root, 'probe'),
      flowFile: join(root, 'flows', 'routing-levels', 'routing-levels.flow.yaml'),
      doc: doc(),
      file: file(),
      workDir: work,
      execute,
      log: (line) => logged.push(line),
      onResult: () => {
        throw new Error('server away');
      },
    });
    expect(results).toHaveLength(file().scenarios.length);
    expect(results[0]?.error).toContain('ansible-playbook ended with 1');
    expect(logged.filter((l) => l.includes('Could not report'))).toHaveLength(results.length);
  });
});

describe('the SSH copy of a snapshot (D4)', () => {
  let outer: string;
  beforeEach(() => {
    outer = mkdtempSync(join(tmpdir(), 'afd-outer-repo-'));
  });
  afterEach(() => rmSync(outer, { recursive: true, force: true }));

  it('takes every file of a snapshot, even inside a repository that ignores some of them', async () => {
    // A worker's cache inside some repository: Git would apply that repository's .gitignore.
    execFileSync('git', ['init', '-q', outer]);
    writeFileSync(join(outer, '.gitignore'), '*.ini\n');
    const snap = join(outer, 'cache', 'a1b2c3d');
    mkdirSync(join(snap, 'inventory'), { recursive: true });
    writeFileSync(join(snap, 'site.yml'), '- hosts: all\n');
    writeFileSync(join(snap, 'inventory', 'lab.ini'), 'fw-01\n');

    expect((await listFiles(snap)).files).not.toContain('inventory/lab.ini');
    expect((await listFiles(snap, [], true)).files.sort()).toEqual([
      'inventory/lab.ini',
      'site.yml',
    ]);
  });
});
