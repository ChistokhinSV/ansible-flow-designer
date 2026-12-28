// R3T1-2: a number the flow file writes as 17.0 is 17 in a run, and the maker is told.
import { describe, expect, it } from 'vitest';
import { parseFlow } from '../../../src/core/flow/document';
import type { FlowDocument } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';

const flow = (input: string, params: string) => {
  const { doc } = parseFlow(`version: 2
flow:
  key: upgrade
  name: Upgrade
  inputs:
    release:
      ${input}
nodes:
  - key: put
    type: task
    title: Put image
    impl:
      kind: module
      ref: ansible.builtin.debug
      params:
        ${params}
`);
  return doc as FlowDocument;
};
const found = (doc: FlowDocument) =>
  validateFlow(doc).findings.filter((f) => f.code === 'number-changes');

describe('numbers written with a point', () => {
  it('are a warning where the flow holds another number', () => {
    const [f, ...more] = found(flow('type: any', 'msg: {versions: [1.5, 17.0]}'));
    expect(more).toEqual([]);
    expect(f?.message).toContain('is written 17.0, and a run gets the number 17.');
    expect(f?.path.slice(-3)).toEqual(['msg', 'versions', 1]);
  });

  it('are fine where they are the same number, a text or quoted', () => {
    expect(found(flow('type: any', 'msg: [1.5, 17, "17.0", v17.0]'))).toEqual([]);
  });

  it('in the default of a text input are the text they are', () => {
    const doc = flow('{type: string, default: 17.0}', 'msg: a');
    expect(doc.flow.inputs?.release?.default).toBe('17.0');
    expect(found(doc)).toEqual([]);
  });
});
