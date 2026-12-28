// Round 2 of 2.0 (R2T5-5, -6, -10, -12, -16): what a playbook says and a flow cannot hold is named,
// and what it can hold is kept: a canary, a handler, a restart or a file loop never goes in silence.
import { describe, expect, it } from 'vitest';
import { createIdFactory } from '../../../src/core/flow/ids';
import type { FlowNode } from '../../../src/core/flow/types';
import { walkNodes } from '../../../src/core/flow/walk';
import { pasteSource } from '../../../src/core/import/pasteTasks';
import { importPlaybook } from '../../../src/core/import/playbook';
import type { SourceIO } from '../../../src/core/import/read';
import { readPlaybook } from '../../../src/core/import/source';

function repo(files: Record<string, string>): SourceIO {
  return {
    read: async (path) => files[path],
    list: async (dir) => {
      const names = new Map<string, boolean>();
      const at = dir && dir !== '.' ? `${dir}/` : '';
      for (const f of Object.keys(files)) {
        if (!f.startsWith(at)) continue;
        const [name = '', ...rest] = f.slice(at.length).split('/');
        names.set(name, rest.length > 0);
      }
      return [...names].map(([name, isDir]) => ({ name, dir: isDir }));
    },
  };
}

async function load(playbook: string, files: Record<string, string> = {}, path = 'site.yml') {
  const read = await readPlaybook(repo({ ...files, [path]: playbook }), path);
  if (!read.playbook) throw new Error(read.notes.join('\n'));
  const { doc, notes } = importPlaybook(
    read.playbook,
    { key: 'f', newId: createIdFactory(), generatedDir: 'flows/f/generated' },
    read.notes,
  );
  const nodes = [...walkNodes(doc.nodes)];
  const node = (key: string) => nodes.find((n) => n.key === key) as FlowNode;
  return { doc, nodes, node, notes: notes.join('\n') };
}

const play = (body: string) => `- name: P\n  hosts: all\n  gather_facts: false\n${body}`;
const TASK = '  tasks:\n    - {name: Upgrade, ansible.builtin.command: /usr/bin/upgrade}\n';

describe('play and block keywords', () => {
  it('a list of batches is named, imported and pasted; a list of one is that batch', async () => {
    const text = play(`  serial: [1, "100%"]\n${TASK}`);
    const r = await load(text);
    expect(r.notes).toContain('serial with a list of batches (1, 100%) has no place in a flow');
    expect(r.notes).toContain('run the flow on a few hosts first');
    const pasted = await pasteSource(text, { newId: createIdFactory() });
    expect('notes' in pasted && pasted.notes.join()).toContain('list of batches (1, 100%)');
    expect((await load(play(`  serial: [2]\n${TASK}`))).node('upgrade').settings).toEqual({
      serial: 2,
    });
  });

  it('a timeout of a play, a block or a role reaches the steps, and the inner one wins', async () => {
    const r = await load(
      `- name: P\n  hosts: all\n  timeout: 60\n  roles: [web]\n  tasks:\n    - {name: A, ping: }\n    - {name: No limit, ping: , timeout: 0}\n    - timeout: 5\n      block:\n        - {name: B, ping: }\n`,
      { 'roles/web/tasks/main.yml': '- ping:\n' },
    );
    const of = (key: string) => r.node(key).settings?.timeout;
    expect([of('gather-facts'), of('web'), of('a'), of('no-limit'), of('b')]).toEqual([
      '1m',
      '1m',
      '1m',
      undefined,
      '5s',
    ]);
  });

  it('what only a template says is named, and a percentage is read', async () => {
    const r = await load(
      play(
        `  become: "{{ root }}"\n  any_errors_fatal: "{{ strict }}"\n  max_fail_percentage: "{{ share }}"\n  tasks:\n    - {name: A, ping: , become: "{{ root }}"}\n`,
      ),
    );
    for (const k of ['become', 'any_errors_fatal', 'max_fail_percentage'])
      expect(r.notes).toMatch(new RegExp(`Play "P": .*a templated ${k}`));
    expect(r.notes).toContain('a: a templated become has no place in a flow and was left out');
    const share = await load(play(`  max_fail_percentage: 33.3%\n${TASK}`));
    expect(share.node('upgrade').settings).toEqual({ max_fail_percentage: 33.3 });
  });

  it('the facts are gathered as the play reaches its hosts', async () => {
    const r = await load(`- hosts: all\n  connection: local\n  user: ops\n  become: true\n${TASK}`);
    expect(r.node('gather-facts').impl?.keywords).toEqual({
      connection: 'local',
      remote_user: 'ops',
    });
    expect(r.node('gather-facts').settings).toEqual({ become: true });
  });

  it('a file one host includes runs on one host', async () => {
    const r = await load(
      play('  tasks:\n    - ansible.builtin.include_tasks: inc.yml\n      run_once: true\n'),
      { 'inc.yml': '- {name: A, ping: }\n- {name: B, ping: }\n' },
    );
    expect(r.node('b').impl?.keywords).toEqual({ run_once: true });
  });
});

