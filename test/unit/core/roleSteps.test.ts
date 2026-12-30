// Round 1 of the truth tests (T8): what the generated code does where Ansible loses hosts. Host
// patterns behind a comma (AFD-560), a failed include (AFD-560), a step that loses all its hosts
// (AFD-560), a failing handler (AFD-560), end_host in a role (AFD-560), group names (AFD-560).
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { playNode, playNodes } from '../../../src/core/awx/events';
import { optionA } from '../../../src/core/engine/optionA';
import type { Edge, FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { summarizeRun } from '../../../src/core/run/events';
import { parseInput } from '../../../src/core/run/launch';
import { hostOutcomes, outcomeText } from '../../../src/core/run/outcome';
import { isGenerated } from '../../../src/core/run/work';
import { matchHosts } from '../../../src/core/scenario/hostPattern';

type Task = Record<string, unknown> & { name?: string; block?: Task[]; rescue?: Task[] };
interface Play {
  name: string;
  hosts: string | string[];
  tasks: Task[];
}

const id = (n: number) => `01KZ00000000000000000000${String(n).padStart(2, '0')}`;
const module = { kind: 'module', ref: 'ansible.builtin.command', params: { cmd: 'true' } };
const role = { kind: 'role', ref: 'verify' };
const playbook = { kind: 'playbook', ref: 'playbooks/verify.yml' };

/** A flow of tasks: `steps` name each task's binding, `wires` read `from.port>to`. */
function flow(
  steps: Record<string, Partial<FlowNode> | typeof module | typeof role>,
  wires: string[],
): FlowDocument {
  const nodes = [
    { key: 'start', type: 'start' },
    ...Object.entries(steps).map(([key, s]) => ({
      key,
      type: 'task',
      status: 'implemented',
      ...structuredClone('kind' in s ? { impl: s } : s),
    })),
    { key: 'done', type: 'end', outcome: 'success' },
    { key: 'failed', type: 'end', outcome: 'failed' },
  ].map((n, i) => ({ id: id(i), title: n.key, ...n })) as FlowNode[];
  const of = (key: string) => nodes.find((n) => n.key === key)?.id as string;
  const edges = wires.map((w, i) => {
    const [, from = '', port = '', to = ''] = /^(.+)\.(.+)>(.+)$/.exec(w) ?? [];
    return {
      id: id(50 + i),
      from: { node: of(from), port },
      to: { node: of(to), port: 'in' },
    };
  }) as Edge[];
  return {
    schema_version: 2,
    flow: {
      id: id(99),
      key: 'edge',
      name: 'edge',
      version: 1,
      inputs: { devices: { type: 'host_list', required: true, targets: true } },
    },
    nodes,
    edges,
  } as FlowDocument;
}

function build(doc: FlowDocument) {
  const r = optionA.generate(doc, { source: 'edge.flow.yaml' });
  expect(r.ok, JSON.stringify(r.findings)).toBe(true);
  const plays = r.files.flatMap((f) => parse(f.text) as Play[]);
  return { ...r, plays, play: (name: string) => plays.find((p) => p.name === name) as Play };
}
const names = (tasks: Task[] | undefined) => (tasks ?? []).map((t) => t.name);

/** change, then verify (`step`), and a rollback for the failures of both. */
const changed = (step: Partial<FlowNode> | typeof role) =>
  flow({ change: module, verify: step, rollback: module }, [
    'start.ok_hosts>change',
    'change.ok_hosts>verify',
    'change.failed_hosts>rollback',
    'verify.ok_hosts>done',
    'verify.failed_hosts>rollback',
    'rollback.ok_hosts>failed',
    'rollback.failed_hosts>failed',
  ]);

describe('host patterns (AFD-560)', () => {
  const START =
    "{{ devices if devices is string else devices | join(',') ~ (',' if devices | length == 1 and (devices[0] | string in groups['all'] or ' ' in devices[0] | string | trim) else '') }}";
  const steps = (o: Partial<FlowNode>) =>
    flow(
      { precheck: { impl: module, ...o } as Partial<FlowNode>, repair: module, upgrade: module },
      [
        'start.ok_hosts>precheck',
        'precheck.ok_hosts>upgrade',
        'precheck.failed_hosts>repair',
        'repair.ok_hosts>upgrade',
        'repair.failed_hosts>failed',
        'upgrade.ok_hosts>done',
        'upgrade.failed_hosts>failed',
      ],
    );

  it('the start pattern is never joined to a group: behind a comma Ansible reads no colon', () => {
    expect(build(steps({ disabled: true })).play('[upgrade] upgrade').hosts).toBe(START);
    expect(build(steps({})).play('[upgrade] upgrade').hosts).toBe(
      'flow_precheck_ok_hosts:flow_repair_ok_hosts',
    );
  });

  it('reads a pattern as Ansible splits it', () => {
    const inv = { hosts: ['h1', 'h2', '2001:db8::1'], groups: { web: ['h1', 'h2'] } };
    expect(matchHosts('h1,h2:web', inv)).toEqual(['h1']);
    expect(matchHosts('web:!h2', inv)).toEqual(['h1']);
    expect(matchHosts('2001:db8::1', inv)).toEqual(['2001:db8::1']);
  });

  it('splits an entry of a host list, so its exclusion holds beside other entries', () => {
    expect(parseInput('host_list', 'web:!h2, db')).toEqual({ value: ['web', '!h2', 'db'] });
    expect(parseInput('host_list', '["web:!h2", "2001:db8::1"]')).toEqual({
      value: ['web', '!h2', '2001:db8::1'],
    });
    expect(parseInput('host_list', 'web[0:2], db')).toEqual({ value: ['web[0:2]', 'db'] });
    expect(parseInput('host_list', 'web:!h2')).toEqual({ value: ['web:!h2'] });
  });
});

describe('role and task file steps', () => {
  const files = { kind: 'module', ref: 'ansible.builtin.include_tasks', params: { file: 'a.yml' } };

  it.each([
    ['a role', role],
    ['a task file', files],
  ])('%s: its handlers run and its failures are taken back inside the step', (_, impl) => {
    const play = build(changed(impl)).play('[verify] verify');
    const [block] = play.tasks.filter((t) => t.block);
    // AFD-560: before the host takes ok_hosts, inside the block whose rescue routes a failure.
    const order = names(block?.block);
    expect(order[1]).toBe('[verify] run the handlers it notified');
    expect(order[2]).toMatch(/^\[verify\] route ok_hosts/);
    // AFD-560: after the failure is kept, and only while every host out of the play failed here.
    const last = block?.rescue?.at(-1);
    expect(last?.['ansible.builtin.meta']).toBe('clear_host_errors');
    expect(last?.when).toContain("reject('equalto', 'verify') | list | length == 0");
    expect(names(block?.rescue).at(-2)).toBe('[verify] keep the failure');
    // The run view shows none of the generator's own tasks as the step's work.
    const own = play.tasks.flatMap((t) => [...(t.block ?? [t]), ...(t.rescue ?? [])]);
    expect(names(own).filter((n) => n && !isGenerated(n))).toEqual([block?.block?.[0]?.name]);
  });

  it('a module step stays as it was', () => {
    const { files: out } = build(changed(module as never));
    expect(out[0]?.text).not.toMatch(/clear_host_errors|flush_handlers|localhost|_ended/);
  });

  it('localhost keeps the play from losing every host while others wait (AFD-560)', () => {
    const play = build(changed(role)).play('[verify] verify');
    expect(play.hosts).toEqual(['flow_change_ok_hosts', 'localhost']);
    expect(play.tasks[0]).toMatchObject({
      'ansible.builtin.meta': 'end_host',
      when: "inventory_hostname == 'localhost' and 'localhost' not in ((groups['flow_change_ok_hosts'] | default([])))",
    });
    // Nobody waits, or batches it would change the size of.
    const line = flow({ change: module, verify: role }, [
      'start.ok_hosts>change',
      'change.ok_hosts>verify',
      'change.failed_hosts>failed',
      'verify.ok_hosts>done',
      'verify.failed_hosts>failed',
    ]);
    expect(build(line).play('[verify] verify').hosts).toBe('flow_change_ok_hosts');
    const serial = changed({ impl: role, settings: { serial: 1 } } as Partial<FlowNode>);
    expect(build(serial).play('[verify] verify').hosts).not.toContain('localhost');
    // The order of the hosts ends in a term localhost is not in, and the step reads the play's hosts.
    const peers = { ...role, params: { peers: '{{ ansible_play_hosts }}' } };
    expect(build(changed(peers)).play('[verify] verify').hosts).toEqual([
      'afd_order',
      'flow_change_ok_hosts',
      '&flow_change_ok_hosts',
    ]);
  });

  it('hosts that wait at an approval are not taken for hosts the role ended', () => {
    const { plays } = build(
      flow(
        {
          split: { type: 'parallel', branches: 2 } as Partial<FlowNode>,
          approve: { type: 'approval' },
          drain: module,
          both: { type: 'join', join_mode: 'any' } as Partial<FlowNode>,
          upgrade: role,
          check: module,
        },
        [
          'start.ok_hosts>split',
          'split.branch_1>approve',
          'split.branch_2>drain',
          'approve.approved>both',
          'approve.rejected>failed',
          'drain.ok_hosts>both',
          'drain.failed_hosts>failed',
          'both.ok_hosts>upgrade',
          'upgrade.ok_hosts>check',
          'upgrade.failed_hosts>failed',
          'check.ok_hosts>done',
          'check.failed_hosts>failed',
        ],
      ),
    );
    const held = (name: string) =>
      plays.filter((p) => p.name === name).map((p) => p.hosts.includes('!flow_approve_held'));
    expect(held('[upgrade] upgrade')).toContain(true);
    expect(held('[upgrade] upgrade: hosts its code ended')).toEqual(held('[upgrade] upgrade'));
  });

  it('hosts at an approval that leads to the step wait too (AFD-560)', () => {
    const gated = (wire: string) =>
      flow({ precheck: module, approve: { type: 'approval' }, change: role }, [
        'start.ok_hosts>precheck',
        'precheck.ok_hosts>approve',
        wire,
        'approve.approved>change',
        'approve.rejected>failed',
        'change.ok_hosts>done',
        'change.failed_hosts>failed',
      ]);
    const beside = build(gated('precheck.failed_hosts>change'));
    const plays = beside.plays.filter((p) => p.name === '[change] change');
    expect(plays.length).toBeGreaterThan(1);
    for (const p of plays) expect(p.hosts).toContain('localhost');
    // Behind the approval only, nobody waits there any more.
    const line = build(gated('precheck.failed_hosts>failed'));
    for (const p of line.plays.filter((p) => p.name === '[change] change'))
      expect(p.hosts).not.toContain('localhost');
  });

  it('a host its role ended is known in a subflow another branch has left (AFD-560)', () => {
    const inner = (first: string) => {
      const doc = flow(
        {
          split: { type: first } as Partial<FlowNode>,
          a: module,
          b: { impl: role, ports: ['always'] } as unknown as Partial<FlowNode>,
          unlock: module,
          work: {
            type: 'subflow',
            subflow: { nodes: [], edges: [], boundary: { outputs: {} } },
          } as unknown as Partial<FlowNode>,
          verify: module,
        },
        [
          'start.ok_hosts>work',
          'work.ok_hosts>verify',
          'work.failed_hosts>failed',
          'verify.ok_hosts>done',
          'verify.failed_hosts>failed',
          ...(first === 'parallel'
            ? ['split.branch_1>a', 'split.branch_2>b']
            : ['split.ok_hosts>a', 'a.ok_hosts>b']),
          'b.always>unlock',
        ],
      );
      const inside = ['split', 'a', 'b', 'unlock'];
      const ids = new Set(doc.nodes.filter((n) => inside.includes(n.key)).map((n) => n.id));
      const of = (key: string) => doc.nodes.find((n) => n.key === key)?.id as string;
      const work = doc.nodes.find((n) => n.key === 'work') as FlowNode;
      const ok = (key: string) => ({ node: of(key), port: 'ok_hosts' });
      work.subflow = {
        nodes: doc.nodes.filter((n) => ids.has(n.id)),
        edges: doc.edges.filter((e) => ids.has(e.from.node)),
        boundary: {
          in: of('split'),
          outputs: {
            ok_hosts: [...(first === 'parallel' ? [ok('a')] : []), ok('b'), ok('unlock')],
          },
        },
      };
      doc.nodes = doc.nodes.filter((n) => !ids.has(n.id));
      doc.edges = doc.edges.filter((e) => !ids.has(e.from.node));
      return build(doc);
    };
    const both = inner('parallel');
    const [block] = both.play('[b] b').tasks.filter((t) => t.block);
    expect((block as unknown as { always: Task[] }).always.at(-1)).toEqual({
      name: '[b] keep that the host came through',
      'ansible.builtin.group_by': { key: 'flow_work__b_took' },
    });
    for (const t of both.play('[b] b: hosts its code ended').tasks.slice(-2))
      expect(t.when).toContain("inventory_hostname not in (groups['flow_work__b_took'] ");
    // One way only: the group of its port says it, and the code stays as it was.
    expect(
      inner('task')
        .files.map((f) => f.text)
        .join(''),
    ).not.toContain('_took');
  });

  it('a task file never says "unchanged": its hosts go on, and Problems says so (AFD-560)', () => {
    const says = { ports: ['unchanged'], notify: ['restart'] };
    const steps = (impl: unknown) =>
      flow(
        {
          conf: { impl, ...says } as Partial<FlowNode>,
          restart: { impl: module, notified: {} } as unknown as Partial<FlowNode>,
        },
        [
          'start.ok_hosts>conf',
          'conf.ok_hosts>restart',
          'conf.unchanged>done',
          'conf.failed_hosts>failed',
          'restart.ok_hosts>done',
          'restart.failed_hosts>failed',
        ],
      );
    const said = (impl: unknown) =>
      validateFlow(steps(impl))
        .findings.map((f) => f.code)
        .filter((c) => c === 'port-role-unroutable' || c === 'notify-no-change');
    const text = (impl: unknown) => build(steps(impl)).files[0]?.text ?? '';
    for (const impl of [role, files]) {
      expect(text(impl)).not.toContain('not conf_result.changed');
      expect(said(impl)).toEqual(['port-role-unroutable', 'notify-no-change']);
    }
    expect(text(module)).toContain('not conf_result.changed');
    expect(said(module)).toEqual([]);
  });

  it('Problems names the steps where Ansible still ends the run (AFD-560)', () => {
    const ends = (doc: FlowDocument) =>
      validateFlow(doc).findings.filter((f) => f.code === 'step-can-end-run');
    expect(ends(changed(playbook as never))).toHaveLength(1);
    expect(
      ends(changed({ impl: role, settings: { serial: 1 } } as Partial<FlowNode>)),
    ).toHaveLength(1);
    expect(ends(changed(role))).toEqual([]);
    expect(ends(flow({ verify: playbook as never }, ['start.ok_hosts>verify']))).toEqual([]);
    // AFD-560: the batches before and after wait too, with no other branch in the flow.
    const batches = { impl: role, settings: { serial: 1 } } as Partial<FlowNode>;
    const line = ['start.ok_hosts>change', 'change.ok_hosts>verify', 'verify.ok_hosts>done'];
    const [f] = ends(flow({ change: batches, verify: module }, line));
    expect(f?.message).toContain('the batches before and after it');
    expect(ends(flow({ change: role, verify: module }, line))).toEqual([]);
    expect(
      ends(flow({ change: batches }, ['start.ok_hosts>change', 'change.ok_hosts>done'])),
    ).toEqual([]);
  });

  it('a host the role ends itself fails by name, unless no step follows (AFD-560)', () => {
    const doc = flow({ change: role, verify: module }, [
      'start.ok_hosts>change',
      'change.ok_hosts>verify',
      'change.failed_hosts>failed',
      'verify.ok_hosts>done',
      'verify.failed_hosts>failed',
    ]);
    const { play, routes } = build(doc);
    expect(play('[change] change: hosts its code ended').tasks.at(-1)).toMatchObject({
      'ansible.builtin.group_by': { key: 'flow_change_ended' },
    });
    // AWX's events name a play and no node.
    expect(playNode(playNodes(doc), '[change] change: hosts its code ended')).toBe(
      doc.nodes.find((n) => n.key === 'change')?.id,
    );
    expect(routes.flow_change_ended).toMatchObject({ port: 'ended' });
    expect(names(play('[edge] Outcome').tasks)).toContain('[change] ended by its own code');
    // AFD-560: a tagged step may have been skipped by its tag; the message does not only blame it.
    const said = (d: FlowDocument) => JSON.stringify(build(d).play('[edge] Outcome').tasks);
    expect(said(doc)).not.toContain('--skip-tags');
    (doc.nodes.find((n) => n.key === 'change') as FlowNode).settings = { tags: ['chg'] };
    expect(said(doc)).toContain('or --skip-tags left the step out');
    const last = build(changed(role)).play('[verify] verify: hosts its code ended');
    expect(last.tasks.at(-1)).toMatchObject({
      'ansible.builtin.group_by': { key: 'flow_verify_ok_hosts' },
    });
  });

  it('in a play on hosts of its own it has left that play, and has not failed (AFD-560)', () => {
    const inside = (tags?: string[], target_mode = 'play') => {
      const doc = flow({ web: { type: 'subflow' } }, ['start.ok_hosts>web', 'web.ok_hosts>done']);
      const sub = doc.nodes.find((n) => n.key === 'web') as FlowNode;
      if (target_mode)
        sub.settings = { inventory_target: 'web', target_mode } as FlowNode['settings'];
      const step = (n: number, key: string, more: object) =>
        ({ id: id(n), key, type: 'task', title: key, status: 'implemented', ...more }) as FlowNode;
      sub.subflow = {
        nodes: [
          step(20, 'upgrade', { impl: role, ...(tags ? { settings: { tags } } : {}) }),
          step(21, 'after', { impl: module }),
        ],
        edges: [
          {
            id: id(60),
            from: { node: id(20), port: 'ok_hosts' },
            to: { node: id(21), port: 'in' },
          },
        ],
        boundary: { in: id(20), outputs: { ok_hosts: [{ node: id(21), port: 'ok_hosts' }] } },
      } as FlowNode['subflow'];
      return build(doc);
    };
    const ended = 'flow_web__upgrade_ended';
    const failing = (b: ReturnType<typeof build>) =>
      JSON.stringify([b.play('[web] web: route'), b.play('[edge] Outcome').tasks]);
    for (const mode of ['play', 'job']) {
      const plain = inside(undefined, mode);
      expect(plain.routes[ended]).toMatchObject({ port: 'ended' });
      expect(failing(plain)).not.toContain(ended);
    }
    expect(failing(inside(undefined, ''))).toContain('Stopped at [upgrade]');
    // A tag may have left the step out: only who began it has left the play.
    const tagged = inside(['chg']);
    expect(failing(tagged)).toContain(ended);
    expect(names(tagged.play('[upgrade] upgrade').tasks)[0]).toContain('hosts it starts on');
    expect(tagged.play('[upgrade] upgrade: hosts its code ended').tasks.at(-1)).toMatchObject({
      'ansible.builtin.group_by': {
        key: `{{ 'flow_web__upgrade_left' if inventory_hostname in groups['flow_web__upgrade_started'] | default([]) else '${ended}' }}`,
      },
    });
  });
});

describe('a limit on failures whose failure is handled (AFD-562)', () => {
  const limited = (settings: object, more: object = {}, wires?: string[]) =>
    flow(
      { change: { impl: module, settings, ...more } as never, rollback: module },
      wires ?? [
        'start.ok_hosts>change',
        'change.ok_hosts>done',
        'change.failed_hosts>rollback',
        'rollback.ok_hosts>failed',
        'rollback.failed_hosts>failed',
      ],
    );
  const stop = '[change] max_fail_percentage 0 exceeded';

  it('past it every host takes the failure way, in a play that counts first', () => {
    const { play, routes } = build(limited({ max_fail_percentage: 0 }));
    const work = play('[change] change');
    // The run does not end at the step, and nobody has gone on as ok before the count.
    expect(names(work.tasks)).not.toContain(stop);
    expect(JSON.stringify(work.tasks[0]?.block)).toContain('flow_change_passed');
    expect(JSON.stringify(work)).not.toContain('flow_change_ok_hosts');
    expect(routes.flow_change_passed).toBeUndefined();
    const [decide] = play('[change] change: route').tasks;
    expect(names(decide?.block)).toEqual([stop, '[change] route ok_hosts']);
    expect(names(decide?.rescue)).toEqual([
      '[change] route failed_hosts',
      '[change] keep the failure',
    ]);
    for (const t of [...(decide?.block ?? []), ...(work.tasks[0]?.block?.slice(1) ?? [])])
      expect(isGenerated(t.name as string), t.name).toBe(true);
  });

  it('batches behind too many failures do not start the work', () => {
    const { play } = build(
      limited({ max_fail_percentage: 0, serial: 2 }, { ports: ['always', 'unchanged'] }, [
        'start.ok_hosts>change',
        'change.ok_hosts>done',
        'change.unchanged>done',
        'change.always>rollback',
        'rollback.ok_hosts>done',
      ]),
    );
    const [hold, work] = play('[change] change').tasks;
    expect(hold).toMatchObject({ 'ansible.builtin.group_by': { key: 'flow_change_held_back' } });
    expect(work?.when).toBe(
      "inventory_hostname not in groups['flow_change_held_back'] | default([])",
    );
    const [decide] = play('[change] change: route').tasks;
    expect(decide?.when).toContain('flow_change_held_back');
    expect(decide?.block?.[0]?.when).toContain('or inventory_hostname in groups');
    expect(names(decide?.rescue)).toContain('[change] route always');
  });

  it('max_fail_per_batch holds the failed hosts of a batch against that batch (AFD-562)', () => {
    const settings = { max_fail_percentage: 49, serial: 2, max_fail_per_batch: true };
    const batch = "hostvars, 'afd_batch') | list | last";
    const ends = ['start.ok_hosts>change', 'change.ok_hosts>done', 'change.failed_hosts>failed'];
    const whens = (doc: FlowDocument) =>
      build(doc)
        .plays.flatMap((p) => p.tasks)
        .filter((t) => /max_fail|keep this batch|lost in it/.test(String(t.name)))
        .map((t) => String(t.when));
    // It stops there: a module step sees its batch, a role is judged behind it too (lost devices).
    const [stops, ...none] = whens(limited(settings, {}, ends));
    expect(stops).toContain('> 49 * (ansible_play_batch | length)');
    expect(none).toEqual([]);
    const inRole = whens(limited(settings, { impl: role }, ends));
    expect(inRole.filter((w) => w.includes(batch))).toHaveLength(2);
    expect(inRole.filter((w) => w.includes('> 49 * (afd_batch | length)'))).toHaveLength(1);
    // `difference` loses the order, and then the last batch is any of them.
    expect(inRole.join()).toContain("| reject('in', ansible_play_batch) | map('extract', hostvars");
    // Handled: the batches behind one that is over it do no work, and all take the failure way.
    const { play } = build(limited(settings));
    expect(names(play('[change] change').tasks).slice(0, 3)).toEqual([
      '[change] count the batch',
      '[change] count the hosts it starts on',
      '[change] keep this batch from the work after too many failures',
    ]);
    expect(isGenerated('[change] count the batch')).toBe(true);
    const [decide] = play('[change] change: route').tasks;
    expect(String(decide?.block?.[0]?.when)).toContain("groups['flow_change_held_back']");
    // Without serial there is one batch: as without the setting.
    const { serial: _s, ...one } = settings;
    const { max_fail_per_batch: _m, ...plain } = one;
    expect(build(limited(one)).plays).toEqual(build(limited(plain)).plays);
  });

  it('a device lost inside a role counts, though it is in no group of the step (AFD-560)', () => {
    const lost = "((groups['flow_change_started'] | default([])) | difference(ansible_play_hosts))";
    const { play, routes } = build(limited({ max_fail_percentage: 0 }, { impl: role }));
    expect(play('[change] change').tasks[0]).toMatchObject({
      name: '[change] count the hosts it starts on',
      'ansible.builtin.group_by': { key: 'flow_change_started' },
    });
    expect(isGenerated('[change] count the hosts it starts on')).toBe(true);
    // Only for counting: no route of the step.
    expect(routes.flow_change_started).toBeUndefined();
    const [decide] = play('[change] change: route').tasks;
    expect(JSON.stringify(decide?.block?.[0]?.when)).toContain(lost);
    // Batches behind it do not start either.
    const batches = build(limited({ max_fail_percentage: 0, serial: 2 }, { impl: role })).play(
      '[change] change',
    ).tasks;
    expect(JSON.stringify(batches[0]?.when ?? batches[1]?.when)).toContain(lost);
    // A module step sees its lost hosts itself, and is as it was.
    expect(JSON.stringify(build(limited({ max_fail_percentage: 0 })).plays)).not.toContain(
      'flow_change_started',
    );
  });

  it('a device lost inside a role stops the run where its failure leads to no step (AFD-560)', () => {
    const ends = ['start.ok_hosts>change', 'change.ok_hosts>done', 'change.failed_hosts>failed'];
    const { plays } = build(limited({ max_fail_percentage: 0 }, { impl: role }, ends));
    const stops = plays.filter((p) => JSON.stringify(p.tasks).includes(stop));
    expect(JSON.stringify(stops)).toContain('flow_change_over_limit');
  });

  it('Problems names a limit on a step where nothing counts the failures (AFD-560)', () => {
    const codes = (doc: FlowDocument) =>
      validateFlow(doc).findings.filter((f) => f.code === 'fail-limit-not-counted');
    const settings = { max_fail_percentage: 0 };
    expect(codes(limited(settings, { impl: playbook }))).toHaveLength(1);
    expect(codes(limited(settings, { type: 'subflow', impl: undefined }))[0]?.message).toContain(
      'Set it on the steps inside',
    );
    expect(codes(limited(settings))).toEqual([]);
    expect(codes(limited(settings, { impl: role }))).toEqual([]);
    const target = { ...settings, inventory_target: 'desk' };
    expect(codes(limited(target, { impl: playbook }))).toEqual([]);
  });

  it('the run still stops at the step where its failure leads to no step', () => {
    const ends = ['start.ok_hosts>change', 'change.ok_hosts>done', 'change.failed_hosts>failed'];
    const { plays, play } = build(limited({ max_fail_percentage: 0 }, {}, ends));
    expect(names(play('[change] change').tasks)).toContain(stop);
    expect(plays.map((p) => p.name)).not.toContain('[change] change: route');
  });

  it('follows the failure out of the subflows around the step', () => {
    const inner = {
      ...{ id: id(30), key: 'apply', type: 'task', title: 'apply', impl: module },
      settings: { max_fail_percentage: 0 },
    };
    const d = flow({ window: { type: 'subflow' }, rollback: module }, [
      'start.ok_hosts>window',
      'window.ok_hosts>done',
      'window.failed_hosts>rollback',
      'rollback.ok_hosts>done',
    ]);
    (d.nodes.find((n) => n.key === 'window') as FlowNode).subflow = {
      nodes: [inner],
      edges: [],
      boundary: { in: id(30), outputs: { ok_hosts: [{ node: id(30), port: 'ok_hosts' }] } },
    } as never;
    expect(JSON.stringify(build(d).play('[apply] apply: route'))).toContain(
      'flow_window_failed_hosts',
    );
  });

  const said = (doc: FlowDocument) =>
    validateFlow(doc).findings.filter((f) => f.code === 'fail-limit-goes-on');
  const back = [
    'start.ok_hosts>change',
    'change.ok_hosts>rollback',
    'change.failed_hosts>rollback',
    'rollback.ok_hosts>done',
  ];

  it('Problems says where the failure way comes back, so that the limit stops nothing', () => {
    const [f] = said(limited({ max_fail_percentage: 20 }, {}, back));
    expect(f).toMatchObject({ severity: 'warning' });
    expect(f?.message).toContain('rollback');
    expect(said(limited({ max_fail_percentage: 20 }))).toEqual([]);
    // AFD-558: the rollback a later step's failure takes too is no way back, and ends failed.
    const both = { change: { impl: module, settings: { max_fail_percentage: 25 } } as never };
    const wires = [
      'start.ok_hosts>change',
      'change.ok_hosts>verify',
      'change.failed_hosts>rollback',
      'verify.ok_hosts>done',
      'verify.failed_hosts>rollback',
      'rollback.ok_hosts>failed',
    ];
    const steps = { ...both, verify: module, rollback: module };
    expect(said(flow(steps, wires))).toEqual([]);
    const again = wires.map((w) => (w.startsWith('rollback.') ? 'rollback.ok_hosts>verify' : w));
    expect(said(flow(steps, again))).toHaveLength(1);
    expect(said(limited({}, {}, back))).toEqual([]);
    expect(said(limited({ max_fail_percentage: 100 }, {}, back))).toEqual([]);
    // On a target of its own; and as the playbook it came from does.
    const desk = { max_fail_percentage: 20, inventory_target: 'desk' };
    expect(said(limited(desk, {}, back))).toEqual([]);
    const origin = { file: 'site.yml', task: 'Change' };
    expect(said(limited({ max_fail_percentage: 0 }, { origin }, back))).toEqual([]);
  });
});

describe('what a run says of such hosts', () => {
  const log = (events: Record<string, unknown>[]) =>
    events.map((e, i) => JSON.stringify({ ts: i, ...e })).join('\n');
  const doc = changed(playbook as never);
  const { routes } = build(doc);
  const node = (key: string) => doc.nodes.find((n) => n.key === key)?.id as string;
  const play = (key: string) => ({ event: 'play', name: `[${key}] ${key}`, node: node(key) });
  const routed = (host: string, key: string, port: string) => ({
    event: 'result',
    status: 'ok',
    host,
    node: node(key),
    task: `[${key}] route ${port}`,
    action: 'ansible.builtin.group_by',
    group: `flow_${key}_${port}`,
  });

  it('a run cut off by its last hosts: the others stopped before their rollback', () => {
    const s = summarizeRun(
      log([
        play('change'),
        routed('h1', 'change', 'failed_hosts'),
        routed('h2', 'change', 'ok_hosts'),
        play('verify'),
        { event: 'result', status: 'unreachable', host: 'h2', task: 'ping', node: node('verify') },
        { event: 'stats' },
      ]),
      routes,
    );
    expect(s.stoppedEarly).toBe(true);
    const h1 = hostOutcomes(doc, s).find((h) => h.name === 'h1');
    expect(h1 && outcomeText(h1)).toBe('stopped before rollback');
    expect(h1?.ok).toBe(false);
  });

  it('hosts a rolling play never came to, because a role ended it, are stopped (AFD-559)', () => {
    const roll = (impl: typeof role | typeof module) => {
      const inner = { id: id(30), key: 'upgrade', type: 'task', title: 'upgrade', impl };
      const d = flow({ roll: { type: 'subflow', settings: { rolling: 1 } }, verify: module }, [
        'start.ok_hosts>roll',
        'roll.ok_hosts>verify',
        'verify.ok_hosts>done',
      ]);
      const sub = d.nodes.find((n) => n.key === 'roll') as FlowNode;
      sub.subflow = {
        nodes: [inner],
        edges: [],
        boundary: { in: id(30), out: { ok_hosts: { node: id(30), port: 'ok_hosts' } } },
      } as never;
      return d;
    };
    const d = roll(role);
    const made = build(d);
    const rolling = made.play('[roll] roll: rolling, 1 at a time');
    const mark = rolling.tasks.at(-1) as Task;
    expect(mark['ansible.builtin.group_by']).toEqual({ key: 'flow_roll_through' });
    expect(mark.when).toBeUndefined();
    expect(isGenerated(mark.name as string)).toBe(true);
    const last = made.play('[roll] roll: hosts its code ended').tasks.at(-1);
    expect(last?.['ansible.builtin.group_by']).toEqual({ key: 'flow_roll_unreached' });
    expect(last?.when).toContain("groups['flow_roll_through']");
    // Steps bound to modules cannot end the play: nothing to ask.
    expect(names(build(roll(module)).plays.flatMap((p) => p.tasks ?? [])).join()).not.toMatch(
      /through/,
    );

    const at = d.nodes.find((n) => n.key === 'roll')?.id as string;
    const put = (host: string, node: string, port: string, group: string) => ({
      ...{ event: 'result', status: 'ok', host, node, group, task: `[roll] route ${port}` },
      action: 'ansible.builtin.group_by',
    });
    const fail = { event: 'result', status: 'failed', task: '[roll] stopped before its end' };
    const s = summarizeRun(
      log([
        { event: 'play', name: '[roll] roll: rolling, 1 at a time', node: at },
        put('h1', id(30), 'ended', 'flow_roll__upgrade_ended'),
        put('h2', at, 'unreached', 'flow_roll_unreached'),
        { event: 'play', name: '[edge] Outcome', node: null },
        { ...fail, host: 'h1', msg: 'Stopped at upgrade' },
        { ...fail, host: 'h2', msg: 'Stopped in roll' },
        { event: 'stats' },
      ]),
      made.routes,
    );
    const said = hostOutcomes(d, s).map((h) => [h.name, outcomeText(h), h.ok]);
    expect(said).toEqual([
      ['h1', 'failed at roll', false],
      ['h2', 'stopped before roll', false],
    ]);
  });

  it('the localhost that only keeps a play going is no host of the run', () => {
    const s = summarizeRun(
      log([
        play('verify'),
        {
          event: 'result',
          status: 'skipped',
          host: 'localhost',
          node: node('verify'),
          task: '[verify] its failed hosts go on by their port',
          action: 'ansible.builtin.meta',
        },
        { event: 'stats' },
      ]),
      routes,
    );
    expect(s.hosts).toEqual([]);
  });
});

describe('group names (AFD-560)', () => {
  const keys = (a: string, b: string) => {
    const doc = flow(
      {
        [a]: {
          impl: module,
          settings: { inventory_target: 'ctl', timeout: '9s' },
          ports: ['timeout'],
        },
        [b]: { impl: module, settings: { timeout: '9s' }, ports: ['timeout'] },
      } as never,
      [`start.ok_hosts>${a}`, `${a}.ok_hosts>${b}`, `${b}.ok_hosts>done`],
    );
    return { doc, ...build(doc) };
  };

  it('two steps never fill one group', () => {
    const { doc, files } = keys('x', 'x-target');
    const text = files[0]?.text ?? '';
    // `x` marks its target's timeouts in the name `x-target` gave its own timeout port.
    expect(text).not.toMatch(/\bflow_x_target_timeout\b/);
    const own = new Set(
      text.match(/flow_x_target_[0-9a-f]{6}_timeout|flow_x_[0-9a-f]{6}_target_timeout/g),
    );
    expect(own.size).toBe(2);
    expect(optionA.generate(doc, { source: 'edge.flow.yaml' }).files[0]?.text).toBe(text);
  });

  it('other names stay as they are', () => {
    expect(keys('x', 'y').files[0]?.text).not.toMatch(/flow_[xy]_[0-9a-f]{6}_/);
  });
});
