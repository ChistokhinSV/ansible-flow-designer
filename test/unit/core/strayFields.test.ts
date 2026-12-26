// AFD-517: a field in a step's settings that nothing reads. `delegate_to` written there was
// accepted without a word, and the step ran on the devices instead of the controller.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import schemaJson from '../../../schema/flow.schema.json';
import { SETTINGS } from '../../../src/core/flow/keywords';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { readExample } from './helpers';

function strayIn(type: FlowNode['type'], settings: Record<string, unknown>) {
  const doc = parse(readExample('os-upgrade.flow.yaml')) as FlowDocument;
  const node = doc.nodes.find((n) => n.type === type) as FlowNode;
  node.settings = { ...node.settings, ...settings } as FlowNode['settings'];
  return validateFlow(doc)
    .findings.filter((f) => f.code === 'setting-ignored')
    .map((f) => [f.severity, f.subject, f.message, f.path.at(-1)]);
}

describe('fields of settings nothing reads', () => {
  it('knows every field the schema describes', () => {
    expect([...SETTINGS].sort()).toEqual(
      Object.keys(schemaJson.$defs.node.properties.settings.properties).sort(),
    );
  });

  it('a task keyword is an error that names its place', () => {
    expect(strayIn('task', { delegate_to: 'localhost' })).toEqual([
      [
        'error',
        'delegate_to',
        expect.stringContaining('Use impl.keywords.delegate_to'),
        'delegate_to',
      ],
    ]);
    const [severity, , message] = strayIn('task', { any_errors_fatal: true })[0] ?? [];
    expect(severity).toBe('error');
    expect(message).toContain('Use settings.max_fail_percentage: 0');
  });

  it('on a subflow it belongs to the steps inside', () => {
    expect(strayIn('subflow', { run_once: true })[0]?.[2]).toContain(
      'impl.keywords.run_once of the steps',
    );
  });

  it('a name nobody knows is a warning, also one every object has', () => {
    expect(strayIn('task', { time_out: '5m', constructor: 1 }).map((f) => f.slice(0, 2))).toEqual([
      ['warning', 'time_out'],
      ['warning', 'constructor'],
    ]);
  });

  it('the fields there are stay quiet', () => {
    expect(strayIn('task', { timeout: '5m', retries: 2, become: true, tags: ['x'] })).toEqual([]);
  });
});
