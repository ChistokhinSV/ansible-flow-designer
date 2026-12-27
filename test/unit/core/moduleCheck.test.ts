// AFD-494: a module step whose name can never run, or is mistyped, passed the checks without a
// word, and the run ended before its first step.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { blockers, checkText } from '../../../src/core/ai/runTools';
import { moduleProblem } from '../../../src/core/flow/moduleCheck';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { BUILTIN_MODULES } from '../../../src/core/import/builtins';
import { readForRun } from '../../../src/node/ai/runPrepare';
import { readExample } from './helpers';

function said(ref: string, change: Partial<FlowNode> = {}) {
  const doc = parse(readExample('os-upgrade.flow.yaml')) as FlowDocument;
  const node = doc.nodes.find((n) => n.type === 'task') as FlowNode;
  Object.assign(node, { impl: { kind: 'module', ref, params: {} } }, change);
  return validateFlow(doc)
    .findings.filter((f) => f.node === node.id && /^module-/.test(f.code))
    .map((f) => [f.code, f.severity, f.message, f.fix].join(' | '));
}

describe('the module of a step', () => {
  it('actions that cannot run as a module step are errors that say what to use', () => {
    for (const ref of [
      'include_role',
      'ansible.builtin.include_role',
      'ansible.legacy.include_role',
    ])
      expect(said(ref)[0]).toMatch(/^module-cannot-run \| error \| .*Bind the role itself/);
    expect(said('ansible.builtin.include')[0]).toMatch(/error.*include_tasks/);
    expect(said('import_playbook')[0]).toMatch(/error.*kind playbook/);
  });

  it('a mistyped module of Ansible is a warning with the near name', () => {
    expect(said('ansible.builtin.shel')[0]).toMatch(
      /^module-unknown \| warning \| .*did you mean ansible\.builtin\.shell\?/,
    );
    for (const [ref, near] of [
      ['comand', 'command'],
      ['tempalte', 'template'],
      ['ansible.builtin.copyy', 'copy'],
    ] as const)
      expect(said(ref)[0]).toContain(`ansible.builtin.${near}?`);
    expect(said('ansible.builtin.docker_container')[0]).toMatch(/warning.*full name/);
  });

  it('says nothing of modules that run, or that only a catalog can know', () => {
    for (const m of BUILTIN_MODULES)
      if (!['include_role', 'import_playbook'].includes(m)) {
        expect([m, moduleProblem({ kind: 'module', ref: `ansible.builtin.${m}` })]).toEqual([
          m,
          undefined,
        ]);
        expect([m, moduleProblem({ kind: 'module', ref: m })]).toEqual([m, undefined]);
      }
    for (const ref of [
      'ansible.builtin.yum',
      'yum',
      'cisco.ios.ios_config',
      'ios_config',
      'zypper',
    ])
      expect([ref, said(ref)]).toEqual([ref, []]);
  });

  it('the check before a run names them: one that cannot run is in the way', async () => {
    const check = async (ref: string) => {
      const text = readFileSync('contract/repo/flows/hello.flow.yaml', 'utf8').replace(
        'ansible.builtin.ping',
        ref,
      );
      const read = await readForRun({
        text,
        path: 'flows/a.flow.yaml',
        root: '/repo',
        flowDir: '/repo/flows',
        source: 'a.flow.yaml',
        inputs: {},
        schema: () => [],
      });
      if ('error' in read) throw new Error(read.error);
      const settings = { runMinutes: 15 } as Parameters<typeof blockers>[1];
      return {
        stops: blockers(read.preflight, settings, false).join('\n'),
        text: checkText(read.preflight, settings, false),
      };
    };
    expect((await check('ansible.builtin.include_role')).stops).toContain('Bind the role itself');
    const typo = await check('ansible.builtin.shel');
    expect(typo.stops).not.toContain('shel');
    expect(typo.text).toMatch(/Warning: .*did you mean ansible\.builtin\.shell\?/);
  });

  it('a disabled step is not generated, so it does not stop the flow', () => {
    expect(said('include_role', { disabled: true })).toEqual([]);
  });
});
