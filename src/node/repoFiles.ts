// AFD-291: a step that reads a repository file (a template's or copy's source, a script, a vars
// file) whose file is not there. Generated plays read such a path from the repository root
// (core/flow/localFiles.ts), so it is looked for there, written as the step has it or already
// from `{{ afd_repo_root }}` (as import writes it).
import { existsSync } from 'node:fs';
import { join, normalize, relative } from 'node:path';
import { LOCAL_FILES, localFileOf, REPO_ROOT_VAR } from '../core/flow/localFiles';
import { modelOf } from '../core/flow/model';
import { scriptPath, scriptPathProblem } from '../core/flow/script';
import type { FlowDocument } from '../core/flow/types';
import type { Finding } from '../core/flow/validate';
import { shortName } from '../core/import/builtins';

const ROOTED = new RegExp(`^\\{\\{\\s*${REPO_ROOT_VAR}\\s*\\}\\}/(?<path>[^{}%].*)$`, 's');

/** The repository path a step's file param names, relative or from afd_repo_root; else none. */
function repoPathOf(module: string, params: unknown): ReturnType<typeof localFileOf> {
  const plain = localFileOf(module, params);
  if (plain) return plain;
  const spec = LOCAL_FILES[shortName(module).replace(/^ansible\.windows\./, '')];
  if (!spec || !params || typeof params !== 'object') return undefined;
  const value = (params as Record<string, unknown>)[spec.param];
  const path = typeof value === 'string' ? ROOTED.exec(value.trim())?.groups?.path : undefined;
  return path ? localFileOf(module, { ...params, [spec.param]: path }) : undefined;
}

/** Warnings for steps whose repository file is missing; none without a repository root. */
export function repoFileFindings(doc: FlowDocument, root?: string): Finding[] {
  if (!root) return [];
  const out: Finding[] = [];
  for (const { node, path } of modelOf(doc).nodes.values()) {
    const impl = node.impl;
    if (!impl?.ref) continue;
    // AFD-275: a script step names its file by its repository path.
    const file =
      impl.kind === 'script'
        ? scriptPathProblem(impl.ref)
          ? undefined
          : { param: '', path: scriptPath(impl.ref) }
        : impl.kind === 'module'
          ? repoPathOf(impl.ref, impl.params)
          : // AFD-416: a playbook binding imports its playbook by repository path too.
            impl.kind === 'playbook' && !/[{%]/.test(impl.ref)
            ? { param: '', path: impl.ref.trim().replace(/^(\.\/)+/, '') }
            : undefined;
    if (!file) continue;
    // Of a path with a template in it only the folder before the template is known.
    const folder = 'folder' in file ? file.folder : undefined;
    const known = folder ?? file.path;
    const full = normalize(join(root, known));
    // A path that climbs out of the repository is not checked here.
    if (relative(root, full).startsWith('..')) continue;
    if (existsSync(full)) continue;
    const inTemplates = `templates/${known}`;
    const beside =
      impl.kind === 'module' && file.param === 'src' && existsSync(join(root, inTemplates))
        ? inTemplates
        : undefined;
    out.push({
      code: 'binding-file-missing',
      severity: 'warning',
      message: `"${node.title}" reads ${file.path}, ${folder ? `but the folder ${folder}` : 'which'} is not in the repository: a relative path is from the repository root when the flow runs`,
      path: file.param ? [...path, 'impl', 'params', file.param] : [...path, 'impl', 'ref'],
      node: node.id,
      // AFD-418: a script's own example path, not the code's template one.
      ...(impl.kind === 'script'
        ? { fix: 'Write the path from the repository root (scripts/check.py), or add it there.' }
        : {}),
      // Ansible found it there when the run started at the root; a step names the whole path.
      ...(beside
        ? { fix: `Write the path from the repository root: templates/${file.path}.` }
        : {}),
    });
  }
  return out;
}
