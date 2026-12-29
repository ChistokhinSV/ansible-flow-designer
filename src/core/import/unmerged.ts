// CR-D22: what a re-import does not merge: the hosts of the plays, conditions, blocks and the order of
// the steps. Said wherever the flow and a fresh import of its source differ in them, whoever changed
// it: the file has no place that tells (an older designer refuses a field it does not know).
import { type FlowModel, type Level, modelOf, ROOT } from '../flow/model';
import { canonical } from '../flow/semantic';
import type { FlowDocument, FlowNode, PortRef, Ulid } from '../flow/types';

const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
const text = (v: unknown): string => {
  const t = typeof v === 'string' ? v : (JSON.stringify(v) ?? 'nothing');
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
};
const quoted = (names: string[]) => names.map((n) => `"${n}"`).join(', ') || 'nothing';

/** The nodes both have, by the ID in the flow: a step by its task, the rest by key and level. */
function matched(mine: FlowModel, theirs: FlowModel): Map<Ulid, FlowNode> {
  const out = new Map<Ulid, FlowNode>();
  const tasks = new Map<string, Ulid>();
  for (const { node } of mine.nodes.values())
    if (node.origin?.task && !tasks.has(node.origin.task)) tasks.set(node.origin.task, node.id);
  const taken = new Set<Ulid>();
  const walk = (level: Level | undefined, here: Level | undefined) => {
    for (const f of level?.nodes ?? []) {
      const id = f.origin?.task
        ? tasks.get(f.origin.task)
        : here?.nodes.find((n) => n?.key === f.key && n.type === f.type && !n.origin)?.id;
      if (id && !taken.has(id)) {
        taken.add(id);
        out.set(id, f);
      }
      if (f.subflow) walk(theirs.levels.get(f.id), id ? mine.levels.get(id) : undefined);
    }
  };
  walk(theirs.levels.get(ROOT), mine.levels.get(ROOT));
  return out;
}

/** The nodes both have that a port leads to, past the nodes only one of them has. */
function after(level: Level, own: FlowNode | undefined, from: PortRef | 'in', both: Set<Ulid>) {
  const found = new Set<Ulid>();
  const seen = new Set<Ulid>();
  const visit = (id: Ulid) => {
    if (seen.has(id)) return;
    seen.add(id);
    if (both.has(id)) found.add(id);
    else for (const e of level.edges) if (e?.from?.node === id) visit(e.to.node);
  };
  if (from === 'in') {
    const entry = own?.subflow?.boundary?.in;
    if (entry) visit(entry);
  } else
    for (const e of level.edges)
      if (e?.from?.node === from.node && e.from.port === from.port) visit(e.to.node);
  return found;
}

/** What differs between the flow and a fresh import that a re-import leaves to the person, in words. */
export function unmerged(current: FlowDocument, fresh: FlowDocument): string[] {
  const mine = modelOf(current);
  const theirs = modelOf(fresh);
  const both = matched(mine, theirs);
  const back = new Map([...both].map(([id, f]) => [f.id, id]));
  const title = (id: Ulid) => mine.nodes.get(id)?.node.title ?? '';
  const out: string[] = [];
  const differ = (what: string, source: string, here: string) =>
    out.push(`${what}: ${source} in the source, ${here} here`);

  const inputs = current.flow.inputs ?? {};
  for (const [name, f] of Object.entries(fresh.flow.inputs ?? {})) {
    const has = inputs[name];
    if (!has) out.push(`Input ${name} is new in the source`);
    else if (!same(f?.default, has.default))
      differ(
        f?.targets ? 'The hosts the flow starts on' : `Input ${name}`,
        text(f?.default),
        text(has.default),
      );
  }

  for (const [id, f] of both) {
    const entry = mine.nodes.get(id);
    if (!entry) continue;
    const { node: c } = entry;
    const label = `"${c.title}"`;
    if (!same(c.condition, f.condition))
      differ(`${label}, its condition`, text(f.condition), text(c.condition));
    const [told, tells] = [f, c].map((n) => [...(n.notify ?? [])].sort());
    if (!same(told, tells))
      differ(`${label}, the handlers it notifies`, quoted(told ?? []), quoted(tells ?? []));
    // The settings of an imported step are merged; those of a play, a block or a pause are not.
    if (!f.origin)
      for (const k of new Set([
        ...Object.keys(f.settings ?? {}),
        ...Object.keys(c.settings ?? {}),
      ])) {
        const [a, b] = [f, c].map((n) => (n.settings as Record<string, unknown> | undefined)?.[k]);
        if (!same(a, b))
          differ(
            `${label}, ${k === 'inventory_target' ? 'its hosts' : k}`,
            text(a ?? 'nothing'),
            text(b ?? 'nothing'),
          );
      }
    if (!f.origin && !same(c.impl, f.impl)) out.push(`${label}: what it runs is not the source's`);
    const parent = theirs.nodes.get(f.id)?.level ?? ROOT;
    const here = parent === ROOT ? ROOT : back.get(parent);
    if (here !== entry.level && (here || entry.level === ROOT)) {
      const named = (l: string | undefined, m: FlowModel) =>
        !l || l === ROOT ? 'at the top' : `in "${m.nodes.get(l)?.node.title}"`;
      differ(label, named(parent, theirs), named(entry.level, mine));
    }
  }
  for (const { node: f, level } of theirs.nodes.values())
    if (!f.origin && f.type !== 'end' && !back.has(f.id) && (level === ROOT || back.has(level)))
      out.push(`"${f.title}" is only in the source`);

  // The order: what follows each port, on the levels both have.
  const ours = new Set(both.keys());
  const fresher = new Set(back.keys());
  const order = (l: Level, m: Level, own: FlowNode | undefined, was: FlowNode | undefined) => {
    const step = (what: string, at: PortRef | 'in', wasAt: PortRef | 'in') => {
      const now = [...after(m, own, at, ours)].sort();
      const then = [...after(l, was, wasAt, fresher)].map((id) => back.get(id) as Ulid).sort();
      if (!same(now, then)) differ(what, quoted(then.map(title)), quoted(now.map(title)));
    };
    if (own) step(`The first of "${own.title}"`, 'in', 'in');
    for (const n of m.nodes) {
      const f = n && both.get(n.id);
      if (!f || theirs.nodes.get(f.id)?.level !== l.id) continue;
      const ports = new Set(
        [
          ...m.edges.filter((e) => e?.from?.node === n.id),
          ...l.edges.filter((e) => e.from.node === f.id),
        ].map((e) => e.from.port),
      );
      for (const port of ports)
        step(`After "${n.title}" (${port})`, { node: n.id, port }, { node: f.id, port });
    }
  };
  for (const l of theirs.levels.values()) {
    const id = l.id === ROOT ? ROOT : back.get(l.id);
    const m = id ? mine.levels.get(id) : undefined;
    if (m) order(l, m, id ? mine.nodes.get(id)?.node : undefined, theirs.nodes.get(l.id)?.node);
  }
  return out;
}
