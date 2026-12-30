// The question before a run beside one that still goes on: VS Code makes the first button the one
// Enter presses, and that must not start a second run on the same devices.
import { expect, it, vi } from 'vitest';

const show = vi.hoisted(() => vi.fn());
vi.mock('vscode', () => ({ window: { showWarningMessage: show } }));

import { askBeside } from '../../../src/extension/run/beside';

it('starts nothing at Enter or Escape', async () => {
  show.mockImplementationOnce(async (_words, _options, first) => first);
  expect(await askBeside('An earlier run')).toBe(false);
  show.mockResolvedValueOnce(undefined);
  expect(await askBeside('An earlier run')).toBe(false);
  show.mockImplementationOnce(async (_words, _options, ...items) => items.at(-1));
  expect(await askBeside('An earlier run')).toBe(true);
});
