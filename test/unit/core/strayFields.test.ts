// AFD-517: a field in a step's settings that nothing reads. `delegate_to` written there was
// accepted without a word, and the step ran on the devices instead of the controller.

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import schemaJson from '../../../schema/flow.schema.json';
import { checkOps } from '../../../src/core/ai/specs';
import { BINDING_FIELDS, SETTINGS } from '../../../src/core/flow/keywords';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { readExample } from './helpers';

const REPO = resolve(__dirname, '../../..');

function strayIn(type: FlowNode['type'], settings: Record<string, unknown>) {
  const doc = parse(readExample('os-upgrade.flow.yaml')) as FlowDocument;
  const node = doc.nodes.find(
    (n) => n.type === type && (type !== 'subflow' || n.subflow?.nodes?.length),
  ) as FlowNode;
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

  it('AFS-572: a keyword the step does its work without is a warning', () => {
    const severity = (s: Record<string, unknown>) => strayIn('task', s)[0]?.[0];
    expect(severity({ changed_when: false })).toBe('warning');
    expect(severity({ ignore_errors: true })).toBe('warning');
    expect(severity({ no_log: true })).toBe('error');
    expect(severity({ diff: false })).toBe('error');
  });

  it('on a subflow it belongs to the steps inside', () => {
    expect(strayIn('subflow', { run_once: true })[0]?.[2]).toContain(
      'impl.keywords.run_once of the steps',
    );
  });

  it('a limit of a step does nothing on a subflow, and that is said (AFD-560)', () => {
    for (const settings of [
      { max_fail_percentage: 0 },
      { rolling: 1, max_fail_percentage: 0 },
      { timeout: '5m' },
      { retries: 3 },
    ]) {
      const found = strayIn('subflow', settings);
      expect(found.map((f) => f.slice(0, 2))).toEqual([['warning', Object.keys(settings).at(-1)]]);
      expect(found[0]?.[2]).toMatch(/does nothing on a subflow\. Set it on the steps inside/);
      expect(/take rolling out/.test(found[0]?.[2] as string)).toBe('rolling' in settings);
    }
    const batches = strayIn('subflow', { serial: 1 });
    expect(batches.map((f) => f.slice(0, 2))).toEqual([['warning', 'serial']]);
    expect(batches[0]?.[2]).toMatch(/all hosts go through it together\. Use Rolling batch/);
    expect(strayIn('subflow', { rolling: 1, become: true, tags: ['x'] })).toEqual([]);
    expect(strayIn('task', { max_fail_percentage: 0, serial: 1 })).toEqual([]);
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

// AFD-557: `when` beside `params` was dropped by the tools and ignored in the file: the step a
// person or an assistant had guarded ran on every host.
describe('fields of a binding or a contract nothing reads', () => {
  const taskWith = (patch: Record<string, unknown>) => {
    const doc = parse(readExample('os-upgrade.flow.yaml')) as FlowDocument;
    const node = doc.nodes.find((n) => n.type === 'task') as FlowNode;
    Object.assign(node, patch);
    return validateFlow(doc)
      .findings.filter((f) => /^(binding|contract)-field-ignored$/.test(f.code))
      .map((f) => [f.severity, f.subject, f.message]);
  };
  const ping = { kind: 'module', ref: 'ansible.builtin.ping' };

  it('knows every field the schema describes', () => {
    expect([...BINDING_FIELDS].sort()).toEqual(
      Object.keys(schemaJson.$defs.impl.properties).sort(),
    );
    const fields = schemaJson.$defs.contract.additionalProperties.properties;
    expect(
      taskWith({
        inputs: { x: Object.fromEntries(Object.keys(fields).map((k) => [k, true])) },
      }),
    ).toEqual([]);
  });

  it.each([
    ['when', 'impl.keywords.when'],
    ['loop', 'impl.keywords.loop'],
    ['delegate_to', 'impl.keywords.delegate_to'],
    ['run_once', 'impl.keywords.run_once'],
    ['check_mode', 'impl.keywords.check_mode'],
    ['no_log', 'impl.keywords.no_log'],
    ['until', 'settings.until'],
    ['become', 'settings.become', 'warning'],
    ['become_user', 'settings.become_user', 'warning'],
    ['tags', 'settings.tags', 'warning'],
    ['timeout', 'settings.timeout', 'warning'],
    ['args', 'impl.params'],
    ['tasks_from', 'impl.params.tasks_from'],
  ])('%s beside params is said with its place', (key, place, severity = 'error') => {
    // AFS-572: an error only where the step would run otherwise than written, unseen.
    const [found] = taskWith({ impl: { ...ping, [key]: 'x' } });
    expect(found?.slice(0, 2)).toEqual([severity, `impl.${key}`]);
    expect(found?.[2]).toContain(place);
    expect(checkOps([{ op: 'bind', node: 'a', impl: { ...ping, [key]: 'x' } }]).join()).toMatch(
      new RegExp(`impl: unknown field "${key}"; use .*${place.replaceAll('.', '\\.')}`),
    );
  });

  it('undo is read the same way; a field without an effect is a warning', () => {
    expect(taskWith({ undo: { ...ping, when: 'x' } })[0]?.[2]).toContain('undo.keywords.when');
    expect(taskWith({ impl: { ...ping, comment: 'x', name: 'y' } }).map((f) => f[0])).toEqual([
      'warning',
      'warning',
    ]);
    expect(taskWith({ inputs: { x: { type: 'string', choices: ['a'] } } })).toEqual([
      ['warning', 'inputs.x.choices', expect.stringContaining('choices')],
    ]);
  });

  it('a guard written into a subflow belongs to the steps inside, or its settings', () => {
    const doc = parse(readExample('os-upgrade.flow.yaml')) as FlowDocument;
    const node = doc.nodes.find((n) => n.type === 'subflow') as FlowNode;
    node.subflow = { nodes: [], edges: [], when: 'x', become: true } as FlowNode['subflow'];
    expect(
      validateFlow(doc)
        .findings.filter((f) => f.code === 'binding-field-ignored')
        .map((f) => [f.severity, f.message]),
    ).toEqual([
      ['error', expect.stringContaining('impl.keywords.when of the steps it is meant for')],
      ['warning', expect.stringContaining('Use settings.become')],
    ]);
  });

  it('the tools refuse an unknown field in every part of an op, with its place', () => {
    const add = (more: Record<string, unknown>) =>
      checkOps([{ op: 'add_node', type: 'task', title: 'Reload', ...more }]).join('\n');
    expect(add({ impl: { ...ping, when: 'false' } })).toContain('use impl.keywords.when');
    expect(add({ undo: { ...ping, when: 'false' } })).toContain('use undo.keywords.when');
    expect(add({ when: 'false' })).toContain('use impl.keywords.when');
    expect(add({ become: true })).toContain('use settings.become');
    expect(add({ settings: { delegate_to: 'localhost' } })).toContain(
      'use impl.keywords.delegate_to',
    );
    expect(add({ impl: { ...ping, keywords: { become: true } } })).toContain('settings.become');
    expect(add({ inputs: { x: { type: 'string', choices: ['a'] } } })).toContain(
      'unknown field "choices"',
    );
    expect(checkOps([{ op: 'update_node', node: 'a', when: 'false' }]).join()).toContain(
      'use keywords.when',
    );
    expect(
      checkOps([
        {
          op: 'set_io',
          node: 'a',
          side: 'inputs',
          name: 'x',
          field: { type: 'string', choices: ['a'] },
        },
      ]).join(),
    ).toContain('unknown field "choices"');
    expect(add({ impl: { ...ping, params: { when: 1 }, keywords: { when: 'x' } } })).toBe('');
  });

  it('no flow of this repository gets one', () => {
    const flows = ['examples', 'samples', 'test/fixtures'].flatMap((d) =>
      readdirSync(join(REPO, d), { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.flow.yaml'))
        .map((f) => join(REPO, d, f)),
    );
    expect(flows.length).toBeGreaterThan(20);
    for (const file of flows) {
      let doc: FlowDocument;
      try {
        doc = parse(readFileSync(file, 'utf8')) as FlowDocument;
      } catch {
        continue; // broken on purpose
      }
      if (!Array.isArray(doc?.nodes)) continue;
      const found = validateFlow(doc).findings.filter((f) => f.code.endsWith('-field-ignored'));
      expect({ file, found }).toEqual({ file, found: [] });
    }
  });
});
