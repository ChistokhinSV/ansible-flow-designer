// AFD-563: the Inventory view said "not trusted" after the workspace was trusted, until Refresh.
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  trusted: false,
  granted: [] as (() => void)[],
  redrawn: 0,
  tree: undefined as { getChildren(): Promise<{ kind: string; text?: string }[]> } | undefined,
}));

vi.mock('vscode', () => {
  const none = () => ({ dispose() {} });
  const folder = { uri: { fsPath: '/repo', path: '/repo' } };
  return {
    EventEmitter: class {
      event = none;
      fire = () => state.redrawn++;
    },
    Uri: { joinPath: () => folder.uri },
    commands: { registerCommand: none },
    window: {
      createTreeView: (_id: string, o: { treeDataProvider: typeof state.tree }) => {
        state.tree = o.treeDataProvider;
        return { onDidChangeSelection: none };
      },
    },
    workspace: {
      get isTrusted() {
        return state.trusted;
      },
      workspaceFolders: [folder],
      getConfiguration: () => ({ get: (_key: string, value: unknown) => value }),
      onDidGrantWorkspaceTrust: (run: () => void) => state.granted.push(run),
      onDidSaveTextDocument: none,
      onDidCreateFiles: none,
      onDidDeleteFiles: none,
      onDidRenameFiles: none,
      onDidChangeConfiguration: none,
    },
  };
});

vi.mock('../../../src/extension/host', () => ({ VIEW_TYPE: 'flow' }));
vi.mock('../../../src/extension/env/environment', () => ({
  environmentFor: () => ({ ok: false }),
}));

const { registerInventoryView } = await import('../../../src/extension/inventoryView');

it('the Inventory view is read again when the workspace is trusted', async () => {
  const groups = [{ name: 'edge', hosts: ['fw-01'], children: [] }];
  registerInventoryView({
    targetUri: () => undefined,
    probes: {
      forFolder: () =>
        state.trusted
          ? { label: 'test', client: { call: async () => ({ groups, sources: ['hosts'] }) } }
          : { error: 'This workspace is not trusted' },
    },
  } as never);
  expect((await state.tree?.getChildren())?.[0]?.text).toBe('This workspace is not trusted');
  state.trusted = true;
  for (const run of state.granted) run();
  expect(state.redrawn).toBe(1);
  expect((await state.tree?.getChildren())?.map((i) => i.kind)).toEqual(['group']);
});
