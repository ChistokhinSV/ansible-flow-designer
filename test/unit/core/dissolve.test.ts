// AFD-558: what the steps of a subflow took from it goes with them when it is dissolved: the values
// of its inputs, its Inventory target and privilege, its switch. What cannot go with them is said.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { inputVars } from '../../../src/core/engine/binding';
import { effectiveTargets } from '../../../src/core/engine/targets';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { readExample } from './helpers';

const newId = createIdFactory();
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, { newId });
const doc = (text: string) => parse(text) as FlowDocument;
const BASE = run(readExample('edge-baseline.flow.yaml'), { kind: 'upgradeFormat' }).text;
const STEP = doc(BASE).nodes.find((n) => n.type === 'task') as FlowNode;
const step = (text: string) => buildModel(doc(text)).nodes.get(STEP.id)?.node as FlowNode;

/** One step grouped into a subflow; the subflow and the step as given. */
function grouped(sub: Record<string, unknown>, inner: Record<string, unknown> = {}) {
  const r = run(BASE, { kind: 'extractSubflow', nodes: [STEP.id], title: 'Pre' } as FlowCommand);
  const id = r.created as string;
  const patched = run(r.text, { kind: 'updateNode', id: STEP.id, patch: inner } as FlowCommand);
  return {
    id,
    text: run(patched.text, { kind: 'updateNode', id, patch: sub } as FlowCommand).text,
  };
}
const dissolve = (g: { id: string; text: string }) =>
  run(g.text, { kind: 'dissolveSubflow', id: g.id });
const vars = (text: string) => {
  const model = buildModel(doc(text));
  const entry = model.nodes.get(STEP.id);
  return inputVars(model, entry?.level as string, entry?.node as FlowNode);
};

describe('Dissolve Subflow keeps what its steps had from it (AFD-558)', () => {
  it('the value of an input reaches the step it was read by', () => {
    const g = grouped(
      {
        inputs: {
          ver: { type: 'string', default: '2.0' },
          target: { type: 'string', default: 'a' },
        },
      },
      {
        inputs: {
          ver: { type: 'string', from: 'pre.ver' },
          image: { type: 'string', from: 'pre.target' },
        },
      },
    );
    expect(vars(g.text)).toEqual({
      ver: "{{ hostvars[inventory_hostname]['ver'] | default('2.0') }}",
      image: "{{ target | default('a') }}",
    });
    const r = dissolve(g);
    // The same variables, so a variable of the host still goes before the default.
    expect(vars(r.text)).toEqual(vars(g.text));
    expect(step(r.text).inputs?.image?.from).toBeUndefined();
    expect(createSchemaValidator()(doc(r.text))).toEqual([]);
  });

  it('its Inventory target and privilege go to the steps that have none of their own', () => {
    const settings = { inventory_target: 'edge', become: true, become_user: 'ops' };
    const r = dissolve(grouped({ settings }));
    expect(step(r.text).settings).toMatchObject(settings);
    expect(effectiveTargets(buildModel(doc(r.text))).get(STEP.id)).toBeDefined();
    const own = dissolve(grouped({ settings }, { settings: { inventory_target: 'core' } }));
    expect(step(own.text).settings).toMatchObject({ inventory_target: 'core', become: true });
  });

  it('the steps of a switched off subflow stay off', () => {
    expect(step(dissolve(grouped({ disabled: true })).text).disabled).toBe(true);
  });

  it('says what goes with the subflow', () => {
    const r = dissolve(grouped({ settings: { rolling: 2 }, purpose: 'rollback' }));
    expect(r.say?.join(' ')).toMatch(/rolling 2/);
    expect(r.say?.join(' ')).toMatch(/purpose rollback/);
    expect(dissolve(grouped({})).say).toBeUndefined();
  });
});
