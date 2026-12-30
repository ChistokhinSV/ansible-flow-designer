// AFD-560: group_by fills a routing group in the order the forks answered, and a play runs its hosts
// in the order of its pattern, so a run_once task or a rolling batch began with another host by
// chance. A flow with such a step keeps the order its hosts were given in.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../../src/core/engine/optionA';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowDocument, FlowNode, ImplBinding } from '../../../src/core/flow/types';

const mint = createIdFactory();
type Play = { name?: string; hosts?: unknown; serial?: unknown; tasks?: Record<string, unknown>[] };
const command = (extra: Partial<ImplBinding> = {}): ImplBinding => ({
  kind: 'module',
  ref: 'ansible.builtin.command',
  params: { cmd: 'uptime' },
  ...extra,
});

/** start -> check -> change -> done, `change` as given. */
function flowOf(change: Partial<FlowNode>): FlowDocument {
  const id = mint;
  const [start, check, step, done] = [id(), id(), id(), id()] as [string, string, string, string];
  const wire = (from: string, to: string) => ({
    from: { node: from, port: 'ok_hosts' },
    to: { node: to, port: 'in' },
  });
  return {
    schema_version: 2,
    flow: {
      id: id(),
      key: 'order',
      name: 'Order',
      version: 1,
      owner: 'netops',
      inputs: { devices: { type: 'host_list', required: true, targets: true } },
    },
    nodes: [
      { id: start, key: 'start', type: 'start', title: 'Start' },
      {
        id: check,
        key: 'check',
        type: 'task',
        title: 'Check',
        status: 'implemented',
        impl: command(),
      },
      {
        id: step,
        key: 'change',
        type: 'task',
        title: 'Change',
        status: 'implemented',
        impl: command(),
        ...change,
      },
      { id: done, key: 'done', type: 'end', title: 'Done', outcome: 'success' },
    ],
    edges: [wire(start, check), wire(check, step), wire(step, done)].map((e) => ({
      id: id(),
      ...e,
    })),
  } as unknown as FlowDocument;
}
const plays = (doc: FlowDocument) =>
  parse(optionA.generate(doc, { source: 'x' }).files[0]?.text ?? '') as Play[];
const START =
  "{{ devices if devices is string else devices | join(',') ~ (',' if devices | length == 1 and (devices[0] | string in groups['all'] or ' ' in devices[0] | string | trim) else '') }}";
const ORDERED = ['afd_order', 'flow_check_ok_hosts', '&flow_check_ok_hosts'];
const change = (all: Play[]) => all.find((p) => p.name?.startsWith('[change]'));

describe('the order of the hosts (AFD-560)', () => {
  it.each([
    ['a run_once task', { impl: command({ keywords: { run_once: true } }) }],
    ['a rolling step', { settings: { serial: 1 } }],
    [
      'a step that reads the hosts of the play',
      { impl: command({ params: { cmd: 'echo {{ ansible_play_hosts | first }}' } }) },
    ],
  ])('%s after another step takes its hosts in the order of the run', (_what, step) => {
    const all = plays(flowOf(step as Partial<FlowNode>));
    // First of all, before a routing group exists.
    expect(all[0]).toMatchObject({ name: '[order] Order of the hosts', hosts: START });
    expect(all[0]?.tasks?.[0]).toMatchObject({
      'ansible.builtin.add_host': { name: '{{ item }}', groups: 'afd_order' },
      loop: '{{ ansible_play_hosts_all }}',
      ignore_errors: true,
      vars: { ansible_connection: 'local' },
    });
    // The order first, then only the hosts that arrived.
    expect(change(all)?.hosts).toEqual(ORDERED);
    // add_host empties `ungrouped`, which the start may name: the first step finds them here.
    expect(all[1]?.hosts).toEqual(['afd_order', START]);
  });

  it('a flow without such a step keeps the code it had', () => {
    const all = plays(flowOf({}));
    expect(all.some((p) => p.name?.includes('Order of the hosts'))).toBe(false);
    expect(all[0]?.hosts).toBe(START);
    expect(change(all)?.hosts).toBe('flow_check_ok_hosts');
  });
});
