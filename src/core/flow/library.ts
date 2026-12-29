// AFD-295: subflows of an Ansible Flow Server library. A library project's flows offer their
// subflows to every project on the server; a flow takes a copy, pinned to the library flow's
// version and commit (`ref.from: afs://<workspace>/<project>/<file>#<key path>`). The copy lives in
// the flow as any shared subflow (AFD-60); the host lists the library and compares.
import { resolveFrom } from './dataRefs';
import { formatOf } from './format';
import { createIdFactory, type IdFactory } from './ids';
import { exprRefs, refsIn } from './jinja';
import { localFileOf } from './localFiles';
import { buildModel, type FlowModel, modelOf } from './model';
import { portsFor } from './ports';
import { isLibraryRef, refDesign } from './refs';
import { scriptPath } from './script';
import { contentStatus } from './status';
import { flowText } from './text';
import type { Contract, Edge, FlowDocument, FlowNode, Ulid } from './types';
import type { Finding } from './validate';
import { descendantIds } from './walk';

/** A subflow the server's library offers (GET /api/v2/library/subflows). */
export interface LibrarySubflow {
  /** `afs://<workspace>/<project>/<file>#<key path>`. */
  from: string;
  workspace: string;
  project: string;
  file: string;
  /** Key path of the subflow in its flow. */
  path: string;
  title: string;
  intent?: string;
  /** The library flow's name and version, and the commit read. */
  flow: string;
  version: number;
  commit: string;
}

/** Whether a flow has copies from a library. */
export function usesLibrary(doc: FlowDocument): boolean {
  for (const { node } of modelOf(doc).nodes.values()) if (isLibraryRef(node.ref?.from)) return true;
  return false;
}

/**
 * Problems for the flow's library copies against the library as listed: one it no longer offers,
 * or a newer version of it. Without a listing (no server, not reachable) nothing is said.
 */
export function libraryFindings(
  doc: FlowDocument,
  library: readonly LibrarySubflow[] | undefined,
): Finding[] {
  if (!library) return [];
  const byFrom = new Map(library.map((s) => [s.from, s]));
  const out: Finding[] = [];
  for (const { node, path } of modelOf(doc).nodes.values()) {
    const ref = node.ref;
    if (!ref || !isLibraryRef(ref.from)) continue;
    const label = `"${node.title}"`;
    const offered = byFrom.get(ref.from);
    if (!offered)
      out.push({
        code: 'shared-source',
        severity: 'warning',
        message: `${label} is a copy of ${ref.from}, which the server's library does not offer now (the subflow, its flow or the library is gone, or you may not read it): it runs as it is; Unlink keeps it as this flow's own`,
        path: [...path, 'ref', 'from'],
        node: node.id,
      });
    else if (offered.version > ref.version)
      out.push({
        code: 'shared-source',
        severity: 'info',
        message: `${label}: the library has version ${offered.version} of ${ref.from}, this copy ${ref.version}: Update Shared Subflow copies it again`,
        path: [...path, 'ref', 'version'],
        node: node.id,
      });
  }
  return out;
}

// ---- Save to Library (AFD-395, server ADR-0040 §2, D4) ------------------------------------------

/**
 * A repository file a step of the saved subflow runs (a playbook, a role, a file a module reads).
 * It stays in the source project (product owner, 2026-11-29), so the step is a draft in the
 * library until the library project has it.
 */
export interface LibraryNeed {
  /** Key path of the step inside the subflow (`backup/save-config`). */
  step: string;
  title: string;
  kind: 'playbook' | 'role' | 'file';
  /** The playbook or file as the step names it, or the role's name. */
  path: string;
}

/** Data a step of the subflow reads from the flow around it without the subflow's contract. */
export interface LibraryRead {
  /** Key path of the step inside the subflow. */
  step: string;
  title: string;
  /** What it reads: a flow input's name, or `<step>.<output>` of a step outside. */
  name: string;
  /** `flow`: one of the flow's inputs; else the key of the step outside it reads. */
  from: string;
}

export interface LibraryFlowFromSubflow {
  /** The library flow: format 2, version 1, Start, the subflow and End. */
  doc: FlowDocument;
  /** The library flow's file text. */
  text: string;
  needs: LibraryNeed[];
  reads: LibraryRead[];
  /**
   * The fingerprint the subflow carries here once it becomes the library's copy
   * (`adoptReference`'s `ref.design`): the subflow as it is now, in this flow.
   */
  design: string;
}

