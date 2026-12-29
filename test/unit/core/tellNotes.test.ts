// R4T7-12: notes after a paste or an import were one line that VS Code cut in the middle.
import { expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ said: [] as unknown[][], log: [] as string[], shown: 0 }));
vi.mock('vscode', () => ({
  window: {
    showInformationMessage: async (...said: string[]) => {
      seen.said.push(said);
      return said[1];
    },
    createOutputChannel: () => ({
      warn: (line: string) => seen.log.push(line),
      show: () => seen.shown++,
    }),
  },
}));

import { tellNotes } from '../../../src/extension/log';

it('says how many there are, and shows each whole on a line of its own', async () => {
  const notes = ['line 5: 17.0 is kept as 17. '.repeat(9), 'Left out: whne.'];
  await tellNotes('Pasted, with 2 notes', notes);
  expect(seen.said).toEqual([['Pasted, with 2 notes', 'Show notes']]);
  expect(seen.log).toEqual(['Pasted, with 2 notes', ...notes]);
  expect(seen.shown).toBe(1);

  // One that fits is said at once.
  await tellNotes('Pasted, with 1 note', ['Left out: whne.']);
  expect(seen.said[1]).toEqual(['Pasted, with 1 note. Left out: whne.']);
  expect(seen.shown).toBe(1);
});
