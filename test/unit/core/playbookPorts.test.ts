// AFD-560: a playbook step sends hosts on by ok_hosts only. A recovery wired to its failed_hosts
// never ran, while validation, the simulator and the Ansible check of scenarios all said it would.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { engineFor } from '../../../src/core/engine/engines';
import { completeIds } from '../../../src/core/flow/completeIds';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { portMenu } from '../../../src/core/flow/portMenu';
import type { FlowDocument } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { checkScenarios } from '../../../src/core/scenario/scenarios';
import { simulateScenario } from '../../../src/core/scenario/simulate';

const flow = (steps: string, edges: string[], more = '') =>
  parse(
    completeIds(
      `schema_version: 2
flow:
  key: change
  name: Change
  version: 1
  inputs: { devices: { type: host_list, required: true, targets: true } }
nodes:
  - { key: start, type: start, title: Start }
${steps}
  - { key: done, type: end, title: Done }
  - { key: rolled, type: end, title: Rolled back, outcome: failed }
edges:
${edges
  .map((e) => {
    const [from, to] = e.split(' -> ') as [string, string];
    const [node, port] = from.split('.');
    return `  - { from: { node: ${node}, port: ${port} }, to: { node: ${to}, port: in } }`;
  })
  .join('\n')}
${more}`,
      createIdFactory(),
    ).text,
  ) as FlowDocument;
const BOOK = '{ kind: playbook, ref: playbooks/change.yml }';
const PING = '{ kind: module, ref: ansible.builtin.ping }';
const change = (extra = '') =>
  `  - { key: change, type: task, title: Change, impl: ${BOOK}${extra} }`;
const recover = `  - { key: recover, type: task, title: Recover, impl: ${PING} }`;
const WIRED = [
  'start.ok_hosts -> change',
  'change.ok_hosts -> done',
  'change.failed_hosts -> recover',
  'recover.ok_hosts -> rolled',
];
const found = (doc: FlowDocument) =>
  validateFlow(doc)
    .findings.filter((f) => f.code === 'playbook-port-unroutable')
    .map((f) => `${f.severity} ${f.port}`);
const idOf = (doc: FlowDocument, key: string) =>
  [...buildModel(doc).nodes.values()].find((n) => n.node.key === key)?.node.id as string;

describe('the ports of a playbook step', () => {
  it('AFS-572: a recovery behind failed_hosts, unreachable, timeout or always is a warning', () => {
    const doc = flow(`${change()}\n${recover}`, WIRED);
    expect(found(doc)).toEqual(['warning failed_hosts']);
    const finding = validateFlow(doc).findings.find((f) => f.code === 'playbook-port-unroutable');
    expect(finding?.message).toMatch(/"Recover" never runs by this wire: the run stops there/);
    // Nightly jobs ran with it: nothing refuses the flow, and its code is made.
    expect(validateFlow(doc).findings.filter((f) => f.severity === 'error')).toEqual([]);
    const made = engineFor(doc).generate(doc, { source: 'change.flow.yaml' });
    expect(made.ok).toBe(true);
    expect(made.files[0]?.text).toContain('playbooks/change.yml');
    for (const port of ['unreachable', 'timeout', 'always'])
      expect(
        found(
          flow(`${change(`, ports: [${port}]`)}\n${recover}`, [
            ...WIRED.slice(0, 2),
            `change.${port} -> recover`,
            'recover.ok_hosts -> rolled',
          ]),
        ),
      ).toEqual([`warning ${port}`]);
    // Never built for any step: its own problem says so.
    expect(
      found(
        flow(`${change(', ports: [cancelled]')}\n${recover}`, [
          ...WIRED.slice(0, 2),
          'change.cancelled -> recover',
          'recover.ok_hosts -> rolled',
        ]),
      ),
    ).toEqual([]);
  });

  it('a wire that only skips work, or only leads to an end, is a warning', () => {
    expect(found(flow(change(), [...WIRED.slice(0, 2), 'change.failed_hosts -> rolled']))).toEqual([
      'warning failed_hosts',
    ]);
    expect(
      found(
        flow(`${change(', ports: [unchanged]')}\n${recover}`, [
          ...WIRED.slice(0, 2),
          'change.unchanged -> recover',
          'recover.ok_hosts -> done',
        ]),
      ),
    ).toEqual(['warning unchanged']);
  });

  it('a failure that leaves a subflow for a recovery is found too', () => {
    const sub = `  - key: stage
    type: subflow
    title: Stage
    subflow:
      nodes:
        - { key: change, type: task, title: Change, impl: ${BOOK} }
      edges: []
      boundary: { in: change, outputs: { ok_hosts: [{ node: change, port: ok_hosts }] } }`;
    const doc = flow(
      `${sub}\n${recover}`,
      WIRED.map((w) => w.replace('change', 'stage')),
    );
    expect(found(doc)).toEqual(['warning failed_hosts']);
  });

  it('says nothing for a module, a role, or a playbook on an inventory_target', () => {
    for (const impl of [PING, '{ kind: role, ref: baseline }'])
      expect(found(flow(`${change().replace(BOOK, impl)}\n${recover}`, WIRED))).toEqual([]);
    const target = change(', settings: { inventory_target: lb }');
    expect(found(flow(`${target}\n${recover}`, WIRED))).toEqual([]);
  });

  it('the open port gives no advice to wire it, and its menu offers no pattern', () => {
    const doc = flow(change(), WIRED.slice(0, 2));
    const open = validateFlow(doc).findings.find((f) => f.code === 'open-fail-port');
    expect(open?.message).toMatch(/no wire can send it on/);
    expect(open?.message).not.toMatch(/Wire a failure pattern/);
    const menu = portMenu(buildModel(doc), { node: idOf(doc, 'change'), port: 'failed_hosts' });
    expect(menu?.items.map((i) => i.kind)).toEqual(['decide']);
  });

  it('the simulator stops the failed host at the step, as the run does', () => {
    const doc = flow(`${change()}\n${recover}`, WIRED);
    const scenario = (h1: string) => ({
      name: 'h1 fails',
      inputs: { devices: ['h1', 'h2'] },
      force: { change: { failed: ['h1'] } },
      expect: { h1, h2: 'done' },
    });
    const wrong = simulateScenario(doc, scenario('rolled'));
    expect(wrong.passed).toBe(false);
    expect(wrong.hosts[0]?.actual).toBe('change.failed_hosts');
    expect(wrong.summary?.nodes[idOf(doc, 'recover')]).toBeUndefined();
    expect(checkScenarios(doc, { scenarios: [scenario('change.failed_hosts')] })).toEqual([]);
    expect(simulateScenario(doc, scenario('change.failed_hosts')).passed).toBe(true);
  });
});
