// AFD-560: the reads a run loses at an approval (carried.ts), found in the files a step runs: its
// template, role, playbook or task file. The variable index has what they read (inventory/fileReads),
// so every host that has an index finds them. The same through a variable of the inventory whose value
// is an expression (AFD-560): it is read where it is used, so after the approval. A file that could not be read tells nothing.
import { type FileReads, stepTemplates } from '../inventory/fileReads';
import { defsOf, RANK, stepFile, type VarIndex } from '../inventory/varIndex';
import { factIn, groupsIn, jinjaOf, type LostRead, readsLostAtApproval } from './carried';
import { acceptedAll } from './decisions';
import { exprRefs, tags } from './jinja';
import type { FlowModel } from './model';
import type { FlowNode, Ulid } from './types';

export interface LostInFile {
  code: 'groups-lost-at-approval' | 'facts-lost-at-approval' | 'value-lost-at-approval';
  severity: 'warning';
  message: string;
  brief: string;
  path: (string | number)[];
  node: Ulid;
  subject: string;
}

/** Whether a finding of this code can come from the step's files, which the validator does not read. */
export const maybeInFiles = (node: FlowNode, code: string): boolean =>
  /^(groups|facts|value)-lost-at-approval$/.test(code) &&
  (node.impl?.kind === 'role' ||
    !!stepFile(node) ||
    stepTemplates(node).length > 0 ||
    // Through a variable of the inventory.
    exprRefs(jinjaOf(node)).length > 0);

const title = (n: FlowNode) => `"${n.title ?? n.key}"`;

/** What the files of a step's own binding read and set; undefined when not all of it is known. */
function runs(n: FlowNode, index: VarIndex): FileReads | undefined {
  const impl = n.impl;
  // Another entry point than the main one: not what the index read.
  const main = impl?.kind !== 'role' || impl.params?.tasks_from === undefined;
  const key = impl?.kind === 'role' ? impl.ref : stepFile(n);
  const got = key && main ? index.reads?.[key] : undefined;
  return got?.open ? undefined : got;
}

/** What the inventory's variables of these names read, and those they name; each with where it is. */
function throughVars(index: VarIndex, names: Iterable<string>, but: Set<string>): FileReads {
  const out = { groups: {}, facts: {}, names: {} } as Required<
    Pick<FileReads, 'groups' | 'facts' | 'names'>
  >;
  const todo = [...names];
  const seen = new Set(but);
  for (let name = todo.pop(); name !== undefined; name = todo.pop()) {
    if (seen.has(name)) continue;
    seen.add(name);
    for (const d of defsOf(index, name)) {
      const text = d.jinja ?? d.template;
      if (!text || d.rank < RANK.groupInlineAll || d.rank > RANK.hostRoot) continue;
      const at = `${name} (${d.file})`;
      const bodies = tags(text).map((t) => t.body);
      const fact = factIn(bodies);
      if (fact) out.facts[fact] ??= at;
      for (const g of groupsIn(bodies)) out.groups[g] ??= at;
      for (const n of exprRefs(text)) {
        out.names[n] ??= at;
        todo.push(n);
      }
    }
  }
  return out;
}

export function lostInFiles(model: FlowModel, index: VarIndex): LostInFile[] {
  if (!index.reads && ![...model.nodes.values()].some((e) => e.node.type === 'approval')) return [];
  const plain = readsLostAtApproval(model);
  const at = readsLostAtApproval(model, (n, what) => {
    const files = runs(n, index);
    if (!files) return true;
    if (what === 'facts') return !!files.gathers;
    if (what === 'groups') return !!files.makes;
    return !!files.any || !!files.sets?.includes(what.name);
  });
  const accepted = acceptedAll(model.doc).filter((a) => a.area === 'check');
  const out: LostInFile[] = [];
  for (const { node, path } of model.nodes.values()) {
    const all = [
      runs(node, index),
      ...stepTemplates(node).map((t) => index.reads?.[t.replace(/^\.\//, '')]),
    ].filter((r): r is FileReads => !!r && !r.open);
    const keywords = node.impl?.keywords?.vars;
    const given = [
      ...Object.keys(node.inputs ?? {}),
      ...Object.keys(node.impl?.params ?? {}),
      ...Object.keys(keywords && typeof keywords === 'object' ? keywords : {}),
      ...Object.keys(model.doc.flow?.inputs ?? {}),
      ...Object.keys(model.doc.flow?.external_vars ?? {}),
    ];
    const reads = exprRefs(jinjaOf(node));
    const through = throughVars(
      index,
      [...reads, ...all.flatMap((r) => Object.keys(r.names ?? {}))],
      new Set(given),
    );
    // Its own files may make them again before they use the variable.
    for (const k of ['gathers', 'makes', 'any'] as const)
      if (all.some((r) => r[k])) through[k] = true;
    for (const name of all.flatMap((r) => r.sets ?? [])) delete through.names?.[name];
    // Files that could not be read may make anything: then nothing is said.
    if (runs(node, index) || !(node.impl?.kind === 'role' || stepFile(node))) all.push(through);
    const add = (
      code: LostInFile['code'],
      lost: LostRead,
      subject: string,
      file: string,
      gone: string,
      via: FileReads,
    ) => {
      const { maker, gate } = lost;
      if (
        accepted.some(
          (a) => a.node === node.id && (a.what === code || a.what === `${code}:${subject}`),
        )
      )
        return;
      out.push({
        code,
        severity: 'warning',
        node: node.id,
        path: [...path],
        subject,
        brief: `${file} reads ${subject}, which ${title(maker)} makes before the approval ${title(gate)}. A run that waits there goes on without it.`,
        message: `${title(node)} ${through === via ? 'uses' : 'runs'} ${file}, which reads "${subject}" that ${title(maker)} makes before ${title(gate)}: a run that waits there goes on without ${gone}`,
      });
    };
    // What the step's own fields read is the validator's to say.
    if (!plain.groups(node) && !groupsIn(jinjaOf(node)).some((g) => at.groups(node, [g])))
      for (const r of all) {
        const lost = r.makes ? undefined : at.groups(node, Object.keys(r.groups ?? {}));
        if (!lost) continue;
        const file = r.groups?.[lost.name] ?? '';
        const again = `it, so no host is in that group. Make the group again after ${title(lost.gate)}`;
        add('groups-lost-at-approval', lost, lost.name, file, again, r);
        break;
      }
    if (!factIn(jinjaOf(node)))
      for (const r of all) {
        const [name, file] = Object.entries(r.facts ?? {})[0] ?? [];
        const lost = name && !r.gathers ? at.facts(node, name) : undefined;
        if (!lost || !file) continue;
        const again = `gathered facts, unless Ansible keeps a fact cache. Gather them again after ${title(lost.gate)}`;
        add('facts-lost-at-approval', lost, lost.name, file, again, r);
        break;
      }
    const own = new Set([...given, ...reads]);
    for (const r of all)
      for (const [name, file] of Object.entries(r.names ?? {})) {
        if (r.any || own.has(name) || defsOf(index, name).some((d) => d.rank > 0)) continue;
        own.add(name);
        const lost = at.lost(node, name);
        if (!lost) continue;
        const how = `it (a fallback, where there is one, is used). Make it an output of ${title(lost.maker)} and an input of ${title(node)}: inputs are carried past an approval`;
        add('value-lost-at-approval', lost, name, file, how, r);
      }
  }
  return out;
}
