// AFD-560: a number stays the one Ansible or a person gave, through every JSON on its way.
import { describe, expect, it } from 'vitest';
import type { FlowDocument } from '../../../src/core/flow/types';
import { summarizeRun } from '../../../src/core/run/events';
import {
  exactJson,
  exactNumber,
  isKept,
  parseExact,
  shownNumbers,
} from '../../../src/core/run/exactNumbers';
import { inputText, launchFields, parseInput, readFields } from '../../../src/core/run/launch';
import { launchVarsJson } from '../../../src/core/run/launchVars';
import { redactLine, secretValues } from '../../../src/core/run/redact';
import { segmentInputs, segmentOutcome } from '../../../src/node/run/segments';

const ID = '664280945037056789';
const flow = (inputs: object) => ({ flow: { inputs } }) as unknown as FlowDocument;
const read = (type: string, text: string) => (parseInput(type, text) as { value: unknown }).value;

describe('numbers JavaScript would change', () => {
  it('are kept, the others stay numbers', () => {
    for (const same of ['0', '-17', '9007199254740991', '1.5', '-0.25', '1.10', '1e-7'])
      expect(typeof exactNumber(same), same).toBe('number');
    for (const kept of ['17.0', ID, `-${ID}`, '1e3', '1e400', '0.0'])
      expect(isKept(exactNumber(kept)), kept).toBe(true);
    expect(exactJson(exactNumber(`00${ID}`))).toBe(ID);
  });

  it('come out of JSON as they went in, beside texts that look like them', () => {
    const json = `{"v":17.0,"id":${ID},"n":[1,1.5,-0.0,NaN,-Infinity],"t":"17.0, \\"${ID}\\" NaN","17.0":"a\\\\"}`;
    const value = parseExact(json);
    expect(exactJson(value)).toBe(json);
    // Through a database, a worker and a copy.
    expect(exactJson(structuredClone(JSON.parse(JSON.stringify(value))))).toBe(json);
    expect(shownNumbers(value)).toMatchObject({
      v: '17.0',
      id: ID,
      n: [1, 1.5, '-0.0', 'NaN', '-Infinity'],
    });
  });
});

describe('over an approval', () => {
  const custom = `{"afd_hostsets":{"g":["sw-01"]},"afd_carried":{"sw-01":{"v":{"version":17.0,"id":${ID},"t":"17.0"}}}}`;
  const events = `{"event":"play"}\n{"event":"stats","custom":${custom}}\n`;
  const doc = flow({ devices: { type: 'host_list' } });

  it('the next part gets what the first one made', () => {
    const out = segmentOutcome({ name: 'start', file: 'x.yml', gate: 'g' } as never, events);
    expect(out.waiting).toBe(true);
    const kept = JSON.parse(JSON.stringify(out.carried));
    const vars = launchVarsJson(doc, segmentInputs({ devices: ['sw-01'] }, kept, 'approved'));
    expect(vars).toContain(`"version":17.0,"id":${ID},"t":{"__ansible_unsafe":"17.0"}`);
  });

  it('also where a secret is taken out of the events', () => {
    const line = events.split('\n')[1] as string;
    expect(redactLine(line, ['nothing-like-it'])).toBe(line);
  });
});

describe('typed at launch', () => {
  const vars = (type: string, text: string) =>
    launchVarsJson(flow({ x: { type } }), { x: read(type, text) });

  it('reaches Ansible as typed', () => {
    expect(vars('integer', ID)).toBe(`{"x":${ID}}`);
    expect(vars('list', `[17.0, ${ID}, 3]`)).toBe(`{"x":[17.0,${ID},3]}`);
    expect(vars('dict', '{"v": 17.0}')).toBe('{"x":{"v":17.0}}');
    expect(vars('dict', `v: 17.0\nid: ${ID}\nn: 3\n17.0: a`)).toBe(
      `{"x":{"17":{"__ansible_unsafe":"a"},"v":17.0,"id":${ID},"n":3}}`,
    );
    expect(read('integer', '12')).toBe(12);
  });

  it('comes back into its field as it was', () => {
    for (const [type, text] of [
      ['integer', ID],
      ['list', '[17.0]'],
      ['dict', `{"id":${ID}}`],
    ] as const) {
      const value = read(type, text);
      expect(inputText(value)).toBe(text);
      const doc = flow({ x: { type } });
      const fields = launchFields(doc, { x: value }, false);
      expect(readFields(fields, {})).toEqual({ inputs: { x: value } });
    }
  });

  it('a secret one is still found in the output', () => {
    expect(secretValues({ pin: read('integer', ID) })).toEqual([ID]);
    expect(secretValues({ pin: read('list', `[${ID}]`) })).toEqual([`[${ID}]`, ID]);
  });
});

it('people read the outputs of a run with their own digits', () => {
  const s = summarizeRun(
    `{"event":"stats","hosts":{},"custom":{"afd_outputs":{"sw-01":{"version":17.0,"n":3}}}}`,
    {},
  );
  expect(s.outputs).toEqual({ 'sw-01': { version: '17.0', n: 3 } });
});
