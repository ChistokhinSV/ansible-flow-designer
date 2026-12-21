// AFD-447: a role edited as a flow inside VS Code. A role made for the test opens in the designer
// (Edit Role as Flow on its folder); a step renamed and saved changes the task's name in
// tasks/main.yml and nothing else; a decision added is refused at Save and the files stay; a
// flow's role step opens the same role.
import * as assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { parseFlow } from '../../src/core/flow/document';
import type { FlowDocument } from '../../src/core/flow/types';
import { closeAll, testApi, withTimeout } from './helpers';

const TASKS = `---
# Test role (AFD-447).
- name: Say hello
  ansible.builtin.debug:
    msg: hello # kept

- name: Say bye
  ansible.builtin.debug:
    msg: bye
`;

const root = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
const roleDir = () => join(root(), 'roles', 'afd_test_role');

function docOf(uri: vscode.Uri): FlowDocument {
  const text = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  const doc = text && parseFlow(text.getText()).doc;
  assert.ok(doc, 'the role document is open and parses');
  return doc;
}

const idOf = (doc: FlowDocument, key: string) => {
  const n = doc.nodes.find((x) => x.key === key);
  assert.ok(n, `step ${key}`);
  return n.id;
};

async function opened(): Promise<vscode.Uri> {
  const a = await testApi();
  const folder = vscode.Uri.file(roleDir());
  await vscode.commands.executeCommand('afd.role.openAsFlow', folder);
  const uri = folder.with({
    scheme: 'afd-role',
    path: `${folder.path}/afd_test_role.flow.yaml`,
  });
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  assert.ok(doc, 'Edit Role as Flow opened the role document');
  await withTimeout(a.rendered(uri, doc.version), 30_000, 'first render');
  return uri;
}

describe('AFD-447: Edit Role as Flow', () => {
  beforeEach(() => {
    rmSync(roleDir(), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    mkdirSync(join(roleDir(), 'tasks'), { recursive: true });
    writeFileSync(join(roleDir(), 'tasks', 'main.yml'), TASKS);
  });
  afterEach(async () => {
    await closeAll();
    rmSync(join(root(), 'roles'), {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it('opens a role folder, and Save renames the task in place', async () => {
    const a = await testApi();
    const uri = await opened();
    const doc = docOf(uri);
    assert.deepEqual(
      doc.nodes.filter((n) => n.type === 'task').map((n) => n.title),
      ['Say hello', 'Say bye'],
    );
    const outcome = await a.run(uri, {
      kind: 'updateNode',
      id: idOf(doc, 'say-hello'),
      patch: { title: 'Say hi' },
    });
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error);
    const text = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    assert.ok(await text?.save(), 'saved');
    assert.equal(
      readFileSync(join(roleDir(), 'tasks', 'main.yml'), 'utf8'),
      TASKS.replace('- name: Say hello', '- name: Say hi'),
    );
    // The role document is not a flow file: no generated code beside the role.
    assert.deepEqual(
      (await vscode.workspace.fs.readDirectory(vscode.Uri.file(roleDir()))).map(([n]) => n).sort(),
      ['tasks'],
    );
  });

  it('refuses at Save what a role cannot hold, and leaves the files', async () => {
    const a = await testApi();
    const uri = await opened();
    const doc = docOf(uri);
    const wire = doc.edges.find((e) => e.from.node === idOf(doc, 'say-hello'));
    assert.ok(wire);
    const outcome = await a.run(uri, {
      kind: 'addNode',
      type: 'decision',
      title: 'Which',
      insertOn: wire.id,
    });
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error);
    const text = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    const saved = await Promise.resolve(text?.save()).catch(() => false);
    assert.equal(saved, false, 'the save failed');
    assert.equal(readFileSync(join(roleDir(), 'tasks', 'main.yml'), 'utf8'), TASKS);
  });
});
