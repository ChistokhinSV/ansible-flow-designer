// AFD-103 (round 3: R2): an until that compares the whole registered result never holds.
import { describe, expect, it } from 'vitest';
import type { FlowDocument } from '../../../src/core/flow/types';
import { comparesWholeResult } from '../../../src/core/flow/until';
import { validateFlow } from '../../../src/core/flow/validate';

describe('comparesWholeResult', () => {
  const r = 'wait_policy_result';
  it.each([
    'wait_policy_result == "installed"',
    "'installed' in wait_policy_result",
    'wait_policy_result != 0',
    'wait_policy_result in ["ok"]',
  ])('flags %s', (expr) => expect(comparesWholeResult(expr, r)).toBe(true));

  it.each([
    "'installed' in wait_policy_result.stdout",
    'wait_policy_result is succeeded',
    "wait_policy_result['stdout'] == 'x'",
    'wait_policy_result | length > 0',
    'wait_policy_result.rc == 0 and ready == true',
    "'wait_policy_result' in names",
    'other_result == "installed"',
  ])('leaves %s', (expr) => expect(comparesWholeResult(expr, r)).toBe(false));
});

describe('until beside failed_when: false (AFD-560)', () => {
  const codes = (settings: object, keywords: object) => {
    const node = {
      ...{ id: '01JCRRX0000000000000000001', key: 'poll', type: 'task', title: 'Poll', settings },
      impl: {
        kind: 'module',
        ref: 'ansible.builtin.uri',
        params: { url: 'https://example.com' },
        keywords,
      },
    };
    const doc = { schema_version: 2, flow: { key: 'f', name: 'f' }, nodes: [node], edges: [] };
    return validateFlow(doc as unknown as FlowDocument)
      .findings.map((f) => f.code)
      .filter((c) => c === 'until-never-fails');
  };
  it('is named, since the step then never fails', () => {
    const until = { until: 'poll_result.status == 200', retries: 3 };
    expect(codes(until, { failed_when: false })).toEqual(['until-never-fails']);
    expect(codes(until, { failed_when: 'poll_result.status == 500' })).toEqual([]);
    expect(codes(until, {})).toEqual([]);
    expect(codes({ retries: 3 }, { failed_when: false })).toEqual([]);
  });
});
