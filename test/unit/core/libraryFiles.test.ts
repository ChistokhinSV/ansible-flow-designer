// AFD-446: what goes with a subflow to a library: the files its steps run, from the working copy.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gatherNeeds, LIBRARY_COPY_MAX_FILES } from '../../../src/node/runner/libraryFiles';

const root = mkdtempSync(join(tmpdir(), 'afd-library-files-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const write = (path: string, text: string) => {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), text);
};
write('roles/backup/tasks/main.yml', '- ansible.builtin.ping:\n');
write('roles/backup/templates/note.j2', 'by {{ inventory_hostname }}\n');
write('roles/other/tasks/main.yml', '- ansible.builtin.debug:\n');
write('files/motd.txt', 'Maintained by the network team\n');
write('group_vars/all/vault.yml', 'not asked for\n');

describe('AFD-446: the files a subflow needs', () => {
  it("a role's folder and a step's file, and nothing else of the repository", async () => {
    const got = await gatherNeeds(root, [
      { kind: 'role', path: 'backup' },
      { kind: 'file', path: './files/motd.txt' },
    ]);
    expect(got.files.map((f) => f.path)).toEqual([
      'roles/backup/tasks/main.yml',
      'roles/backup/templates/note.j2',
      'files/motd.txt',
    ]);
    expect(Buffer.from(got.files[2]?.base64 ?? '', 'base64').toString('utf8')).toBe(
      'Maintained by the network team\n',
    );
    expect(got.over).toBeUndefined();
  });

  it('a need the folder lacks, or a path out of it, brings nothing', async () => {
    const got = await gatherNeeds(root, [
      { kind: 'role', path: 'missing' },
      { kind: 'file', path: '../outside.txt' },
      { kind: 'file', path: '/etc/hosts' },
      { kind: 'role', path: '../../roles/other' },
    ]);
    expect(got).toEqual({ files: [], bytes: 0 });
  });

  it('more than a save copies is not sent, and says what to do', async () => {
    for (let i = 0; i <= LIBRARY_COPY_MAX_FILES; i++) write(`roles/huge/files/f${i}.txt`, 'x');
    const got = await gatherNeeds(root, [{ kind: 'role', path: 'huge' }]);
    expect(got.files).toEqual([]);
    expect(got.over).toMatch(/push it to the library project with git/);
  }, 30_000);
});
