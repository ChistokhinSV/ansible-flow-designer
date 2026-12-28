// AFD-258: where an inventory's hosts and groups are written, found in the text of its static
// files (Ansible does not report it), so the Inventory view opens them at their line.
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { editInventory, inlineVars } from '../../../src/core/inventory/edit';
import {
  defaultInventory,
  expandRange,
  ignoredInFolder,
  iniEntries,
  iniProblems,
  newInventoryText,
  OriginIndex,
  sourceEntries,
  sourceKind,
  touchesInventory,
  yamlEntries,
  yamlProblems,
} from '../../../src/core/inventory/origins';

const INI = [
  '# Fictional hosts',
  'jump-01 ansible_host=192.0.2.5',
  '',
  '[edge]',
  'sw-edge-0[1:4]',
  '',
  '[lab]',
  'h0[1:2]',
  'h07 ansible_connection=ssh ansible_port=1   # closed port',
  '',
  '[edge_switches:children]',
  'edge',
  '',
  '[all:vars]',
  'ansible_connection=local',
].join('\n');

const YAML = [
  'all:',
  '  vars:',
  '    ansible_user: netops',
  '  hosts:',
  '    jump-01:',
  '  children:',
  '    core:',
  '      hosts:',
  '        core-sp-01:',
  '          ansible_host: 192.0.2.21',
  '        core-sp-[02:03]:',
  '      children:',
  '        spines:',
  '          hosts:',
  '            core-sp-01:',
  '    empty: {}',
].join('\n');

describe('an INI inventory', () => {
  it('finds each section, host line and child group at its line', () => {
    expect(iniEntries('inventory.ini', INI).map((e) => [e.type, e.name, e.group, e.line])).toEqual([
      ['host', 'jump-01', 'ungrouped', 1],
      ['group', 'edge', undefined, 3],
      ['host', 'sw-edge-0[1:4]', 'edge', 4],
      ['group', 'lab', undefined, 6],
      ['host', 'h0[1:2]', 'lab', 7],
      ['host', 'h07', 'lab', 8],
      ['group', 'edge_switches', undefined, 10],
      ['group', 'edge', undefined, 11],
      ['group', 'all', undefined, 13],
    ]);
  });

  it('a host of a range opens at the range, and says so', () => {
    const index = new OriginIndex(iniEntries('inventory.ini', INI));
    expect(index.host('sw-edge-03', 'edge')).toEqual({
      file: 'inventory.ini',
      line: 4,
      range: 'sw-edge-0[1:4]',
    });
    expect(index.host('h07', 'lab')).toEqual({ file: 'inventory.ini', line: 8 });
    expect(index.host('sw-edge-05')).toBeUndefined();
    // A group opens where it is first written: its own section, before a mention as a child.
    expect(index.group('edge')).toEqual({ file: 'inventory.ini', line: 3 });
    expect(index.group('edge_switches')).toEqual({ file: 'inventory.ini', line: 10 });
  });
});

describe('a YAML inventory', () => {
  it('finds groups, their hosts and child groups at the line of the key', () => {
    expect(yamlEntries('hosts.yml', YAML).map((e) => [e.type, e.name, e.group, e.line])).toEqual([
      ['group', 'all', undefined, 0],
      ['host', 'jump-01', 'all', 4],
      ['group', 'core', undefined, 6],
      ['host', 'core-sp-01', 'core', 8],
      ['host', 'core-sp-[02:03]', 'core', 10],
      ['group', 'spines', undefined, 12],
      ['host', 'core-sp-01', 'spines', 14],
      ['group', 'empty', undefined, 15],
    ]);
  });

  it('a host in two groups opens under the group it is asked for, else at its first place', () => {
    const index = new OriginIndex(yamlEntries('hosts.yml', YAML));
    expect(index.host('core-sp-01', 'spines')?.line).toBe(14);
    expect(index.host('core-sp-01', 'core')?.line).toBe(8);
    expect(index.host('core-sp-01', 'all')?.line).toBe(8);
    expect(index.host('core-sp-03', 'core')).toMatchObject({ line: 10, range: 'core-sp-[02:03]' });
  });

  it('a file that does not read has no entries, and does not throw', () => {
    // What still reads of a broken file is kept (the group), and nothing is invented.
    expect(
      sourceEntries('x.yml', 'all: [unclosed', 'yaml').filter((e) => e.type === 'host'),
    ).toEqual([]);
    expect(sourceEntries('x.yml', '{{{', 'yaml')).toEqual([]);
    expect(sourceEntries('x.yml', 'plugin: netbox.netbox.nb_inventory', 'plugin')).toEqual([]);
  });
});

