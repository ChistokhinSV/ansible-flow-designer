// AFD-592: what a run executes besides the flow's own generated code, as one digest: a person takes
// a while to answer, and a branch switched meanwhile brings other roles, playbooks and scripts.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FlowModel } from '../../core/flow/model';
import { parseConfig } from '../../core/import/read';

/** Folders bound code is taken from, at the root and beside a playbook. */
const FOLDERS = [
  'roles',
  'tasks',
  'playbooks',
  'vars',
  'templates',
  'files',
  'scripts',
  'library',
  'module_utils',
  'action_plugins',
  'filter_plugins',
  'lookup_plugins',
];
const MAX_FILES = 5000;
/** A larger file (a firmware image) counts by its size and time. */
const MAX_BYTES = 1024 * 1024;

/** The digest of the files the flow's bound steps can run; empty when no step runs any. */
export async function codeDigest(model: FlowModel, root: string, flowDir: string): Promise<string> {
  const places = new Set<string>();
  for (const { node } of model.nodes.values()) {
    const impl = node.impl;
    if (!impl?.ref || (impl.kind === 'module' && !/(include|import)_(role|tasks)$/.test(impl.ref)))
      continue;
    for (const base of [root, flowDir]) {
      if (impl.kind === 'playbook' || impl.kind === 'script') {
        const file = join(base, impl.ref);
        places.add(file);
        if (impl.kind === 'playbook') {
          for (const f of FOLDERS) places.add(join(dirname(file), f));
          // The playbooks and task files it imports from beside it.
          for (const f of await readdir(dirname(file)).catch(() => []))
            if (/\.ya?ml$/i.test(f)) places.add(join(dirname(file), f));
        }
      }
      for (const f of FOLDERS) places.add(join(base, f));
    }
    const [ns, name, rest] = impl.kind === 'role' ? impl.ref.split('.') : [];
    if (rest) places.add(join(root, 'collections', 'ansible_collections', ns ?? '', name ?? ''));
  }
  if (!places.size) return '';
  const cfg = await readFile(join(root, 'ansible.cfg'), 'utf8').catch(() => '');
  // Read from nowhere: its own join drops the first slash of an absolute root.
  for (const dir of parseConfig(cfg, '').rolesPath) places.add(join(root, dir));
  const files = new Set<string>();
  const walk = async (path: string): Promise<void> => {
    if (files.size >= MAX_FILES || files.has(path)) return;
    const entries = await readdir(path, { withFileTypes: true }).catch(() => undefined);
    if (!entries) {
      if ((await stat(path).catch(() => undefined))?.isFile()) files.add(path);
      return;
    }
    // What a tool or Python writes while the question is open is nobody's change.
    for (const e of entries)
      if (!/^(\.git|node_modules|__pycache__|.*\.(pyc|retry|log))$/.test(e.name))
        await walk(join(path, e.name));
  };
  for (const p of [...places].sort()) await walk(p);
  const hash = createHash('sha256');
  for (const file of [...files].sort()) {
    const s = await stat(file).catch(() => undefined);
    const said =
      s && s.size <= MAX_BYTES
        ? await readFile(file).catch(() => '')
        : `${s?.size ?? ''} ${s?.mtimeMs ?? ''}`;
    hash.update(`${file}\0`).update(createHash('sha256').update(said).digest());
  }
  return hash.digest('hex');
}
