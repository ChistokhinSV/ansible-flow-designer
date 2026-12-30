// A folder trusted while a flow is open: the Git extension comes only then, and with it the
// repository whose merges the flow follows.
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  git: undefined as unknown,
  changed: [] as (() => void)[],
  repository: [] as (() => void)[],
}));

vi.mock('vscode', () => ({
  Disposable: class {
    constructor(readonly dispose: () => void) {}
  },
  extensions: {
    getExtension: () => state.git,
    onDidChange: (l: () => void) => {
      state.changed.push(l);
      return { dispose: () => state.changed.splice(state.changed.indexOf(l), 1) };
    },
  },
}));

it('says when Git opens a repository, also when the Git extension comes later', async () => {
  const { onRepositoryOpened } = await import('../../../src/extension/gitHead');
  const opened = vi.fn();
  const watch = onRepositoryOpened(opened);
  for (const l of [...state.changed]) l();
  await new Promise((r) => setTimeout(r));
  expect(opened).not.toHaveBeenCalled();
  state.git = {
    isActive: true,
    exports: {
      getAPI: () => ({
        getRepository: () => null,
        onDidOpenRepository: (l: () => void) => {
          state.repository.push(l);
          return { dispose: () => state.repository.splice(state.repository.indexOf(l), 1) };
        },
      }),
    },
  };
  for (const l of [...state.changed]) l();
  await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
  for (const l of [...state.repository]) l();
  expect(opened).toHaveBeenCalledTimes(2);
  // One listener, whatever else is installed later; none once the window closes.
  expect(state.changed).toEqual([]);
  expect(state.repository).toHaveLength(1);
  watch.dispose();
  expect(state.repository).toEqual([]);
});
