// AFD-582: the merge driver of rc.12 stopped at a flow one side had upgraded and left the other
// side's file. Finish merge then took it, without the upgrade and the edits beside it.
import { describe, expect, it } from 'vitest';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { mergeFlows } from '../../../src/core/flow/merge';
import type { FlowDocument } from '../../../src/core/flow/types';
import type { MergeState } from '../../../src/node/flowMerge';
import { withChoice } from '../../../src/node/mergeChoice';
import { missingChanges, withMissing } from '../../../src/node/mergeMissing';
import { readExample } from './helpers';

const BASE = readExample('edge-baseline.flow.yaml');
const docOf = (text: string) => parseFlow(text).doc as FlowDocument;
const [, first, second, third] = docOf(BASE).nodes;
const edit = (text: string, ...cmds: FlowCommand[]) =>
  cmds.reduce((t, cmd) => planCommand(t, cmd, { newId: createIdFactory() }).text, text);
const titled = (n: typeof first, title: string): FlowCommand => ({
  kind: 'updateNode',
  id: n?.id as string,
  patch: { title },
});
const upgrade: FlowCommand = { kind: 'upgradeFormat' };
const titles = (text: string) => docOf(text).nodes.map((n) => n.title);
const waits = (ours: string, theirs: string): MergeState => ({
  file: 'flows/edge.flow.yaml',
  at: '2026-12-31T00:00:00Z',
  base: BASE,
  ours,
  theirs,
  choices: {},
});

describe('a merge an older driver left with one side only', () => {
  const dana = edit(BASE, titled(first, 'Dana checks'));
  const lee = edit(BASE, upgrade, titled(second, 'Lee backs up'));

  it('names what is not in the flow, and puts it in', () => {
    const state = waits(dana, lee);
    expect(missingChanges(state, dana)).toEqual([
      "The flow's format: 2",
      expect.stringContaining('Lee backs up: Title'),
    ]);
    const put = withMissing(state, dana) as { text: string };
    expect(titles(put.text)).toEqual(expect.arrayContaining(['Dana checks', 'Lee backs up']));
    expect(docOf(put.text).schema_version).toBe(2);
    expect(missingChanges(state, put.text)).toEqual([]);
  });

  it('the other way round: the upgraded side is in the file', () => {
    const state = waits(lee, dana);
    expect(missingChanges(state, lee)).toEqual([expect.stringContaining('Dana checks: Title')]);
    const put = withMissing(state, lee) as { text: string };
    expect(titles(put.text)).toEqual(expect.arrayContaining(['Dana checks', 'Lee backs up']));
  });

  it('keeps what was written by hand since', () => {
    const state = waits(dana, lee);
    const hand = edit(dana, titled(second, 'By hand'), titled(third, 'Also by hand'));
    const put = withMissing(state, hand) as { text: string };
    expect(titles(put.text)).toEqual(
      expect.arrayContaining(['Dana checks', 'By hand', 'Also by hand']),
    );
  });

  it('a step the other side added or took away counts too', () => {
    const removed = edit(BASE, upgrade, { kind: 'deleteNodes', ids: [third?.id as string] });
    const state = waits(dana, removed);
    expect(missingChanges(state, dana).join('\n')).toContain('the step (removed)');
    const put = withMissing(state, dana) as { text: string };
    expect(docOf(put.text).nodes.some((n) => n.id === third?.id)).toBe(false);
  });

  it('a clash beside it, chosen: the rest is still missing', () => {
    const state = waits(
      edit(BASE, titled(first, 'Dana checks')),
      edit(BASE, upgrade, titled(first, 'Lee checks'), titled(second, 'Lee backs up')),
    );
    const [clash] = mergeFlows(docOf(BASE), docOf(state.ours), docOf(state.theirs)).conflicts;
    const id = clash?.id as string;
    const taken = withChoice(state, id, 'theirs', state.ours) as { text: string };
    const chosen: MergeState = { ...state, choices: { [id]: 'theirs' } };
    expect(titles(taken.text)).toContain('Lee checks');
    expect(missingChanges(chosen, taken.text).join('\n')).toContain('Lee backs up');
    const put = withMissing(chosen, taken.text) as { text: string };
    expect(titles(put.text)).toEqual(expect.arrayContaining(['Lee checks', 'Lee backs up']));
  });

  it("two sides in one format: today's driver wrote the file, and a person may take things out", () => {
    const state = waits(dana, edit(BASE, titled(second, 'Lee backs up')));
    expect(missingChanges(state, dana)).toEqual([]);
  });
});
