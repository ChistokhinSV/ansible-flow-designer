// AFD-561: Mine or Theirs changes what belongs to its conflict, and nothing a person wrote since.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { MergeSide } from '../../../src/core/flow/merge';
import { buildModel } from '../../../src/core/flow/model';
import type { FlowDocument } from '../../../src/core/flow/types';
import { type MergeState, mergeFlowTexts, notAsChosen } from '../../../src/node/flowMerge';
import { withChoice } from '../../../src/node/mergeChoice';
import { readExample } from './helpers';

const ctx = { newId: createIdFactory() };
const BASE = readExample('edge-baseline.flow.yaml');
const model = (text: string) => buildModel(parse(text) as FlowDocument);
const idOf = (key: string, text = BASE) =>
  [...model(text).nodes.values()].find((e) => e.node.key === key)?.node.id as string;
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, ctx).text;
const patch = (text: string, key: string, p: Record<string, unknown>) =>
  run(text, { kind: 'updateNode', id: idOf(key, text), patch: p } as FlowCommand);
const retitle = (text: string, key: string, title: string) => patch(text, key, { title });
const nodeOf = (text: string, key: string) =>
  [...model(text).nodes.values()].find((e) => e.node.key === key)?.node;

/** A merge as the driver leaves it, and a person who chooses and edits. */
function merging(ours: string, theirs: string) {
  const state: MergeState = { file: 'a', base: BASE, ours, theirs, choices: {}, at: '' };
  const first = mergeFlowTexts(BASE, ours, theirs);
  if (first.kind !== 'merged') throw new Error(first.why);
  const id = (label: string) =>
    first.merge.conflicts.find((c) => c.label.includes(label))?.id as string;
  return {
    state,
    text: first.text,
    id,
    /** The choice as made: the text it gives, unless it asks (`edits`) and the person cancels. */
    pick(label: string, side: MergeSide, text: string) {
      const c = withChoice(state, id(label), side, text);
      if ('refused' in c) throw new Error(c.refused);
      if (!c.edits.length) state.choices = { ...state.choices, [id(label)]: side };
      return c;
    },
  };
}

const ours = retitle(retitle(BASE, 'validate', 'Validate mine'), 'rollback', 'Roll back mine');
const theirs = retitle(
  retitle(BASE, 'validate', 'Validate theirs'),
  'rollback',
  'Roll back theirs',
).replace('  title: Validate theirs\n', '  title: Validate theirs # as the runbook says\n');

