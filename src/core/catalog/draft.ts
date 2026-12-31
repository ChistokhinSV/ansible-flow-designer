// The binding being configured in the properties view (M5, mockup 11): staged in the webview and
// written by "Save binding" as one setBinding command. Pure, so the form, the checklist and the
// generated-task preview are the same functions the tests run.

import type { FlowCommand } from '../flow/commands';
import { fromRegister, registerName, registersResult } from '../flow/dataNames';
import {
  enclosing,
  externalVars,
  isFed,
  lacksSource,
  liftOf,
  resolveFrom,
  upstreamNodes,
} from '../flow/dataRefs';
import { setFactNames } from '../flow/facts';
import { refsIn } from '../flow/jinja';
import type { FlowModel } from '../flow/model';
import { scriptParamsProblem, scriptPathProblem } from '../flow/script';
import type { ContractField, ContractType, FlowNode, ImplBinding, Ulid } from '../flow/types';
import { MAGIC_VARS } from '../flow/validate';
import { documentedOptions } from './freeKeys';
import type { CatalogOption, CatalogPlugin, CatalogReturn } from './types';

export type BindKind = ImplBinding['kind'];

export interface BindingDraft {
  kind: BindKind;
  ref: string;
  collection_version?: string;
  params: Record<string, unknown>;
  register: string;
  /** Contract fields the binding adds or changes (chips, returns); null removes one. */
  inputs: Record<string, ContractField | null>;
  outputs: Record<string, ContractField | null>;
}

export function draftOf(node: FlowNode): BindingDraft {
  const impl = node.impl;
  return {
    kind: impl?.kind ?? 'module',
    ref: impl?.ref ?? '',
    collection_version: impl?.collection_version,
    params: structuredClone(impl?.params ?? {}),
    register: registersResult(impl) || !impl ? registerName(node, impl) : '',
    inputs: {},
    outputs: {},
  };
}

/**
 * AFD-352: the staged binding after the step's binding changed elsewhere (a co-editor in the
 * server's pages, the file in VS Code): `base` is what it was staged from, `theirs` what the step
 * has now. What was changed here stays; every other field (each parameter, the kind, ref and
 * register) follows the step, so saving never writes an old value back over theirs.
 */
export function rebaseDraft(
  base: BindingDraft,
  mine: BindingDraft,
  theirs: BindingDraft,
): BindingDraft {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const pick = <T>(b: T, m: T, t: T): T => (same(m, b) ? t : m);
  const fields = (
    b: Record<string, unknown>,
    m: Record<string, unknown>,
    t: Record<string, unknown>,
  ) => {
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])) {
      const v = pick(b[k], m[k], t[k]);
      if (v !== undefined) out[k] = v;
    }
    return out;
  };
  return {
    kind: pick(base.kind, mine.kind, theirs.kind),
    ref: pick(base.ref, mine.ref, theirs.ref),
    collection_version: pick(
      base.collection_version,
      mine.collection_version,
      theirs.collection_version,
    ),
    params: fields(base.params, mine.params, theirs.params),
    register: pick(base.register, mine.register, theirs.register),
    // Contract fields are staged as changes to the step's own (null removes one): kept as they are.
    inputs: mine.inputs,
    outputs: mine.outputs,
  };
}

const empty = (v: unknown) => v === undefined || v === '' || (Array.isArray(v) && v.length === 0);

/** The binding as it would be stored; null while nothing is chosen. */
export function draftImpl(d: BindingDraft): ImplBinding | null {
  if (!d.ref.trim()) return null;
  const params = Object.fromEntries(Object.entries(d.params).filter(([, v]) => !empty(v)));
  return {
    kind: d.kind,
    ref: d.ref.trim(),
    ...(d.kind === 'module' && d.collection_version
      ? { collection_version: d.collection_version }
      : {}),
    ...(Object.keys(params).length > 0 ? { params } : {}),
    ...((d.kind === 'module' || d.kind === 'script') && d.register ? { register: d.register } : {}),
  };
}

