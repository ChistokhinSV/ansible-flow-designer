// AFD-287: a fact an earlier step sets with set_fact is a value like an output: the @ list offers
// it, the unknown-variable warning names the step and the Data lens shows the read; useFact
// declares it on both steps in one edit, and then the read is a plain data wire.
import { describe, expect, it } from 'vitest';
import { refChoices } from '../../../src/core/catalog/draft';
import { planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import type { FlowDocument } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { dataLens } from '../../../src/core/lens/data';
import { problemFix } from '../../../src/core/view/nodeProblems';

const FLOW = `schema_version: 2
flow:
  id: 01M7EBXJE1AAPH3JC9N9DFQNZQ
  key: var-test
  name: Var test
  version: 2
  inputs:
    devices: {type: host_list, required: true, targets: true}
nodes:
- {id: 01M7EBXJE1AAPH3JC9N9DFQNZR, key: start, type: start, title: Start}
- {id: 01M7EBXJE1AAPH3JC9N9DFQNZS, key: done, type: end, title: Done, outcome: success}
- id: 01M7EBXZ53GR37Y183S60BEQW8
  key: save-var
  type: task
  title: Save var
  impl:
    kind: module
    ref: ansible.builtin.set_fact
    params:
      test_message: hello
- id: 01M7EBY77C4ZK1956FTF8HC09Q
  key: debug
  type: task
  title: Show var
  impl:
    kind: module
    ref: ansible.builtin.debug
    params:
      msg: '{{ test_message }}'
edges:
- {id: 01M7EBXJE1AAPH3JC9N9DFQNZT, from: {node: 01M7EBXJE1AAPH3JC9N9DFQNZR, port: ok_hosts}, to: {node: 01M7EBXZ53GR37Y183S60BEQW8, port: in}}
- {id: 01M7EBXZ553ZN9RA76XVVPPT6T, from: {node: 01M7EBXZ53GR37Y183S60BEQW8, port: ok_hosts}, to: {node: 01M7EBY77C4ZK1956FTF8HC09Q, port: in}}
- {id: 01M7EBY77EDCYNY64BM5V1SKSN, from: {node: 01M7EBY77C4ZK1956FTF8HC09Q, port: ok_hosts}, to: {node: 01M7EBXJE1AAPH3JC9N9DFQNZS, port: in}}
`;
const SAVE = '01M7EBXZ53GR37Y183S60BEQW8';
const SHOW = '01M7EBY77C4ZK1956FTF8HC09Q';
const doc = (text: string) => parseFlow(text).doc as FlowDocument;
const unknown = (d: FlowDocument) =>
  validateFlow(d).findings.filter((f) => f.code === 'binding-unknown-var');

describe('facts as data (AFD-287)', () => {
  it('the @ list offers the fact, and choosing it makes it an output there', () => {
    const d = doc(FLOW);
    const show = d.nodes.find((n) => n.id === SHOW) as FlowDocument['nodes'][number];
    const fact = refChoices(buildModel(d), show).find((c) => c.name === 'test_message');
    expect(fact).toMatchObject({
      label: 'save-var.test_message',
      detail: 'fact set by "Save var" · makes it an output there',
      field: { type: 'any', from: 'save-var.test_message' },
      expose: { node: SAVE, output: 'test_message', field: { type: 'any' } },
    });
  });

  it('the warning names the step that sets it; the Data lens shows the read with the fix', () => {
    const d = doc(FLOW);
    expect(unknown(d)[0]?.message).toContain('"Save var" sets it (set_fact)');
    const lens = dataLens(d);
    expect(lens.dataWires).toEqual([
      expect.objectContaining({
        from: SAVE,
        to: SHOW,
        undeclared: true,
        label: 'test_message (not declared)',
      }),
    ]);
    const finding = lens.findings.find((f) => f.id === `data:undeclared:${SHOW}.test_message`);
    expect(finding?.fixes[0]).toEqual({
      label: 'Use test_message as an Input',
      command: { kind: 'useFact', reader: SHOW, setter: SAVE, name: 'test_message' },
    });
  });

  it('useFact declares it on both steps in one edit; then the read is a plain data wire', () => {
    const plan = planCommand(
      FLOW,
      { kind: 'useFact', reader: SHOW, setter: SAVE, name: 'test_message' },
      { newId: createIdFactory() },
    );
    const d = doc(plan.text);
    expect(d.nodes.find((n) => n.id === SAVE)?.outputs).toEqual({ test_message: { type: 'any' } });
    expect(d.nodes.find((n) => n.id === SHOW)?.inputs).toEqual({
      test_message: { type: 'any', from: 'save-var.test_message' },
    });
    expect(unknown(d)).toEqual([]);
    const lens = dataLens(d);
    expect(lens.dataWires).toEqual([
      expect.objectContaining({ from: SAVE, to: SHOW, label: 'test_message' }),
    ]);
    expect(lens.findings.some((f) => f.id.startsWith('data:undeclared:'))).toBe(false);
    // Again: nothing more to do.
    expect(
      planCommand(
        plan.text,
        { kind: 'useFact', reader: SHOW, setter: SAVE, name: 'test_message' },
        { newId: createIdFactory() },
      ).text,
    ).toBe(plan.text);
  });
});

// AFD-308: the fact set inside an earlier subflow (a library copy, say), exported or not.
const SUB = '01M7EBXZ53GR37Y183S60BEQW9';
const inSubflow = (outputs: string) => `schema_version: 2
flow:
  id: 01M7EBXJE1AAPH3JC9N9DFQNZQ
  key: var-test
  name: Var test
  version: 2
  inputs:
    devices: {type: host_list, required: true, targets: true}
nodes:
- {id: 01M7EBXJE1AAPH3JC9N9DFQNZR, key: start, type: start, title: Start}
- {id: 01M7EBXJE1AAPH3JC9N9DFQNZS, key: done, type: end, title: Done, outcome: success}
- id: ${SUB}
  key: two-facts
  type: subflow
  title: 2 facts
${outputs}  subflow:
    nodes:
    - {id: 01M7EBXJE1AAPH3JC9N9DFQNZA, key: start, type: start, title: Start}
    - {id: 01M7EBXJE1AAPH3JC9N9DFQNZB, key: done, type: end, title: Done, outcome: success}
    - id: ${SAVE}
      key: save-var
      type: task
      title: Save var
      impl:
        kind: module
        ref: ansible.builtin.set_fact
        params:
          test_message: hello
${outputs ? `      outputs:\n        test_message: {type: any}\n` : ''}    edges:
    - {id: 01M7EBXJE1AAPH3JC9N9DFQNZC, from: {node: 01M7EBXJE1AAPH3JC9N9DFQNZA, port: ok_hosts}, to: {node: ${SAVE}, port: in}}
    - {id: 01M7EBXJE1AAPH3JC9N9DFQNZD, from: {node: ${SAVE}, port: ok_hosts}, to: {node: 01M7EBXJE1AAPH3JC9N9DFQNZB, port: in}}
- id: ${SHOW}
  key: debug
  type: task
  title: Show var
  impl:
    kind: module
    ref: ansible.builtin.debug
    params:
      msg: '{{ test_message }}'
edges:
- {id: 01M7EBXJE1AAPH3JC9N9DFQNZT, from: {node: 01M7EBXJE1AAPH3JC9N9DFQNZR, port: ok_hosts}, to: {node: ${SUB}, port: in}}
- {id: 01M7EBXZ553ZN9RA76XVVPPT6T, from: {node: ${SUB}, port: ok_hosts}, to: {node: ${SHOW}, port: in}}
- {id: 01M7EBY77EDCYNY64BM5V1SKSN, from: {node: ${SHOW}, port: ok_hosts}, to: {node: 01M7EBXJE1AAPH3JC9N9DFQNZS, port: in}}
`;

describe('a fact from an earlier subflow in the Data lens (AFD-308)', () => {
  it('an output of the subflow: the read is drawn from it, and the fix adds the input', () => {
    const text = inSubflow(
      '  outputs:\n    test_message: {type: any, from: save-var.test_message}\n',
    );
    const lens = dataLens(doc(text));
    expect(lens.dataWires).toEqual([
      expect.objectContaining({ from: SUB, to: SHOW, undeclared: true }),
    ]);
    const fix = lens.findings.find((f) => f.id === `data:undeclared:${SHOW}.test_message`)
      ?.fixes[0];
    expect(fix?.label).toBe('Use test_message as an Input');
    const command = (fix as { command: Parameters<typeof planCommand>[1] }).command;
    const after = doc(planCommand(text, command, { newId: createIdFactory() }).text);
    expect(after.nodes.find((n) => n.id === SHOW)?.inputs).toEqual({
      test_message: { type: 'any', from: 'two-facts.test_message' },
    });
    expect(dataLens(after).findings.some((f) => f.id.startsWith('data:undeclared:'))).toBe(false);
  });

  it('set inside the subflow and not exported: still drawn, and said where it is set', () => {
    const lens = dataLens(doc(inSubflow('')));
    expect(lens.dataWires).toEqual([
      expect.objectContaining({ from: SUB, to: SHOW, undeclared: true }),
    ]);
    expect(
      lens.findings.find((f) => f.id === `data:undeclared:${SHOW}.test_message`)?.detail,
    ).toContain('Save var, inside 2 facts, sets test_message');
  });
});

describe('a fact inside an earlier subflow, where a value is looked for', () => {
  it('the @ list and Add from offer it, and choosing it lifts it', () => {
    const d = doc(inSubflow(''));
    const show = d.nodes.find((n) => n.id === SHOW) as FlowDocument['nodes'][number];
    expect(refChoices(buildModel(d), show).find((c) => c.name === 'test_message')).toMatchObject({
      label: 'two-facts/save-var.test_message',
      detail: 'fact set by "Save var" inside "2 facts" · lifts it to two-facts',
      expose: { node: SAVE, output: 'test_message' },
    });
  });

  it('an approval whose message reads it warns, with Add as input', () => {
    const text = inSubflow('').replace(
      / {2}type: task\n {2}title: Show var\n {2}impl:[\s\S]*?test_message \}\}'\n/,
      "  type: approval\n  title: Show var\n  approval:\n    message: 'Reboot {{ test_message }}?'\n",
    );
    const templates = (d: FlowDocument) =>
      validateFlow(d).findings.filter((f) => f.code === 'template-unknown-var');
    const [finding, ...more] = templates(doc(text));
    expect(more).toEqual([]);
    expect(finding).toMatchObject({ node: SHOW, subject: 'test_message', severity: 'warning' });
    const fix = problemFix(buildModel(doc(text)), finding as never);
    const after = doc(planCommand(text, fix?.command as never, { newId: createIdFactory() }).text);
    expect(after.nodes.find((n) => n.id === SHOW)?.inputs).toEqual({
      test_message: { type: 'any', from: 'two-facts.test_message' },
    });
    expect(templates(after)).toEqual([]);
  });
});