describe('several files', () => {
  it('one index over all of them', () => {
    const index = new OriginIndex([
      ...iniEntries('inventory/lab.ini', INI),
      ...yamlEntries('inventory/core.yml', YAML),
    ]);
    expect(index.host('h07')?.file).toBe('inventory/lab.ini');
    expect(index.group('spines')?.file).toBe('inventory/core.yml');
    // `all` is written in both: the first file wins.
    expect(index.group('all')).toEqual({ file: 'inventory/lab.ini', line: 13 });
  });
});

describe('host ranges', () => {
  it('numbers keep their width, letters and steps work, two ranges multiply', () => {
    expect(expandRange('sw[01:03]')).toEqual(['sw01', 'sw02', 'sw03']);
    expect(expandRange('sw[8:10]')).toEqual(['sw8', 'sw9', 'sw10']);
    expect(expandRange('db-[a:c].example.net')).toEqual([
      'db-a.example.net',
      'db-b.example.net',
      'db-c.example.net',
    ]);
    expect(expandRange('n[1:5:2]')).toEqual(['n1', 'n3', 'n5']);
    expect(expandRange('r[1:2]-p[a:b]')).toEqual(['r1-pa', 'r1-pb', 'r2-pa', 'r2-pb']);
    expect(expandRange('plain')).toEqual(['plain']);
  });

  it('a range that does not read, or is too large, is left alone', () => {
    expect(expandRange('sw[a:10]')).toBeUndefined();
    expect(expandRange('sw[1:100000]')).toBeUndefined();
  });
});

describe('what a source is', () => {
  it('by its name and first lines, as the inventory plugins take it', () => {
    expect(sourceKind('inventory/hosts.yml', YAML)).toBe('yaml');
    expect(sourceKind('inventory/netbox.yml', '---\nplugin: netbox.netbox.nb_inventory\n')).toBe(
      'plugin',
    );
    expect(sourceKind('hosts', INI)).toBe('ini');
    expect(sourceKind('inventory.ini', INI)).toBe('ini');
    expect(sourceKind('inventory/ec2.py', 'import boto3')).toBe('script');
    expect(sourceKind('inventory/dynamic', '#!/usr/bin/env python3\n')).toBe('script');
    expect(sourceKind('hosts.toml', '')).toBe('toml');
  });

  it('a directory inventory skips variables and notes, and reads .ini files as Ansible does', () => {
    expect(ignoredInFolder('inventory/hosts.yml')).toBe(false);
    expect(ignoredInFolder('inventory/hosts')).toBe(false);
    expect(ignoredInFolder('inventory/lab.ini')).toBe(false);
    expect(ignoredInFolder('inventory/group_vars/all.yml')).toBe(true);
    expect(ignoredInFolder('inventory/README.md')).toBe(true);
    expect(ignoredInFolder('inventory/.gitkeep')).toBe(true);
  });
});

describe('AFD-262: what Ansible refuses in an inventory file', () => {
  it('a host given its address as a value: the line, and how it is written instead', () => {
    const text = [
      'all:',
      '  children:',
      '    lab:',
      '      hosts:',
      '        sw-lab-01:',
      '          ansible_host: 192.0.2.12',
      '      children:',
      '        test:',
      '          hosts:',
      '            testhost: 192.168.0.1',
    ].join('\n');
    expect(yamlProblems('inventory/hosts.yml', text)).toEqual([
      {
        file: 'inventory/hosts.yml',
        line: 9,
        message:
          "testhost has the value 192.168.0.1: a host's variables go under it, so its address is written as ansible_host: 192.168.0.1 on the next line, indented",
      },
    ]);
  });

  it('the other shapes Ansible does not take, and what it does take', () => {
    const one = (text: string) => yamlProblems('h.yml', text).map((p) => [p.line, p.message]);
    expect(one('all:\n  hosts:\n    - h1\n    - h2\n')[0]?.[1]).toMatch(/hosts of all is a list/);
    expect(one('all:\n  children:\n    lab: h1\n')[0]).toEqual([
      2,
      'The group lab has a value where its hosts, vars and children belong: write them under it, or leave it empty',
    ]);
    expect(one('lab:\n  h1:\n    ansible_host: x\n')[0]?.[1]).toMatch(
      /h1 under the group lab: a group holds hosts, vars and children only/,
    );
    expect(one('all:\n  vars: netops\n')[0]?.[1]).toMatch(/vars of all is a value/);
    expect(one('all: [unclosed')[0]?.[1]).toMatch(/^The YAML does not read/);
    // Empty and null values are fine: an empty group, a host with no variables.
    expect(
      one(
        'all:\n  children:\n    lab:\n      hosts:\n        h1:\n        h2: {}\n    spare: {}\n    none:\n',
      ),
    ).toEqual([]);
    expect(yamlProblems('hosts.yml', YAML)).toEqual([]);
  });

  it('INI: a word after a host that is not name=value', () => {
    expect(iniProblems('hosts', '[lab]\nh01 note="it\'s # x" port=22 # ok, 1 2\n')).toEqual([]);
    expect(
      iniProblems('hosts', '[lab]\nh01 192.0.2.11\nh02 ansible_host=192.0.2.12 # ok\n'),
    ).toEqual([
      {
        file: 'hosts',
        line: 1,
        message:
          'h01: "192.0.2.11" is not name=value (a host\'s address is written ansible_host=192.0.2.11)',
      },
    ]);
    expect(iniProblems('hosts', '[lab:hosts]\n')[0]?.message).toMatch(/a section is a group/);
    expect(iniProblems('hosts', '[lab:vars]\nansible_user netops\n')[0]?.message).toMatch(
      /name=value/,
    );
    expect(iniProblems('inventory.ini', INI)).toEqual([]);
  });
});

