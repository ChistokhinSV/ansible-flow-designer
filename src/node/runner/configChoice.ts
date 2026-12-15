// AFD-441: which operation (AFD-461; the server's launch configuration before) Run on Server uses, and what a new one is made of. Pure, so
// the extension only asks the questions.
import type { RunnerConfig, RunnerConfigOffer } from './client';

/** "<name> (check)", or "(check 2)" … when taken: as the server names the one it makes itself. */
export function freeConfigName(name: string, taken: readonly string[]): string {
  const has = new Set(taken);
  let out = `${name} (check)`;
  for (let n = 2; has.has(out); n++) out = `${name} (check ${n})`;
  return out;
}

/**
 * The flow's configurations in the order the pick shows them: the one used last first, marked,
 * so Enter repeats the last run and any other is one arrow away.
 */
export function configChoices(
  all: readonly RunnerConfig[],
  lastUsed: string | undefined,
): { config: RunnerConfig; lastUsed: boolean }[] {
  const last = all.find((c) => c.id === lastUsed);
  return [
    ...(last ? [{ config: last, lastUsed: true }] : []),
    ...all.filter((c) => c !== last).map((config) => ({ config, lastUsed: false })),
  ];
}

/**
 * What a new configuration must ask about its inventory: nothing when ansible.cfg names one or the
 * repository has one or none (none is said by the server at launch), else the list to pick from.
 */
export function inventoryQuestion(
  offer: Pick<RunnerConfigOffer, 'inventories' | 'cfgInventory'> | undefined,
): { inventory?: string; pick?: string[] } {
  if (!offer || offer.cfgInventory) return {};
  if (offer.inventories.length === 1) return { inventory: offer.inventories[0] as string };
  return offer.inventories.length > 1 ? { pick: [...offer.inventories] } : {};
}
