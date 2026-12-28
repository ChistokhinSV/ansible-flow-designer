// The Inventory view's edits of a row, on files in memory in place of VS Code's: a variable written
// in more than one file is changed and removed in the file of its row.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryFs } from '../../../src/core/inventory/memoryFs';

const state = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  typed: '',
  run: new Map<string, (item?: unknown) => Promise<boolean>>(),
  errors: [] as string[],
}));

vi.mock('vscode', () => ({
  Uri: { joinPath: (_at: string, path: string) => path },
  commands: {
    registerCommand: (id: string, run: (item?: unknown) => Promise<boolean>) =>
      state.run.set(id, run),
  },
  window: {
    showInputBox: async () => state.typed,
    showErrorMessage: (text: string) => state.errors.push(text),
    showInformationMessage: () => undefined,
  },
  workspace: {
    textDocuments: [],
    fs: {
      readFile: async (uri: string) => {
        if (state.files[uri] === undefined) throw new Error('no such file');
        return new TextEncoder().encode(state.files[uri]);
      },
      writeFile: async (uri: string, bytes: Uint8Array) => {
        state.files[uri] = new TextDecoder().decode(bytes);
      },
      createDirectory: async () => undefined,
    },
  },
}));

const { registerInventoryEdits } = await import('../../../src/extension/inventoryEdit');
const { readInventory, shownVars } = await import('../../../src/core/inventory/files');
const { OriginIndex } = await import('../../../src/core/inventory/origins');

const filesNow = async () => {
  const data = await readInventory(memoryFs(state.files), 'inv');
  return { ...data, index: new OriginIndex(data.entries) };
};
registerInventoryEdits({ folder: () => 'repo' as never, files: filesNow, groups: () => [] });

const START = {
  'inv/a.ini': '[edge]\nfw-01 mtu=1500 ansible_host=192.0.2.1\n[edge:vars]\nntp=192.0.2.5\n',
  'inv/b.yml': 'edge:\n  vars:\n    ntp: 192.0.2.6\n',
  'inv/host_vars/fw-01.yml': 'mtu: 9216\nansible_host: 192.0.2.2\n',
};
const row = async (file: string, key: string) => ({
  kind: 'var',
  host: 'fw-01',
  variable: shownVars(await filesNow(), { host: 'fw-01' }).find(
    (v) => v.file === file && v.key === key,
  ),
});
const run = (id: string, item: unknown) => state.run.get(`afd.inventory.${id}`)?.(item);

describe('the Inventory view changes the row it is asked to', () => {
  beforeEach(() => {
    state.files = { ...START };
    state.errors = [];
  });

  it('edits and removes a variable in the file of its row', async () => {
    state.typed = '1400';
    await run('editVar', await row('inv/a.ini', 'mtu'));
    expect(state.files['inv/a.ini']).toContain('mtu=1400');
    expect(state.files['inv/host_vars/fw-01.yml']).toBe(START['inv/host_vars/fw-01.yml']);
    await run('editVar', await row('inv/host_vars/fw-01.yml', 'mtu'));
    expect(state.files['inv/host_vars/fw-01.yml']).toContain('mtu: 1400');
    await run('remove', await row('inv/host_vars/fw-01.yml', 'mtu'));
    expect(state.files['inv/host_vars/fw-01.yml']).toBe('ansible_host: 192.0.2.2\n');
    expect(state.files['inv/a.ini']).toContain('mtu=1400');
  });

  it('a group variable of two inventory files is changed in the one of the row', async () => {
    state.typed = '192.0.2.9';
    const variable = { key: 'ntp', value: '192.0.2.5', file: 'inv/a.ini', line: 3, inline: true };
    await run('editVar', { kind: 'var', group: 'edge', variable });
    expect(state.files['inv/a.ini']).toContain('ntp=192.0.2.9');
    expect(state.files['inv/b.yml']).toBe(START['inv/b.yml']);
  });

  it('Set Address changes the address a run uses', async () => {
    state.typed = '192.0.2.77';
    await run('setAddress', { kind: 'host', host: 'fw-01' });
    expect(state.files['inv/host_vars/fw-01.yml']).toContain('ansible_host: 192.0.2.77');
    expect(state.files['inv/a.ini']).toBe(START['inv/a.ini']);
    expect(state.errors).toEqual([]);
  });
});
