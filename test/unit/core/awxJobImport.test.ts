// AFD-26: AWX job templates, and job template nodes whose playbook is in the repository, imported
// as subflows of the playbook's steps.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { expandable, importWorkflow } from '../../../src/core/awx/import';
import { sanitizedExport } from '../../../src/core/awx/sanitize';
import {
  type AwxExport,
  type AwxReader,
  exportTemplates,
  jobTemplateFromApi,
  jobTemplateFromExport,
  safeUrl,
  workflowFromExport,
} from '../../../src/core/awx/workflow';
import { optionA } from '../../../src/core/engine/optionA';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import { flowText } from '../../../src/core/flow/text';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { importPrompt } from '../../../src/core/import/prompt';
import { type PlaybookForm, readPlaybook } from '../../../src/core/import/source';
import { simulateRun } from '../../../src/core/scenario/simulate';
import { fsSource, NETOPS } from './helpers';

const schema = createSchemaValidator();
const PRECHECKS = 'playbooks/prechecks.yml';

/** A fictional export with one job template on the netops pre-checks playbook. */
const EXPORT: AwxExport = {
  job_templates: [
    {
      name: 'Edge pre-checks',
      description: 'Pre-checks before the baseline',
      playbook: PRECHECKS,
      limit: 'edge',
      timeout: 900,
      become_enabled: true,
      survey_enabled: true,
      extra_vars: 'out_dir: /srv/reports\napi_token: $encrypted$\n',
      project: { name: 'Netops', type: 'project' },
      execution_environment: { name: 'Netops EE', type: 'execution_environment' },
      related: {
        credentials: [{ name: 'Edge switches', credential_type: { kind: 'net' } }],
        survey_spec: { spec: [{ variable: 'change_ticket', type: 'text', required: true }] },
      },
    },
    { name: 'Elsewhere', playbook: 'site/other.yml', project: { name: 'Other', type: 'project' } },
  ],
  projects: [
    { name: 'Netops', scm_url: 'https://deploy:s3cret@git.example.net/netops.git' },
    { name: 'Other', scm_url: 'https://git.example.net/other.git' },
  ],
};

async function playbooks(...refs: string[]): Promise<Map<string, PlaybookForm>> {
  const out = new Map<string, PlaybookForm>();
  for (const ref of refs) {
    const read = await readPlaybook(fsSource(NETOPS), ref);
    if (read.playbook) out.set(ref, read.playbook);
  }
  return out;
}

function check(doc: FlowDocument) {
  const text = flowText(doc);
  const parsed = parse(text) as FlowDocument;
  return {
    text,
    findings: validateFlow(parsed, schema(parsed)).findings,
    ok: optionA.generate(parsed, { source: 'x.flow.yaml' }).ok,
  };
}

const node = (doc: FlowDocument, key: string): FlowNode => {
  for (const { node } of buildModel(doc).nodes.values()) if (node.key === key) return node;
  throw new Error(`no node ${key}`);
};