/** Why the subflow cannot be saved to a library (Save to Library… is then disabled), or undefined. */
export function saveToLibraryRefusal(
  model: FlowModel,
  id: Ulid,
  errorNodes: ReadonlySet<Ulid> = new Set(),
): string | undefined {
  const node = model.nodes.get(id)?.node;
  if (node?.type !== 'subflow') return 'Only a subflow can be saved to a library';
  if (isLibraryRef(node.ref?.from)) return 'Already from the library';
  if (node.ref) return `A copy of ${node.ref.from}: save it where it is made`;
  if (!node.subflow?.nodes?.length) return 'The subflow has no steps';
  if (formatOf(model.doc) < 2) return 'Needs flow format 2';
  if ([id, ...descendantIds(node)].some((n) => errorNodes.has(n)))
    return 'The subflow has an error: fix it first';
  return undefined;
}

/** Inner steps with their key paths below `node`. */
function* innerSteps(node: FlowNode, prefix = ''): Generator<{ node: FlowNode; path: string }> {
  for (const n of node.subflow?.nodes ?? []) {
    if (!n?.id) continue;
    const path = prefix ? `${prefix}/${n.key}` : n.key;
    yield { node: n, path };
    yield* innerSteps(n, path);
  }
}

function needOf(step: FlowNode): Omit<LibraryNeed, 'step' | 'title'> | undefined {
  const impl = step.impl;
  if (!impl?.ref) return undefined;
  if (impl.kind === 'playbook') return { kind: 'playbook', path: impl.ref };
  // A role with a dotted name comes from a collection or Galaxy, installed where the run is, not
  // from this repository's roles/.
  if (impl.kind === 'role')
    return impl.ref.includes('.') ? undefined : { kind: 'role', path: impl.ref };
  // AFD-275: a script step needs its file in the repository it is copied to.
  if (impl.kind === 'script') return { kind: 'file', path: scriptPath(impl.ref) };
  const file = localFileOf(impl.ref, impl.params);
  return file && !file.folder && !file.asWritten ? { kind: 'file', path: file.path } : undefined;
}

/** A free name for the hosts input, beside the contract's own names. */
function hostsInput(contract: Contract): string {
  for (const name of ['devices', 'targets', 'hosts']) if (!(name in contract)) return name;
  let n = 2;
  while (`devices_${n}` in contract) n++;
  return `devices_${n}`;
}

/** What a step reads around the subflow's contract: outer `from:`s and flow inputs by name. */
function readsOf(
  model: FlowModel,
  sub: FlowNode,
  inside: ReadonlySet<Ulid>,
  step: FlowNode,
  path: string,
): LibraryRead[] {
  const out: LibraryRead[] = [];
  const seen = new Set<string>();
  const read = (name: string, from: string) => {
    if (seen.has(`${from}|${name}`)) return;
    seen.add(`${from}|${name}`);
    out.push({ step: path, title: step.title, name, from });
  };
  const level = model.nodes.get(step.id)?.level ?? sub.id;
  for (const side of ['inputs', 'outputs'] as const)
    for (const field of Object.values(step[side] ?? {})) {
      if (!field?.from) continue;
      const src = resolveFrom(model, step, level, side, field.from);
      if (src.kind === 'flow') read(src.name, 'flow');
      else if (src.kind === 'output' && !inside.has(src.node.id))
        read(`${src.node.key}.${src.name}`, src.node.key);
    }
  // A flow input read by name in a template, where the subflow has no input of that name.
  const flowInputs = model.doc.flow?.inputs ?? {};
  const own = sub.inputs ?? {};
  for (const name of [
    ...refsIn(step.impl?.params),
    ...refsIn(step.impl?.keywords),
    ...exprRefs(step.condition),
  ])
    if (name in flowInputs && !(name in own)) read(name, 'flow');
  return out;
}

/**
 * D4: the library flow made of a subflow: Start, the subflow and End (a Failed end for its fail
 * ports), with the subflow's inputs and outputs as the flow's. The subflow keeps its key, its id
 * and its inner steps' ids; runs here are not runs there, so tested steps go back to implemented,
 * and a step that runs a file of this repository is a draft there (`needs`). `reads` lists what
 * its steps read around the subflow's contract.
 */
