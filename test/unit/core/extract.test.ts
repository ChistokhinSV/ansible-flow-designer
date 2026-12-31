// AFD-7: extract a connected selection into a subflow, in one edit. The engine suite runs the
// flows before and after (test/engine); here: the edit, the refusals, IDs, validity, codegen.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { inputVars } from '../../../src/core/engine/binding';
import { optionA } from '../../../src/core/engine/optionA';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { openFailPorts } from '../../../src/core/flow/openPorts';
import { batchObstacles } from '../../../src/core/flow/rolling';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { simulatedEnds } from '../../../src/core/scenario/live';
import { applyEdits } from '../../../src/core/yaml';

const ROOT = join(__dirname, '../../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const schema = createSchemaValidator();
const DATA = 'test/fixtures/engine/data-passing.flow.yaml';
const OS = 'examples/os-upgrade.flow.yaml';
const PORTS = 'test/fixtures/engine/routing-ports.flow.yaml';
const LEVELS = 'test/fixtures/engine/routing-levels.flow.yaml';

function ids(text: string): Set<string> {
  return new Set(text.match(/01[0-9A-HJKMNP-TV-Z]{24}/g));
}
function keyed(doc: FlowDocument, key: string): FlowNode {
  return [...buildModel(doc).nodes.values()].find((n) => n.node.key === key)?.node as FlowNode;
}
function extract(path: string, keys: string[], title = 'Extracted') {
  const text = read(path);
  const doc = parse(text) as FlowDocument;
  const cmd: FlowCommand = {
    kind: 'extractSubflow',
    nodes: keys.map((k) => keyed(doc, k).id),
    title,
    position: { x: 10, y: 20 },
  };
  const r = planCommand(text, cmd, { newId: createIdFactory() });
  const after = parse(r.text) as FlowDocument;
  const sub = buildModel(after).nodes.get(r.created as string)?.node as FlowNode;
  return { text, doc, r, after, sub };
}
/** `from.port -> to` by key, per level. */
function wires(nodes: FlowNode[], edges: FlowDocument['edges'], all: FlowDocument): string[] {
  const key = new Map([...buildModel(all).nodes.values()].map((n) => [n.node.id, n.node.key]));
  void nodes;
  return edges.map((e) => `${key.get(e.from.node)}.${e.from.port} -> ${key.get(e.to.node)}`).sort();
}

describe('extract into a subflow', () => {
  it('moves the group with its IDs; wires in and out end at the subflow; one edit', () => {
    const { text, r, after, sub } = extract(OS, ['backup-config', 'drain-traffic'], 'Prepare');
    expect(applyEdits(text, r.edits)).toBe(r.text);
    // Every ID survives (no exits merged here); the subflow's is the only new one.
    const before = ids(text);
    const now = ids(r.text);
    for (const id of before) expect(now.has(id), id).toBe(true);
    expect([...now].filter((id) => !before.has(id))).toEqual([sub.id]);
    // Both steps are implemented, so is the subflow.
    expect(sub).toMatchObject({
      key: 'prepare',
      type: 'subflow',
      title: 'Prepare',
      status: 'implemented',
    });
    expect(sub.subflow?.nodes?.map((n) => n.key)).toEqual(['backup-config', 'drain-traffic']);
    expect(wires([], sub.subflow?.edges ?? [], after)).toEqual([
      'backup-config.ok_hosts -> drain-traffic',
    ]);
    expect(sub.subflow?.boundary).toEqual({
      in: keyed(after, 'backup-config').id,
      outputs: {
        ok_hosts: [{ node: keyed(after, 'drain-traffic').id, port: 'ok_hosts' }],
        // Backup config's failure is open on purpose: it does not go where this one goes.
        drain_traffic_failed_hosts: [
          { node: keyed(after, 'drain-traffic').id, port: 'failed_hosts' },
        ],
      },
    });
    const top = wires(after.nodes, after.edges, after);
    expect(top).toContain('change-approval.approved -> prepare');
    expect(top).toContain('prepare.ok_hosts -> upgrade-os');
    expect(top).toContain('prepare.drain_traffic_failed_hosts -> notify-on-call');
    expect(top.some((w) => w.startsWith('drain-traffic') || w.endsWith('backup-config'))).toBe(
      false,
    );
    expect(after.layout?.[sub.id]).toEqual({ x: 10, y: 20 });
  });

  it('a level shown by auto layout keeps every node where it was (freeze)', () => {
    const text = read(OS);
    const doc = parse(text) as FlowDocument;
    const shown = Object.fromEntries(
      doc.nodes.map((n, i) => [n.id, { x: (i % 3) * 260, y: i * 90 }]),
    );
    const r = planCommand(
      text,
      {
        kind: 'extractSubflow',
        nodes: [keyed(doc, 'backup-config').id, keyed(doc, 'drain-traffic').id],
        title: 'Prepare',
        position: { x: 10, y: 20 },
        freeze: shown,
      },
      { newId: createIdFactory() },
    );
    const after = parse(r.text) as FlowDocument;
    for (const [id, p] of Object.entries(shown)) expect(after.layout?.[id], id).toEqual(p);
    expect(after.layout?.[r.created as string]).toEqual({ x: 10, y: 20 });
  });

  it('stays valid, keeps the banner, and the code still compiles', () => {
    const { doc, after } = extract(OS, ['backup-config', 'drain-traffic'], 'Prepare');
    expect(schema(after)).toEqual([]);
    expect(validateFlow(after).findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(openFailPorts(buildModel(after)).length).toBe(openFailPorts(buildModel(doc)).length);
    expect(optionA.generate(after, { source: 'os-upgrade.flow.yaml' }).ok).toBe(true);
  });

  it('outputs read outside are lifted; merged exits keep one wire', () => {
    const { doc, after, sub, text, r } = extract(DATA, ['produce', 'stub'], 'Make data');
    // produce is implemented, stub specified: the subflow is specified (it has outputs).
    expect(sub.status).toBe('specified');
    expect(sub.outputs).toEqual({
      line: { type: 'string', from: 'produce.line' },
      marker: { type: 'string', from: 'stub.marker' },
    });
    expect(keyed(after, 'report').inputs?.said?.from).toBe('make-data.line');
    expect(keyed(after, 'consume').inputs).toMatchObject({
      said: { from: 'make-data.line' },
      tag: { from: 'make-data.marker' },
    });
    // produce and stub both failed to `failed`: one parent wire, the other's ID is gone.
    expect(wires(after.nodes, after.edges, after).filter((w) => w.startsWith('make-data'))).toEqual(
      ['make-data.failed_hosts -> failed', 'make-data.ok_hosts -> report'],
    );
    const now = ids(r.text);
    const gone = [...ids(text)].filter((id) => !now.has(id));
    expect(gone).toHaveLength(1);
    expect(doc.edges.find((e) => e.id === gone[0])?.to.node).toBe(keyed(doc, 'failed').id);
    // Generated code reads the same host variables as before.
    for (const key of ['report', 'consume']) {
      const vars = (d: FlowDocument) => inputVars(buildModel(d), 'root', keyed(d, key));
      expect(vars(after), key).toEqual(vars(doc));
    }
    expect(validateFlow(after).findings.filter((f) => f.code === 'from-unresolved')).toEqual([]);
  });

  it('inside a subflow: nests, and exits of the enclosing one leave through the new subflow', () => {
    const { after, sub } = extract(OS, ['reload', 'wait-for-ssh'], 'Restart');
    const up = keyed(after, 'upgrade-os');
    expect(up.subflow?.nodes?.map((n) => n.key)).toContain('restart');
    expect(up.subflow?.boundary?.outputs?.unreachable).toEqual([
      { node: sub.id, port: 'unreachable' },
    ]);
    expect(sub.ports).toEqual(['unreachable']);
    expect(sub.subflow?.boundary?.outputs).toEqual({
      ok_hosts: [{ node: keyed(after, 'wait-for-ssh').id, port: 'ok_hosts' }],
      unreachable: [{ node: keyed(after, 'wait-for-ssh').id, port: 'unreachable' }],
    });
    expect(schema(after)).toEqual([]);
    expect(validateFlow(after).findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(
      optionA.generate(after, { source: 'os-upgrade.flow.yaml' }).files.map((f) => f.name),
    ).toContain('os-upgrade-edge.upgrade-os.restart.yml');
  });

  it('refuses two ways in, gaps, start and end; a second way out becomes a named exit', () => {
    const fail = (path: string, keys: string[]) => () => extract(path, keys);
    expect(fail(PORTS, ['br1', 'br2', 'join'])).toThrow(
      /one way in.*"Branch 1" and "Branch 2"|one way in/,
    );
    // AFD-181: normal hosts leaving for two places: the second place gets a named exit.
    const { after, sub } = extract(PORTS, ['probe', 'work']);
    const exits = Object.keys(sub.subflow?.boundary?.outputs ?? {});
    expect(exits).toContain('ok_hosts');
    expect(
      exits.some((p) => /^[a-z0-9_]+$/.test(p) && !['ok_hosts', 'failed_hosts'].includes(p)),
    ).toBe(true);
    expect(schema(after)).toEqual([]);
    expect(validateFlow(after).findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(fail(PORTS, ['probe', 'rollback'])).toThrow(/not connected/);
    expect(fail(PORTS, ['start', 'probe'])).toThrow(/Start and end nodes stay/);
  });
  it('numbers a lifted output whose prefixed name is taken too (AFD-40)', () => {
    const id = (n: number) => `01JD${String(n).padStart(22, '0')}`;
    const text = [
      'schema_version: 1',
      `flow: { id: ${id(1)}, key: clash, name: Clash, version: 1 }`,
      'nodes:',
      `  - { id: ${id(2)}, key: start, type: start, title: Start }`,
      `  - { id: ${id(3)}, key: q, type: task, title: Q, outputs: { a_b_c: { type: any } } }`,
      `  - { id: ${id(4)}, key: z, type: task, title: Z, outputs: { c: { type: any } } }`,
      `  - { id: ${id(5)}, key: a-b, type: task, title: AB, outputs: { c: { type: any } } }`,
      `  - id: ${id(6)}`,
      '    key: reader',
      '    type: task',
      '    title: Reader',
      '    inputs:',
      '      i1: { type: any, from: q.a_b_c }',
      '      i2: { type: any, from: z.c }',
      '      i3: { type: any, from: a-b.c }',
      `  - { id: ${id(7)}, key: done, type: end, title: Done, outcome: success }`,
      'edges:',
      ...[2, 3, 4, 5, 6].map(
        (n, i) =>
          `  - { id: ${id(10 + i)}, from: { node: ${id(n)}, port: ok_hosts }, to: { node: ${id(n + 1)}, port: in } }`,
      ),
      '',
    ].join('\n');
    const cmd: FlowCommand = {
      kind: 'extractSubflow',
      nodes: [id(3), id(4), id(5)],
      title: 'Grouped',
      position: { x: 0, y: 0 },
    };
    const after = parse(planCommand(text, cmd, { newId: createIdFactory() }).text) as FlowDocument;
    expect(Object.keys(keyed(after, 'grouped').outputs ?? {})).toEqual(['a_b_c', 'c', 'a_b_c_2']);
    expect(keyed(after, 'grouped').outputs?.a_b_c_2?.from).toBe('a-b.c');
    expect(keyed(after, 'reader').inputs?.i3?.from).toBe('grouped.a_b_c_2');
  });
});

describe('Run in batches (AFD-445): a rolling subflow from a selection', () => {
  const batch = (keys: string[], rolling: string | number, path = OS) => {
    const text = read(path);
    const doc = parse(text) as FlowDocument;
    const cmd: FlowCommand = {
      kind: 'extractSubflow',
      nodes: keys.map((k) => keyed(doc, k).id),
      title: 'Batch',
      rolling,
    };
    return { doc, plan: () => planCommand(text, cmd, { newId: createIdFactory() }) };
  };

  it('the steps become one rolling subflow, and a scenario ends where it did before', () => {
    const { doc, plan } = batch(['prepare', 'connect'], '1', LEVELS);
    const after = parse(plan().text) as FlowDocument;
    const sub = keyed(after, 'batch');
    expect(sub.settings).toEqual({ rolling: 1 });
    expect(sub.subflow?.nodes?.map((n) => n.key)).toEqual(['prepare', 'connect']);
    expect(
      validateFlow(after, schema(after)).findings.filter((f) => f.severity === 'error'),
    ).toEqual([]);
    // One play with serial for the two steps.
    const file = optionA
      .generate(after, { source: 'x' })
      .files.find((f) => f.text.includes('rolling, 1 at a time'));
    expect((parse(file?.text ?? '[]') as { serial?: unknown }[])[0]?.serial).toBe(1);
    // The scenario: one host fails Connect. Batching does not move where a host ends.
    const scenario = (step: string) => ({
      name: 'connect fails on one',
      inputs: { devices: ['fw-01', 'sw-edge-01'] },
      force: { [step]: { failed: ['sw-edge-01'] } },
    });
    const before = simulatedEnds(doc, scenario('stage/connect'));
    expect(Object.keys(before).sort()).toEqual(['fw-01', 'sw-edge-01']);
    expect(before['fw-01']).not.toBe(before['sw-edge-01']);
    expect(simulatedEnds(after, scenario('stage/batch/connect'))).toEqual(before);
  });

  it('refuses, naming the steps that need plays of their own and why', () => {
    expect(() => batch(['change-approval', 'backup-config'], 2).plan()).toThrow(
      /cannot run in batches: Change approval \(a approval node needs plays of its own\)/,
    );
    expect(() => batch(['stage-image'], 'half').plan()).toThrow(/a number of hosts/);
    const doc = parse(read(OS)) as FlowDocument;
    const ids = ['change-approval', 'backup-config'].map((k) => keyed(doc, k).id);
    expect(batchObstacles(buildModel(doc), ids).map((o) => o.node.key)).toEqual([
      'change-approval',
    ]);
  });
});

// AFD-558: hosts that failed Check, which has nothing on its failure, ran Restore after an extract.
describe('a fail port nothing takes, beside one that is wired', () => {
  const n = (i: number) => `01K00000000000000000000N0${i}`;
  const step = (i: number, key: string, more = '') =>
    `  - {id: ${n(i)}, key: ${key}, type: task, title: ${key}, status: implemented, impl: {kind: module, ref: ansible.builtin.ping}${more}}\n`;
  const wire = (i: number, from: number, port: string, to: number) =>
    `  - {id: 01K00000000000000000000E0${i}, from: {node: ${n(from)}, port: ${port}}, to: {node: ${n(to)}, port: in}}\n`;
  const flow = (port: string, decided: boolean) => `schema_version: 2
flow: {id: 01K00000000000000000000F01, key: up, name: Up, version: 1, inputs: {devices: {type: host_list, required: true, targets: true}}}
nodes:
  - {id: ${n(1)}, key: start, type: start, title: Start}
${step(2, 'check')}${step(3, 'change', port === 'unreachable' ? ', ports: [unreachable]' : '')}${step(4, 'restore')}  - {id: ${n(5)}, key: done, type: end, outcome: success, title: Done}
  - {id: ${n(6)}, key: back, type: end, outcome: failed, title: Restored}
edges:
${wire(1, 1, 'ok_hosts', 2)}${wire(2, 2, 'ok_hosts', 3)}${wire(3, 3, 'ok_hosts', 5)}${wire(4, 3, port, 4)}${wire(5, 4, 'ok_hosts', 6)}${decided ? `decisions:\n  - {kind: accepted, node: ${n(2)}, finding: 'port:${port}', reason: Looked at by hand}\n` : ''}`;

  it.each([
    ['failed_hosts', 'failed', false],
    ['failed_hosts', 'failed', true],
    ['unreachable', 'unreachable', false],
  ] as const)(
    '%s: hosts end where they did (%s, left open on purpose: %s)',
    (port, how, decided) => {
      const text = flow(port, decided);
      const doc = parse(text) as FlowDocument;
      const r = planCommand(
        text,
        { kind: 'extractSubflow', nodes: [n(2), n(3)], title: 'Work' },
        { newId: createIdFactory() },
      );
      const after = parse(r.text) as FlowDocument;
      expect(schema(after)).toEqual([]);
      const ends = (d: FlowDocument, at: string) =>
        simulatedEnds(d, {
          name: 'x',
          inputs: { devices: ['fw-01', 'sw-edge-01'] },
          force: {
            [`${at}check`]: { [how]: ['fw-01'] },
            [`${at}change`]: { [how]: ['sw-edge-01'] },
          },
        });
      const before = ends(doc, '');
      if (port === 'unreachable') {
        // Check does not show the port (nothing to force there): a lost host of it stops where it
        // is, unless the subflow around it has the port.
        const sub = after.nodes.find((x) => x.id === r.created);
        expect(sub?.ports ?? []).not.toContain('unreachable');
        expect(ends(after, 'work/')).toEqual(before);
      } else {
        expect(before).toEqual({ 'fw-01': 'check.failed_hosts', 'sw-edge-01': 'back' });
        // It leaves by the subflow's own port, which nothing takes either.
        expect(ends(after, 'work/')).toEqual({
          'fw-01': 'work.failed_hosts',
          'sw-edge-01': 'back',
        });
        const open = (d: FlowDocument) => openFailPorts(buildModel(d)).length;
        expect(open(after)).toBe(open(doc));
      }
      expect(r.say?.join()).toContain(`change leaves the new subflow by change_${port}`);
    },
  );

  it('the port keeps its name where nothing else would leave by it', () => {
    const text = flow('failed_hosts', false);
    const r = planCommand(
      text,
      { kind: 'extractSubflow', nodes: [n(3)], title: 'Work' },
      { newId: createIdFactory() },
    );
    const sub = (parse(r.text) as FlowDocument).nodes.find((x) => x.id === r.created);
    expect(Object.keys(sub?.subflow?.boundary?.outputs ?? {}).sort()).toEqual([
      'failed_hosts',
      'ok_hosts',
    ]);
  });
});

describe('steps with nothing wired after them (pasted tasks)', () => {
  const nodeId = (n: number) => `01M7EBXJE1AAPH3JC9N9DFQNZ${'ABCDEFGH'[n]}`;
  const task = (n: number, key: string) =>
    `- {id: ${nodeId(n)}, key: ${key}, type: task, title: ${key}}`;
  const wire = (n: number, from: number, port: string, to: number) =>
    `- {id: 01M7EBXJE1AAPH3JC9N9DFQP0${n}, from: {node: ${nodeId(from)}, port: ${port}}, to: {node: ${nodeId(to)}, port: in}}`;
  const flow = (nodes: string[], edges: string[]) =>
    [
      'schema_version: 2',
      'flow: {id: 01M7EBXJE1AAPH3JC9N9DFQNZQ, key: pasted, name: Pasted, version: 1}',
      'nodes:',
      ...nodes,
      'edges:',
      ...edges,
      '',
    ].join('\n');
  const boundaryOf = (text: string, nodes: number[]) => {
    const r = planCommand(
      text,
      { kind: 'extractSubflow', nodes: nodes.map(nodeId), title: 'Work', position: { x: 0, y: 0 } },
      { newId: createIdFactory() },
    );
    const after = parse(r.text) as FlowDocument;
    return buildModel(after).nodes.get(r.created as string)?.node.subflow?.boundary;
  };

  it('the hosts that pass the last one leave by ok_hosts, a failure handler aside', () => {
    const text = flow(
      [task(0, 'one'), task(1, 'two'), task(2, 'tell')],
      [wire(1, 0, 'ok_hosts', 1), wire(2, 1, 'failed_hosts', 2)],
    );
    expect(boundaryOf(text, [0, 1, 2])).toEqual({
      in: nodeId(0),
      outputs: { ok_hosts: [{ node: nodeId(1), port: 'ok_hosts' }] },
    });
  });
});
