// Round 1 of the truth tests (T8): the hosts the generated code runs on, where Ansible reads a
// pattern or a group name in its own way.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import type { Edge, FlowDocument, FlowNode } from '../../../src/core/flow/types';
import { parseInput } from '../../../src/core/run/launch';
import { matchHosts } from '../../../src/core/scenario/hostPattern';

type Task = Record<string, unknown> & { name?: string; block?: Task[]; rescue?: Task[] };
interface Play {
  name: string;
  hosts: string | string[];
  tasks: Task[];
}

const id = (n: number) => `01KZ00000000000000000000${String(n).padStart(2, '0')}`;
const module = { kind: 'module', ref: 'ansible.builtin.command', params: { cmd: 'true' } };

/** A flow of tasks: `steps` name each task's binding, `wires` read `from.port>to`. */
function flow(
  steps: Record<string, Partial<FlowNode> | typeof module>,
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

describe('host patterns (R1T8-1)', () => {
  const START = "{{ devices if devices is string else devices | join(',') }}";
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

describe('group names (R1T8-12)', () => {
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
