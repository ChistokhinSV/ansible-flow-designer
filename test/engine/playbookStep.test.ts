// AFD-566: what a playbook step does to the other branches of a run, and what expanding it changes:
// the same flow and playbook, before and after Expand into Subflow, run by ansible-playbook in each
// image. Opt-in (Docker): `just test-engine`.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { optionA } from '../../src/core/engine/optionA';
import { planCommand } from '../../src/core/flow/commands';
import { parseFlow } from '../../src/core/flow/document';
import { createIdFactory } from '../../src/core/flow/ids';
import type { FlowDocument } from '../../src/core/flow/types';
import { expandRoleSource } from '../../src/core/import/expandRole';
import { playbookFlow, UPGRADE } from '../shared/playbookStep';

const IMAGES = (
  process.env.AFD_ENGINE_IMAGES ?? 'ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21'
).split(',');
const INVENTORY = `[all:vars]
ansible_connection=local
ansible_python_interpreter=auto_silent
[switches]
sw-01
sw-02
[firewalls]
fw-01
`;

/** name: extra vars, and the limit of the run. */
const RUNS: Record<string, [object, string?]> = {
  all: [{ fail_install: ['sw-01', 'sw-02'] }],
  one: [{ fail_install: ['sw-01'] }],
  once: [{ fail_once: true }],
  limited: [{ fail_install: ['sw-01', 'sw-02'] }, 'sw-01,sw-02,fw-01'],
};

async function flows(): Promise<Record<string, FlowDocument>> {
  const text = playbookFlow();
  const before = parseFlow(text).doc as FlowDocument;
  const step = before.nodes.find((n) => n.key === 'upgrade');
  if (!step) throw new Error('no step');
  const io = {
    read: async (p: string) => (p === 'playbooks/upgrade.yml' ? UPGRADE : undefined),
    list: async () => [],
  };
  const read = await expandRoleSource(io, { key: step.key, impl: step.impl }, createIdFactory());
  if (!read.source || !read.expanded) throw new Error(read.error);
  const plan = planCommand(
    text,
    { kind: 'expandRole', id: step.id, source: read.source, expanded: read.expanded },
    { newId: createIdFactory() },
  );
  return { step: before, steps: parseFlow(plan.text).doc as FlowDocument };
}

describe.each(IMAGES)('a playbook step on %s', (image) => {
  let dir = '';
  const ran = (flow: string, run: string) =>
    [
      ...new Set(
        readFileSync(join(dir, `${flow}-${run}.txt`), 'utf8').match(
          /RAN (recover|rollback) [\w-]+/g,
        ) ?? [],
      ),
    ]
      .map((s) => s.slice(4))
      .sort();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'afd-playbook-'));
    chmodSync(dir, 0o777);
    mkdirSync(join(dir, 'playbooks'));
    writeFileSync(join(dir, 'playbooks/upgrade.yml'), UPGRADE);
    writeFileSync(join(dir, 'inventory.ini'), INVENTORY);
    const script: string[] = ['cd /work'];
    for (const [flow, doc] of Object.entries(await flows())) {
      const build = optionA.generate(doc, { source: 'site.flow.yaml' });
      if (!build.ok) throw new Error(JSON.stringify(build.findings));
      const at = `flows/${flow}/generated`;
      mkdirSync(join(dir, at), { recursive: true });
      for (const f of build.files) writeFileSync(join(dir, at, f.name), f.text);
      for (const [name, [vars, limit]] of Object.entries(RUNS)) {
        writeFileSync(join(dir, `${name}.json`), JSON.stringify({ devices: 'all', ...vars }));
        script.push(
          `ansible-playbook -i inventory.ini ${at}/upgrade-site.yml -e @${name}.json ${limit ? `--limit ${limit}` : ''} > ${flow}-${name}.txt 2>&1`,
        );
      }
    }
    writeFileSync(join(dir, 'run.sh'), `${script.join('\n')}\ntrue\n`);
    execFileSync(
      'docker',
      [
        ...['run', '--rm', '-v', `${dir}:/work`, '-e', 'ANSIBLE_LOCALHOST_WARNING=False'],
        ...['-e', 'ANSIBLE_HOST_PATTERN_MISMATCH=ignore', image, 'sh', '/work/run.sh'],
      ],
      { stdio: 'pipe', timeout: 600_000 },
    );
  }, 660_000);

  afterAll(() => {
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  it('as one step, losing all its hosts takes the rollback of another branch with it', () => {
    expect(ran('step', 'one')).toEqual(['rollback fw-01']);
    expect(ran('step', 'all')).toEqual([]);
  });

  it('expanded, the failed hosts recover and the other branch rolls back', () => {
    const every = ['recover sw-01', 'recover sw-02', 'rollback fw-01'];
    expect(ran('steps', 'all')).toEqual(every);
    expect(ran('steps', 'once')).toEqual(every);
    expect(ran('steps', 'limited')).toEqual(every);
    expect(ran('steps', 'one')).toEqual(['recover sw-01', 'rollback fw-01']);
  });
});
