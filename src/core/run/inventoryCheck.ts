// What a run says of its inventory as it starts (our callback afd_inventory, one event of the run's
// events): files Ansible could not read to their end, for which the run ends before its first play,
// and names the run was started for that the inventory does not have.

/** The file of a run's folder with the names it was started for. */
export const WANTED_FILE = 'wanted.json';

export interface InventorySaid {
  /** `folder`: the file is one of an inventory folder, so it can be taken out of the inventory. */
  unread: { file: string; reason: string; folder?: boolean }[];
  missing: string[];
}

export function inventorySaid(events: string): InventorySaid {
  const out: InventorySaid = { unread: [], missing: [] };
  for (const line of events.split('\n')) {
    if (!/"event": ?"inventory"/.test(line)) continue;
    try {
      const e = JSON.parse(line) as Partial<InventorySaid> & { event?: string };
      if (e.event !== 'inventory') continue;
      out.unread.push(...(e.unread ?? []));
      // Said again at the end, without the names the run itself added.
      if (e.missing) out.missing = [...new Set(e.missing)];
    } catch {
      // A line cut short, or masked: it says nothing of the inventory.
    }
  }
  return out;
}

/** AFS-572: the way out for a file that is no inventory and lies in an inventory folder. */
const WAY_OUT =
  'If it lists no hosts, move it out of the inventory folder, or give it an ending Ansible skips, such as .bak';

/** Why a run whose inventory was not read to its end does not start. */
export function unreadWords(unread: InventorySaid['unread']): string {
  const [first] = unread;
  const more = unread.length > 1 ? ` (${unread.length - 1} more could not be read)` : '';
  return `Ansible could not read the inventory ${first?.file} to its end, so hosts may be missing from it${more}: ${first?.folder ? `${first.reason.replace(/[.\s]+$/, '')}. ${WAY_OUT}` : first?.reason}`;
}

/** "Not in the inventory, so nothing ran there: fw-09, sw-edge-07". */
export const missingWords = (names: readonly string[]): string =>
  `Not in the inventory, so nothing ran there: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`;