describe('a choice in a merge keeps what was written since (AFD-561)', () => {
  it('a step renamed, one added, a wire, a place and a comment by hand all stay', () => {
    const m = merging(ours, theirs);
    let text = m.pick('Validate mine', 'theirs', m.text).text;
    expect(text).toContain('title: Validate theirs # as the runbook says\n');
    text = retitle(text, 'backup-config', 'Two by hand');
    const from = idOf('backup-config');
    text = run(text, { kind: 'moveNodes', positions: { [from]: { x: 4321, y: 77 } } });
    text = run(text, {
      kind: 'addNode',
      type: 'task',
      connectFrom: { node: idOf('rollback', text), port: 'always' },
      title: 'Added by hand',
      position: { x: 0, y: 900 },
    });
    text = text.replace('  title: Two by hand\n', '  title: Two by hand # and said so\n');
    for (const side of ['theirs', 'ours'] as const) {
      const c = m.pick('Roll back mine', side, text);
      expect(c.edits).toEqual([]);
      text = c.text;
      expect(text).toContain(`title: Roll back ${side === 'ours' ? 'mine' : 'theirs'}\n`);
      for (const kept of ['Two by hand # and said so', 'title: Added by hand', 'x: 4321'])
        expect(text).toContain(kept);
      expect(text).toContain('Validate theirs # as the runbook says');
      expect(notAsChosen(m.state, text)).toEqual([]);
    }
  });

  it('nothing edited: the file is the merge as chosen, byte for byte, and back again', () => {
    const m = merging(ours, theirs);
    const { text } = m.pick('Validate mine', 'theirs', m.text);
    const whole = mergeFlowTexts(BASE, ours, theirs, m.state.choices);
    expect(whole.kind === 'merged' && whole.text).toBe(text);
    expect(m.pick('Validate mine', 'ours', text).text).toBe(m.text);
  });

  it('asks where the choice replaces what was written there, and only then', () => {
    const m = merging(ours, theirs);
    const text = retitle(m.text, 'validate', 'Validate by hand');
    // Also the side that is chosen already: it puts its own value back.
    for (const side of ['ours', 'theirs'] as const)
      expect(m.pick('Validate mine', side, text).edits).toEqual(['Validate by hand: Title']);
    expect(m.pick('Roll back mine', 'theirs', text)).toMatchObject({ edits: [] });
  });

  it('asks before a removed step takes an edit or a comment in it along', () => {
    const gone = run(BASE, { kind: 'deleteNodes', ids: [idOf('backup-config')] });
    const m = merging(patch(BASE, 'backup-config', { intent: 'Mine' }), gone);
    const label = 'Backup config';
    expect(m.pick(label, 'theirs', m.text).edits).toEqual([]);
    m.state.choices = {};
    const edited = patch(m.text, 'backup-config', { settings: { timeout: '4m' } }).replace(
      '  title: Backup config\n',
      '  title: Backup config # ask Dana first\n',
    );
    const { edits } = m.pick(label, 'theirs', edited);
    expect(edits.join('\n')).toMatch(/Backup config: Settings \(timeout\)/);
    expect(edits.join('\n')).toMatch(/Comment: .*# ask Dana first/);
  });

  it('after an undo the same side can be chosen again, and another choice does not redo it', () => {
    const m = merging(ours, theirs);
    m.pick('Validate mine', 'theirs', m.text);
    // Undone: the text is as before, the choice still says theirs.
    const other = m.pick('Roll back mine', 'theirs', m.text).text;
    expect(nodeOf(other, 'validate')?.title).toBe('Validate mine');
    expect(notAsChosen(m.state, other)).toEqual(['Validate mine: Title']);
    const again = m.pick('Validate mine', 'theirs', other).text;
    expect(nodeOf(again, 'validate')?.title).toBe('Validate theirs');
    expect(notAsChosen(m.state, again)).toEqual([]);
  });

  it('a file with other line ends, and one an earlier driver wrote, keep what they have', () => {
    const m = merging(ours, theirs);
    const text = m.text.replaceAll('\n', '\r\n').replace('# Example', '# Our example');
    const c = m.pick('Validate mine', 'theirs', text);
    expect(c.edits).toEqual([]);
    expect(c.text).toBe(text.replace('title: Validate mine #', 'title: Validate theirs #'));
  });

  it('changes nothing while the YAML does not read', () => {
    const m = merging(ours, theirs);
    expect(withChoice(m.state, m.id('Validate mine'), 'theirs', `${m.text}  broken: [`)).toEqual({
      refused: expect.stringContaining('does not read'),
    });
  });

  it('whatever is edited between the choices: it stays, or is asked about', () => {
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const keys = ['precheck', 'backup-config', 'validate', 'rollback'];
    const change = (text: string, mark: string): string => {
      const key = keys[next(keys.length)] as string;
      if (!nodeOf(text, key)) return text;
      const id = idOf(key, text);
      const what = next(6);
      if (what === 0) return retitle(text, key, `Title ${mark}`);
      if (what === 1) return patch(text, key, { intent: `Does ${mark}` });
      if (what === 2) return run(text, { kind: 'deleteNodes', ids: [id] });
      if (what === 3) return patch(text, key, { settings: { retries: next(9) + 1 } });
      if (what === 4)
        return text.replace(new RegExp(`(\\n *key: ${key})(?=\\n)`), `$1 # note ${mark}`);
      const at = { type: 'task', title: `New ${mark}`, position: { x: 0, y: 0 } } as const;
      const wire = [...model(text).edges.values()].find((e) => e.edge.to.node === id);
      return run(text, {
        kind: 'addNode',
        ...at,
        ...(wire && wire.level === 'root' ? { insertOn: wire.edge.id } : {}),
      } as FlowCommand);
    };
    const many = (text: string, name: string, n: number) => {
      let out = text;
      for (let i = 0; i < n; i++) out = change(out, `${name}${i}`);
      return out;
    };
    let asked = 0;
    let made = 0;
    for (let round = 0; round < 12; round++) {
      const m = merging(many(BASE, 'ours', 4), many(BASE, 'theirs', 4));
      const first = mergeFlowTexts(BASE, m.state.ours, m.state.theirs);
      const ids = first.kind === 'merged' ? first.merge.conflicts.map((c) => c.id) : [];
      let text = m.text;
      ids.forEach((id, i) => {
        const edited = many(text, `hand${round}x${i}y`, 2);
        const marks = (t: string) => [...new Set(t.match(/hand\d+x\d+y\d/g))].sort();
        const side = next(2) ? 'ours' : 'theirs';
        const c = withChoice(m.state, id, side, edited);
        if ('refused' in c) throw new Error(c.refused);
        made++;
        if (c.edits.length) {
          asked++;
          text = edited;
          return;
        }
        expect(marks(c.text), `${round} ${id}`).toEqual(marks(edited));
        m.state.choices = { ...m.state.choices, [id]: side };
        text = c.text;
      });
    }
    expect(made).toBeGreaterThan(5);
    expect(asked).toBeLessThan(made);
  }, 120_000);
});
