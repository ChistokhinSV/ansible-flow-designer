// What Ansible 2.19 to 2.21 does with these host names (BaseInventoryPlugin._expand_hostpattern),
// recorded from it: the hosts, or null where it refuses the file.
import { describe, expect, it } from 'vitest';
import { expandRange, rangeProblem, readSource } from '../../../src/core/inventory/origins';

const ANSIBLE: Record<string, string[] | null> = {
  'sw-[01-04]': null,
  'sw[01:04]': ['sw01', 'sw02', 'sw03', 'sw04'],
  'sw[1:4]': ['sw1', 'sw2', 'sw3', 'sw4'],
  'sw[04:01]': [],
  'sw[01:4]': null,
  'sw[1:10]': ['sw1', 'sw2', 'sw3', 'sw4', 'sw5', 'sw6', 'sw7', 'sw8', 'sw9', 'sw10'],
  'sw[1:]': null,
  'sw[:3]': ['sw0', 'sw1', 'sw2', 'sw3'],
  'sw[a:c]': ['swa', 'swb', 'swc'],
  'sw[c:a]': null,
  'sw[C:a]': null,
  'sw[A:C]': ['swA', 'swB', 'swC'],
  'sw[a:3]': null,
  'sw[1:9:2]': ['sw1', 'sw3', 'sw5', 'sw7', 'sw9'],
  'sw[1:9:0]': null,
  'sw[1:9:x]': null,
  'sw[1:9:-1]': [],
  'sw[1:2:3:4]': null,
  'sw[]': null,
  'sw[1:2': null,
  'sw1:2]': ['sw1:2]'],
  'sw]1': ['sw]1'],
  'sw[1:2]-[a:b]': ['sw1-a', 'sw1-b', 'sw2-a', 'sw2-b'],
  'sw[1:2]-[3-4]': null,
  '[01:03]-sw': ['01-sw', '02-sw', '03-sw'],
  '[2001:db8::1]': null,
  '[::1]': null,
  'sw[ab:cd]': ['swa', 'swb', 'swc'],
  'sw[01:03:1]': ['sw01', 'sw02', 'sw03'],
  'sw[00:02]': ['sw00', 'sw01', 'sw02'],
  'sw[0:2]': ['sw0', 'sw1', 'sw2'],
  'sw[1:2][1:2]': ['sw11', 'sw12', 'sw21', 'sw22'],
  'sw[1,2]': null,
  'sw[1]': null,
  '192.0.2.[1:3]': ['192.0.2.1', '192.0.2.2', '192.0.2.3'],
  'sw|[1:2]': null,
  'sw[+1:3]': ['sw1', 'sw2', 'sw3'],
  'sw[1:_3]': null,
  'a:b': ['a:b'],
  'sw[-1:2]': ['sw-1', 'sw0', 'sw1', 'sw2'],
  'sw[09:10]': ['sw09', 'sw10'],
  'sw[9:10]': ['sw9', 'sw10'],
  'sw[099:100]': ['sw099', 'sw100'],
  'sw[a:c:2]': ['swa', 'swc'],
  'sw[1:3]]': ['sw1]', 'sw2]', 'sw3]'],
  'sw[[1:3]': null,
  'sw[a:zz]': null,
  '[1:2]': ['1', '2'],
  'sw[2:1]': [],
  'sw[ 1:3 ]': ['sw1', 'sw2', 'sw3'],
  'sw[1 : 3]': ['sw1', 'sw2', 'sw3'],
};

describe('host ranges', () => {
  it.each(Object.entries(ANSIBLE))('%s reads as Ansible reads it', (name, hosts) => {
    expect(expandRange(name)).toEqual(hosts ?? undefined);
    // A range for no host is no mistake to Ansible, but nobody means it.
    expect(!!rangeProblem(name)).toBe(!hosts?.length);
  });

  it('an address with its port is no range', () => {
    expect(expandRange('[2001:db8::1]:22')).toEqual(['[2001:db8::1]:22']);
    expect(rangeProblem('[2001:db8::1]:22')).toBeUndefined();
  });

  it('a range Ansible refuses is a problem at its line, in YAML and in INI', () => {
    const yaml = 'all:\n  hosts:\n    sw-edge-01:\n    sw-lab-[01-04]:\n    sw-edge-03:\n';
    expect(readSource('hosts.yml', yaml, 'yaml').problems).toEqual([
      { file: 'hosts.yml', line: 3, message: expect.stringContaining('sw-lab-[01-04]') },
    ]);
    const ini = '[access]\nsw-edge-01\nsw-lab-[01-04] vlan=7\n[2001:db8::1]:22\nsw[01:03]\n';
    expect(readSource('hosts', ini, 'ini').problems).toEqual([
      { file: 'hosts', line: 2, message: expect.stringContaining('without the hosts after it') },
    ]);
  });
});
