// AFS-569: keys written twice are found in one pass; what is said of them is the library's own.
import { describe, expect, it } from 'vitest';
import { type Document, isScalar, parseDocument } from 'yaml';
import { isMergeKey, parseAnsible, parseUnique } from '../../../src/core/yaml/ansible';
import { parseYaml } from '../../../src/core/yaml/parse';

/** The rule as the library applies it, each key against every other. */
const byLibrary = (text: string, options: object = {}) =>
  parseDocument(text, {
    ...options,
    uniqueKeys: (a: unknown, b: unknown) =>
      a === b ||
      (isScalar(a) && isScalar(b) && a.value === b.value && !isMergeKey(a) && !isMergeKey(b)),
  });
const said = (doc: Document) => doc.errors.map((e) => [e.code, e.message, e.pos]);

describe('keys written twice (AFS-569)', () => {
  it.each([
    'a: 1\nb: 2\na: 3\n',
    '1: x\n"1": y\n',
    '1: x\n01: y\n',
    'x: {a: 1, b: {c: 1, c: 2}, a: 3}\n',
    'b: &b {x: 1}\nm:\n  <<: *b\n  <<: *b\n',
    'm:\n  "<<": 1\n  "<<": 2\n',
    '.nan: 1\n.nan: 2\n',
    '~: 1\nnull: 2\n',
    '? [a]\n: 1\n? [a]\n: 2\n',
    'a: 1\na: [\n',
    'a: *none\nb: 1\nb: 2\n',
    '- a: 1\n  a: 2\n- a: 1\n',
  ])('%j reads as the library reads it', (text) => {
    for (const options of [{}, { prettyErrors: false, keepSourceTokens: true }])
      expect(said(parseUnique(text, options))).toEqual(said(byLibrary(text, options)));
  });

  it('the same for texts put together at random', () => {
    let seed = 7;
    const pick = <T>(of: readonly T[]) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return of[seed % of.length] as T;
    };
    const keys = ['a', 'b', '"a"', '1', '01', '0x1', '~', 'null', '<<', '"<<"', 'yes', '.nan'];
    let twice = 0;
    for (let i = 0; i < 2000; i++) {
      const lines: string[] = [];
      for (let n = 0; n < 6; n++)
        lines.push(
          `${pick(['', '', '  ', '- '])}${pick(keys)}:${pick([' 1', '', ' {a: 1, a: 2}', ' [', ' "'])}`,
        );
      const text = `${lines.join('\n')}\n`;
      const want = said(byLibrary(text));
      if (want.some(([code]) => code === 'DUPLICATE_KEY')) twice++;
      expect(said(parseUnique(text, {})), text).toEqual(want);
    }
    expect(twice).toBeGreaterThan(200);
  }, 30_000);

  it('the library compares no keys of a file that repeats none', () => {
    const hosts = Array.from({ length: 300 }, (_, i) => `    sw-${i}: {site: s${i}}\n`).join('');
    const text = `all:\n  hosts:\n${hosts}`;
    expect(parseAnsible(text).options.uniqueKeys).toBe(false);
    expect(parseYaml(text, 'ansible').doc.options.uniqueKeys).toBe(false);
    expect(parseYaml(text).doc.options.uniqueKeys).toBe(false);
    expect(() => parseAnsible(`${text}    sw-7: {}\n`)).toThrow(
      /Map keys must be unique at line 303, column 5/,
    );
    expect(parseYaml(`${text}    sw-7: {}\n`).errors).toEqual([
      { message: 'Map keys must be unique', offset: text.length + 4 },
    ]);
  });
});
