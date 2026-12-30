// What the steps behind an approval read of the steps before it. A run that waits for a person goes
// on in another process, so those values are kept with it while it waits (engine/optionA). A secret
// must not be, and its masked text must not take its place: these lists say which step would miss it
// (run/carry, and the check of a flow that plainly does this).
import { outputVar, registerName, registersResult } from './dataNames';
import { resolveFrom, upstreamNodes } from './dataRefs';
import { disabledBy } from './disabled';
import { setFactNames } from './facts';
import { flowOutputExpr } from './flowOutputs';
import { singleRef, tags, unwrapped } from './jinja';
import { runsHiddenTasks } from './lastHosts';
import { type FlowModel, ROOT } from './model';
import { flowInputSecret } from './secretInput';
import { planSegments, type Segment } from './segments';
import type { ContractField, FlowNode, Ulid } from './types';

/** A step's read of a host variable: its name and the way into it that the text shows. */
export interface CarriedRead {
  node: FlowNode;
  name: string;
  path: string[];
}

type Place = { name: string; path: string[]; host: boolean };

/** `build_result.items[0]['line']` in parts; what follows a call or a filter is not a part. */
function parts(expr: string): string[] {
  const out: string[] = [];
  const re = /\s*(?:\.\s*(\w+)(?!\w*\s*\()|\[\s*(?:(\d+)|'([^']*)'|"([^"]*)")\s*\])/y;
  for (let m = re.exec(expr); m; m = re.exec(expr)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

/** The variable a `from:` reads, as the generated code names it. */
function place(
  model: FlowModel,
  node: FlowNode,
  level: string,
  from: string,
  depth = 0,
): Place | undefined {
  const src = resolveFrom(model, node, level, 'inputs', from);
  const at = (expr: string, more: string[], host: boolean): Place => {
    const name = /^\w+/.exec(expr)?.[0] ?? expr;
    const inside = parts(expr.slice(name.length));
    // Behind something that is not a plain way into the value, the rest says nothing.
    const plain = /^[\w.]*$/.test(expr) && more.every((p) => /^\w+$/.test(p));
    return { name, path: plain ? [...inside, ...more] : inside, host };
  };
  if (src.kind === 'flow') return at(src.name, src.path, false);
  if (src.kind === 'output') return at(outputVar(model, src.node, src.name), src.path, true);
  if (src.kind !== 'subflowInput') return undefined;
  const up = src.field.from?.trim();
  const above = model.nodes.get(src.node.id)?.level;
  const inner =
    up && above && depth < 16 ? place(model, src.node, above, up, depth + 1) : undefined;
  return inner ? { ...inner, path: [...inner.path, ...src.path] } : at(src.name, src.path, false);
}

/** Keys whose text is an expression without braces. */
const BARE = /^(condition|until|when|that|failed_when|changed_when|var|loop|with_\w+)$/;

/** The Jinja a node runs, piece by piece: its own, not that of the steps inside it. */
function expressions(value: unknown, bare = false): string[] {
  if (typeof value === 'string') {
    if (!/\{[{%]/.test(value)) return bare ? [value] : [];
    const found = tags(value).map((t) => value.slice(t.start, t.end));
    return found.length ? found : [value];
  }
  if (Array.isArray(value)) return value.flatMap((v) => expressions(v, bare));
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([k, v]) => expressions(v, BARE.test(k)));
  return [];
}

export const jinjaOf = (n: FlowNode): string[] =>
  expressions({
    impl: { params: n.impl?.params, keywords: n.impl?.keywords },
    undo: { params: n.undo?.params, keywords: n.undo?.keywords },
    condition: n.condition,
    settings: n.settings,
    summary: n.summary,
    approval: n.approval,
  });

/** Whether files the flow does not show read the node's variables: a role, a template, tasks. */
function readsElsewhere(n: FlowNode): boolean {
  return [n.impl, n.undo].some(
    (b) =>
      !!b &&
      (b.kind === 'role' ||
        b.kind === 'playbook' ||
        /(^|\.)(win_)?(template|include_\w+|import_\w+)$/.test(b.ref ?? '') ||
        /\.j2\b|\bvars\b|\bhostvars\b|lookup\(/.test(JSON.stringify(b.params ?? {}))),
  );
}

/** The ways into the variable `name` that the expressions show. */
function mentions(texts: string[], name: string, anywhere: boolean): string[][] {
  // An input is a name by itself; a host variable can also be read as hostvars[…].name.
  const re = new RegExp(`(?<!${anywhere ? '\\w' : '[\\w.\'"]'})${name}(?!\\w)['"]?\\]?`, 'g');
  return texts.flatMap((t) =>
    [...t.matchAll(re)].map((m) => parts(t.slice(m.index + m[0].length))),
  );
}

/** What the step reads of the values the hosts have from steps before it. */
function readsOf(model: FlowModel, node: FlowNode, level: string, names: string[]): CarriedRead[] {
  const out: CarriedRead[] = [];
  const texts = jinjaOf(node);
  const all = readsElsewhere(node);
  for (const [input, field] of Object.entries(node.inputs ?? {})) {
    const from = field?.from?.trim();
    const src = from ? place(model, node, level, from) : undefined;
    if (!src?.host) continue;
    const ways = all ? [[]] : mentions(texts, input, false);
    out.push(...ways.map((w) => ({ node, name: src.name, path: [...src.path, ...w] })));
  }
  for (const name of names)
    out.push(...mentions(texts, name, true).map((path) => ({ node, name, path })));
  return out;
}

/** The variables that hold what steps give: a result, or an output kept under its own name. */
export function outputPlaces(model: FlowModel): { node: FlowNode; output: string; at: Place }[] {
  const out: { node: FlowNode; output: string; at: Place }[] = [];
  for (const { node } of model.nodes.values()) {
    if (node.type !== 'task') continue;
    const put = (output: string, expr: string) => {
      const name = /^\w+/.exec(expr)?.[0];
      if (name)
        out.push({ node, output, at: { name, path: parts(expr.slice(name.length)), host: true } });
    };
    for (const o of Object.keys(node.outputs ?? {})) put(o, outputVar(model, node, o));
    if (registersResult(node.impl)) put('', registerName(node));
  }
  return out;
}

/**
 * The segment of a run (`start`, `<gate>-approved`, …) and everything its approval leads to,
 * whatever is decided there and at the approvals behind it: undefined when the flow has none.
 */
function behind(segments: Segment[], name: string): Set<Ulid> | undefined {
  if (!segments.some((s) => s.name === name)) return undefined;
  const out = new Set<Ulid>();
  const names = [name];
  for (let at = names.pop(); at; at = names.pop())
    for (const s of segments)
      if (s.parent === at) {
        for (const id of s.nodes) out.add(id);
        names.push(s.name);
      }
  return out;
}

/** What the steps after a segment's approval read (every step's, when the segment is not known). */
export function carriedReads(model: FlowModel, segment: string, names: string[]): CarriedRead[] {
  const after = behind(planSegments(model)?.segments ?? [], segment);
  const inside = (id: Ulid): boolean => {
    if (!after || after.has(id)) return true;
    const level = model.nodes.get(id)?.level;
    return !!level && level !== ROOT && inside(level);
  };
  return [...model.nodes.values()]
    .filter(({ node }) => inside(node.id))
    .flatMap(({ node, level }) => readsOf(model, node, level, names));
}

/** Whether one is on the way to the other: a value read whole is also read in its parts. */
export const overlaps = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.every((p, i) => i >= b.length || String(p) === String(b[i]));

/** The variables an expression puts into its text as they are: `key {{ snmp_key }} ro`. */
function plainRefs(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return tags(value).flatMap((t) => singleRef(value.slice(t.start, t.end)) ?? []);
}

export interface SecretCarried {
  /** The step that puts the secret in its output, and the input it is. */
  node: FlowNode;
  output: string;
  input: string;
  reader: FlowNode;
}

/**
 * Steps whose output plainly is or holds a secret flow input that a step behind an approval reads:
 * such a run stops before the approval. Only what the flow shows for certain (set_fact, debug).
 */
export function secretsCarried(model: FlowModel): SecretCarried[] {
  const segments = planSegments(model)?.segments ?? [];
  if (segments.length === 0) return [];
  const out: SecretCarried[] = [];
  const secretOf = (node: FlowNode, level: string, name: string): string | undefined => {
    const field: ContractField | undefined = node.inputs?.[name];
    const from = field?.from?.trim();
    const src = from ? place(model, node, level, from) : undefined;
    const flow = field ? (src && !src.host && !src.path.length ? src.name : undefined) : name;
    const inputs = model.doc.flow?.inputs ?? {};
    return flow && Object.hasOwn(inputs, flow) && flowInputSecret(model.doc, flow)
      ? flow
      : undefined;
  };
  for (const { node, output, at } of outputPlaces(model)) {
    const params = node.impl?.params ?? {};
    const ref = node.impl?.ref ?? '';
    const value =
      /(^|\.)set_fact$/.test(ref) && at.path.length === 0
        ? params[output]
        : /(^|\.)debug$/.test(ref) && at.path.join('.') === 'msg'
          ? params.msg
          : undefined;
    const level = model.nodes.get(node.id)?.level;
    if (!output || !level) continue;
    const input = plainRefs(value)
      .map((n) => secretOf(node, level, n))
      .find(Boolean);
    if (!input) continue;
    const top = (id: Ulid): Ulid => {
      const up = model.nodes.get(id)?.level;
      return !up || up === ROOT ? id : top(up);
    };
    const before = segments.filter((s) => s.gate && s.nodes.has(top(node.id)));
    const reader = before
      .flatMap((s) => carriedReads(model, s.name, [at.name]))
      // A step on both sides of the approval reads what it made itself after it.
      .find((r) => r.name === at.name && overlaps(r.path, at.path) && r.node.id !== node.id)?.node;
    const again = before.some((s) =>
      segments.some((x) => x.parent === s.name && x.nodes.has(top(node.id))),
    );
    if (reader && !again) out.push({ node, output, input, reader });
  }
  return out;
}

export interface LostRead {
  /** The step before the approval that makes the value. */
  maker: FlowNode;
  gate: FlowNode;
}

/** The node on the top level that a node is, or is inside. */
function topOf(model: FlowModel, id: Ulid): Ulid {
  const up = model.nodes.get(id)?.level;
  return !up || up === ROOT ? id : topOf(model, up);
}

const FACTS_MODULE = /(^|\.)(setup|gather_facts|(?!set_)\w+_facts)$/;
/** What gathering gives, by the names it is read by; not the names of a connection or of a play. */
const FACTS =
  /\b(ansible_facts|ansible_(?:net_\w+|distribution\w*|os_family|kernel\w*|hostname|fqdn|nodename|default_ipv[46]|all_ipv[46]_addresses|architecture|machine|processor\w*|mem(?:total|free)_mb|memory_mb|mounts|devices|interfaces|date_time|pkg_mgr|service_mgr|selinux|virtualization_\w+|product_\w+|uptime_seconds))\b/;

/** The one text a literal is; undefined for anything else, or with an escape in it. */
const literal = (text: string): string | undefined => {
  const m = /^\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*$/.exec(text);
  return m?.[1] ?? m?.[2];
};

/** The texts an expression chooses between, by an `if` or `ternary`; undefined when not all show. */
function textsOf(expr: string): string[] | undefined {
  const S = `'[^'\\\\]*'|"[^"\\\\]*"`;
  const chosen =
    new RegExp(`\\|\\s*ternary\\(\\s*(${S})\\s*,\\s*(${S})\\s*\\)\\s*$`).exec(expr) ??
    new RegExp(`^\\s*(${S})\\s+if\\s[^]*\\selse\\s+(${S})\\s*$`).exec(expr);
  if (!chosen) {
    const one = literal(expr);
    return one === undefined ? undefined : [one];
  }
  // 'a' if x else 'b' if y else 'c': the ones in the middle too.
  const between = [...expr.matchAll(new RegExp(`\\selse\\s+(${S})\\s+if\\s`, 'g'))];
  if (expr.includes('~') || (expr.match(/\selse\s/g)?.length ?? 1) !== between.length + 1)
    return undefined;
  return [chosen[1], chosen[2], ...between.map((m) => m[1])].flatMap((t) => literal(t ?? '') ?? []);
}

/**
 * The groups group_by makes and the groups and hosts add_host adds, by name: AFD-560. Where part of a
 * name is known only in a run (`os_{{ … }}`), what stands round it tells the name; so do the texts a
 * whole template chooses between (AFD-560). Nothing of these tells none (`open`).
 */
function groupsMade(n: FlowNode): { is: (name: string) => boolean; open: boolean } | undefined {
  const module = /(?:^|\.)(group_by|add_host)$/.exec(n.impl?.ref ?? '')?.[1];
  if (n.impl?.kind !== 'module' || !module) return undefined;
  const p = n.impl.params ?? {};
  const given =
    module === 'group_by'
      ? [p.key]
      : [p.groups, p.group, p.groupname, p.name, p.hostname, p.host].flatMap((v) =>
          typeof v === 'string' && !v.includes('{{') ? v.split(',') : v,
        );
  const names = given.flatMap((v): string[] => {
    if (typeof v !== 'string' || !v.trim()) return [];
    const one = unwrapped(v.trim());
    return (one !== undefined && textsOf(one)) || [v.trim()];
  });
  const known = names.flatMap((name) => {
    const around: string[] = [];
    let at = 0;
    for (const t of tags(name)) {
      around.push(name.slice(at, t.start));
      at = t.end;
    }
    around.push(name.slice(at));
    if (!around.join('').trim()) return [];
    // group_by writes a blank in a name as a dash.
    const text = around.map((s) =>
      (module === 'group_by' ? s.replaceAll(' ', '-') : s).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'),
    );
    return [new RegExp(`^${text.join('.+')}$`)];
  });
  return { is: (name) => known.some((re) => re.test(name)), open: known.length < names.length };
}

const KEYED = /\b(?:groups|hostvars)\s*(?:\[|\.get\()\s*(?:'([^']+)'|"([^"]+)")/g;
const IN_GROUPS = /(?:'([^']+)'|"([^"]+)")\s+(?:not\s+)?in\s+groups\b/g;
const PATTERN = /\binventory_hostnames['"]\s*,\s*(?:'([^']+)'|"([^"]+)")/g;
/** A text beside `==` is compared with something else than a group. */
const NAMED = /(?<![=!]=\s*)(?:'([^']+)'|"([^"]+)")(?!\s*[=!]=)/g;

/** The groups of a pattern (`all:&up:!old`). */
export const patternNames = (pattern: string) =>
  pattern.split(/[,:]/).map((s) => s.trim().replace(/^[&!]/, ''));

/** The groups and hosts expressions name: in `groups`, `group_names`, `hostvars`, a host pattern. */
export function groupsIn(texts: string[]): string[] {
  const all = (re: RegExp, from = texts) =>
    from.flatMap((t) => [...t.matchAll(re)].map((m) => m[1] ?? m[2] ?? ''));
  return [
    ...all(/\bgroups\.(?!get\b)(\w+)/g),
    ...all(KEYED),
    ...all(IN_GROUPS),
    ...all(PATTERN).flatMap(patternNames),
    ...all(
      NAMED,
      texts.filter((t) => /\bgroup_names\b/.test(t)),
    ),
  ].filter(Boolean);
}

/** The first gathered fact expressions name. */
export const factIn = (texts: string[]): string | undefined => FACTS.exec(texts.join('\n'))?.[1];

/** The groups and hosts a step names itself, as its target or as the host it is delegated to too. */
function groupsRead(n: FlowNode): string[] {
  const out = groupsIn(jinjaOf(n));
  const to = n.impl?.keywords?.delegate_to;
  if (typeof to === 'string' && !to.includes('{{')) out.push(to.trim());
  const target = n.settings?.inventory_target;
  if (typeof target === 'string' && !target.includes('{{')) out.push(...patternNames(target));
  return out.filter(Boolean);
}

/**
 * A part of a run behind an approval is a run of its own: it has only the values that some input or
 * flow output reads (`carriedVars` of the generator). Tells who made a value that a step reads by
 * its bare name and that is gone there. Only what is certain: nothing in that part may set it.
 * `sets`: whether a role, a playbook or a task file may, where its files were read.
 */
export function readsLostAtApproval(
  model: FlowModel,
  sets?: (n: FlowNode, what: { name: string } | 'facts' | 'groups') => boolean,
): {
  lost: (reader: FlowNode, name: string) => LostRead | undefined;
  facts: (reader: FlowNode, name?: string) => (LostRead & { name: string }) | undefined;
  groups: (reader: FlowNode, names?: string[]) => (LostRead & { name: string }) | undefined;
} {
  const segments = planSegments(model)?.segments ?? [];
  const none = { lost: () => undefined, facts: () => undefined, groups: () => undefined };
  if (!segments.some((s) => s.gate && s.nodes.size)) return none;
  const carried = new Set<string>();
  for (const { node, level } of model.nodes.values())
    for (const field of Object.values(node.inputs ?? {})) {
      // A file written by hand may hold anything here.
      const from = typeof field?.from === 'string' ? field.from.trim() : undefined;
      const src = from ? place(model, node, level, from) : undefined;
      if (src?.host) carried.add(src.name);
    }
  for (const field of Object.values(model.doc.flow?.outputs ?? {})) {
    const name = /^\w+/.exec(flowOutputExpr(model, field?.from) ?? '')?.[0];
    if (name) carried.add(name);
  }
  const all = [...model.nodes.values()].map((e) => ({
    node: e.node,
    top: topOf(model, e.node.id),
  }));
  const byName = new Map(segments.map((s) => [s.name, s]));
  /** The nearest maker before the reader, when a part the reader is in has none of its own. */
  const find = (
    reader: FlowNode,
    makes: (n: FlowNode) => boolean,
    may: (n: FlowNode) => boolean,
  ): LostRead | undefined => {
    const top = topOf(model, reader.id);
    if (disabledBy(model, reader.id)) return undefined;
    let before: FlowNode[] | undefined;
    for (const seg of segments) {
      if (!seg.parent || !seg.nodes.has(top)) continue;
      if (all.some((n) => seg.nodes.has(n.top) && n.node !== reader && may(n.node))) continue;
      before ??= upstreamNodes(model, reader.id);
      for (let up = byName.get(seg.parent); up; up = byName.get(up.parent ?? '')) {
        const { gate: at, nodes } = up;
        const gate = at ? model.nodes.get(at)?.node : undefined;
        if (!gate || disabledBy(model, gate.id)) continue;
        for (const n of before) {
          if (!nodes.has(topOf(model, n.id))) continue;
          const maker = all.find((m) => makes(m.node) && isIn(model, m.node.id, n.id))?.node;
          if (maker && !disabledBy(model, maker.id)) return { maker, gate };
        }
      }
    }
    return undefined;
  };
  const makesVar = (name: string) => (n: FlowNode) =>
    n.type === 'task' &&
    ((registersResult(n.impl) && registerName(n) === name) ||
      setFactNames(n.impl).includes(name) ||
      !!n.outputs?.[name]);
  // A step that notifies keeps whether it changed something, for its handler.
  const quiet = (n: FlowNode) => !n.notify?.length;
  const hidden = (n: FlowNode, what: { name: string } | 'facts' | 'groups') =>
    /include_vars$/.test(n.impl?.ref ?? '') ||
    ((runsHiddenTasks(n.impl) || n.impl?.kind === 'playbook') && (sets?.(n, what) ?? true));
  const gathers = (n: FlowNode) => n.impl?.kind === 'module' && FACTS_MODULE.test(n.impl.ref);
  return {
    lost: (reader, name) =>
      carried.has(name)
        ? undefined
        : find(
            reader,
            (n) => makesVar(name)(n) && quiet(n),
            (n) => makesVar(name)(n) || hidden(n, { name }),
          ),
    facts: (reader, name = factIn(jinjaOf(reader))) => {
      const at = name ? find(reader, gathers, (n) => gathers(n) || hidden(n, 'facts')) : undefined;
      return at && name ? { ...at, name } : undefined;
    },
    groups: (reader, names = groupsRead(reader)) => {
      for (const name of new Set(names)) {
        const makes = (n: FlowNode) => !!groupsMade(n)?.is(name);
        const at = find(
          reader,
          makes,
          (n) => makes(n) || !!groupsMade(n)?.open || hidden(n, 'groups'),
        );
        if (at) return { ...at, name };
      }
      return undefined;
    },
  };
}

/** Whether a node is the other one, or inside it at any depth. */
function isIn(model: FlowModel, id: Ulid, outer: Ulid): boolean {
  for (let at: Ulid | undefined = id; at && at !== ROOT; at = model.nodes.get(at)?.level)
    if (at === outer) return true;
  return false;
}
