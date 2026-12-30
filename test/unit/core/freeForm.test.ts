// Free-form module texts: the import gives a module the arguments Ansible's own parser gives it.
// The expected side is recorded from ansible-core (test/fixtures/import/freeform).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SourceIO } from '../../../src/core/import/read';
import { readPlaybook, type TaskForm } from '../../../src/core/import/source';

const DIR = join(__dirname, '../../fixtures/import/freeform');
const tasks = readFileSync(join(DIR, 'tasks.yml'), 'utf8');
const ansible: { module?: string; args?: Record<string, unknown>; error?: string }[] = JSON.parse(
  readFileSync(join(DIR, 'ansible.json'), 'utf8'),
);

const io = (text: string): SourceIO => ({
  read: async (path) => (path === 'p.yml' ? text : undefined),
  list: async () => [],
});
const indented = (text: string) => text.replaceAll(/^(?=.)/gm, '    ');

describe('free-form texts', async () => {
  const read = await readPlaybook(io(`- hosts: all\n  tasks:\n${indented(tasks)}`), 'p.yml');
  const play = read.playbook?.plays[0];
  const items = (play?.kind === 'play' ? play.tasks : []) as TaskForm[];

  it('has an answer of Ansible for every text', () => {
    expect(items.length).toBeGreaterThan(80);
    expect(items.length).toBe(ansible.length);
  });

  it.each(ansible.map((a, i) => [i, a] as const))('text %i reads as Ansible reads it', (i, a) => {
    const item = items[i] as TaskForm;
    if (a.error) {
      // Ansible refuses the whole playbook: the text is kept as it is, and the import says so.
      const line = item.origin.line;
      expect(read.notes.some((n) => n.startsWith(`p.yml:${line}: a quote or a template`))).toBe(
        true,
      );
      return;
    }
    // `cmd` (and `file` of include_vars) as a parameter and the free text are the same to these modules.
    const whole = ({ cmd, _raw_params, ...rest }: Record<string, unknown>) => {
      const text = cmd ?? _raw_params;
      return item.module === 'include_vars' ? { file: text, ...rest } : { text, ...rest };
    };
    expect(item.module).toBe(a.module);
    expect(whole(item.params)).toEqual(whole(a.args ?? {}));
  });
});
