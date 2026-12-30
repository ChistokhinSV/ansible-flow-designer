// AFD-561: a merge keeps the comments and formatting of both sides. What finds no place is listed;
// a text only one side touched is taken byte for byte.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { mergeFlows } from '../../../src/core/flow/merge';
import { saysSame } from '../../../src/core/flow/mergeText';
import { buildModel } from '../../../src/core/flow/model';
import type { FlowDocument } from '../../../src/core/flow/types';
import { mergeFlowTexts } from '../../../src/node/flowMerge';
import { readExample } from './helpers';

const ctx = { newId: createIdFactory() };
const BASE = `# Edge baseline\n${readExample('edge-baseline.flow.yaml')}`;
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, ctx).text;
const id = (key: string, text = BASE) =>
  [...buildModel(parse(text) as FlowDocument).nodes.values()].find((e) => e.node.key === key)?.node
    .id as string;
const patch = (text: string, key: string, p: Record<string, unknown>) =>
  run(text, { kind: 'updateNode', id: id(key), patch: p } as FlowCommand);
const merge = (base: string, ours: string, theirs: string) => {
  const m = mergeFlowTexts(base, ours, theirs);
  if (m.kind !== 'merged') throw new Error(m.why);
  return m;
};
/** `comment` on its own line above the line that has `text`, as deep as it. */
const above = (flow: string, text: string, comment: string) =>
  flow.replace(
    new RegExp(`^( *)((?:- )?${text})`, 'm'),
    (_, indent, rest) => `${indent}${comment}\n${indent}${rest}`,
  );

