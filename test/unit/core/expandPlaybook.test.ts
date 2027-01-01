// AFD-566: a step bound to a playbook becomes a subflow of the playbook's work, so a host that fails
// in it takes its failed path and the run does not end with it; refused where steps would do
// something else than the playbook.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyOps } from '../../../src/core/ai/ops';
import { canvasMenu } from '../../../src/core/flow/canvasMenu';
import { planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel, modelOf, ROOT } from '../../../src/core/flow/model';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { expandRoleSource } from '../../../src/core/import/expandRole';
import type { SourceIO } from '../../../src/core/import/read';
import { cutShort, cutShortLines } from '../../../src/core/run/cutShort';
import { roleFindings } from '../../../src/node/roleRefs';
import { playbookFlow, UPGRADE } from '../../shared/playbookStep';

const PATH = 'playbooks/upgrade.yml';

/** A repository held in memory. */
function repo(files: Record<string, string>): SourceIO {
  return {
    read: async (p) => files[p],
    list: async (dir) => {
      const names = new Map<string, boolean>();
      for (const f of Object.keys(files)) {
        if (!f.startsWith(`${dir}/`)) continue;
        const [name = '', ...rest] = f.slice(dir.length + 1).split('/');
        names.set(name, rest.length > 0);
      }
      return [...names].map(([name, isDir]) => ({ name, dir: isDir }));
    },
  };
}

const docOf = (text: string): FlowDocument => {
  const doc = parseFlow(text).doc;
  if (!doc) throw new Error('does not parse');
  return doc;
};
const nodeOf = (doc: FlowDocument, key: string) =>
  [...modelOf(doc).nodes.values()].find((e) => e.node.key === key)?.node as FlowNode;
const codes = (doc: FlowDocument) => validateFlow(doc).findings.map((f) => f.code);

async function expand(text: string, files: Record<string, string>) {
  const step = nodeOf(docOf(text), 'upgrade');
  const read = await expandRoleSource(
    repo(files),
    { key: step.key, impl: step.impl, inputs: step.inputs },
    createIdFactory(),
  );
  if (!read.source || !read.expanded) return { read };
  const plan = planCommand(
    text,
    { kind: 'expandRole', id: step.id, source: read.source, expanded: read.expanded },
    { newId: createIdFactory() },
  );
  return { read, text: plan.text, doc: docOf(plan.text) };
}

const play = (hosts: string, more = '') =>
  `- name: Work\n  hosts: ${hosts}\n  gather_facts: false\n${more}  tasks:\n    - name: Ping\n      ansible.builtin.ping:\n`;
const refusal = async (files: Record<string, string>, text = playbookFlow()) =>
  (await expand(text, files)).read.error;

