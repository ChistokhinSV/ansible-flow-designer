// AFD-563: a value set where a comment follows on its line leaves the comment one, and the value whole.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { applyEdits } from '../../../src/core/yaml/edits';
import { setIn } from '../../../src/core/yaml/ops';
import { parseYaml } from '../../../src/core/yaml/parse';
import { Literal } from '../../../src/core/yaml/render';

const SHAPES = [
  'x: # TBD',
  'x:   # TBD',
  'x:\t# TBD',
  'x: !!str # TBD',
  'x: # TBD\n  # more',
  'x:\n  # TBD',
  'x:\n# TBD',
  'x: 5 # TBD',
  'x: "5"   # TBD',
  'x: [a, b] # TBD',
  'x: {} # TBD',
  'x: | # TBD\n  one\n  two',
  'x: >- # TBD\n  one\n  two',
  'x: # TBD\n  - a\n  - b # b',
  'x: # TBD\n  a: 1\n  b: 2',
  'x: # TBD\n  5',
  'x: # TBD\n  "a\n  b"',
  'x: [a, # TBD\n  b]',
];
const VALUES: [string, unknown, unknown?][] = [
  ['an address', '192.0.2.10'],
  ['a number', 7],
  ['an empty text', ''],
  ['a list', ['a', 'b']],
  ['a map', { a: 1, b: ['c'] }],
  ['a text of two lines', 'one\ntwo\n'],
  ['a map with such a text', { a: 'one\ntwo\n' }],
  ['a block', new Literal('echo a\necho b\n'), 'echo a\necho b\n'],
];

describe('a value set beside a comment (AFD-563)', () => {
  for (const eol of ['\n', '\r\n'])
    for (const [where, before, after] of [
      ['top', '', 'z: 1\n'],
      ['last', 'z: 1\n', ''],
      ['no line end', 'z: 1\n', null],
      ['nested', 'k:\n', 'z: 1\n'],
      ['in a list', '- ', '- z: 1\n'],
    ] as const)
      it.each(SHAPES)(`%j, ${where}, ${JSON.stringify(eol)}`, (shape) => {
        const pad = where === 'nested' || where === 'in a list' ? '  ' : '';
        const lines = shape.split('\n').map((l, i) => (i || where !== 'in a list' ? pad + l : l));
        const text = `${before}${lines.join('\n')}${after === null ? '' : `\n${after}`}`.replaceAll(
          '\n',
          eol,
        );
        const path = where === 'nested' ? ['k', 'x'] : where === 'in a list' ? [0, 'x'] : ['x'];
        for (const [name, value, want = value] of VALUES) {
          const file = parseYaml(text);
          expect(file.errors).toEqual([]);
          const res = setIn(file, path, value as never);
          if (!res.ok) throw new Error(res.reason);
          const next = applyEdits(text, res.edits);
          const data = parse(next);
          const say = `${name}\n${text}\n---\n${next}`;
          const got = where === 'nested' ? data.k.x : where === 'in a list' ? data[0].x : data.x;
          expect(got, say).toEqual(want);
          expect(where === 'in a list' ? data[1]?.z : data.z, say).toBe(1);
        }
      });

  it('keeps the comment on its line', () => {
    const set = (text: string, value: unknown) => {
      const res = setIn(parseYaml(text), ['x'], value as never);
      return res.ok ? applyEdits(text, res.edits) : res.reason;
    };
    expect(set('x: # TBD\n', '192.0.2.10')).toBe('x: 192.0.2.10 # TBD\n');
    expect(set('x: # TBD\n', ['a'])).toBe('x: # TBD\n- a\n');
    expect(set('x: # TBD\n', new Literal('a\nb\n'))).toBe('x: | # TBD\n  a\n  b\n');
    expect(set('x: 5 # TBD\n', ['a'])).toBe('x: # TBD\n- a\n');
    expect(set('x: 5 # TBD\n', new Literal('a\nb\n'))).toBe('x: | # TBD\n  a\n  b\n');
  });
});