describe('the hosts of a job go their own way (AFD-562)', () => {
  const play = (name: string, hosts: string) =>
    `- name: ${name}\n  hosts: ${hosts}\n  gather_facts: false\n  tasks:\n    - name: ${name} work\n      command: work\n`;
  const book = async () => {
    const text = play('Change', 'all') + play('Report', 'db');
    const read = await readPlaybook(
      { read: async (p) => (p === PRECHECKS ? text : undefined), list: async () => [] },
      PRECHECKS,
    );
    return new Map([[PRECHECKS, read.playbook as PlaybookForm]]);
  };
  const job = (limit: string) =>
    jobTemplateFromExport(
      {
        job_templates: [
          { ...EXPORT.job_templates?.[0], name: 'Job', survey_enabled: false, limit },
        ],
        projects: EXPORT.projects,
      } as AwxExport,
      'Job',
    );
  const load = async (src: ReturnType<typeof job>, kind: 'awx_workflow' | 'awx_job_template') =>
    importWorkflow(src, {
      key: 'job',
      newId: createIdFactory(),
      hasPlaybook: () => true,
      playbooks: await book(),
      kind,
    });

  it('a job with a limit: one failed host fails the job, the others finish it', async () => {
    const src = job('web');
    const [n] = src.nodes;
    if (n?.job) n.job.limit = 'web';
    const { doc } = await load({ ...src, limit: undefined }, 'awx_workflow');
    expect(check(doc).ok).toBe(true);
    const sub = doc.nodes.find((x) => x.type === 'subflow') as FlowNode;
    expect(sub.settings).toMatchObject({ inventory_target: 'web', target_mode: 'job' });
    const { summary, groups = {} } = simulateRun(doc, {
      inputs: { devices: ['h1', 'h9'] },
      groups: { web: ['h1', 'h2'], db: ['h2', 'h3'] },
      force: { [`${sub.key}/change/change-work`]: { failed: ['h1'] } },
    });
    // h3 is in no play of the job: the limit is on all of them.
    expect(groups[`flow_${sub.key}__report_target_in_run`]).toEqual(['h2']);
    expect(summary?.nodes[sub.id]?.failed_hosts).toEqual(['h1', 'h9']);
  });

  it('the limit of a template is on its plays with hosts of their own', async () => {
    const { doc, notes } = await load(job('web'), 'awx_job_template');
    expect(node(doc, 'report').settings?.inventory_target).toBe('db:&web');
    expect(notes.join()).toContain('also holds for the plays on hosts of their own');
    const wide = await load(job('web:db'), 'awx_job_template');
    expect(node(wide.doc, 'report').settings?.inventory_target).toBe('db');
    expect(wide.notes.join()).toContain('AWX limits those too');
  });

  it('AFD-562: the limit of a workflow is on them only when the job takes it', async () => {
    for (const [ask, hosts] of [
      [true, 'db:&web'],
      [false, 'db'],
      [undefined, 'db:&web'],
    ] as const) {
      const src = job('web');
      const [n] = src.nodes;
      if (n?.job) n.job.asks = ask === undefined ? {} : { limit: ask };
      const { doc } = await load(src, 'awx_workflow');
      expect([ask, node(doc, 'report').settings?.inventory_target]).toEqual([ask, hosts]);
    }
  });
});