describe('expanding a playbook step', () => {
  it('its failed hosts get a way on, and neither warning is left', async () => {
    const before = docOf(playbookFlow());
    expect(codes(before)).toEqual(
      expect.arrayContaining(['step-can-end-run', 'playbook-port-unroutable']),
    );
    const { read, doc } = await expand(playbookFlow(), { [PATH]: UPGRADE });
    expect(read.error).toBeUndefined();
    const node = nodeOf(doc as FlowDocument, 'upgrade');
    expect(node.type).toBe('subflow');
    expect(node.impl).toBeUndefined();
    expect(node.expanded_from).toMatchObject({ playbook: PATH, files: [PATH], mode: 'tasks' });
    const { findings } = validateFlow(doc as FlowDocument);
    expect(findings.filter((f) => f.severity === 'error')).toEqual([]);
    expect(codes(doc as FlowDocument)).not.toContain('step-can-end-run');
    expect(codes(doc as FlowDocument)).not.toContain('playbook-port-unroutable');
    expect((doc as FlowDocument).edges).toEqual(before.edges);
  });

  it('plays on afd_hosts take the hosts that arrive, a play on other hosts keeps its own', async () => {
    const { doc, read } = await expand(playbookFlow(), {
      [PATH]: [
        play(`"{{ afd_hosts | default('switches') }}"`),
        play('balancers').replace('Work', 'Drain'),
      ].join(''),
    });
    const plays = nodeOf(doc as FlowDocument, 'upgrade').subflow?.nodes ?? [];
    expect(plays.map((n) => n.settings?.inventory_target)).toEqual([undefined, 'balancers']);
    expect(read.notes.join(' ')).toContain('Drain (balancers)');
  });

  it('a playbook of one play on hosts of its own keeps them too', async () => {
    const { doc } = await expand(playbookFlow(), { [PATH]: play('balancers') });
    const [only] = nodeOf(doc as FlowDocument, 'upgrade').subflow?.nodes ?? [];
    expect(only?.settings).toMatchObject({ inventory_target: 'balancers', target_mode: 'play' });
  });

  it("the step's values win over the vars of the play, and its inputs reach the steps", async () => {
    const text = playbookFlow('{image: "9.3.1"}', 'release: {type: string, from: flow.release}');
    const { doc } = await expand(text, {
      [PATH]: `- hosts: "{{ afd_hosts }}"\n  gather_facts: false\n  vars: {image: old, release: old}\n  tasks:\n    - ansible.builtin.debug: {msg: "{{ image }} {{ release }}"}\n`,
    });
    const node = nodeOf(doc as FlowDocument, 'upgrade');
    expect(node.inputs?.image?.default).toBe('9.3.1');
    expect(node.inputs?.release?.from).toBe('flow.release');
    expect(Object.keys(node.subflow?.nodes?.[0]?.inputs ?? {}).sort()).toEqual([
      'image',
      'release',
    ]);
  });

  it('refuses where the steps would do something else, and says why', async () => {
    expect(await refusal({})).toMatch(/cannot be expanded/);
    expect(await refusal({ [PATH]: play('"{{ afd_hosts }}"', '  serial: [1, 5]\n') })).toMatch(
      /batches of several sizes/,
    );
    expect(await refusal({ [PATH]: play('"{{ afd_hosts }}:!spare"') })).toMatch(/cannot combine/);
    const ok = { [PATH]: play('"{{ afd_hosts }}"') };
    expect(await refusal({ ...ok, 'playbooks/group_vars/all.yml': 'a: 1\n' })).toMatch(
      /playbooks\/group_vars/,
    );
    expect(
      await refusal({
        ...ok,
        'playbooks/group_vars/all.yml': 'a: 1\n',
        'playbooks/inventory.yml': 'all: {}\n',
      }),
    ).toBeUndefined();
    expect(
      await refusal({
        [PATH]: play('"{{ afd_hosts }}"').replace(
          'ansible.builtin.ping:',
          'ansible.builtin.debug: {msg: "{{ afd_hosts }}"}',
        ),
      }),
    ).toMatch(/read afd_hosts/);
    expect(
      await refusal({
        [PATH]: '- import_playbook: other.yml\n  when: ready\n',
        'playbooks/other.yml': play('"{{ afd_hosts }}"'),
      }),
    ).toMatch(/with when/);
  });

  it('collapses back to the playbook step', async () => {
    const before = playbookFlow('{image: "9.3.1"}');
    const { text } = await expand(before, { [PATH]: UPGRADE });
    const id = nodeOf(docOf(before), 'upgrade').id;
    const back = planCommand(
      text as string,
      { kind: 'collapseRole', id },
      { newId: createIdFactory() },
    );
    const { status: _s, ...rest } = nodeOf(docOf(back.text), 'upgrade');
    expect(rest).toEqual(nodeOf(docOf(before), 'upgrade'));
  });

  it('the menu offers it only to a host that reads playbooks', async () => {
    const labels = (doc: FlowDocument, hostActions?: ReadonlySet<string>) =>
      canvasMenu(
        buildModel(doc),
        { kind: 'node', id: nodeOf(doc, 'upgrade').id },
        {
          mode: 'design',
          level: ROOT,
          stale: false,
          openPorts: [],
          hasPlay: () => true,
          ...(hostActions ? { hostActions } : {}),
        },
      ).flatMap((e) => (e.type === 'item' ? [e.label] : []));
    const step = docOf(playbookFlow());
    expect(labels(step)).toContain('Expand into Subflow');
    expect(labels(step, new Set(['expandRole']))).not.toContain('Expand into Subflow');
    expect(labels(step, new Set(['expandPlaybook']))).toContain('Expand into Subflow');
    const { doc } = await expand(playbookFlow(), { [PATH]: UPGRADE });
    expect(labels(doc as FlowDocument)).toEqual(
      expect.arrayContaining(['Collapse to Playbook Step', 'Update Expanded Playbook']),
    );
  });

  it('Problems says when the playbook changed since, and when it is gone', async () => {
    const { doc } = await expand(playbookFlow(), { [PATH]: UPGRADE });
    const root = mkdtempSync(join(tmpdir(), 'afd-book-'));
    mkdirSync(join(root, 'playbooks'));
    writeFileSync(join(root, PATH), UPGRADE);
    const said = () => roleFindings(doc as FlowDocument, root).map((f) => [f.code, f.severity]);
    expect(said()).toEqual([]);
    writeFileSync(join(root, PATH), `${UPGRADE}# changed\n`);
    expect(said()).toEqual([['role-source', 'info']]);
    rmSync(join(root, PATH));
    expect(said()).toEqual([['role-source', 'warning']]);
    rmSync(root, { recursive: true });
  });

  it('a run is asked about while it is one step, not once expanded or accepted', async () => {
    const asked = (doc: FlowDocument) => {
      const { model, findings } = validateFlow(doc);
      return cutShortLines(cutShort(model, findings));
    };
    const step = docOf(playbookFlow());
    const lines = asked(step);
    expect(lines).toHaveLength(3);
    expect(lines.join('\n')).toContain('Ansible ends the run');
    expect(lines.join('\n')).toContain('"recover" never runs for it');
    const { doc } = await expand(playbookFlow(), { [PATH]: UPGRADE });
    expect(asked(doc as FlowDocument)).toEqual([]);
  });

  it('the AI op expands it too', async () => {
    const out = await applyOps(playbookFlow(), [{ op: 'expand_role', node: 'upgrade' }], {
      newId: createIdFactory(),
      source: async () => repo({ [PATH]: UPGRADE }),
    });
    expect(nodeOf(docOf(out.text), 'upgrade').type).toBe('subflow');
  });
});
