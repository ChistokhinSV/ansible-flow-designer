// What the steps behind an approval read of the steps before it. A run that waits for a person goes
// on in another process, so those values are kept with it while it waits (engine/optionA). A secret
// must not be, and its masked text must not take its place: these lists say which step would miss it
// (run/carry, and the check of a flow that plainly does this).
import { outputVar, registerName, registersResult } from './dataNames';
import { resolveFrom } from './dataRefs';
import { singleRef } from './jinja';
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
    return value.match(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g) ?? [value];
  }
  if (Array.isArray(value)) return value.flatMap((v) => expressions(v, bare));
  if (value && typeof value === 'object')
    return Object.entries(value).flatMap(([k, v]) => expressions(v, BARE.test(k)));
  return [];
}

const jinjaOf = (n: FlowNode): string[] =>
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
  return (value.match(/\{\{[\s\S]*?\}\}/g) ?? []).flatMap((t) => singleRef(t) ?? []);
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
