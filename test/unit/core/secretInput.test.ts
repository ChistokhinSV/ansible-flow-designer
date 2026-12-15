// AFD-442: an input's own `secret` flag decides whether it is a secret; without one, its name
// does. Every place that asked the name now asks the flag first.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentInputs } from '../../../src/core/ai/runTools';
import { surveyFor } from '../../../src/core/awx/survey';
import { INPUT_MARK, recordInputsTask } from '../../../src/core/engine/recordInputs';
import { planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { flowInputUse } from '../../../src/core/flow/origin';
import { fieldSecret, flowInputSecret } from '../../../src/core/flow/secretInput';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { splitInputs } from '../../../src/core/run/command';
import { launchFields } from '../../../src/core/run/launch';

const REPO = join(__dirname, '../../..');
const DATA = readFileSync(join(REPO, 'test/fixtures/engine/data-passing.flow.yaml'), 'utf8');
const base = parseFlow(DATA).doc as FlowDocument;

/** The data-passing flow with three inputs: a name that looks secret, said not to be; a plain name, said to be; one left to its name. */
function flagged(): FlowDocument {
  const doc = structuredClone(base);
  doc.flow.inputs = {
    ...doc.flow.inputs,
    api_token_ttl: { type: 'integer', default: 300, secret: false },
    device_pin: { type: 'string', required: true, secret: true },
    enable_secret: { type: 'string', required: true },
  };
  return doc;
}

describe('AFD-442: the secret flag of an input', () => {
  it('the flag wins over the name; without one the name decides', () => {
    const doc = flagged();
    expect(flowInputSecret(doc, 'api_token_ttl')).toBe(false);
    expect(flowInputSecret(doc, 'device_pin')).toBe(true);
    expect(flowInputSecret(doc, 'enable_secret')).toBe(true);
    // Not declared: by its looks, as before.
    expect(flowInputSecret(doc, 'other_password')).toBe(true);
    expect(fieldSecret('timezone', undefined)).toBe(false);
  });

  it('the launch dialog shows a secret-looking input said to be plain, and hides one said to be secret', () => {
    const by = Object.fromEntries(
      launchFields(flagged(), { device_pin: '4711', api_token_ttl: 60 }, true).map((f) => [
        f.name,
        f,
      ]),
    );
    expect(by.api_token_ttl).toMatchObject({ secret: false, text: '60' });
    // A remembered value of a secret is never put in the field.
    expect(by.device_pin).toMatchObject({ secret: true, text: '' });
    expect(by.enable_secret).toMatchObject({ secret: true, text: '' });
  });

  it('a run keeps the flagged secret out of its vars file, and the plain one in it', () => {
    const doc = flagged();
    const given = { api_token_ttl: 60, device_pin: '4711', enable_secret: 's', timezone: 'UTC' };
    expect(splitInputs(given, (name) => flowInputSecret(doc, name))).toEqual({
      plain: { api_token_ttl: 60, timezone: 'UTC' },
      secret: { device_pin: '4711', enable_secret: 's' },
    });
    // No flow at hand: by name, as before.
    expect(Object.keys(splitInputs(given).secret)).toEqual(['api_token_ttl', 'enable_secret']);
  });

  it('the tools take the plain one and refuse the flagged secret, also when it is needed', () => {
    const doc = flagged();
    const got = agentInputs(doc, { api_token_ttl: 60, device_pin: '4711' });
    expect(got.inputs).toMatchObject({ api_token_ttl: 60 });
    expect(got.inputs).not.toHaveProperty('device_pin');
    expect(got.problems.join(' ')).toMatch(/device_pin is secret: secrets never pass through/);
    expect(agentInputs(doc, {}).secretNeeded).toEqual(['device_pin', 'enable_secret']);
    // A name that looks secret and is not an input of the flow is still refused.
    expect(agentInputs(doc, { admin_password: 'x' }).problems.join(' ')).toMatch(
      /admin_password is secret/,
    );
  });

  it('the AWX survey asks the flagged secret as a password and the plain one as a number', () => {
    const by = Object.fromEntries(surveyFor(flagged()).spec.map((q) => [q.variable, q.type]));
    expect(by.device_pin).toBe('password');
    expect(by.enable_secret).toBe('password');
    expect(by.api_token_ttl).toBe('integer');
  });

  it('a step input follows its own flag and the flag of the flow input it reads', () => {
    const doc = flagged();
    const step = doc.nodes.find((n) => n.type === 'task') as FlowNode;
    step.inputs = {
      // Reads the flagged flow secret under a harmless name: the chain makes it secret.
      pin: { type: 'string', from: 'flow.device_pin' },
      // A secret-looking name said to be plain, fed by the plain flow input.
      api_token_ttl: { type: 'integer', from: 'flow.api_token_ttl', secret: false },
      // A plain name said to be secret.
      door_code: { type: 'string', default: '1234', secret: true },
    };
    const model = buildModel(doc);
    const task = recordInputsTask(model, step) as Record<string, Record<string, string>>;
    const fact = String(task['ansible.builtin.set_fact']?.afd_inputs);
    expect(fact).toContain(`'pin': '${INPUT_MARK.secret}'`);
    expect(fact).toContain(`'door_code': '${INPUT_MARK.secret}'`);
    expect(fact).not.toContain(`'api_token_ttl': '${INPUT_MARK.secret}'`);
    expect(fact).toContain('afd_vault(api_token_ttl)');
    expect(flowInputUse(model, 'device_pin').secret).toBe(true);
    expect(flowInputUse(model, 'device_pin').default).toBeUndefined();
    expect(flowInputUse(model, 'api_token_ttl')).toMatchObject({ secret: false, default: '300' });
  });

  it('the editor writes the flag, false too, and the flow stays valid', () => {
    const set = (text: string, name: string, secret: boolean | undefined) =>
      planCommand(
        text,
        {
          kind: 'setContractField',
          target: 'flow',
          side: 'inputs',
          name,
          field: { type: 'string', ...(secret === undefined ? {} : { secret }) },
        },
        { newId: createIdFactory() },
      ).text;
    let text = set(DATA, 'sort_key', false);
    text = set(text, 'door_code', true);
    const doc = parseFlow(text).doc as FlowDocument;
    expect(doc.flow.inputs?.sort_key).toEqual({ type: 'string', secret: false });
    expect(doc.flow.inputs?.door_code).toEqual({ type: 'string', secret: true });
    expect(validateFlow(doc).findings.filter((f) => f.severity === 'error')).toEqual([]);
    // Back to the name's own answer: the flag goes.
    expect(parseFlow(set(text, 'sort_key', undefined)).doc?.flow.inputs?.sort_key).toEqual({
      type: 'string',
    });
  });
});
