// AFD-61: a flow imported from a playbook takes the playbook's later changes without losing the
// designer's: the source's version where only the source changed, a conflict where both did, new
// tasks after the task before them, steps whose task is gone flagged.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { type FlowCommand, planCommand } from '../../../src/core/flow/commands';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import { flowText } from '../../../src/core/flow/text';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { importPlaybook } from '../../../src/core/import/playbook';
import type { SourceIO } from '../../../src/core/import/read';
import { planReimport, stepDesign } from '../../../src/core/import/reimport';
import { readPlaybook } from '../../../src/core/import/source';

const schema = createSchemaValidator();
const ctx = { newId: createIdFactory() };

const PLAYBOOK = `- name: Edge baseline
  hosts: edge
  gather_facts: false
  tasks:
    - name: Check reachability
      ansible.builtin.ping:
    - name: Push NTP
      ansible.builtin.debug:
        msg: ntp
    - name: Push AAA
      ansible.builtin.debug:
        msg: aaa
    - name: Save config
      ansible.builtin.debug:
        msg: save
`;

async function imported(text: string): Promise<string> {
  const io: SourceIO = { read: async () => text, list: async () => [] };
  const read = await readPlaybook(io, 'site.yml');
  if (!read.playbook) throw new Error(read.notes.join('\n'));
  const r = importPlaybook(read.playbook, {
    key: 'edge',
    newId: createIdFactory(),
    generatedDir: 'flows/edge/generated',
  });
  return flowText(r.doc);
}
const doc = (text: string) => parse(text) as FlowDocument;
const step = (text: string, title: string) =>
  [...buildModel(doc(text)).nodes.values()].find((e) => e.node.title === title)?.node as FlowNode;
const run = (text: string, cmd: FlowCommand) => planCommand(text, cmd, ctx).text;