describe('comments in a merge (AFD-561)', () => {
  const mine = patch(BASE, 'validate', { title: 'Validate it' });

  it('comments the other side added, alone or with a value, are kept', () => {
    let theirs = BASE.replace('# Edge baseline', '# Edge baseline\n# CHG0012: do not raise it');
    theirs = above(theirs, 'title: Backup config', '# before any change');
    theirs = patch(theirs, 'backup-config', { settings: { timeout: '4m' } });
    theirs = theirs.replace('timeout: 4m', 'timeout: 4m # the core drops it after 4 minutes');
    const m = merge(BASE, mine, theirs);
    for (const c of ['# CHG0012', '# before any change', '4m # the core drops it'])
      expect(m.text).toContain(c);
    expect(m.text).toContain('title: Validate it');
    expect(m.lost).toEqual([]);
    expect(merge(BASE, theirs, mine).text).toBe(m.text);
  });

  it('a comment the other side changed or removed goes as it went there', () => {
    const changed = BASE.replace('# Edge baseline', '# Edge baseline, only in the window');
    expect(merge(BASE, mine, changed).text).toMatch(
      /^# Edge baseline, only in the window\n# Example/,
    );
    expect(merge(BASE, mine, BASE.replace('# Edge baseline\n', '')).text).toBe(
      mine.replace('# Edge baseline\n', ''),
    );
  });

  it('a comment both sides changed is kept twice', () => {
    const m = merge(
      BASE,
      mine.replace('# Edge baseline', '# Edge baseline (mine)'),
      BASE.replace('# Edge baseline', '# Edge baseline (theirs)'),
    );
    expect(m.text).toMatch(/^# Edge baseline \(mine\)\n# Edge baseline \(theirs\)\n# Example/);
    const end = (who: string) =>
      BASE.replace('title: Validate\n', `title: Validate # ${who} says why\n`);
    const both = merge(BASE, end('Dana'), end('Mia'));
    expect(both.text).toMatch(/# Mia says why\n +title: Validate # Dana says why\n/);
    expect(both.lost).toEqual([]);
  });

  it('a comment on a step that is gone is listed', () => {
    const ours = run(BASE, { kind: 'deleteNodes', ids: [id('rollback')] });
    const theirs = above(BASE, 'title: Rollback', '# CHG0013: ask the NOC');
    expect(theirs).not.toBe(BASE);
    const m = merge(BASE, ours, theirs);
    expect(m.text).not.toContain('CHG0013');
    expect(m.lost).toEqual([
      { side: 'theirs', comment: '# CHG0013: ask the NOC', step: 'Rollback' },
    ]);
  });

  it('a # in a script is no comment, quoting of theirs stays, line ends are ours', () => {
    const theirs = BASE.replace('title: Backup config\n', "title: 'Backup config'\n");
    const m = merge(BASE, mine.replaceAll('\n', '\r\n'), theirs);
    expect(m.text).toContain("title: 'Backup config'\r\n");
    expect(m.text).not.toMatch(/[^\r]\n/);
  });

  it('a file only one side touched is that side, byte for byte', () => {
    const odd = `${mine.replace('title: Validate it', "title:   'Validate it'   # odd")}\n\n`;
    expect(merge(BASE, odd, BASE).text).toBe(odd);
    expect(merge(BASE, BASE, odd).text).toBe(odd);
    expect(merge(BASE, odd, odd).text).toBe(odd);
  });

  it('random edits with comments: the flow is as merged, every comment there or listed', () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor(seed / 65536) % n;
    };
    const keys = [...buildModel(parse(BASE) as FlowDocument).nodes.values()]
      .filter((e) => e.node.type === 'task')
      .map((e) => e.node.key);
    let start = BASE;
    for (const [i, k] of keys.entries()) start = above(start, `id: ${id(k)}`, `# base ${i}`);
    let n = 0;
    const edit = (text: string, who: string): [string, string[]] => {
      const added: string[] = [];
      for (let i = 0; i < 2 + rnd(4); i++) {
        const key = keys[rnd(keys.length)] as string;
        const lines = text.split('\n');
        const c = `# ${who} ${n++}`;
        const what = rnd(7);
        try {
          if (what === 0) text = run(text, { kind: 'deleteNodes', ids: [id(key)] });
          else if (what === 1) text = patch(text, key, { title: `${who} ${n}: "x" # no` });
          else if (what === 2) text = patch(text, key, { settings: { timeout: `${n}m` } });
          else {
            const at = lines.findIndex(
              (l, j) => j > rnd(lines.length) && /^ +[a-z_]+: \w+$/.test(l),
            );
            if (at < 0) continue;
            const line = lines[at] as string;
            if (rnd(2)) lines[at] = `${line} ${c}`;
            else lines.splice(at, 0, `${/^ */.exec(line)?.[0]}${c}`);
            const next = lines.join('\n');
            if (!saysSame(next, parse(text) as FlowDocument)) continue;
            text = next;
            added.push(c);
          }
        } catch {
          // The step is gone already.
        }
      }
      return [text, added.filter((c) => new RegExp(`${c}$`, 'm').test(text))];
    };
    let kept = 0;
    for (let i = 0; i < Number(process.env.MERGE_ROUNDS ?? 40); i++) {
      const [ours, a] = edit(start, 'dana');
      const [theirs, b] = edit(start, 'mia');
      const m = merge(start, ours, theirs);
      const doc = mergeFlows(
        parse(start) as FlowDocument,
        parse(ours) as FlowDocument,
        parse(theirs) as FlowDocument,
      ).doc;
      expect(saysSame(m.text, doc)).toBe(true);
      // Only a step that is gone takes a comment with it.
      if (keys.every((k) => m.text.includes(`key: ${k}\n`))) expect(m.lost).toEqual([]);
      for (const c of [...a, ...b]) {
        const there = m.text.split('\n').filter((l) => l.endsWith(c)).length;
        const said = m.lost.some((l) => l.comment === c);
        expect([i, c, there + (said ? 1 : 0)]).toEqual([i, c, 1]);
        kept += there;
      }
    }
    expect(kept).toBeGreaterThan(80);
  }, 120_000);
});
