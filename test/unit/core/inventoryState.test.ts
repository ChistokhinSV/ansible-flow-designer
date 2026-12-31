// AFD-584: the same host names with other addresses are another inventory to a run that was agreed to.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { inventoryState } from '../../../src/node/run/inventoryState';

let root: string;
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'afd-inventory-'));
  put('inventory/lab.yml', 'all: {hosts: {sw-edge-01: {ansible_host: 192.0.2.1}}}\n');
  put('inventory/group_vars/all.yml', 'ansible_user: dana\n');
  put('README.md', 'Lab\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('changes with an address, a variable file and a new file of the folder, and with nothing else', async () => {
  const setting = 'inventory/lab.yml';
  const before = await inventoryState(root, setting);
  put('README.md', 'Our lab\n');
  expect(await inventoryState(root, setting)).toBe(before);
  put('inventory/lab.yml', 'all: {hosts: {sw-edge-01: {ansible_host: 192.0.2.2}}}\n');
  const moved = await inventoryState(root, setting);
  expect(moved).not.toBe(before);
  put('inventory/group_vars/all.yml', 'ansible_user: lee\n');
  expect(await inventoryState(root, setting)).not.toBe(moved);

  put('ansible.cfg', '[defaults]\ninventory = inventory\n');
  const folder = await inventoryState(root, undefined);
  put('inventory/more.yml', 'all: {hosts: {sw-edge-02: }}\n');
  expect(await inventoryState(root, undefined)).not.toBe(folder);
});
