// AFD-14: codegen applies settings.inventory_target. A node's work runs once on its target (or the
// nearest enclosing subflow's) and the arriving hosts leave together. The engine suite runs these
// plays for real (test/engine, `just test-engine`); here: their shape and the helpers.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { playNode } from '../../../src/core/awx/events';
import { optionA } from '../../../src/core/engine/optionA';
import {
  effectiveTargets,
  namesPattern,
  patternWords,
  resolvePattern,
  targetUses,
} from '../../../src/core/engine/targets';
import { buildModel } from '../../../src/core/flow/model';
import type { FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { summarizeRun } from '../../../src/core/run/events';
import {
  realRunLines,
  realRunQuestion,
  sameFacts,
  targetLines,
} from '../../../src/core/run/launch';
import { launchFacts } from '../../../src/node/run/facts';

const FIXTURE = join(__dirname, '../../fixtures/engine/inventory-target.flow.yaml');
const base = () => parse(readFileSync(FIXTURE, 'utf8')) as FlowDocument;
type Play = Record<string, unknown> & {
  name?: string;
  hosts?: string;
  vars?: Record<string, unknown>;
  tasks?: Record<string, unknown>[];
};

function plays(doc: FlowDocument) {
  const out = optionA.generate(doc, { source: 'inventory-target.flow.yaml' });
  expect(out.ok, JSON.stringify(out.findings)).toBe(true);
  const all = out.files.flatMap((f) => parse(f.text) as Play[]);
  const of = (node: FlowNode) =>
    all.filter((p) => (p.tags as string[] | undefined)?.includes(`node_${node.id}`));
  return { out, all, of };
}
const find = (doc: FlowDocument, key: string) =>
  [...buildModel(doc).nodes.values()].find((n) => n.node.key === key)?.node as FlowNode;

describe('inventory_target in Option A', () => {
  const doc = base();
  const { of, out } = plays(doc);

  it('a node with a target gets three plays: arriving hosts, the work on the target, route', () => {
    const [arrive, work, route] = of(find(doc, 'drain'));
    expect(arrive).toMatchObject({
      name: '[drain] Drain the pool: arriving hosts',
      hosts: 'flow_precheck_ok_hosts',
      tasks: [{ 'ansible.builtin.group_by': { key: 'flow_drain_arriving' } }],
    });
    expect(work?.name).toBe('[drain] Drain the pool');
    expect(work?.hosts).toBe('{{ lb_group }}');
    expect(work?.vars?.afd_arriving).toBe("{{ groups['flow_drain_arriving'] | default([]) }}");
    expect(work?.tasks?.[0]).toEqual({
      name: '[drain] no host arrived',
      'ansible.builtin.meta': 'end_play',
      when: 'afd_arriving | length == 0',
    });
    expect(route?.hosts).toBe('flow_drain_arriving');
    expect(route?.vars?.afd_target_pattern).toBe('{{ lb_group }}');
    // max_fail_percentage 50 tolerates a share of the target; an empty target fails everyone.
    const routeTask = route?.tasks?.find((t) => String(t.name).startsWith('[drain] route'));
    expect((routeTask?.['ansible.builtin.group_by'] as { key: string } | undefined)?.key).toBe(
      "{{ 'flow_drain_failed_hosts' if (afd_target | length == 0 or (afd_target_failed | length) * 100 > 50 * (afd_target | length)) else 'flow_drain_ok_hosts' }}",
    );
  });

  it('counts the target hosts this run includes, not those a limit leaves out (AFD-560)', () => {
    const [, work, route] = of(find(doc, 'drain'));
    const tasks = work?.tasks ?? [];
    const fact = tasks.find((t) => t['ansible.builtin.set_fact']);
    // The play's own host list: Ansible has taken the limit off it, and hosts lost in it are kept.
    expect(JSON.stringify(fact)).toContain('intersect(ansible_play_hosts_all)');
    const mark = tasks.findIndex((t) => t['ansible.builtin.group_by']);
    expect(tasks[mark]).toMatchObject({
      'ansible.builtin.group_by': { key: 'flow_drain_target_here' },
    });
    expect(mark).toBeLessThan(tasks.findIndex((t) => t.block));
    expect(route?.vars?.afd_target).toBe(
      "{{ hostvars[groups['flow_drain_target_here'] | first].afd_target_hosts if groups['flow_drain_target_here'] | default([]) else [] }}",
    );
    const none = route?.tasks?.find((t) => t.name === '[drain] target matched no host');
    expect(none?.when).toBe('afd_target | length == 0');
    expect(JSON.stringify(none)).toContain('has no host left in this run');
  });

  it('inputs come from the first arriving host; outputs go back from the first finished target host', () => {
    const [, work, route] = of(find(doc, 'announce'));
    expect(work?.vars?.word).toBe('{{ hostvars[afd_arriving | first].afd_precheck__note }}');
    const facts = route?.tasks?.find((t) => t['ansible.builtin.set_fact']);
    expect(facts).toMatchObject({
      'ansible.builtin.set_fact': {
        announce_out: '{{ hostvars[afd_target_done | first].announce_out }}',
      },
      // AFD-114: only when the target host set it (a stub registers nothing).
      when: 'afd_target_done | length > 0 and hostvars[afd_target_done | first].announce_out is defined',
    });
    // The consumer reads the copied register as usual.
    const [consume] = of(find(doc, 'consume'));
    expect(consume?.vars?.line).toBe('{{ announce_out.stdout }}');
  });

  it('inner steps inherit the subflow target; its decision stays on the arriving hosts', () => {
    expect(of(find(doc, 'quiesce')).map((p) => p.hosts)).toEqual([
      'flow_announce_ok_hosts',
      'lb',
      'flow_maint__quiesce_arriving',
    ]);
    const decision = of(find(doc, 'still-ok'));
    expect(decision).toHaveLength(1);
    expect(decision[0]?.hosts).toBe('flow_maint__quiesce_ok_hosts');
    expect(out.files.map((f) => f.name)).toEqual([
      'inventory-target.yml',
      'inventory-target.maint.yml',
    ]);
  });

  it('a timeout port routes on a target that timed out', () => {
    const d = base();
    const drain = find(d, 'drain');
    drain.ports = ['timeout'];
    drain.settings = { inventory_target: 'lb', timeout: '30s' };
    const [, work, route] = plays(d).of(drain);
    const block = work?.tasks?.at(-1) as { rescue: Record<string, { key: string }>[] };
    expect(block.rescue[0]?.['ansible.builtin.group_by']?.key).toContain(
      "'flow_drain_target_timeout' if",
    );
    const routeTask = route?.tasks?.find((t) => String(t.name).startsWith('[drain] route'));
    expect(routeTask?.name).toBe('[drain] route ok_hosts, failed_hosts, timeout');
  });

  it('a playbook binding runs on the target through afd_hosts; ports it cannot route are warned', () => {
    const d = base();
    const drain = find(d, 'drain');
    drain.impl = { kind: 'playbook', ref: 'playbooks/drain.yml' };
    drain.ports = ['unreachable'];
    const { of: ofD, out: o } = plays(d);
    const [arrive, imported, done, route] = ofD(drain);
    expect(arrive?.name).toBe('[drain] Drain the pool: arriving hosts');
    expect(imported?.import_playbook).toBe('../../../playbooks/drain.yml');
    expect(imported?.vars?.afd_hosts).toBe(
      "{{ (afd_arriving | length > 0) | ternary(afd_target_pattern, 'afd_no_hosts') }}",
    );
    expect(done?.name).toBe('[drain] Drain the pool: target done');
    expect(route?.name).toBe('[drain] Drain the pool: route');
    expect(o.findings.map((f) => f.code)).toContain('codegen-target-ports');
  });

  it('decisions, approvals, parallels and joins ignore it, with a validator warning', () => {
    const d = base();
    const decision = find(d, 'still-ok');
    decision.settings = { inventory_target: 'lb' };
    expect(effectiveTargets(buildModel(d)).has(decision.id)).toBe(false);
    expect(validateFlow(d).findings.filter((f) => f.code === 'inventory-target-ignored')).toEqual([
      expect.objectContaining({ node: decision.id, severity: 'warning' }),
    ]);
  });
});

describe('a target that may be empty is passed over (AFD-562)', () => {
  const doc = base();
  for (const key of ['announce', 'maint'])
    Object.assign(find(doc, key).settings ?? {}, { target_optional: true });
  const { of, all, out } = plays(doc);

  it('a step and a subflow ask first whether any of their hosts is in the run', () => {
    for (const key of ['announce', 'maint']) {
      const [arrive, ask] = of(find(doc, key)).filter((p) => p.hosts);
      expect(arrive?.tasks).toEqual([
        {
          name: `[${key}] arriving`,
          'ansible.builtin.group_by': { key: `flow_${key}_arrived` },
        },
      ]);
      const route = ask?.tasks?.find((t) => t.name === `[${key}] route the hosts that arrived`);
      const to = (route?.['ansible.builtin.group_by'] as { key: string } | undefined)?.key;
      // Ansible's own list of the play: the limit is off it, and hosts lost earlier still count.
      expect(to).toContain('intersect(ansible_play_hosts_all) | length == 0');
      expect(to).toContain(`'flow_${key}_ok_hosts' if`);
      expect(to).toContain(`else 'flow_${key}_target_in_run'`);
    }
    const inner = all.find((p) => p.name === '[quiesce] Quiesce the pool: arriving hosts');
    expect(inner?.hosts).toBe('flow_maint_target_in_run');
  });

  it('a target without the mark keeps its plays, and failing all is still the rule', () => {
    const [arrive, work] = of(find(doc, 'drain'));
    expect(arrive?.hosts).toBe('flow_precheck_ok_hosts');
    expect(work?.hosts).toBe('{{ lb_group }}');
  });

  it('the plays are the node’s own in an AWX job too', () => {
    const map = new Map([['[maint] Maintenance', 'ID']]);
    const ask = of(find(doc, 'maint')).filter((p) => p.hosts)[1]?.name as string;
    expect(playNode(new Map([[ask.replace(/: are its hosts.*/, ''), 'ID']]), ask)).toBe('ID');
    expect(playNode(map, '[maint] Maintenance: are its hosts in the run')).toBe('ID');
  });

  it('the summary says which steps were passed over and why', () => {
    const maint = find(doc, 'maint');
    const msg = 'Passed over: the hosts of lb are left out of this run';
    const line = {
      event: 'result',
      node: maint.id,
      play: '[maint] Maintenance on the load balancers: are its hosts in the run',
      task: '[maint] target is not in the run',
      host: 'h01',
      status: 'ok',
      out: { msg },
    };
    const s = summarizeRun(`${JSON.stringify(line)}\n`, out.routes);
    expect(s.passedOver).toEqual({ [maint.id]: msg });
  });

  it('the launch check still names a target the inventory does not have', () => {
    const uses = targetUses(buildModel(doc));
    expect(uses).toContainEqual({ target: 'lb', nodes: ['announce', 'quiesce'], optional: true });
    const [line] = targetLines([
      { declared: 'lbb', pattern: 'lbb', nodes: ['maint'], optional: true, count: 0, prod: [] },
    ]);
    expect(line).toContain('lbb: matches no host in the inventory');
    expect(line).toContain('check the name');
  });
});

describe('a subflow whose target’s hosts go their own way (AFD-562)', () => {
  const doc = base();
  Object.assign(find(doc, 'maint').settings ?? {}, { target_mode: 'play' });
  const { of, out } = plays(doc);

  it('its steps run on the target hosts themselves, and the hosts that arrived wait', () => {
    const [work, ...more] = of(find(doc, 'quiesce'));
    expect(more).toEqual([]);
    expect(work?.hosts).toBe('flow_maint_target_in_run');
    const last = of(find(doc, 'maint')).at(-1);
    expect(last?.hosts).toBe('flow_maint_arriving:flow_maint_target_in_run');
  });

  it('the launch still names its hosts, and a drawn target is as it was', () => {
    expect(targetUses(buildModel(doc)).map((u) => u.target)).toContain('lb');
    const before = plays(base());
    const drain = (p: typeof before, d: FlowDocument) => p.of(find(d, 'drain'));
    expect(drain({ of, out } as typeof before, doc)).toEqual(drain(before, base()));
  });

  it('a target host that fails is failed in the outcome, also when it never arrived', () => {
    const text = out.files.map((f) => f.text).join('\n');
    expect(text).toMatch(/groups\['flow_maint_target_failed'\]|flow_maint_target_failed/);
  });
});

describe('target helpers', () => {
  it('targetUses lists each target with its nodes, inherited ones included', () => {
    expect(targetUses(buildModel(base()))).toEqual([
      { target: '{{ lb_group }}', nodes: ['drain'] },
      { target: 'lb', nodes: ['announce', 'quiesce'] },
    ]);
  });

  it('resolvePattern fills in flow inputs and leaves other Jinja alone', () => {
    expect(resolvePattern('{{ lb_group }}', { lb_group: 'lb' })).toBe('lb');
    expect(resolvePattern("{{ devices | join(',') }}:&prod", { devices: ['a', 'b'] })).toBe(
      'a,b:&prod',
    );
    expect(resolvePattern('{{ groups.x | first }}', {})).toBeUndefined();
    expect(resolvePattern('edge_switches,core_spines', {})).toBe('edge_switches,core_spines');
  });

  it('AWX events map the extra plays of a node back to it', () => {
    const map = new Map([['[drain] Drain the pool', 'ID']]);
    expect(playNode(map, '[drain] Drain the pool')).toBe('ID');
    expect(playNode(map, '[drain] Drain the pool: arriving hosts')).toBe('ID');
    expect(playNode(map, '[drain] Drain the pool: route')).toBe('ID');
    expect(playNode(map, '[other] Thing: route')).toBeNull();
  });
});

describe('a pattern as Ansible splits it (AFD-564)', () => {
  it('commas alone, else blanks and colons, and never inside brackets or an address', () => {
    expect(patternWords('core 01')).toEqual(['core', '01']);
    expect(patternWords('core 01,')).toEqual(['core 01']);
    expect(patternWords('web:&prod:!web-01')).toEqual(['web', '&prod', '!web-01']);
    expect(patternWords('web[0:2]')).toEqual(['web[0:2]']);
    expect(patternWords('2001:db8::1')).toEqual(['2001:db8::1']);
    expect(namesPattern(['core 01'])).toBe('core 01,');
    expect(namesPattern(['core 01', 'sw-01'])).toBe('core 01,sw-01');
    expect(namesPattern(['web:&prod'])).toBe('web:&prod');
  });
});

describe('hosts of a target that all go one way are said (AFD-562)', () => {
  const said = (d: FlowDocument) =>
    validateFlow(d)
      .findings.filter((f) => f.code === 'target-leaves-together')
      .map((f) => [f.severity, f.message.split('. If')[0]]);
  /** The fixture's subflow on `lb` with two steps in a row in place of its decision. */
  const two = () => {
    const d = base();
    const maint = find(d, 'maint');
    const second = find(d, 'still-ok');
    Object.assign(second, { type: 'task', title: 'Patch', condition: undefined });
    for (const [port, wires] of Object.entries(maint.subflow?.boundary?.outputs ?? {}))
      for (const w of wires) w.port = port;
    return { d, maint };
  };

  it('a decision inside, unless it asks a value of the run or the file says it is meant', () => {
    expect(said(base())).toEqual([
      [
        'warning',
        'All hosts of lb leave "Maintenance on the load balancers" together: "Still healthy?" decides for the hosts that arrive, not for each host of lb',
      ],
    ]);
    const run = base();
    find(run, 'still-ok').condition = "lb_group == 'lb'";
    expect(said(run)).toEqual([]);
    for (const target_mode of ['play', 'job', 'together'] as const) {
      const d = base();
      Object.assign(find(d, 'maint').settings ?? {}, { target_mode });
      expect(said(d)).toEqual([]);
    }
  });

  it('steps in a row only where they were a play, a rescue also where they were drawn', () => {
    const { d, maint } = two();
    expect(said(d)).toEqual([]);
    find(d, 'quiesce').origin = { task: 'site.yml#Quiesce#1', design: '0' };
    expect(said(d)[0]?.[1]).toContain('fails at "Quiesce the pool", no host gets the steps behind');
    maint.settings = { inventory_target: 'localhost' };
    expect(said(d)).toEqual([]);

    const drawn = two();
    for (const e of drawn.maint.subflow?.edges ?? []) e.from.port = 'failed_hosts';
    expect(said(drawn.d)[0]?.[1]).toContain('"Patch" runs on all of them');
  });

  it('target_mode: together generates the code that no mode does', () => {
    const d = base();
    Object.assign(find(d, 'maint').settings ?? {}, { target_mode: 'together' });
    const names = (x: FlowDocument) => plays(x).all.map((p) => [p.name, p.hosts, p.tasks?.length]);
    expect(names(d)).toEqual(names(base()));
  });
});

describe('hosts that steps delegate to (AFD-587)', () => {
  const doc = base();
  const [first, second] = doc.nodes.filter((n) => n.type === 'task') as [FlowNode, FlowNode];
  const to = (n: FlowNode, delegate_to: string) => {
    n.impl = { kind: 'module', ref: 'ansible.builtin.ping', keywords: { delegate_to } };
  };

  it('are named before a run, and a new address of theirs asks again', async () => {
    to(first, 'gw-01');
    to(second, 'localhost');
    second.undo = {
      kind: 'module',
      ref: 'ansible.builtin.ping',
      keywords: { delegate_to: '{{ gw }}' },
    };
    let address = 'a';
    const facts = async () => {
      const client = {
        call: async <T>(_: string, p?: Record<string, unknown>) =>
          ({
            sources: ['hosts.yml'],
            count: 1,
            hosts: p?.targets,
            unknown: [],
            prod_groups: [],
            prod_hosts: p?.targets?.toString() === 'gw-01' ? ['gw-01'] : [],
            vault: false,
            reach: { ansible_host: p?.targets?.toString() === 'gw-01' ? address : 'same' },
          }) as T,
      };
      const name = Object.entries(doc.flow.inputs ?? {}).find(([, f]) => f.type === 'host_list');
      const r = await launchFacts(
        doc,
        { [name?.[0] ?? '']: ['fw-01'] },
        { client, label: 'x' },
        undefined,
        ['g'],
        [{ target: 'gw-01', nodes: ['slow'] }],
      );
      if (!r.ok) throw new Error(r.error);
      return r.facts;
    };
    const shown = await facts();
    const lines = realRunLines(shown).join('\n');
    expect(lines).toContain(`Also on gw-01, delegated to by [${first.key}]`);
    expect(lines).toContain(
      `Also on {{ gw }}, resolved at run time, delegated to by [${second.key}]`,
    );
    expect(lines).not.toContain('localhost');
    // AFD-592: the hosts of a playbook step's own plays, beside the hosts of the run.
    expect(lines).toContain('Also on gw-01: 1 host, the hosts the playbook of [slow] names itself');
    expect(realRunQuestion('x', shown)).toBe(
      'Run "x" for real on 1 host and 1 inventory_target host?',
    );
    expect(shown.prod).toContain('gw-01');
    expect(sameFacts(shown, await facts())).toBe(true);
    address = 'b';
    expect(sameFacts(shown, await facts())).toBe(false);
  });
});
