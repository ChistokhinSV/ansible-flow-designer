// AFD-418: a stopped run leaves none of Ansible's temp folders, which hold a module's arguments.
import { describe, expect, it } from 'vitest';
import { ansibleTemps } from '../../../src/node/run/exec';

const cmdline = (...args: string[]) => `${args.join('\0')}\0`;

describe('the Ansible temp folders a stop removes', () => {
  it('are the folders the module processes run from, never a shell line around them', () => {
    const tmp = '/home/dana/.ansible/tmp/ansible-tmp-1796770711.76-11-213020494912767';
    const spaced = '/home/dana whitfield/.ansible/tmp/ansible-tmp-1796770712.01-12-99';
    const lines = [
      cmdline(
        '/bin/sh',
        '-c',
        `/bin/sh -c '/usr/bin/python3 ${tmp}/AnsiballZ_command.py && sleep 0'`,
      ),
      cmdline('/bin/sh', '-c', `/usr/bin/python3 ${tmp}/AnsiballZ_command.py && sleep 0`),
      cmdline('/usr/bin/python3', `${tmp}/AnsiballZ_command.py`),
      cmdline('/usr/bin/python3', `${spaced}/AnsiballZ_command.py`),
      cmdline('/usr/bin/python3', '/usr/bin/ansible-playbook', 'site.yml'),
      cmdline('sleep', '60'),
      '',
    ];
    expect(ansibleTemps(lines)).toEqual([tmp, spaced]);
  });
});
