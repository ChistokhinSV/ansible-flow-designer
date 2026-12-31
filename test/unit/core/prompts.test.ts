// AFD-560: a playbook's vars_prompt nobody can answer gave its variable no value, and a device got
// the word "None".
import { describe, expect, it } from 'vitest';
import { parseFlow } from '../../../src/core/flow/document';
import { modelOf } from '../../../src/core/flow/model';
import { playbookHosts, unansweredPrompt } from '../../../src/node/run/prompts';

const FLOW = `schema_version: 2
flow: {id: 01M7EBXJE1AAPH3JC9N9DFQNZQ, key: snmp, name: SNMP, version: 1}
nodes:
- {id: 01M7EBXJE1AAPH3JC9N9DFQNZR, key: start, type: start, title: Start}
- id: 01M7EBXZ53GR37Y183S60BEQW8
  key: snmp
  type: task
  title: SNMP
  impl: {kind: playbook, ref: playbooks/site.yml, params: {snmp_community: from-the-step}}
`;
const FILES: Record<string, string> = {
  'playbooks/site.yml': '- import_playbook: snmp.yml\n',
  'playbooks/snmp.yml':
    '- hosts: all\n  vars_prompt:\n    - {name: snmp_community, prompt: Community}\n    - {name: mode, default: ro}\n    - {name: note, default: ""}\n',
};

describe('a prompt nobody can answer', () => {
  const ask = (inputs: Record<string, unknown>) =>
    unansweredPrompt(
      modelOf(parseFlow(FLOW).doc as NonNullable<ReturnType<typeof parseFlow>['doc']>),
      '/repo',
      inputs,
      async (path) => FILES[path],
    );
  it('stops the run, through an import too; an input of its name or a default answers it', async () => {
    expect(await ask({})).toMatch(/snmp\.yml asks for snmp_community when it starts/);
    expect(await ask({ snmp_community: 'public-lab' })).toBeUndefined();
    expect(await ask({ snmp_community: '' })).toBeUndefined();
  });
});

describe('the hosts a playbook step names itself (AFD-592)', () => {
  const doc = parseFlow(FLOW).doc as NonNullable<ReturnType<typeof parseFlow>['doc']>;
  const hosts = (book: string) =>
    playbookHosts(doc, '/repo', async (path) =>
      path === 'playbooks/snmp.yml' ? book : FILES[path],
    );
  it('are read through an import; the arriving hosts and the controller are none', async () => {
    expect(await hosts('- hosts: prod\n- hosts: [edge, core]\n- hosts: prod\n')).toEqual([
      { target: 'prod', nodes: ['snmp'] },
      { target: 'edge,core', nodes: ['snmp'] },
    ]);
    expect(await hosts('- hosts: "{{ afd_hosts }}"\n- hosts: localhost\n')).toEqual([]);
  });
});