describe('re-import from source (AFD-61)', () => {
  it('each imported step records its task and how it looked', async () => {
    const text = await imported(PLAYBOOK);
    const ntp = step(text, 'Push NTP');
    expect(ntp.origin).toEqual({ task: 'site.yml#Push NTP#1', design: stepDesign(ntp) });
    expect(schema(doc(text))).toEqual([]);
  });

  it('merges: source-only changes apply, both-changed conflict, new tasks follow, gone ones are flagged', async () => {
    let mine = await imported(PLAYBOOK);
    // The designer changes Push AAA and Save config.
    mine = run(mine, {
      kind: 'updateNode',
      id: step(mine, 'Push AAA').id,
      patch: { intent: 'AAA with TACACS' },
    });
    mine = run(mine, {
      kind: 'updateNode',
      id: step(mine, 'Save config').id,
      patch: { title: 'Save running config' },
    });
    // The playbook changes NTP (only the source) and Save (both), adds a task, drops AAA.
    const changed = PLAYBOOK.replace('msg: ntp', 'msg: ntp v2')
      .replace('msg: save', 'msg: save v2')
      .replace(
        '    - name: Save config',
        '    - name: Push syslog\n      ansible.builtin.debug:\n        msg: syslog\n    - name: Save config',
      )
      .replace('    - name: Push AAA\n      ansible.builtin.debug:\n        msg: aaa\n', '');
    const fresh = doc(await imported(changed));
    const plan = planReimport(doc(mine), fresh);
    expect(plan.updates.map((u) => [u.key, u.changed])).toEqual([['push-ntp', ['impl']]]);
    expect(plan.conflicts.map((u) => u.key)).toEqual(['save-config']);
    expect(plan.adds.map((a) => [a.step.title, a.after])).toEqual([
      ['Push syslog', step(mine, 'Push NTP').id],
    ]);
    expect(plan.gone.map((g) => g.key)).toEqual(['push-aaa']);
    expect(plan.same).toBe(1); // Check reachability

    // Applied without the conflict: NTP takes the source, Save keeps the designer's version and
    // notes the source's, so the conflict is not offered again.
    const merged = run(mine, {
      kind: 'reimport',
      updates: plan.updates,
      adds: plan.adds,
      gone: plan.gone.map((g) => g.node),
      keep: plan.conflicts.map((c) => ({ node: c.node, design: c.design })),
    });
    const settled = planReimport(doc(merged), fresh);
    expect(
      [settled.updates, settled.conflicts, settled.adds, settled.gone].map((l) => l.length),
    ).toEqual([0, 0, 0, 0]);
    expect(step(merged, 'Push NTP').impl?.params).toEqual({ msg: 'ntp v2' });
    expect(step(merged, 'Save running config').impl?.params).toEqual({ msg: 'save' });
    const syslog = step(merged, 'Push syslog');
    expect(syslog.origin?.task).toBe('site.yml#Push syslog#1');
    const wires = doc(merged).edges.map((e) => [e.from.node, e.to.node]);
    expect(wires).toContainEqual([step(merged, 'Push NTP').id, syslog.id]);
    expect(step(merged, 'Push AAA').origin?.gone).toBe(true);
    expect(validateFlow(doc(merged)).findings.map((f) => f.code)).toContain('import-gone');
    expect(schema(doc(merged))).toEqual([]);

    // Taking the source on the conflict too; a second re-import has nothing left to do.
    const all = run(mine, {
      kind: 'reimport',
      updates: [...plan.updates, ...plan.conflicts],
      adds: plan.adds,
      gone: plan.gone.map((g) => g.node),
    });
    expect(step(all, 'Save config').impl?.params).toEqual({ msg: 'save v2' });
    const again = planReimport(doc(all), fresh);
    expect([again.updates, again.conflicts, again.adds, again.gone].map((l) => l.length)).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('AFD-148: consecutive new tasks keep their order (P → A → B → C, not P → C → B → A)', async () => {
    const mine = await imported(PLAYBOOK);
    const added = ['A', 'B', 'C']
      .map((t) => `    - name: Push ${t}\n      ansible.builtin.debug:\n        msg: ${t}\n`)
      .join('');
    const fresh = doc(
      await imported(PLAYBOOK.replace('    - name: Push AAA', `${added}    - name: Push AAA`)),
    );
    const plan = planReimport(doc(mine), fresh);
    expect(plan.adds.map((a) => a.step.title)).toEqual(['Push A', 'Push B', 'Push C']);
    const merged = run(mine, {
      kind: 'reimport',
      updates: [],
      adds: plan.adds,
      gone: [],
    });
    // Walk ok_hosts from Push NTP: the new steps come in the source's order, then Push AAA.
    const d = doc(merged);
    const next = (id: string) =>
      d.edges.find((e) => e.from.node === id && e.from.port === 'ok_hosts')?.to.node;
    const order: string[] = [];
    for (let at = next(step(merged, 'Push NTP').id); at && order.length < 5; at = next(at))
      order.push(d.nodes.find((n) => n.id === at)?.title ?? at);
    expect(order.slice(0, 4)).toEqual(['Push A', 'Push B', 'Push C', 'Push AAA']);
  });
});

describe('what a re-import does not merge (AFD-562)', () => {
  const FULL = `- name: One
  hosts: edge
  gather_facts: false
  vars: {level: 1}
  tasks:
    - name: Look
      ansible.builtin.ping:
    - name: Change
      block:
        - name: Push
          ansible.builtin.ping:
        - name: Reload
          ansible.builtin.ping:
      rescue:
        - name: Roll back
          ansible.builtin.ping:
    - include_tasks: more.yml
      when: site == 'north'
    - name: Save
      ansible.builtin.debug: {msg: "{{ level }}"}
      notify: Restart
  handlers:
    - name: Restart
      ansible.builtin.ping:
- name: Two
  hosts: web
  gather_facts: false
  tasks:
    - name: Report
      ansible.builtin.ping:
`;
  const book = async (text: string) => {
    const io: SourceIO = {
      read: async (p) =>
        p === 'more.yml'
          ? '- name: North a\n  ansible.builtin.ping:\n- name: North b\n  ansible.builtin.ping:\n'
          : text,
      list: async () => [],
    };
    const read = await readPlaybook(io, 'site.yml');
    if (!read.playbook) throw new Error(read.notes.join('\n'));
    const r = importPlaybook(read.playbook, {
      key: 'edge',
      newId: createIdFactory(),
      generatedDir: 'g',
    });
    return doc(flowText(r.doc));
  };
  const said = async (from: string, to: string) => {
    expect(FULL).toContain(from);
    const plan = planReimport(await book(FULL), await book(FULL.replace(from, to)));
    return plan.unmerged;
  };

  it('says nothing for a flow that is as its source', async () => {
    expect(await said('hosts: edge', 'hosts: edge')).toEqual([]);
  });

  it.each([
    [
      'the hosts of the first play',
      'hosts: edge',
      'hosts: core',
      /^The hosts the flow starts on: .*core.*edge/,
    ],
    [
      'the hosts of a later play',
      'hosts: web',
      'hosts: db',
      /^"Two", its hosts: db in the source, web here$/,
    ],
    ['a condition', "'north'", "'south'", /its condition: .*south.*north/],
    [
      'a new condition',
      '    - name: Save\n',
      '    - meta: end_host\n      when: x\n    - name: Save\n',
      /^"End here\?.*only in the source/,
    ],
    [
      'who notifies a handler',
      '      notify: Restart\n',
      '',
      /^"Save", the handlers it notifies: nothing in the source, "restart" here$/,
    ],
    ['a value of the play', 'level: 1', 'level: 2', /^Input level: 2 in the source, 1 here$/],
    [
      'the shape of a block',
      '        - name: Reload\n          ansible.builtin.ping:\n      rescue:\n',
      '      rescue:\n        - name: Reload\n          ansible.builtin.ping:\n',
      /^"Reload": in "One" in the source, in "Change" here$/,
    ],
    [
      'the order',
      '        - name: Push\n          ansible.builtin.ping:\n        - name: Reload\n',
      '        - name: Reload\n          ansible.builtin.ping:\n        - name: Push\n',
      /^The first of "Change": "Reload" in the source, "Push" here$/,
    ],
  ])('names a change of %s', async (_, from, to, line) => {
    expect(await said(from, to)).toContainEqual(expect.stringMatching(line));
  });

  it('AFD-562: names a play variable of two plays, and a role the source no longer has', async () => {
    const plays = (second: string, roles = '[ntp, wipe]') => `- hosts: edge
  gather_facts: false
  vars: {image: v1, db_password: old}
  tasks:
    - name: Copy
      ansible.builtin.debug: {msg: "{{ image }} {{ db_password }}"}
- hosts: edge
  gather_facts: false
  vars: {image: ${second}, db_password: ${second}-key}
  tasks:
    - name: Copy again
      ansible.builtin.debug: {msg: "{{ image }} {{ db_password }}"}
    - name: And again
      ansible.builtin.debug: {msg: "{{ image }}"}
- name: Clean
  hosts: edge
  gather_facts: false
  roles: ${roles}
`;
    const now = await book(plays('v5'));
    expect(planReimport(now, await book(plays('v5'))).unmerged).toEqual([]);
    const changed = planReimport(now, await book(plays('v6'))).unmerged;
    expect(changed).toContain(
      'Input image of "Copy again", "And again": v6 in the source, v5 here',
    );
    expect(changed.join()).not.toMatch(/v[56]-key/);
    const fewer = planReimport(now, await book(plays('v5', '[ntp]'))).unmerged;
    expect(fewer).toContain('"wipe" is not in the source');
    // A step renamed here is read by its new key: no difference.
    const reads = `- hosts: edge
  gather_facts: false
  tasks:
    - name: Ask
      ansible.builtin.command: id
      register: who
    - name: Tell
      ansible.builtin.debug: {msg: "{{ who.stdout }}"}
`;
    const asked = flowText(await book(reads));
    const renamed = run(asked, {
      kind: 'updateNode',
      id: step(asked, 'Ask').id,
      patch: { key: 'asked' },
    });
    expect(step(renamed, 'Tell').inputs?.who_stdout?.from ?? renamed).toContain('asked');
    expect(planReimport(doc(renamed), await book(reads)).unmerged).toEqual([]);
  });

  it('leaves out steps of the designer and those the merge adds or flags', async () => {
    const mine = flowText(await book(FULL));
    const push = step(mine, 'Push');
    const wire = [...buildModel(doc(mine)).edges.values()].find(
      ({ edge }) => edge.from.node === push.id && edge.from.port === 'ok_hosts',
    )?.edge.id as string;
    const text = run(mine, {
      kind: 'addNode',
      parent: buildModel(doc(mine)).nodes.get(push.id)?.level as string,
      type: 'task',
      title: 'My check',
      insertOn: wire,
    });
    const source = FULL.replace(
      '    - name: Save\n',
      '    - name: New\n      ansible.builtin.ping:\n    - name: Save\n',
    ).replace('    - name: Look\n      ansible.builtin.ping:\n', '');
    const plan = planReimport(doc(text), await book(source));
    expect([plan.adds.length, plan.gone.length]).toEqual([1, 1]);
    expect(plan.unmerged).toEqual([]);
  });
});
