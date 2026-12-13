// AFD-436, AFD-430: the variables of an expanded role. Defaults kept as a folder are read; a value
// the step passed that is one of its own inputs keeps that input's source; and the names the tasks
// read that nothing sets come as a list, said by where the repository sets them when a host knows.
import { describe, expect, it } from 'vitest';
import { createIdFactory } from '../../../src/core/flow/ids';
import { expandRoleSource, expansionNotes } from '../../../src/core/import/expandRole';
import type { SourceIO } from '../../../src/core/import/read';

function memory(files: Record<string, string>): SourceIO {
  const paths = Object.keys(files);
  return {
    read: async (p) => files[p.replace(/^\.\//, '')],
    list: async (dir) => {
      const base = `${dir.replace(/^\.\//, '').replace(/\/$/, '')}/`;
      const names = new Map<string, boolean>();
      for (const p of paths) {
        if (!p.startsWith(base)) continue;
        const [name, ...rest] = p.slice(base.length).split('/');
        if (name) names.set(name, rest.length > 0 || names.get(name) === true);
      }
      return [...names].map(([name, dir]) => ({ name, dir }));
    },
  };
}

const TASKS = `- name: Make the template
  ansible.builtin.command: "qemu-img create {{ lab_base_image }} {{ lab_disk_mb }}M"
  when: lab_token | length > 0
- name: Say the image
  ansible.builtin.debug:
    msg: "{{ lab_image }} {{ lab_port }}"
`;

describe('the variables of an expanded role', () => {
  it('reads defaults kept as a folder, a later file over an earlier one', async () => {
    const io = memory({
      'roles/lab/tasks/main.yml': TASKS,
      'roles/lab/defaults/main/10-image.yml': 'lab_image: alpine\nlab_port: 22\n',
      'roles/lab/defaults/main/20-site.yml': 'lab_port: 2222\n',
    });
    const r = await expandRoleSource(
      io,
      { key: 'lab', impl: { kind: 'role', ref: 'lab' } },
      createIdFactory(),
    );
    expect(r.error).toBeUndefined();
    expect(r.source?.inputs).toMatchObject({
      lab_image: { type: 'string', default: 'alpine' },
      lab_port: { type: 'integer', default: 2222 },
    });
    // What the tasks read and neither the role nor the step sets.
    expect(r.unknown).toEqual(['lab_base_image', 'lab_disk_mb', 'lab_token']);
  });

  it("a value passed whole from a step input keeps that input's source (AFD-430)", async () => {
    const io = memory({ 'roles/lab/tasks/main.yml': TASKS });
    const r = await expandRoleSource(
      io,
      {
        key: 'lab',
        impl: {
          kind: 'role',
          ref: 'lab',
          params: { lab_token: '{{ registration_token }}', lab_image: 'img-{{ site }}' },
        },
        inputs: {
          registration_token: { type: 'string', default: '', from: 'flow.registration_token' },
          site: { type: 'string', from: 'flow.site' },
        },
      },
      createIdFactory(),
    );
    expect(r.error).toBeUndefined();
    // Not a text default "{{ registration_token }}", and not required with no source.
    expect(r.source?.inputs?.lab_token).toEqual({
      type: 'string',
      default: '',
      from: 'flow.registration_token',
    });
    // A value that only contains an input stays what the import made of it.
    expect(r.source?.inputs?.lab_image?.from).toBeUndefined();
  });

  it('a host that knows the repository says where a name is set, and what is left', () => {
    const note =
      'Read but not set in the playbook (inventory, role defaults or extra vars): lab_base_image, lab_token. The banner shows them as unknown variables.';
    const places: Record<string, string> = { lab_base_image: 'inventories/group_vars/all/lab.yml' };
    const said = expansionNotes(
      ['Another note.', note],
      ['lab_base_image', 'lab_token'],
      (n) => places[n],
    );
    expect(said[0]).toBe('Another note.');
    expect(said[1]).toBe(
      "Read from the repository's variables: lab_base_image (inventories/group_vars/all/lab.yml).",
    );
    expect(said[2]).toMatch(/^Read but set by nothing in the repository: lab_token\./);
    // Everything set by the repository: nothing is called unknown.
    expect(expansionNotes([note], ['lab_base_image'], (n) => places[n])).toHaveLength(1);
    // A host that knows nothing leaves the notes as they are.
    expect(expansionNotes([note], ['lab_token'], () => undefined)).toEqual([note]);
  });
});
