// A decision on a text ("false" of an INI inventory or a string input): Jinja takes any text for
// true, so the hosts went the wrong way, unsaid. Those that read as a no fail with words now.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import {
  bareExpr,
  conditionExpr,
  conditionHasBraces,
  conditionMayBeText,
  parseRefs,
  renameExprRef,
  renameRef,
} from '../../../src/core/flow/jinja';
import type { FlowDocument } from '../../../src/core/flow/types';
import { CONDITIONS } from '../../shared/conditionCases';
import { readExample } from './helpers';

const code = (condition: string) => {
  const doc = parse(readExample('os-upgrade.flow.yaml')) as FlowDocument;
  const decision = doc.nodes.find((n) => n.type === 'decision') as FlowDocument['nodes'][number];
  decision.condition = condition;
  const out = optionA.generate(doc, { source: 'os-upgrade.flow.yaml' });
  expect(out.ok).toBe(true);
  return out.files[0]?.text ?? '';
};

describe('a decision whose condition can give a text', () => {
  it('tells a bare value from a test', () => {
    for (const c of [
      'maintenance',
      '{{ maintenance }}',
      "mode | default('no')",
      'hostvars[inventory_hostname].flag',
      'version == wanted and maintenance',
      "'yes' if x == 1 else 'no'",
      "names.get('a == b')",
      // R4T1-3: a filter behind a comparison makes a text of its answer.
      "(n == 'h3') | ternary('no', 'yes')",
      "x is defined | ternary('no', 'yes')",
      "ready and (a == b) | ternary('no', 'yes')",
      "[a == b, 'no'] | last",
      "((a == b) | ternary('no', 'yes'))",
    ])
      expect(conditionMayBeText(c), c).toBe(true);
    for (const c of [
      'version == wanted',
      'maintenance | bool',
      '(maintenance | bool)',
      'not maintenance',
      'x is defined and y in z',
      'free < 10 or free >= 90',
      "name | regex_search('a') is not none",
      "(a == b) | ternary('no', 'yes') == 'yes'",
      "('x' in names) | bool",
      "not (a == b) | ternary('', 'yes')",
      'true',
    ])
      expect(conditionMayBeText(c), c).toBe(false);
  });

  it('sends a host with the text of a no to neither side, and says how to write it', () => {
    const text = code('maintenance');
    expect(text).toMatch(
      /_condition_text' if \(maintenance\) is string and \(maintenance\) \| trim \| lower in \['false', 'no', 'off', 'n', 'f', '0'\] else '\w+' if not \(maintenance\) else/,
    );
    expect(text).toContain('write the condition as maintenance | bool');
    expect(code('a == b and maintenance')).toContain('as (a == b and maintenance) | bool');
  });

  it('a condition that is a test generates as before', () => {
    expect(code('version == wanted')).not.toContain('condition_text');
  });
});

/** The keys the generated tasks route by. */
const keys = (text: string) => [...text.matchAll(/key: (.*)/g)].map((m) => m[1] ?? '');

describe('a decision reads its condition as a when: does (R3T1-1)', () => {
  it('with a backslash it is written where Ansible does not double it', () => {
    const text = code(String.raw`shown.split('\n') | length > 2`);
    const key = keys(text).find((k) => k.includes('shown'));
    expect(key).toMatch(
      /^"?\{% if not \(shown\.split\('\\+n'\) \| length > 2\) %\}\w+\{% else %\}\w+\{% endif %\}"?$/,
    );
    // A value that may be a text keeps its own branch.
    const mixed = keys(code(String.raw`x.split('\n')`)).find((k) => k.includes('x.split'));
    expect(mixed).toMatch(/\{% if .* is string .*%\}\w+_condition_text\{% elif not /);
  });

  it('without one, or in braces, it stays an expression', () => {
    for (const c of ['version == wanted', String.raw`{{ ver is match('^\d+') }}`])
      expect(
        keys(code(c)).some((k) => /^"?\{\{ '\w+' if not \(ver/.test(k)),
        c,
      ).toBe(true);
  });

  it('braces in a string are text, others are named (R3T1-6)', () => {
    for (const [c] of CONDITIONS) expect(conditionHasBraces(c), c).toBe(false);
    for (const c of ['{{ x }} == 1', '{{ x }} and {{ y }}', "x == '{{' ~ {{ y }}", '{% if x %}'])
      expect(conditionHasBraces(c), c).toBe(true);
  });

  it('the debugger takes it bare, with the backslashes it has in braces', () => {
    expect(bareExpr(String.raw` x is match('\\d') `)).toBe(String.raw`x is match('\\d')`);
    expect(bareExpr(String.raw`{{ x is match('\d') }}`)).toBe(String.raw`x is match('\\d')`);
    expect(bareExpr("{{- x['}}'] -}}")).toBe("x['}}']");
  });

  it('line breaks between the words become spaces, not those in a string', () => {
    expect(conditionExpr("a\nand 'x\ny' in b")).toBe("a and 'x\ny' in b");
  });
});

describe('where a template and a string end', () => {
  it('names are read and renamed behind an escaped quote and a brace in a string', () => {
    const text = String.raw`{{ d['}}'] ~ 'it\'s' ~ site }} {{ {'a': {'b': site}} }}`;
    expect(parseRefs(text)).toEqual(['d', 'site']);
    expect(renameRef(text, 'site', 'place')).toBe(text.replaceAll('site', 'place'));
    expect(renameExprRef("'{{' in line", 'line', 'row')).toBe("'{{' in row");
    expect(renameRef('{%- if a -%} {{- a -}} {%- endif %}', 'a', 'b')).toBe(
      '{%- if b -%} {{- b -}} {%- endif %}',
    );
  });

  it('a text that is not finished, or no Jinja, still ends at its braces', () => {
    expect(parseRefs('{{ foo( }} and {{ bar }}')).toEqual(['bar']);
    expect(parseRefs('{{ x')).toEqual([]);
    const started = Date.now();
    parseRefs(`{{ ${"'a' ~ ".repeat(20000)}`);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
