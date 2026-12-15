// AFD-42: the canvas writes the module a node runs under its title, and labels only the wires off
// the normal path at rest.
import { describe, expect, it } from 'vitest';
import type { FlowNode } from '../../../src/core/flow/types';
import { labelledAtRest, subLine, subLineTitle } from '../../../src/core/view/nodeFace';

const node = (more: Partial<FlowNode>): FlowNode =>
  ({ id: '01JD0000000000000000000001', key: 'n', type: 'task', title: 'N', ...more }) as FlowNode;

describe('node face (AFD-42)', () => {
  it('the sub-line names the bound module or role, else the kind of node', () => {
    // AFD-86: an unbound task says it is not implemented yet (round 1: P12).
    expect(subLine(node({}))).toBe('Task · not implemented yet');
    expect(subLine(node({ handler: 'rollback' }))).toBe('Task · not implemented yet · rollback');
    expect(
      subLine(node({ impl: { kind: 'module', ref: 'ansible.builtin.copy', params: {} } })),
    ).toBe('ansible.builtin.copy');
    expect(subLine(node({ type: 'subflow' }))).toBe('Subflow');
    expect(subLine(node({ type: 'decision', condition: 'site == "lab"' }))).toBe(
      'if site == "lab"',
    );
  });

  it('AFD-456: the hover of the sub line says the condition and the loop it only names', () => {
    const impl = (keywords: Record<string, unknown>) =>
      ({ kind: 'module', ref: 'cisco.ios.ios_config', params: {}, keywords }) as FlowNode['impl'];
    const both = node({
      impl: impl({ when: 'ansible_network_os == "ios"', loop: '{{ interfaces }}', throttle: 1 }),
    });
    expect(subLine(both)).toBe('cisco.ios.ios_config · when + loop');
    expect(subLineTitle(both).split('\n')).toEqual([
      'cisco.ios.ios_config · when + loop',
      'when: ansible_network_os == "ios"',
      'loop: {{ interfaces }}',
    ]);
    // Several conditions all hold; a list written out and a with_ loop read as they are.
    expect(
      subLineTitle(node({ impl: impl({ when: ['a is defined', 'b'], with_items: ['x', 'y'] }) }))
        .split('\n')
        .slice(1),
    ).toEqual(['when: a is defined and b', 'with_items: x, y']);
    // Nothing to add: the title is the line. A disabled step says only that it is disabled.
    const plain = node({ impl: impl({}) });
    expect(subLineTitle(plain)).toBe(subLine(plain));
    expect(subLineTitle({ ...both, disabled: true })).toBe('Disabled · hosts pass through');
  });

  it('wires on the normal path are quiet at rest; the others say which port they leave by', () => {
    for (const quiet of ['ok_hosts', 'approved']) expect(labelledAtRest(quiet)).toBe(false);
    for (const loud of ['failed_hosts', 'unreachable', 'timeout', 'rejected', 'true', 'false'])
      expect(labelledAtRest(loud)).toBe(true);
    expect(labelledAtRest('branch_2')).toBe(true);
    expect(labelledAtRest('always')).toBe(true);
  });
});
