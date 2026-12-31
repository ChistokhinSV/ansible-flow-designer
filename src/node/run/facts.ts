// What a run would touch, asked of the inventory through the probe (the real-run confirmation and
// the launch dialog, AFD-82). AFD-271: without VS Code, for every host that runs flows.
import { delegatedTo, resolvePattern, targetUses } from '../../core/engine/targets';
import { buildModel } from '../../core/flow/model';
import type { FlowDocument } from '../../core/flow/types';
import type { RepositoryConfig } from '../../core/run/command';
import { unreadWords } from '../../core/run/inventoryCheck';
import { type LaunchFacts, type TargetUse, targetsOf } from '../../core/run/launch';
import { groupHosts, type InventoryTree } from '../../core/view/inventoryTree';
import { TIMEOUTS } from '../timeouts';

/** The probe of the Ansible environment a run uses, and the name people know it by. */
export interface RunProbe {
  client: {
    call<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  };
  label: string;
}

interface InventoryFacts {
  sources: string[];
  count: number;
  hosts: string[];
  unknown: string[];
  /** The targets that are groups of the inventory with no host in them. */
  empty?: string[];
  /** Inventory files Ansible could not read to their end: the run would not start. */
  unread?: { file: string; reason: string; folder?: boolean }[];
  /** Devices of the list whose name Ansible reads as an exclusion or an intersection. */
  misread?: string[];
  prod_groups: string[];
  prod_hosts: string[];
  vault: boolean;
  /** Where the hosts are, and the other ways to them, as digests; when `beside` was asked. */
  reach?: Record<string, string>;
  /** Per group, how many of the matched hosts it has. */
  groups?: Record<string, number>;
}

async function targetFacts(
  doc: FlowDocument,
  inputs: Record<string, unknown>,
  count: (pattern: string) => Promise<InventoryFacts>,
  plays: { target: string; nodes: string[] }[],
): Promise<TargetUse[]> {
  const model = buildModel(doc);
  type Use = ReturnType<typeof targetUses>[number] & {
    delegated?: true;
    playbook?: true;
  };
  const delegated: Use[] = delegatedTo(model).map((u) => ({ ...u, delegated: true }));
  return Promise.all(
    [...targetUses(model), ...delegated, ...plays.map((u): Use => ({ ...u, playbook: true }))].map(
      async (u: Use): Promise<TargetUse> => {
        const pattern = resolvePattern(u.target, inputs);
        const use: TargetUse = {
          pattern,
          declared: u.target,
          nodes: u.nodes,
          prod: [],
          ...(u.optional ? { optional: true } : {}),
          ...(u.delegated ? { delegated: true } : {}),
          ...(u.playbook ? { playbook: true } : {}),
        };
        if (!pattern) return use;
        try {
          const f = await count(pattern);
          use.count = f.count;
          use.prod = [...f.prod_groups, ...f.prod_hosts];
        } catch {
          // Counted at run time only; the confirmation says so.
        }
        return use;
      },
    ),
  );
}

/**
 * What a run with these inputs would touch: the hosts the targets match in the inventory, the
 * inventory_targets of the flow's steps, what looks like production.
 */
export async function launchFacts(
  doc: FlowDocument,
  inputs: Record<string, unknown>,
  probe: RunProbe,
  inventory: string | undefined,
  /**
   * The playbook's folders, relative to the root: the facts then tell a host's other address or
   * login too (`LaunchFacts.state`, AFD-584).
   */
  beside?: string[],
  /** The hosts playbook steps run on by themselves (`playbookHosts`, AFD-592). */
  plays: { target: string; nodes: string[] }[] = [],
): Promise<{ ok: true; facts: LaunchFacts } | { ok: false; error: string }> {
  const targets = targetsOf(doc, inputs);
  if (targets.length === 0)
    return { ok: false, error: 'No target hosts: the targets input is empty' };
  let found: InventoryFacts;
  try {
    found = await probe.client.call<InventoryFacts>(
      'inventory',
      { inventory, targets, names: true, ...(beside ? { beside } : {}) },
      TIMEOUTS.probeInventory,
    );
  } catch (e) {
    return {
      ok: false,
      error: `The Ansible environment (${probe.label}) did not answer: ${(e as Error).message}`,
    };
  }
  if (found.unread?.length) return { ok: false, error: unreadWords(found.unread) };
  const misread = found.misread?.[0];
  if (misread !== undefined)
    return {
      ok: false,
      error: `The inventory has a device named ${misread}, and Ansible reads the ${misread[0]} before a name as a rule about other devices: rename the device to run on it`,
    };
  if (found.count === 0)
    return {
      ok: false,
      error: `None of the targets (${targets.join(', ')}) ${found.empty?.length ? 'has a host' : 'is'} in the inventory`,
    };
  const reached = new Map<string, Record<string, string>>();
  const uses = await targetFacts(
    doc,
    inputs,
    async (pattern) => {
      const f = await probe.client.call<InventoryFacts>(
        'inventory',
        { inventory, targets: [pattern], ...(beside ? { beside } : {}) },
        TIMEOUTS.probeInventory,
      );
      if (f.reach) reached.set(pattern, f.reach);
      return f;
    },
    plays,
  );
  const prod = [
    ...new Set([...found.prod_groups, ...found.prod_hosts, ...uses.flatMap((u) => u.prod)]),
  ];
  return {
    ok: true,
    facts: {
      sources: found.sources,
      count: found.count,
      hosts: found.hosts,
      unknown: found.unknown,
      uses,
      prod,
      vault: found.vault,
      environment: probe.label,
      ...(found.reach
        ? {
            // Each variable of each pattern on its own: one can be new at every read.
            state: Object.fromEntries(
              [['', found.reach] as const, ...reached].flatMap(([pattern, vars]) =>
                Object.entries(vars).map(([name, digest]) => [`${pattern} ${name}`, digest]),
              ),
            ),
          }
        : {}),
    },
  };
}

/**
 * The inventory's groups, for the dialog's host list suggestions (AFD-82), with each group's hosts
 * (AFD-95, from the probe's inventory_tree, one inventory parse as before); none when it fails.
 */
export async function inventoryGroups(
  probe: RunProbe,
  inventory: string | undefined,
): Promise<{ groups: string[]; hosts: Record<string, { count: number; hosts: string[] }> }> {
  try {
    const tree = await probe.client.call<InventoryTree>(
      'inventory_tree',
      { inventory },
      TIMEOUTS.probeInventory,
    );
    const hosts = groupHosts(tree);
    return { groups: Object.keys(hosts).sort((a, b) => a.localeCompare(b)), hosts };
  } catch {
    return { groups: [], hosts: {} };
  }
}

/**
 * AFD-141: the callbacks the repository's ansible.cfg enables, so they keep running next to the
 * run's own; undefined when the environment does not answer (the run's callback alone, then).
 */
export async function repositoryCallbacks(probe: RunProbe): Promise<RepositoryConfig | undefined> {
  return probe.client
    .call<{
      callbacks_enabled: string[];
      callback_plugins: string[];
      plugin_paths?: Record<string, string[]>;
      vars_enabled?: string[];
    }>('run_config', {}, TIMEOUTS.probeInventory)
    .then((c) => ({
      enabled: c.callbacks_enabled ?? [],
      paths: c.callback_plugins ?? [],
      // AFD-291: an older probe says nothing of these: the run leaves the paths alone then.
      ...(c.plugin_paths ? { plugins: c.plugin_paths, varsEnabled: c.vars_enabled ?? [] } : {}),
    }))
    .catch(() => undefined);
}
