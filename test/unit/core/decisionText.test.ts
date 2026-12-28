// A decision on a text ("false" of an INI inventory or a string input): Jinja takes any text for
// true, so the hosts went the wrong way, unsaid. Those that read as a no fail with words now.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import { conditionMayBeText } from '../../../src/core/flow/jinja';
import type { FlowDocument } from '../../../src/core/flow/types';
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
    ])
      expect(conditionMayBeText(c), c).toBe(true);
    for (const c of [
      'version == wanted',
      'maintenance | bool',
      '(maintenance | bool)',
      'not maintenance',
      'x is defined and y in z',
      'free < 10 or free >= 90',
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