describe('AFD-514: lines Ansible takes, and lines it does not', () => {
  // Read by Python's shlex, as Ansible splits a host's line.
  const refused = (line: string) => iniProblems('hosts', `[lab]\n${line}\n`).length > 0;
  const taken = [
    'h01 k=1#c d e',
    'h01 k=x\\ y z=1',
    "h01 k=it\\'s z=1",
    'h01 "k=v w" z=3',
    'h01 my-var=1',
    'h01 k.x=1',
    'h01 1k=1',
    'h01 k="a"\'b c\'d z=1',
    'h01#b c d',
    '[a:c].example.com k=1',
    '[2001:db8::1]:22 k=1',
    '[edge]  # core',
    '[edge]# core',
  ];
  const not = [
    'h01 k = v',
    'h01 k= v',
    'h01 k="open',
    "h01 k='open # x",
    'h01 k=1 ;c',
    'h01 k=1\\',
    '[edge];c',
    '[edge] x',
    '[edge',
    '[my group]',
    '[::1]',
  ];
  it.each(taken)('taken: %s', (line) => expect(refused(line)).toBe(false));
  it.each(not)('refused: %s', (line) => expect(refused(line)).toBe(true));

  it('a changed variable on such a line keeps the line whole', () => {
    const file = { path: 'hosts', kind: 'ini' as const, text: 'h01 k=x\\ y z=1#c\n' };
    expect(inlineVars([file], { host: 'h01' }).map((v) => [v.key, v.value])).toEqual([
      ['k', 'x y'],
      ['z', 1],
    ]);
    const r = editInventory([file], { op: 'set_var', host: 'h01', key: 'k', value: 'n' });
    expect(r).toMatchObject({ files: [{ text: 'h01 k=n z=1#c\n' }] });
  });
});

describe('a file that changed', () => {
  it('makes the view read again when the inventory is read from it, or it holds its variables', () => {
    const sources = ['inventory/hosts.yml', 'inventory/core.yml'];
    expect(touchesInventory('inventory/hosts.yml', sources)).toBe(true);
    expect(touchesInventory('inventory\\core.yml', sources)).toBe(true);
    expect(touchesInventory('inventory/group_vars/all.yml', sources)).toBe(true);
    expect(touchesInventory('host_vars/sw-01.yml', sources)).toBe(true);
    expect(touchesInventory('ansible.cfg', sources)).toBe(true);
    expect(touchesInventory('inventory/other.yml', sources)).toBe(false);
    expect(touchesInventory('flows/x/x.flow.yaml', sources)).toBe(false);
  });

  it('with the files unknown, anything that looks like an inventory counts', () => {
    expect(touchesInventory('inventories/prod/hosts.yml', undefined)).toBe(true);
    expect(touchesInventory('inventory.ini', undefined)).toBe(true);
    expect(touchesInventory('roles/x/tasks/main.yml', undefined)).toBe(false);
  });
});

describe('the default inventory and a new one', () => {
  it("ansible.cfg's [defaults] inventory, as a list", () => {
    const cfg =
      '[defaults]\n# inventory = old\ninventory = inventory/lab.ini, inventory/core.yml\n';
    expect(defaultInventory(cfg)).toEqual(['inventory/lab.ini', 'inventory/core.yml']);
    expect(defaultInventory('[ssh_connection]\ninventory = x\n')).toEqual([]);
    expect(defaultInventory('')).toEqual([]);
  });

  it('a new inventory is YAML that reads, with no hosts', () => {
    const text = newInventoryText();
    expect(parse(text)).toEqual({ all: { children: {} } });
    expect(yamlEntries('hosts.yml', text).filter((e) => e.type === 'host')).toEqual([]);
  });
});