export function libraryFlowFromSubflow(
  doc: FlowDocument,
  nodeId: Ulid,
  options: { key: string; name: string; owner?: string; newId?: IdFactory },
): LibraryFlowFromSubflow {
  const model = buildModel(doc);
  const source = model.nodes.get(nodeId)?.node;
  if (source?.type !== 'subflow' || !source.subflow?.nodes?.length)
    throw new Error('Only a subflow with steps can be saved to a library');
  if (source.ref) throw new Error(`${source.title} is a copy of ${source.ref.from}`);
  const newId = options.newId ?? createIdFactory();
  const inside = new Set([nodeId, ...descendantIds(source)]);

  const needs: LibraryNeed[] = [];
  const reads: LibraryRead[] = [];
  const draft = new Set<Ulid>();
  for (const { node, path } of innerSteps(source)) {
    const need = needOf(node);
    if (need) {
      needs.push({ step: path, title: node.title, ...need });
      draft.add(node.id);
    }
    reads.push(...readsOf(model, source, inside, node, path));
  }

  // The subflow as the library keeps it: no evidence of runs here, drafts where files stay behind.
  const settle = (n: FlowNode): FlowNode => {
    const { tested: _t, ...out } = n;
    if (out.status === 'tested') out.status = 'implemented';
    if (draft.has(n.id)) out.status = 'draft';
    if (out.subflow) out.subflow = { ...out.subflow, nodes: (out.subflow.nodes ?? []).map(settle) };
    if (out.type === 'subflow' && out.subflow?.nodes?.length && out.status !== undefined)
      out.status = contentStatus(out);
    return out;
  };
  const sub = settle(structuredClone(source));
  // The contract becomes the flow's; inside, the subflow reads the flow's inputs of the same name.
  const inputs: Contract = {};
  const subInputs: Contract = {};
  for (const [name, field] of Object.entries(source.inputs ?? {})) {
    const { from: _from, ...rest } = field;
    inputs[name] = structuredClone(rest);
    subInputs[name] = { ...structuredClone(rest), from: `flow.${name}` };
  }
  if (Object.keys(subInputs).length) sub.inputs = subInputs;
  if (!Object.values(inputs).some((f) => f.targets))
    inputs[hostsInput(inputs)] = { type: 'host_list', required: true, targets: true };
  const outputs: Contract = Object.fromEntries(
    Object.entries(source.outputs ?? {}).map(([name, field]) => [
      name,
      { type: field.type, from: `${source.key}.${name}` },
    ]),
  );

  const start: FlowNode = { id: newId(), key: 'start', type: 'start', title: 'Start' };
  const done: FlowNode = {
    id: newId(),
    key: 'done',
    type: 'end',
    title: 'Done',
    outcome: 'success',
  };
  const ports = portsFor(sub).filter((p) => p.direction === 'out');
  const failed: FlowNode | undefined = ports.some((p) => p.fail)
    ? { id: newId(), key: 'failed', type: 'end', title: 'Failed', outcome: 'failed' }
    : undefined;
  const edges: Edge[] = [
    { id: newId(), from: { node: start.id, port: 'ok_hosts' }, to: { node: sub.id, port: 'in' } },
    ...ports.map(
      (p): Edge => ({
        id: newId(),
        from: { node: sub.id, port: p.name },
        to: { node: p.fail && failed ? failed.id : done.id, port: 'in' },
      }),
    ),
  ];
  const library: FlowDocument = {
    schema_version: 2,
    flow: {
      id: newId(),
      key: options.key,
      name: options.name,
      version: 1,
      ...(source.intent ? { goal: source.intent } : {}),
      ...(options.owner ? { owner: options.owner } : {}),
      inputs,
      ...(Object.keys(outputs).length ? { outputs } : {}),
    },
    nodes: [start, sub, done, ...(failed ? [failed] : [])],
    edges,
  };
  return { doc: library, text: flowText(library), needs, reads, design: refDesign(source) };
}

/** The nodes an error finding names: Save to Library… is disabled on a subflow holding one. */
export function errorNodes(findings: readonly Finding[] | undefined): Set<Ulid> {
  return new Set(
    (findings ?? []).filter((f) => f.severity === 'error' && f.node).map((f) => f.node as Ulid),
  );
}