function merge(
  base: Record<string, ContractField> | undefined,
  patch: Record<string, ContractField | null>,
): Record<string, ContractField> | undefined {
  const out: Record<string, ContractField> = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The node as it will be after Save binding (preview, checklist). */
export function stagedNode(node: FlowNode, d: BindingDraft): FlowNode {
  const impl = draftImpl(d);
  // Save binding keeps the task keywords (AFD-26); playbook bindings take none.
  const keywords = impl && impl.kind !== 'playbook' ? node.impl?.keywords : undefined;
  return {
    ...node,
    impl: impl && keywords ? { ...impl, keywords } : impl,
    inputs: merge(node.inputs, d.inputs),
    outputs: merge(node.outputs, d.outputs),
  };
}

export function isDirty(node: FlowNode, d: BindingDraft): boolean {
  // Against the draft the node loads as, not the node itself: loading fills in what the file leaves
  // out (the register name), so an untouched draft is never a change (AFD-43, the leave guard).
  const was = stagedNode(node, draftOf(node));
  const staged = stagedNode(node, d);
  return (
    JSON.stringify(staged.impl ?? null) !== JSON.stringify(was.impl ?? null) ||
    JSON.stringify(staged.inputs ?? null) !== JSON.stringify(was.inputs ?? null) ||
    JSON.stringify(staged.outputs ?? null) !== JSON.stringify(was.outputs ?? null)
  );
}

/** Save binding: one command; the status follows in planCommand (AFD-50). */
export function bindingCommand(node: FlowNode, d: BindingDraft): FlowCommand {
  const impl = draftImpl(d);
  const changed = (patch: Record<string, ContractField | null>, side: 'inputs' | 'outputs') =>
    Object.fromEntries(
      Object.entries(patch).filter(
        ([k, v]) => JSON.stringify(v) !== JSON.stringify(node[side]?.[k] ?? null),
      ),
    );
  return {
    kind: 'setBinding',
    id: node.id,
    impl,
    inputs: changed(d.inputs, 'inputs'),
    outputs: changed(d.outputs, 'outputs'),
  };
}

// ---- form ---------------------------------------------------------------------------------------

export type Control = 'bool' | 'choice' | 'list' | 'number' | 'text' | 'yaml';

export interface FormField {
  name: string;
  option: CatalogOption;
  control: Control;
  required: boolean;
}

export function controlOf(o: CatalogOption): Control {
  if (o.type === 'bool' || o.type === 'boolean') return 'bool';
  if (o.choices && o.choices.length > 0 && o.type !== 'list') return 'choice';
  if (o.type === 'list' && (!o.elements || o.elements === 'str') && !o.suboptions) return 'list';
  if (o.type === 'int' || o.type === 'float') return 'number';
  if (o.type === 'dict' || o.type === 'list' || o.type === 'json' || o.suboptions) return 'yaml';
  return 'text';
}

/** AFD-443: the flow input type that holds a module option's value (a path is text). */
export function inputTypeOf(o: Pick<CatalogOption, 'type'>): ContractType {
  return o.type === 'path' ? 'string' : contractTypeOf(o);
}

const TEMPLATED = /\{\{|\{%/;

/**
 * AFD-443: "Ask at launch" on a parameter: the flow input a run asks for in its place. Its type is
 * the option's; its default the value the parameter has now (a template is no default), else the
 * option's own; with neither, the run must give one. A secret option's value is never a default.
 */
export function launchInput(field: Pick<FormField, 'option'>, value: unknown): ContractField {
  const o = field.option;
  const type = inputTypeOf(o);
  const literal =
    value !== undefined && !(typeof value === 'string' && TEMPLATED.test(value))
      ? value
      : undefined;
  const fallback = o.no_log ? undefined : (literal ?? o.default);
  const description = o.description.split('\n')[0]?.trim();
  return {
    type,
    ...(fallback !== undefined ? { default: fallback } : { required: true }),
    ...(description ? { description } : {}),
  };
}

/** AFD-443: whether a parameter's value is a template (a select cannot show one). */
export const isTemplated = (value: unknown): boolean =>
  typeof value === 'string' && TEMPLATED.test(value);

/** Required and already set parameters first; the rest behind "Show N more" (mockup 11). */
export function formFields(
  options: Record<string, CatalogOption> | undefined,
  params: Record<string, unknown>,
): { shown: FormField[]; more: FormField[] } {
  const all = Object.entries(options ?? {}).map(([name, option]) => ({
    name,
    option,
    control: controlOf(option),
    required: !!option.required && option.default === undefined,
  }));
  const set = (f: FormField) =>
    f.required || !empty(params[f.name]) || (f.option.aliases ?? []).some((a) => !empty(params[a]));
  return { shown: all.filter(set), more: all.filter((f) => !set(f)) };
}

/** Configure's groups (AFD-80): what a module needs, what has a value, what was added, the rest. */
export interface ParamGroups {
  required: FormField[];
  set: FormField[];
  /** Added with the parameter picker or a docs row, still without a value. */
  added: FormField[];
  /** Offered by the parameter picker. */
  rest: FormField[];
}

export function paramGroups(
  options: Record<string, CatalogOption> | undefined,
  params: Record<string, unknown>,
  added: readonly string[] = [],
): ParamGroups {
  const { shown, more } = formFields(options, params);
  return {
    required: shown.filter((f) => f.required),
    set: shown.filter((f) => !f.required),
    added: added.flatMap((n) => more.filter((f) => f.name === n)),
    rest: more.filter((f) => !added.includes(f.name)),
  };
}

/**
 * The parameter picker's matches (AFD-80): by name first (exact, then prefix, then inside), then
 * by alias, then by description, each kept in the docs' order. An empty query keeps them all.
 */
export function filterParams(fields: readonly FormField[], query: string): FormField[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...fields];
  const rank = (f: FormField) => {
    const name = f.name.toLowerCase();
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q)) return 2;
    if ((f.option.aliases ?? []).some((a) => a.toLowerCase().includes(q))) return 3;
    if (f.option.description.toLowerCase().includes(q)) return 4;
    return -1;
  };
  return fields
    .map((f, i) => ({ f, i, r: rank(f) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.f);
}

/** Binding problems that ask for another module, not other parameters: Change Module opens. */
export const CHANGE_MODULE_CODES: ReadonlySet<string> = new Set([
  'binding-not-in-ee',
  'binding-removed',
  'binding-redirect',
  'binding-deprecated',
]);

const RETURN_TYPES: Record<string, ContractType> = {
  str: 'string',
  string: 'string',
  int: 'integer',
  integer: 'integer',
  float: 'any',
  bool: 'boolean',
  boolean: 'boolean',
  list: 'list',
  dict: 'dict',
  complex: 'dict',
};

export function contractTypeOf(ret: Pick<CatalogReturn, 'type'>): ContractType {
  return RETURN_TYPES[ret.type] ?? 'any';
}

// ---- checklist ----------------------------------------------------------------------------------

export interface CheckItem {
  state: 'ok' | 'warn' | 'missing';
  text: string;
}

/**
 * The required parameters of a module binding that are not set (none has a default; an alias
 * counts). AFD-328: also what keeps a bound step from reading as finished on the canvas.
 */
export function missingRequired(
  impl: Pick<NonNullable<FlowNode['impl']>, 'ref' | 'params'>,
  plugin: Pick<CatalogPlugin, 'options'>,
): string[] {
  const given = new Set(Object.keys(impl.params ?? {}));
  return Object.entries(documentedOptions(impl.ref, plugin.options) ?? {})
    .filter(([name, o]) => o.required && o.default === undefined && !given.has(name))
    .filter(([, o]) => !(o.aliases ?? []).some((a) => given.has(a)))
    .map(([name]) => name);
}

/** What the binding still needs and what to know about it (mockup 11 checklist). */
export function checklist(
  model: FlowModel,
  staged: FlowNode,
  doc: {
    plugin?: CatalogPlugin | null;
    /** Whether the role has argument_specs for the entry point; absent while the role is not read. */
    roleSpec?: boolean;
    playbookTargets?: boolean;
    /** AFD-340: where the repository sets a name the step reads, when it does. */
    repoSets?: (name: string) => string | undefined;
    /** AFD-351: a check-mode run in the host's words ("skeleton run", "check run"). */
    checkRun?: string;
  },
): CheckItem[] {
  const impl = staged.impl;
  if (!impl) return [{ state: 'missing', text: 'Choose a module, role, playbook or script' }];
  const items: CheckItem[] = [];
  const plugin = doc.plugin;
  if (impl.kind === 'module' && plugin) {
    const missing = missingRequired(impl, plugin);
    items.push(
      missing.length > 0
        ? { state: 'missing', text: `Required parameters missing: ${missing.join(', ')}` }
        : { state: 'ok', text: 'Required parameters set' },
    );
  }
  const external = externalVars(model);
  for (const name of refsIn(impl.params ?? {})) {
    if (MAGIC_VARS.test(name)) continue;
    const input = staged.inputs?.[name];
    const from = input?.from;
    const repo = input ? undefined : doc.repoSets?.(name);
    // AFS-189: a flow input read directly is an extra var: it wins over what the repository sets.
    if (!input && model.doc.flow?.inputs?.[name])
      items.push({
        state: 'ok',
        text: `${name} comes from flow inputs${repo ? `; it wins over the repository's (${repo})` : ''}`,
      });
    else if (!input && repo)
      items.push({ state: 'ok', text: `${name} is set by the repository (${repo})` });
    else if (!input) items.push({ state: 'missing', text: `${name} is not an input of this node` });
    else if (from?.startsWith('flow.'))
      items.push({ state: 'ok', text: `${name} comes from flow inputs` });
    else if (from) {
      const key = from.split('.')[0] ?? '';
      const source = [...model.nodes.values()].find((e) => e.node.key === key)?.node;
      items.push({
        state: 'ok',
        text: `${name} comes from ${source ? `"${source.title}"` : from}`,
      });
    } else if (lacksSource(name, input, external))
      items.push({
        state: 'warn',
        text: `${name} is an input without a source (from:) or a default`,
      });
    else
      items.push({
        state: 'ok',
        text: isFed(input)
          ? `${name} has a default`
          : external.has(name)
            ? `${name} is set outside the flow`
            : input.optional
              ? `${name} is optional: the step runs without it too`
              : `${name} is the hosts of the run`,
      });
  }
  if (impl.kind === 'module' && plugin) {
    const check = plugin.attributes?.check_mode?.support;
    const run = doc.checkRun ?? 'skeleton run';
    if (check === 'full')
      items.push({ state: 'ok', text: `Supports check mode: a ${run} shows what it would change` });
    else if (check === 'partial')
      items.push({
        state: 'warn',
        text: `Partial check mode support: a ${run} may not show all it would change`,
      });
    else if (check === 'none')
      items.push({ state: 'warn', text: `No check mode: a ${run} skips this task` });
    if (plugin.deprecated)
      items.push({ state: 'warn', text: `Deprecated: ${plugin.deprecated.why || 'see the docs'}` });
  }
  // AFD-351: a role not read (yet) is not said to lack argument_specs.
  if (impl.kind === 'role' && doc.roleSpec !== undefined)
    items.push(
      doc.roleSpec
        ? { state: 'ok', text: 'The role checks its arguments (argument_specs)' }
        : { state: 'warn', text: 'No argument_specs: variables are free-form' },
    );
  if (impl.kind === 'script') items.push(...scriptChecks(staged, doc.checkRun ?? 'skeleton run'));
  if (impl.kind === 'playbook')
    items.push(
      doc.playbookTargets
        ? { state: 'ok', text: 'Its plays target {{ afd_hosts }}, the hosts arriving here' }
        : {
            state: 'warn',
            text: 'Its plays do not target {{ afd_hosts }}: they run on their own hosts',
          },
    );
  return items;
}

/** AFD-275: what a script step needs and how it behaves, in the checklist's words. */
function scriptChecks(staged: FlowNode, run: string): CheckItem[] {
  const impl = staged.impl as ImplBinding;
  const items: CheckItem[] = [];
  const problem = scriptPathProblem(impl.ref) ?? scriptParamsProblem(impl.params);
  if (problem) items.push({ state: 'missing', text: problem });
  const inputs = Object.keys(staged.inputs ?? {});
  items.push({
    state: 'ok',
    text: inputs.length
      ? `Inputs reach it as JSON in AFD_INPUT: ${inputs.join(', ')}`
      : 'No inputs: AFD_INPUT holds {}',
  });
  const printed = Object.keys(staged.outputs ?? {}).filter((o) => !fromRegister(staged, o));
  if (printed.length)
    items.push({
      state: 'ok',
      text: `Outputs come from the JSON object it prints: ${printed.join(', ')}`,
    });
  items.push(
    impl.keywords?.check_mode === false
      ? { state: 'warn', text: `Runs for real in a ${run} (check_mode: false)` }
      : {
          state: 'warn',
          text: `No check mode: a ${run} skips the script, and its outputs stay unset`,
        },
  );
  return items;
}

// ---- data references ----------------------------------------------------------------------------

export { upstreamNodes };

export interface RefChoice {
  /** The variable the chip reads. */
  name: string;
  label: string;
  detail: string;
  /** Set when choosing it adds a node input. */
  field?: ContractField;
  /**
   * AFD-106 (round 3: R7): choosing it also makes this upstream step's registered result an output
   * there. The participant typed the register name, since nothing in the list offered the result.
   */
  expose?: {
    node: Ulid;
    output: string;
    /** AFD-287: the output it becomes (a fact: no `from:`); else the whole registered result. */
    field?: ContractField;
  };
  /**
   * AFD-108 (wave 10: Z1): set when the choice is a module step's whole result: the fields its
   * docs list, which the list offers next (`read_version_result.stdout`).
   */
  fields?: ResultField[];
}

/** A documented field of a module's result (its RETURN section). */
export interface ResultField {
  name: string;
  /** The first sentence of the docs' description. */
  detail: string;
}

// The fields people read most come first; the rest keep the order of the docs.
const FIRST_FIELDS = ['stdout', 'stdout_lines', 'rc', 'stderr', 'json', 'status', 'content', 'msg'];

function firstSentence(text: string): string {
  const line = (text.split('\n')[0] ?? '').trim();
  return (/^(.*?[.!?])(\s|$)/.exec(line)?.[1] ?? line).slice(0, 120);
}

/** The fields of a module's result a reference can read, from the docs' returns. */
export function resultFields(returns: Record<string, CatalogReturn> | undefined): ResultField[] {
  const rank = (name: string) => {
    const i = FIRST_FIELDS.indexOf(name);
    return i < 0 ? FIRST_FIELDS.length : i;
  };
  return Object.entries(returns ?? {})
    .filter(([name]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    .sort(([a], [b]) => rank(a) - rank(b))
    .map(([name, r]) => ({ name, detail: firstSentence(String(r?.description ?? '')) }));
}

/** The fields of a step's result, by the step (the webview has the module docs). */
export type FieldsOf = (step: FlowNode) => ResultField[] | undefined;

function freeName(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let i = 2;
  while (taken.has(`${base}_${i}`)) i++;
  return `${base}_${i}`;
}

/**
 * What `@` offers (D-26): node inputs, then flow inputs and upstream outputs as new inputs. With
 * `fieldsOf`, a choice that is a module step's whole result carries the fields of it (AFD-108).
 */
export function refChoices(model: FlowModel, node: FlowNode, fieldsOf?: FieldsOf): RefChoice[] {
  const inputs = node.inputs ?? {};
  const taken = new Set(Object.keys(inputs));
  const sources = new Set(Object.values(inputs).map((f) => f?.from));
  const level = model.nodes.get(node.id)?.level;
  const fieldsFrom = (step: FlowNode): { fields?: ResultField[] } => {
    const fields = step.impl?.kind === 'module' ? fieldsOf?.(step) : undefined;
    return fields && fields.length > 0 ? { fields } : {};
  };
  // A node input that reads an upstream step's whole result (`<key>.<output>`, the register).
  const resultOf = (from: string | undefined): { fields?: ResultField[] } => {
    if (!from || !level || !fieldsOf) return {};
    const src = resolveFrom(model, node, level, 'inputs', from);
    if (src.kind !== 'output' || !src.name || src.path.length > 0) return {};
    return src.node.outputs?.[src.name]?.from === 'impl.register' ? fieldsFrom(src.node) : {};
  };
  const out: RefChoice[] = Object.entries(inputs).map(([name, f]) => ({
    name,
    label: name,
    detail: f?.from ? `input from ${f.from}` : 'node input',
    ...resultOf(f?.from),
  }));
  for (const [name, f] of Object.entries(model.doc.flow?.inputs ?? {})) {
    const from = `flow.${name}`;
    if (sources.has(from) || f?.type === 'host_list') continue;
    const as = freeName(name, taken);
    taken.add(as);
    out.push({
      name: as,
      label: from,
      detail: 'flow input · adds a node input',
      field: { type: f?.type ?? 'any', from },
    });
  }
  const offer = (
    name: string,
    from: string,
    detail: string,
    type: ContractField['type'],
    extra: { fields?: ResultField[] } = {},
  ) => {
    if (sources.has(from)) return;
    sources.add(from);
    const as = freeName(name, taken);
    taken.add(as);
    out.push({ name: as, label: from, detail, field: { type, from }, ...extra });
  };
  // Inside a subflow, `<subflow>.<input>` reads the subflow's input (AFD-21).
  const at = model.nodes.get(node.id)?.level;
  for (const sub of at ? enclosing(model, at) : [])
    for (const [name, f] of Object.entries(sub.inputs ?? {}))
      offer(
        name,
        `${sub.key}.${name}`,
        `input of subflow "${sub.title}" · adds a node input`,
        f?.type ?? 'any',
      );
  const upstream = upstreamNodes(model, node.id);
  for (const up of upstream)
    for (const [name, f] of Object.entries(up.outputs ?? {}))
      offer(
        name,
        `${up.key}.${name}`,
        `output of "${up.title}" · adds a node input`,
        f?.type ?? 'any',
        f?.from === 'impl.register' ? fieldsFrom(up) : {},
      );
  // Outputs of steps inside earlier subflows: choosing one lifts it to the subflow (AFD-21).
  const inside = (sub: FlowNode, path: string): void => {
    for (const step of sub.subflow?.nodes ?? []) {
      if (!step?.key) continue;
      const at = `${path}/${step.key}`;
      for (const [name, f] of Object.entries(step.outputs ?? {})) {
        // Already lifted: the subflow's own output is offered above.
        const lifted = Object.keys(sub.outputs ?? {}).some((o) => {
          const l = liftOf(sub, o);
          return !!l && 'inner' in l && l.inner.id === step.id && l.output === name;
        });
        if (lifted) continue;
        offer(
          name,
          `${at}.${name}`,
          `output of "${step.title}" inside "${sub.title}" · lifts it to ${path.split('/')[0]}`,
          f?.type ?? 'any',
        );
      }
      if (step.subflow) inside(step, at);
    }
  };
  for (const up of upstream) if (up.type === 'subflow') inside(up, up.key);
  // AFD-287: a fact an upstream set_fact step sets that is no output there yet, also one inside an
  // earlier subflow, which lifts it.
  const facts = (step: FlowNode, path: string, sub?: FlowNode): void => {
    for (const fact of setFactNames(step.impl)) {
      if (step.outputs?.[fact]) continue;
      const from = `${path}.${fact}`;
      if (sources.has(from)) continue;
      sources.add(from);
      const as = freeName(fact, taken);
      taken.add(as);
      out.push({
        name: as,
        label: from,
        detail: sub
          ? `fact set by "${step.title}" inside "${sub.title}" · lifts it to ${path.split('/')[0]}`
          : `fact set by "${step.title}" · makes it an output there`,
        field: { type: 'any', from },
        expose: { node: step.id, output: fact, field: { type: 'any' } },
      });
    }
    for (const inner of step.subflow?.nodes ?? [])
      if (inner?.key) facts(inner, `${path}/${inner.key}`, step);
  };
  for (const up of upstream) facts(up, up.key);
  // AFD-106: an upstream module step's registered result that is no output yet.
  for (const up of upstream) {
    if (!registersResult(up.impl)) continue;
    if (Object.values(up.outputs ?? {}).some((f) => f?.from === 'impl.register')) continue;
    const result = registerName(up);
    const from = `${up.key}.${result}`;
    if (sources.has(from)) continue;
    sources.add(from);
    const as = freeName(result, taken);
    taken.add(as);
    out.push({
      name: as,
      label: from,
      detail: `result of "${up.title}" · makes it an output there`,
      field: { type: 'dict', from },
      expose: { node: up.id, output: result },
      ...fieldsFrom(up),
    });
  }
  return out;
}