describe('an end whose summary reads a value of each host', () => {
  const summary = (body: string, inputs = '') =>
    validateFlow(
      doc(
        FLOW.replace(
          'title: Done, outcome: success}',
          `title: Done, outcome: success, ${inputs}summary: ${JSON.stringify(body)}}`,
        ),
      ),
    )
      .findings.filter((f) => f.code === 'template-unknown-var')
      .map((f) => `${f.severity} ${f.subject}`);
  const LOOP = '{% for h, has in afd_each.items() %}{{ h }}: {{ has.os_version }}{% endfor %}';

  it('a field that is no input is said; the input, and the loop names, are not', () => {
    expect(summary(LOOP)).toEqual(['warning os_version']);
    expect(summary("{{ afd_each[afd_hosts[0]]['os_version'] }}")).toEqual(['warning os_version']);
    expect(summary('{{ afd_hosts | join(", ") }} {{ afd_each.items() | length }}')).toEqual([]);
    expect(
      summary(LOOP, 'inputs: {os_version: {type: any, from: save-var.test_message}}, '),
    ).toEqual([]);
  });
});

describe('Add as input for a fact set inside an earlier subflow (AFD-343)', () => {
  it('one click: the step inside outputs it, the subflow lifts it, the reader reads the subflow', () => {
    const text = inSubflow('');
    const finding = unknown(doc(text)).find((f) => f.node === SHOW);
    if (!finding) throw new Error('no unknown-variable finding');
    expect(finding.brief).toBe(
      'Uses test_message, which is not an input. "Save var" inside "2 facts" sets it.',
    );
    const fix = problemFix(buildModel(doc(text)), finding);
    expect(fix?.command).toEqual({
      kind: 'useFact',
      reader: SHOW,
      setter: SAVE,
      name: 'test_message',
    });
    const after = doc(planCommand(text, fix?.command as never, { newId: createIdFactory() }).text);
    expect(after.nodes.find((n) => n.id === SHOW)?.inputs).toEqual({
      test_message: { type: 'any', from: 'two-facts.test_message' },
    });
    expect(unknown(after).filter((f) => f.node === SHOW)).toEqual([]);
  });
});

