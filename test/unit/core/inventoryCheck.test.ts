import { expect, it } from 'vitest';
import { inventorySaid } from '../../../src/core/run/inventoryCheck';

it('a host the run added itself is not missing from its inventory at its end', () => {
  const said = (missing: string[]) => JSON.stringify({ event: 'inventory', missing });
  expect(inventorySaid(said(['new-vm', 'ghost'])).missing).toEqual(['new-vm', 'ghost']);
  expect(inventorySaid(`${said(['new-vm', 'ghost'])}\n${said(['ghost'])}`).missing).toEqual([
    'ghost',
  ]);
});
