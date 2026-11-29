// AFD-398 (ADR-0041): role and playbook steps run tasks the flow does not show. A task there with
// `check_mode: false` runs for real in a check-mode run, so the run tools read the repository's
// roles/ and the playbook a step names before they run anything, and refuse what they find.
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { checkModeInText } from '../../core/ai/runTools';

const MAX_FILES = 400;
const MAX_BYTES = 2 * 1024 * 1024;

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

async function isDir(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isDirectory() ?? false;
}

async function yamlFiles(dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > 6 || out.length >= MAX_FILES) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory() && !e.name.startsWith('.')) await yamlFiles(p, out, depth + 1);
    else if (e.isFile() && /\.ya?ml$/i.test(e.name)) out.push(p);
  }
}

async function findings(files: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) {
    const s = await stat(f).catch(() => undefined);
    if (!s || s.size > MAX_BYTES) continue;
    const values = checkModeInText(await readFile(f, 'utf8').catch(() => ''));
    if (values.length) out.push(values[0] as string);
  }
  return out;
}

/**
 * The role and playbook steps whose tasks set check_mode to something not true (`found`, as
 * "key (role x: check_mode: false)"), and those whose tasks are not in the repository
 * (`unchecked`: a collection's role, a path outside it).
 */
export async function scanExternal(
  root: string,
  flowDir: string,
  steps: { path: string; kind: 'role' | 'playbook'; ref: string }[],
): Promise<{ found: string[]; unchecked: string[] }> {
  const found: string[] = [];
  const unchecked: string[] = [];
  for (const s of steps) {
    const files: string[] = [];
    if (s.kind === 'role') {
      const dirs = [join(root, 'roles', s.ref), join(flowDir, 'roles', s.ref)];
      let dir: string | undefined;
      for (const d of dirs) if (inside(root, resolve(d)) && (await isDir(d))) dir = dir ?? d;
      if (!dir) {
        unchecked.push(`${s.path} (role ${s.ref})`);
        continue;
      }
      await yamlFiles(dir, files);
    } else {
      const file = [resolve(root, s.ref), resolve(flowDir, s.ref)].find((f) => inside(root, f));
      if (!file || !(await stat(file).catch(() => undefined))?.isFile()) {
        unchecked.push(`${s.path} (playbook ${s.ref})`);
        continue;
      }
      files.push(file);
    }
    const values = await findings(files);
    if (values.length) found.push(`${s.path} (${s.kind} ${s.ref}: check_mode: ${values[0]})`);
  }
  return { found, unchecked };
}
