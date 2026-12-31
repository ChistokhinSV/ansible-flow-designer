// AFD-583: Edit Role as Flow saved only once while the role's tasks file was open in a tab: right
// after the save the tab's document still had the text from before.
import { expect, it, vi } from 'vitest';

const files: Record<string, string> = {};
const documents: { uri: { toString(): string }; isDirty: boolean; getText(): string }[] = [];
vi.mock('vscode', () => {
  const uri = (path: string) => ({ path, scheme: 'memory', fsPath: path, toString: () => path });
  return {
    Uri: { joinPath: (u: { path: string }, ...p: string[]) => uri([u.path, ...p].join('/')) },
    FileType: { Directory: 2 },
    workspace: {
      textDocuments: documents,
      fs: {
        stat: async (u: { path: string }) => ({ size: files[u.path]?.length ?? 0 }),
        readFile: async (u: { path: string }) => new TextEncoder().encode(files[u.path]),
      },
    },
  };
});

it('the file counts, but for a tab with edits that are not saved', async () => {
  const { workspaceSource } = await import('../../../src/extension/import/common');
  const root = { path: '/w', scheme: 'memory', fsPath: '/w', toString: () => '/w' };
  const io = workspaceSource({ uri: root } as never);
  const at = '/w/roles/agent/tasks/main.yml';
  files[at] = 'saved';
  const doc = { uri: { toString: () => at }, isDirty: false, getText: () => 'from before' };
  documents.push(doc);
  expect(await io.read('roles/agent/tasks/main.yml')).toBe('saved');
  doc.isDirty = true;
  expect(await io.read('roles/agent/tasks/main.yml')).toBe('from before');
});