describe('handlers', () => {
  const handlers = '  handlers:\n    - {name: restart nginx, ping: }\n';

  it('a templated name is said, with the handler it may mean; paste does not call it left behind', async () => {
    const text = play(
      `  vars: {svc: nginx}\n${handlers}  tasks:\n    - {name: Write, ping: , notify: "restart {{ svc }}"}\n`,
    );
    const said =
      'write: notifies "restart {{ svc }}", a name only a run knows, so no handler runs for it in the flow (it may mean restart nginx)';
    expect((await load(text)).notes).toContain(said);
    const pasted = await pasteSource(text, { newId: createIdFactory() });
    const notes = 'notes' in pasted ? (pasted.notes ?? []).join('\n') : '';
    expect(notes).toContain(said);
    expect(notes).not.toContain('was not copied');
  });

  it('a handler the play does not have is said', async () => {
    const r = await load(play('  tasks:\n    - {name: Write, ping: , notify: restart db}\n'));
    expect(r.notes).toContain('write: notifies restart db, which is not a handler of its play');
  });

  it('a block and a static import notify for the tasks in them that name no handler', async () => {
    const r = await load(
      play(
        `  handlers:\n    - {name: restart nginx, ping: }\n    - {name: other, ping: }\n  tasks:\n    - notify: restart nginx\n      block:\n        - {name: A, ping: }\n        - {name: B, ping: , notify: other}\n    - import_tasks: inc.yml\n      notify: restart nginx\n`,
      ),
      { 'inc.yml': '- {name: C, ping: }\n- {name: D, ping: }\n' },
    );
    const when = (title: string) =>
      r.nodes.find((n) => n.title === title)?.impl?.keywords?.when as string | undefined;
    expect(when('restart nginx')?.match(/\w+_result/g)).toEqual([
      'a_result',
      'c_result',
      'd_result',
    ]);
    expect(r.node('b').notify).toEqual(['other']);
  });

  it('a flush in a rescue leaves the restart to the hosts that went well', async () => {
    const r = await load(
      play(
        `${handlers}  tasks:\n    - name: Change\n      block:\n        - {name: Write, ping: , notify: restart nginx}\n        - {name: Test, command: /usr/bin/test}\n      rescue:\n        - {name: Put back, ping: }\n        - meta: flush_handlers\n    - {name: Go on, ping: }\n`,
      ),
    );
    const ran = r.nodes.filter((n) => n.title === 'restart nginx');
    expect(ran.map((n) => n.impl?.keywords?.when)).toEqual([
      '(write_result | default({})) is changed',
      '(write_result | default({})) is changed and (restart_nginx_result | default({})).changed is not defined',
    ]);
    expect(ran[0]?.impl?.register).toBe('restart_nginx_result');
    expect(ran[1]?.impl?.register).not.toBe('restart_nginx_result');
  });
});

