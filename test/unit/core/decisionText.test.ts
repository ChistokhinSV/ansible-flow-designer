// A decision on a text ("false" of an INI inventory or a string input): Jinja takes any text for
// true, so the hosts went the wrong way, unsaid. Those that read as a no fail with words now.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import { readBackslashes, whenAsCondition } from '../../../src/core/flow/backslashes';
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
import { validateFlow } from '../../../src/core/flow/validate';
import { BACKSLASHES } from '../../shared/backslashCases';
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
      // AFD-560: a filter behind a comparison makes a text of its answer.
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

describe('a decision reads its condition as a when: does (AFD-560)', () => {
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

  it('braces in a string are text, others are named (AFD-560)', () => {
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

describe('a backslash a decision and a when: take differently (AFD-560)', () => {
  const r = String.raw;
  const problems = (condition: string) => {
    const doc = parse(readExample('os-upgrade.flow.yaml')) as FlowDocument;
    for (const n of doc.nodes) {
      if (n.type === 'decision') n.condition = condition;
      if (n.type === 'task')
        n.impl = { kind: 'module', ref: 'ansible.builtin.debug', keywords: { when: [condition] } };
    }
    return validateFlow(doc).findings.filter((f) => /-backslash$/.test(f.code));
  };

  it('what only a regex or a path means stays as up to 1.3', () => {
    for (const [as, written] of [
      [r`shown is search('\bIOS\b')`, r`shown is search('\\bIOS\\b')`],
      [r`x | regex_replace('(\d+)', '\1')`, r`x | regex_replace('(\d+)', '\\1')`],
      [r`x is search('17\x2e3')`, r`x is search('17\\x2e3')`],
      [r`x == 'C:\temp'`, r`x == 'C:\\temp'`],
      [r`x is match('^C:\\temp')`, r`x is match('^C:\\\\temp')`],
      [r`x == '\\srv01\share'`, r`x == '\\\\srv01\\share'`],
      [r`x == 'LAB\admin'`, r`x == 'LAB\\admin'`],
    ] as const)
      expect(readBackslashes(as).text).toBe(written);
    const key = keys(code(r`shown is search('\bIOS\b')`)).find((k) => k.includes('shown'));
    // In a double-quoted YAML text each backslash is written twice.
    expect(JSON.parse(key ?? '')).toContain(r`{% if not (shown is search('\\bIOS\\b')) %}`);
  });

  it('is named by Problems, in the decision and in a when:', () => {
    for (const [c, before, when] of BACKSLASHES) {
      const { kept, unsure } = readBackslashes(c);
      const found = problems(c).map((f) => f.code);
      // A true that a when: would turn is said, whichever way the decision reads it.
      if (before === true && when !== true)
        expect(kept.length + unsure.length, c).toBeGreaterThan(0);
      expect(found.includes('condition-backslash'), c).toBe(kept.length + unsure.length > 0);
      expect(found.includes('when-backslash'), c).toBe(kept.length > 0);
    }
    for (const c of [
      r`x is search('\\bIOS\\b')`,
      r`{{ x is search('\bIOS\b') }}`,
      r`x.split('\n')`,
    ])
      expect(problems(c), c).toEqual([]);
    expect(problems(r`x is search('\bIOS\b')`)[0]?.message).toContain(r`Write '\\bIOS\\b'`);
  });

  it('a regex that Ansible refuses is named, also in a when: (AFD-560)', () => {
    const refused = (c: string) =>
      problems(c).flatMap((f) => (f.message.includes('cannot read') ? [f.code] : []));
    for (const c of [
      r`x is search('[/\\]')`,
      r`x is match('CORP\\')`,
      r`(x | regex_replace('\\', '/')) == 'C:/temp'`,
      r`(x | regex_replace('^.*\\(.*)$', '\\1')) == 'backup'`,
      r`x is search('CORP\\guest')`,
    ]) {
      expect(new Set(refused(c)), c).toEqual(new Set(['condition-backslash', 'when-backslash']));
      // Four are one backslash in a regex.
      expect(refused(c.replace(/\\\\(?!1)/, r`\\\\`)), c).toEqual([]);
    }
    for (const c of [
      r`x is search('CORP\\' ~ name)`,
      r`x is search('CORP\\' | regex_escape)`,
      r`x is search('[]\\\\]+(\\d|\\()')`,
      r`x is search('(?x) a # (\\d')`,
      r`(x | replace('\\', '/')) == 'C:/temp'`,
      r`x.split('\\') | last == 'backup'`,
      r`x is search('IOS\\s+XE\\b')`,
      r`x is search('IOS\\s\\bXE')`,
    ])
      expect(problems(c), c).toEqual([]);
  });

  it('what Problems says to write reads the same, and is not named again', () => {
    for (const [c] of BACKSLASHES)
      expect(readBackslashes(readBackslashes(c).text).kept, c).toEqual([]);
  });

  it('an imported when: keeps the answer it had', () => {
    expect(whenAsCondition(r`x is search('\bIOS')`)).toBe(r`x is search('\x08IOS')`);
    for (const [c] of BACKSLASHES) {
      if (c.includes(r`\Users`)) continue; // Ansible refuses it
      const as = whenAsCondition(c);
      expect(readBackslashes(as).text, c).toBe(as);
    }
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
