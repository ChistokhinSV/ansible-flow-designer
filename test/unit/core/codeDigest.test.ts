// AFD-592: a branch switched while a run asks its question brings another role or playbook.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseFlow } from '../../../src/core/flow/document';
import { modelOf } from '../../../src/core/flow/model';
import { codeDigest } from '../../../src/node/run/code';

const flow = (impl: string) =>
  modelOf(
    parseFlow(`schema_version: 2
flow: {id: 01M7EBXJE1AAPH3JC9N9DFQNZQ, key: snmp, name: SNMP, version: 1}
nodes:
- {id: 01M7EBXJE1AAPH3JC9N9DFQNZR, key: start, type: start, title: Start}
- {id: 01M7EBXZ53GR37Y183S60BEQW8, key: snmp, type: task, title: SNMP, impl: ${impl}}
`).doc as NonNullable<ReturnType<typeof parseFlow>['doc']>,
  );

describe('the digest of the code a run executes', () => {
  let root = '';
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'afd-code-'));
    put('roles/snmp/tasks/main.yml', '- debug:');
    put('books/site.yml', '- import_playbook: more.yml');
    put('shared/roles/snmp/tasks/main.yml', '- debug:');
    put('README.md', 'one');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const changes = async (impl: string, path: string) => {
    const of = () => codeDigest(flow(impl), root, join(root, 'flows/snmp'));
    const before = await of();
    expect(await of()).toBe(before);
    put(path, 'other');
    return (await of()) !== before;
  };

  it('differs with a role, a playbook and what stands beside it, not with other files', async () => {
    const role = '{kind: role, ref: snmp}';
    const book = '{kind: playbook, ref: books/site.yml}';
    expect(await changes(role, 'roles/snmp/templates/snmp.j2')).toBe(true);
    expect(await changes(book, 'books/site.yml')).toBe(true);
    expect(await changes(book, 'books/more.yml')).toBe(true);
    expect(await changes(book, 'books/roles/base/tasks/main.yml')).toBe(true);
    expect(await changes(role, 'README.md')).toBe(false);
    expect(await changes('{kind: module, ref: ansible.builtin.ping}', 'roles/snmp/x.yml')).toBe(
      false,
    );
    put('ansible.cfg', '[defaults]\nroles_path = shared/roles');
    expect(await changes(role, 'shared/roles/snmp/tasks/main.yml')).toBe(true);
  });
});
