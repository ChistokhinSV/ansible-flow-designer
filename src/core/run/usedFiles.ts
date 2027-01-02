// AFD-531: which files of a project a run of a flow uses, for "the server runs its commit, without
// your changes". Only the flow's folder counted, so an edited role was neither said nor sent to a
// debug run. A role or playbook names other files than the flow does, and nothing reads those here:
// with one in the flow, whatever such code is kept in counts. A README or another flow does not.
import { localFileOf } from '../flow/localFiles';
import { modelOf } from '../flow/model';
import { scriptPath } from '../flow/script';
import type { FlowDocument } from '../flow/types';
import { shortName } from '../import/builtins';

/** What Ansible reads whatever the flow says: its settings, plugins, collections and variables. */
const ALWAYS =
  /^(ansible\.cfg|(roles\/|collections\/)?requirements\.ya?ml|(library|module_utils|\w+_plugins|collections|ansible_collections|group_vars|host_vars)\/.*)$/;
/** Where roles (also outside roles/), playbooks and included files keep what they use. */
const CODE =
  /(^|\/)(roles|playbooks)\/|^(vars|files)\/|(^|\/)(tasks|handlers|defaults|meta|templates)\//;
const INVENTORY = /^(hosts(\.\w+)?|inventor(y|ies)(\.\w+|\/.*))$/;
const INCLUDES = /^(include|import)_(role|tasks|playbook)$/;

/** Tests paths from the project's root. `inventory`: the file or folder the run uses, when known. */
export function usedByRun(
  doc: FlowDocument,
  flow: { file: string; dir: string; generated: string; inventory?: string },
): (path: string) => boolean {
  const named: string[] = [];
  let code = false;
  for (const { node } of modelOf(doc).nodes.values()) {
    const { impl } = node;
    if (!impl?.ref || node.disabled) continue;
    if (impl.kind === 'script') named.push(scriptPath(impl.ref));
    else if (impl.kind === 'module') {
      const local = localFileOf(impl.ref, impl.params);
      if (local) named.push(local.folder ?? local.path);
      code ||= INCLUDES.test(shortName(impl.ref));
    } else {
      code = true;
      if (impl.kind === 'playbook') named.push(impl.ref.replace(/^\.\//, ''));
    }
  }
  const inventory = flow.inventory?.replace(/^\.\//, '').replace(/\/$/, '');
  if (inventory) {
    const dir = inventory.replace(/[^/]*$/, '');
    named.push(inventory, `${dir}group_vars`, `${dir}host_vars`);
  }
  const under = (path: string, at: string) => path === at || path.startsWith(`${at}/`);
  return (path) =>
    !under(path, flow.generated) &&
    (path === flow.file ||
      under(path, flow.dir) ||
      named.some((n) => under(path, n)) ||
      ALWAYS.test(path) ||
      (!inventory && INVENTORY.test(path)) ||
      // Not in another flow's folder: that is its own.
      (code && CODE.test(path) && !/(^|\/)flows\//.test(path)));
}