// AFD-443: `{{ ver.stdout }}` typed by hand, where an earlier step registers `ver`: the problem's
// fix does what choosing the result in the @ list does.
const REGISTERED = FLOW.replace(
  `    ref: ansible.builtin.set_fact
    params:
      test_message: hello`,
  `    ref: ansible.builtin.command
    register: ver
    params:
      cmd: show version`,
).replace("msg: '{{ test_message }}'", "msg: '{{ ver.stdout }}'");

describe('a registered result typed by hand (AFD-443)', () => {
  it('Wire it makes the result an output there and an input here; the problem is gone', () => {
    const d = doc(REGISTERED);
    const finding = unknown(d).find((f) => f.subject === 'ver');
    expect(finding?.severity).toBe('warning');
    const fix = problemFix(buildModel(d), finding as NonNullable<typeof finding>);
    expect(fix).toMatchObject({
      label: 'Wire it',
      command: { kind: 'useFact', reader: SHOW, setter: SAVE, name: 'ver' },
    });
    const plan = planCommand(REGISTERED, fix?.command as never, { newId: createIdFactory() });
    const after = doc(plan.text);
    expect(after.nodes.find((n) => n.id === SAVE)?.outputs).toEqual({
      ver: { type: 'dict', from: 'impl.register' },
    });
    expect(after.nodes.find((n) => n.id === SHOW)?.inputs).toEqual({
      ver: { type: 'dict', from: 'save-var.ver' },
    });
    expect(unknown(after)).toEqual([]);
    expect(validateFlow(after).findings.filter((f) => f.severity === 'error')).toEqual([]);
    // The same wiring the @ list makes.
    const show = d.nodes.find((n) => n.id === SHOW) as FlowDocument['nodes'][number];
    const choice = refChoices(buildModel(d), show).find((c) => c.label === 'save-var.ver');
    expect(choice).toMatchObject({
      field: { type: 'dict', from: 'save-var.ver' },
      expose: { node: SAVE, output: 'ver' },
    });
  });

  it('a name no step registers is still marked as set outside the flow', () => {
    const d = doc(REGISTERED.replace('{{ ver.stdout }}', '{{ other.stdout }}'));
    const finding = unknown(d).find((f) => f.subject === 'other');
    expect(problemFix(buildModel(d), finding as NonNullable<typeof finding>)).toMatchObject({
      label: 'Add as input',
      command: { kind: 'addOutsideInput', name: 'other' },
    });
  });
});