describe('files next to the playbook', () => {
  const files = {
    'plays/files/keys/a.pub': 'A',
    'plays/files/keys/b.pub': 'B',
    'plays/vars/d/x.yml': 'x: 1',
    'plays/vars/default.yml': 'y: 1',
  };
  const loop = async (module: string, body: string) => {
    const r = await load(
      play(`  tasks:\n    - name: T\n      ${module}\n${body}`),
      files,
      'plays/site.yml',
    );
    return { keywords: r.node('t').impl?.keywords, params: r.node('t').impl?.params, ...r };
  };

  it('with_fileglob is written from the repository root; what is not there is said', async () => {
    const r = await loop(
      'command: echo {{ item }}',
      '      with_fileglob: [files/keys/*.pub, keys/a*, "keys/{{ who }}.pub", /etc/x/*]\n',
    );
    expect(r.keywords).toEqual({
      with_fileglob: [
        '{{ afd_repo_root }}/plays/files/keys/*.pub',
        '{{ afd_repo_root }}/plays/files/keys/a*',
        '{{ afd_repo_root }}/plays/files/keys/{{ who }}.pub',
        '/etc/x/*',
      ],
    });
    expect(r.notes).not.toContain('with_fileglob');
    const none = await loop('command: echo', '      with_fileglob: ["no/*", "{{ any }}/*"]\n');
    expect(none.notes).toContain('t: no/* (with_fileglob) was not found next to plays/site.yml');
    expect(none.notes).toContain('t: {{ any }}/* (with_fileglob) is found only when the flow runs');
  });

  it('with_first_found keeps the order, and what decides at run time', async () => {
    const r = await loop(
      'include_vars: "{{ item }}"',
      '      with_first_found:\n        - {files: "{{ os }}.yml,default.yml", skip: true}\n        - nosuch.yml\n'.replace(
        '"{{ os }}.yml,default.yml"',
        '["{{ os }}.yml", default.yml]',
      ),
    );
    expect(r.keywords).toEqual({
      with_first_found: [
        {
          files: [
            '{{ afd_repo_root }}/plays/vars/{{ os }}.yml',
            '{{ afd_repo_root }}/plays/{{ os }}.yml',
            '{{ os }}.yml',
            '{{ afd_repo_root }}/plays/vars/default.yml',
          ],
          skip: true,
        },
        'nosuch.yml',
      ],
    });
  });

  it('include_vars with a folder; a password file in a lookup; pasted text says the path', async () => {
    const r = await loop('include_vars: {dir: vars/d}', '');
    expect(r.params).toEqual({ dir: '{{ afd_repo_root }}/plays/vars/d' });
    const look = await loop(`debug: {msg: "{{ lookup('password', 'creds/p length=9') }}"}`, '');
    expect(look.notes).toContain('reads creds/p');
    const pasted = await pasteSource('- ping:\n  with_fileglob: keys/*\n', {
      newId: createIdFactory(),
    });
    expect('notes' in pasted && pasted.notes.join()).toContain('Kept as written: keys/* (ping)');
  });
});

it('a role named twice, or needed by another, is said; not one that may run often', async () => {
  const roles = {
    'roles/base/tasks/main.yml': '- ping:\n',
    'roles/web/tasks/main.yml': '- ping:\n',
    'roles/web/meta/main.yml': 'dependencies: [base]\n',
    'roles/free/tasks/main.yml': '- ping:\n',
    'roles/free/meta/main.yml': 'allow_duplicates: true\n',
  };
  const r = await load(play('  roles: [base, web, free, free]\n'), roles);
  expect(r.notes).toContain('Play "P": base is a role named more than once');
  const other = await load(play('  roles: [base, {role: base, port_no: 2}]\n'), roles);
  expect(other.notes).not.toContain('named more than once');
});
