// AFD-291: a step that reads a repository file (a template's or copy's source, a script, a vars
// file) whose file is not there. Generated plays read such a path from the repository root
// (core/flow/localFiles.ts), so it is looked for there, written as the step has it or already
// from `{{ afd_repo_root }}` (as import writes it).
import { existsSync, readFileSync } from 'node:fs';
import { join, normalize, relative } from 'node:path';
import { LOCAL_FILES, localFileOf, NETWORK_FILE, REPO_ROOT_VAR } from '../core/flow/localFiles';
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
  const spec = specOf(module);
  if (!spec || !params || typeof params !== 'object') return undefined;
  const value = (params as Record<string, unknown>)[spec.param];
  const path = typeof value === 'string' ? ROOTED.exec(value.trim())?.groups?.path : undefined;
  return path ? localFileOf(module, { ...params, [spec.param]: path }) : undefined;
}

const specOf = (module: string) =>
  LOCAL_FILES[shortName(module).replace(/^ansible\.windows\./, '')];

/** Whether two files hold the same bytes; no when one cannot be read. */
function sameBytes(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/**
 * Generated code before 2.0 gave a network module its relative path as written, and Ansible, started
 * at the repository root, took the file of that path in templates/. With both there, the step now
 * sends another file than it did. A path written from `afd_repo_root` is a choice already made.
 */
function otherInTemplates(module: string, params: unknown, root: string): string | undefined {
  const file = specOf(module) === NETWORK_FILE ? localFileOf(module, params) : undefined;
  if (!file) return undefined;
  const now = join(root, file.folder ?? file.path);
  const then = join(root, 'templates', file.folder ?? file.path);
  if (!existsSync(now) || !existsSync(then) || (!file.folder && sameBytes(now, then)))
    return undefined;
  return file.folder
    ? `now reads ${file.path} from the folder ${file.folder} at the repository root. A run of code generated before took it from templates/${file.folder} when the file was there. Both folders exist`
    : `now sends ${file.path}. A run of code generated before sent templates/${file.path}, and the two files differ`;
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
    if (existsSync(full)) {
      const other =
        impl.kind === 'module' ? otherInTemplates(impl.ref, impl.params, root) : undefined;
      if (other)
        out.push({
          code: 'binding-file-in-templates',
          severity: 'warning',
          message: `"${node.title}" ${other}`,
          fix: `Write templates/${file.path} to keep the file sent before, or {{ ${REPO_ROOT_VAR} }}/${file.path} to send this one without the warning.`,
          path: [...path, 'impl', 'params', file.param],
          node: node.id,
        });
      continue;
    }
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