describe('AWX job templates', () => {
  it('lists both kinds in an export file and hides credentials in SCM URLs', () => {
    expect(exportTemplates(EXPORT)).toEqual({
      workflows: [],
      jobs: ['Edge pre-checks', 'Elsewhere'],
    });
    expect(exportTemplates({})).toMatch(/Not an "awx export" file/);
    expect(safeUrl('ssh://git:pw@git.example.net:22/a.git')).toBe('ssh://git.example.net:22/a.git');
  });

  it('imports a job template as its playbook steps, with its inputs and settings', async () => {
    const src = jobTemplateFromExport(EXPORT, 'Edge pre-checks');
    const r = importWorkflow(src, {
      key: 'pre',
      newId: createIdFactory(),
      hasPlaybook: () => true,
      playbooks: await playbooks(PRECHECKS),
      kind: 'awx_job_template',
    });
    const { findings, ok } = check(r.doc);
    expect(findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(ok).toBe(true);
    expect(r.doc.flow.imported_from).toEqual({
      kind: 'awx_job_template',
      template: 'Edge pre-checks',
      path: PRECHECKS,
    });
    // The limit is where the flow runs; survey and extra vars are inputs (the encrypted by name).
    expect(r.doc.flow.inputs).toMatchObject({
      devices: { type: 'host_list', default: ['edge'] },
      change_ticket: { type: 'string', required: true },
      out_dir: { type: 'string', default: '/srv/reports' },
      api_token: { type: 'string' },
    });
    expect(r.doc.flow.inputs?.api_token).not.toHaveProperty('default');
    const sub = node(r.doc, 'edge-pre-checks');
    expect(sub).toMatchObject({ type: 'subflow', status: 'implemented' });
    // Format 2 (AFD-52): the template's credential and environment are the flow's.
    expect(sub.settings).toBeUndefined();
    expect(r.doc.flow.runtime).toMatchObject({
      credentials: ['Edge switches'],
      execution_environment: 'Netops EE',
    });
    expect(sub.subflow?.nodes?.map((n) => n.key)).toEqual([
      'create-the-report-folder',
      'read-the-software-version',
      'check-the-version-is-supported',
      'record-the-pre-check',
    ]);
    expect(node(r.doc, 'read-the-software-version').settings).toEqual({
      become: true,
      timeout: '15m',
    });
    expect(r.counts).toEqual({ steps: 4, implemented: 4, drafts: 0 });
  });

  it('keeps a playbook from another repository as a step to check, naming where it lives', () => {
    const r = importWorkflow(jobTemplateFromExport(EXPORT, 'Elsewhere'), {
      key: 'x',
      newId: createIdFactory(),
      hasPlaybook: () => false,
      kind: 'awx_job_template',
    });
    // Bound, so implemented in format 2 (AFD-50); the counts and the note say to check it.
    expect(node(r.doc, 'elsewhere')).toMatchObject({
      status: 'implemented',
      impl: { kind: 'playbook', ref: 'site/other.yml' },
    });
    expect(r.counts.drafts).toBe(1);
    expect(r.notes.join('\n')).toContain(
      'site/other.yml (project Other, https://git.example.net/other.git) is not in this repository',
    );
  });

  it('reads a job template, its survey and its project through the API', async () => {
    const answers: Record<string, unknown> = {
      '/api/v2/job_templates/7/': {
        id: 7,
        name: 'Edge pre-checks',
        playbook: PRECHECKS,
        project: 3,
        survey_enabled: true,
        extra_vars: '{"out_dir": "/srv/reports"}',
        summary_fields: {
          project: { name: 'Netops' },
          credentials: [{ name: 'Edge switches', kind: 'net' }],
        },
      },
      '/api/v2/job_templates/7/survey_spec/': {
        spec: [{ variable: 'change_ticket', type: 'text' }],
      },
      '/api/v2/projects/3/': { scm_url: 'https://deploy:s3cret@git.example.net/netops.git' },
    };
    const reader: AwxReader = {
      get: async <T>(path: string) => answers[path] as T,
      all: async () => [],
    };
    const src = await jobTemplateFromApi(reader, 7);
    expect(src).toMatchObject({
      name: 'Edge pre-checks',
      id: 7,
      extraVars: { out_dir: '/srv/reports' },
    });
    expect(src.nodes[0]?.job).toMatchObject({
      playbook: PRECHECKS,
      project: 'Netops',
      scmUrl: 'https://git.example.net/netops.git',
    });
  });
});

describe('workflow job nodes with a playbook in the repository', () => {
  const data = JSON.parse(
    readFileSync(join(__dirname, '../../fixtures/awx/import/export.json'), 'utf8'),
  ) as AwxExport;

  it('stay playbook steps for playbooks the designer generated', async () => {
    const generated = (await playbooks(PRECHECKS)).get(PRECHECKS) as PlaybookForm;
    expect(expandable('flows/awx-e2e/generated/awx-e2e.yml', generated)).toBe(false);
    expect(expandable(PRECHECKS, generated)).toBe(true);
  });

  it('become subflows of the playbook steps, the node extra vars on each step', async () => {
    const src = workflowFromExport(data, 'AFD fixture · edge upgrade');
    // Point one job template at the netops pre-checks, as if the project were this repository.
    const job = src.nodes.find((n) => n.kind === 'job' && n.job) as (typeof src.nodes)[number];
    job.job = { ...job.job, credentials: job.job?.credentials ?? [], playbook: PRECHECKS };
    job.extraData = { out_dir: '/srv/edge', vault_password: 'x' };
    const r = importWorkflow(src, {
      key: 'edge',
      newId: createIdFactory(),
      hasPlaybook: () => true,
      playbooks: await playbooks(PRECHECKS),
    });
    const { findings, ok, text } = check(r.doc);
    // AFD-560: the jobs that stay whole playbooks lead nowhere when they fail (a warning).
    const errors = findings.filter((f) => f.severity === 'error');
    expect(errors).toEqual([]);
    expect(ok).toBe(true);
    expect(text).not.toContain('vault_password: x');
    const sub = node(r.doc, job.identifier);
    expect(sub.type).toBe('subflow');
    const step = sub.subflow?.nodes?.find((n) => n.key === 'record-the-pre-check');
    expect(step?.impl?.keywords?.vars).toEqual({ out_dir: '/srv/edge' });
    // AFD-490: as a flow input, the playbook's own value won over the node's extra vars.
    expect(r.doc.flow.inputs).not.toHaveProperty('out_dir');
  });
});

describe('AFD-27: the sanitized export an AI assistant reads', () => {
  const data = JSON.parse(
    readFileSync(join(__dirname, '../../fixtures/awx/import/export.json'), 'utf8'),
  ) as AwxExport;
  /** Nodes and wires by key: two imports differ only in their ids. */
  const shape = (doc: FlowDocument): unknown =>
    JSON.parse(
      JSON.stringify(doc, (k, v) => (k === 'id' || k === 'node' || k === 'in' ? undefined : v)),
    );

  it('imports to the same flow as the original export, with no secret values', () => {
    const name = 'AFD fixture · edge upgrade';
    const src = workflowFromExport(data, name);
    // A secret the AWX export kept in clear would still not leave the extension.
    const first = src.nodes.find((n) => n.kind === 'job') as (typeof src.nodes)[number];
    first.extraData = { ...first.extraData, api_token: 'tok-123-example' };
    const clean = sanitizedExport(src, 'workflow');
    const text = JSON.stringify(clean);
    expect(text).not.toContain('tok-123-example');
    expect(text).toContain('"api_token":"$encrypted$"');
    const again = workflowFromExport(clean, name);
    const opts = { key: 'edge', newId: createIdFactory(), hasPlaybook: () => true };
    expect(shape(importWorkflow(again, opts).doc)).toEqual(shape(importWorkflow(src, opts).doc));
  });

  it('a job template keeps its playbook, limit, survey (without secret defaults) and project', () => {
    const src = jobTemplateFromExport(EXPORT, 'Edge pre-checks');
    src.survey = [
      { variable: 'change_ticket', type: 'text', default: 'CHG0001' },
      { variable: 'enable_pw', type: 'password', default: 'secret-default' },
    ];
    const clean = sanitizedExport(src, 'job');
    expect(JSON.stringify(clean)).not.toContain('secret-default');
    expect(clean.projects).toEqual([
      { name: 'Netops', scm_url: 'https://git.example.net/netops.git' },
    ]);
    const back = jobTemplateFromExport(clean, 'Edge pre-checks');
    expect(back).toMatchObject({ limit: 'edge', nodes: [{ job: { playbook: PRECHECKS } }] });
    expect(back.survey).toEqual([
      { variable: 'change_ticket', type: 'text', default: 'CHG0001' },
      { variable: 'enable_pw', type: 'password' },
    ]);
  });

  it('the prompt names the source, the flow to write and the tools', () => {
    const text = importPrompt({
      sources: ['flows/edge/source/awx-export.json'],
      targets: ['flows/edge/edge.flow.yaml'],
      template: { kind: 'workflow', name: 'Edge upgrade' },
    });
    expect(text).toContain('the AWX workflow template "Edge upgrade"');
    expect(text).toContain('- flows/edge/source/awx-export.json → flows/edge/edge.flow.yaml');
    for (const tool of [
      'source_outline',
      'flow_new',
      'flow_edit',
      'set_io',
      'flow_validate',
      'flow_import',
    ])
      expect(text).toContain(tool);
    // AFD-69: the agent checks the layout it cannot see before it finishes.
    expect(text).toContain('flow_describe with layout: true ends with a layout check');
  });
});

describe('what AWX runs of a job, and with what (AFD-562)', () => {
  const template = (name: string, more: object = {}) => ({
    name,
    playbook: PRECHECKS,
    project: { name: 'Netops', type: 'project' },
    ...more,
  });
  const nodeOf = (identifier: string, name: string, more: object = {}) => ({
    identifier,
    unified_job_template: { name, type: 'job_template' },
    ...more,
  });
  const file = {
    job_templates: [
      template('Dry', { job_type: 'check', extra_vars: { site: 'x' } }),
      template('Part', { job_tags: 'pre, facts', skip_tags: 'slow' }),
      template('Whole', { job_tags: 'all', job_type: 'run' }),
      template('Vars', {
        limit: 'edge',
        extra_vars: 'level: template\nonly: template\nsite: template\nask: template\n',
        survey_enabled: true,
        related: {
          survey_spec: { spec: [{ variable: 'ask', type: 'text', default: 'survey' }] },
        },
      }),
    ],
    workflow_job_templates: [
      {
        name: 'Outer',
        limit: 'lab',
        extra_vars: { site: 'outer' },
        related: {
          workflow_nodes: [
            nodeOf('dry', 'Dry', { related: { success_nodes: [{ identifier: 'nest' }] } }),
            nodeOf('real', 'Dry', { job_type: 'run' }),
            nodeOf('part', 'Part'),
            nodeOf('whole', 'Whole'),
            {
              identifier: 'nest',
              unified_job_template: { name: 'Inner', type: 'workflow_job_template' },
              extra_data: { from_node: 1 },
            },
          ],
        },
      },
      {
        name: 'Inner',
        limit: 'web',
        extra_vars: { level: 'inner' },
        related: { workflow_nodes: [nodeOf('vars', 'Vars'), nodeOf('plain', 'Whole')] },
      },
    ],
  } as unknown as AwxExport;
  const load = (src: ReturnType<typeof workflowFromExport>, books = new Map()) =>
    importWorkflow(src, {
      key: 'job',
      newId: createIdFactory(),
      hasPlaybook: () => true,
      playbooks: books,
    });

  it.each([false, true])(
    'a check, tags and skip tags switch the step off (steps read: %s)',
    async (read) => {
      const { doc, notes, counts } = load(
        workflowFromExport(file, 'Outer'),
        read ? await playbooks(PRECHECKS) : new Map(),
      );
      const off = Object.fromEntries(
        ['dry', 'real', 'part', 'whole', 'vars'].map((k) => [k, !!node(doc, k).disabled]),
      );
      // `real`: whether its template takes the node's job type is not said.
      expect(off).toEqual({ dry: true, real: true, part: true, whole: false, vars: false });
      expect(node(doc, 'dry').intent).toMatch(
        /^Switched off by the import: AWX runs it as a check/,
      );
      expect(notes.join('\n')).toMatch(
        /"part" is switched off: AWX runs it with only the tasks tagged pre, facts, without the tasks tagged slow/,
      );
      expect(counts.drafts).toBeGreaterThanOrEqual(2);
      const { ok, findings } = check(doc);
      expect(ok).toBe(true);
      expect(findings.filter((f) => f.severity === 'error')).toEqual([]);
    },
  );

  it('a job template alone, from a file and from the API', async () => {
    const fromFile = jobTemplateFromExport(file, 'Dry');
    const reader = {
      get: async () => ({ ...template('Dry', { job_type: 'check' }), summary_fields: {} }),
      all: async () => [],
    } as unknown as AwxReader;
    for (const src of [fromFile, await jobTemplateFromApi(reader, 4)])
      expect(load(src).doc.nodes.find((n) => n.type === 'task')?.disabled).toBe(true);
  });

  it('variables of the template, its survey, the node and the workflows, in the order of AWX', () => {
    const { doc } = load(workflowFromExport(file, 'Outer'));
    // `site` is the outer workflow's: a flow input, which every step reads.
    expect(doc.flow.inputs?.site).toMatchObject({ default: 'outer' });
    expect(node(doc, 'vars').impl?.params).toEqual({
      level: 'inner',
      only: 'template',
      ask: 'survey',
      from_node: 1,
    });
    expect(node(doc, 'plain').impl?.params).toEqual({ level: 'inner', from_node: 1 });
  });

  it('a source that does not say what a template asks for: only hosts in all the limits', () => {
    const { doc, notes } = load(workflowFromExport(file, 'Outer'));
    expect(node(doc, 'vars').settings?.inventory_target).toBe('edge:&web:&lab');
    expect(node(doc, 'plain').settings?.inventory_target).toBe('web:&lab');
    expect(node(doc, 'whole').settings?.inventory_target).toBeUndefined();
    expect(notes.join('\n')).toMatch(/does not say whether these templates ask.*"nest", "vars"/);
  });

  // AWX 24.6.1, WorkflowJobNode.get_job_kwargs and _accept_or_ignore_job_kwargs.
  describe('AFD-562: a template takes only what it asks for at launch', () => {
    const asks = (on: boolean) =>
      Object.fromEntries(
        ['limit', 'tags', 'skip_tags', 'job_type', 'inventory', 'variables', 'scm_branch'].map(
          (k) => [`ask_${k}_on_launch`, on],
        ),
      );
    const inv = (name: string) => ({ inventory: { name, type: 'inventory' } });
    const own = { limit: 'core', extra_vars: { v: 'own' }, ...inv('Core site') };
    const nest = (identifier: string, name: string, more: object = {}) => ({
      identifier,
      unified_job_template: { name, type: 'workflow_job_template' },
      ...more,
    });
    const given = { limit: 'node', job_tags: 'one', extra_data: { v: 'node' } };
    const jobs = [nodeOf('core', 'Core', given), nodeOf('any', 'Any', given)];
    const inner = (name: string, on: boolean) => ({
      name,
      limit: 'edge',
      job_tags: 'ntp',
      extra_vars: { w: name },
      ...asks(on),
      related: { workflow_nodes: jobs },
    });
    const data = {
      job_templates: [
        template('Core', { ...own, ...asks(false) }),
        template('Any', { ...own, ...asks(true) }),
      ],
      workflow_job_templates: [
        { name: 'Bare', related: { workflow_nodes: jobs } },
        {
          name: 'Top',
          limit: 'lab',
          scm_branch: 'dev',
          extra_vars: { w: 'top' },
          ...inv('Lab site'),
          related: {
            workflow_nodes: [...jobs, nodeOf('real', 'Any', { job_type: 'check' })],
          },
        },
        {
          name: 'Outer',
          extra_vars: { w: 'top' },
          related: {
            workflow_nodes: [
              nest('asks', 'Asks', { limit: 'node', job_tags: 'all', job_type: 'check' }),
            ],
          },
        },
        {
          name: 'Outer2',
          extra_vars: { w: 'top' },
          related: { workflow_nodes: [nest('keeps', 'Keeps', { limit: 'node', job_tags: 'all' })] },
        },
        inner('Asks', true),
        inner('Keeps', false),
      ],
    } as unknown as AwxExport;
    const of = (name: string) => {
      const { doc, notes } = load(workflowFromExport(data, name));
      const step = (key: string) => {
        const n = node(doc, key);
        return [n.settings?.inventory_target, !!n.disabled, n.impl?.params];
      };
      return { step, notes: notes.join('\n') };
    };

    it('of its node', () => {
      const { step, notes } = of('Bare');
      expect(step('core')).toEqual(['core', false, { v: 'own' }]);
      expect(step('any')).toEqual(['node', true, { v: 'node' }]);
      expect(notes).toMatch(/these do not: "core" \(core, not node\)/);
      expect(notes).toContain('"core" does not take v in AWX');
    });

    it('of the workflow, which goes before the node, and never as a limit in a limit', () => {
      const { step, notes } = of('Top');
      expect(step('core')).toEqual(['core', false, { v: 'own' }]);
      // The hosts of the flow are the workflow's limit.
      expect(step('any')).toEqual([undefined, true, { v: 'node' }]);
      expect(step('real')).toEqual([undefined, true, { v: 'own' }]);
      expect(notes).toContain('another inventory than the flow: "core" (Core site)');
      expect(notes).toMatch(/a branch of their own: "any" \(dev\), "real" \(dev\)\./);
      expect(notes).not.toContain(':&');
    });

    it('of nested workflows, which take only what they ask for too', () => {
      const asked = of('Outer');
      expect(asked.step('core')).toEqual(['core', false, { v: 'own' }]);
      // The tags of the outer node, `all`, are in place of `ntp`; a workflow has no job type.
      expect(asked.step('any')).toEqual(['node', false, { v: 'node' }]);
      const kept = of('Outer2');
      expect(kept.step('core')).toEqual(['core', false, { v: 'own', w: 'Keeps' }]);
      expect(kept.step('any')).toEqual(['edge', true, { v: 'node', w: 'Keeps' }]);
      expect(kept.notes).toContain('"keeps" does not take w in AWX');
    });

    it('also after an export made for an assistant', () => {
      for (const name of ['Bare', 'Top', 'Outer', 'Outer2']) {
        const src = workflowFromExport(data, name);
        const again = workflowFromExport(sanitizedExport(src, 'workflow'), name);
        expect(load(again).notes).toEqual(load(src).notes);
      }
    });
  });

  it('an export made for an assistant keeps them', () => {
    const src = workflowFromExport(file, 'Outer');
    const again = workflowFromExport(sanitizedExport(src, 'workflow'), 'Outer');
    expect(
      flowText({ ...load(again).doc, flow: { ...load(again).doc.flow, id: 'x' } }).length,
    ).toBe(flowText({ ...load(src).doc, flow: { ...load(src).doc.flow, id: 'x' } }).length);
  });
});
