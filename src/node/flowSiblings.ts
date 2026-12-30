// AFD-558: flows of one folder that share a key. Generated files are named by the key alone
// (generated/<key>.yml), so each save writes over the other flow's code, and whoever runs the
// committed file (ansible-playbook, AWX) runs the steps of the one saved last.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseFlow } from '../core/flow/document';
import type { Finding } from '../core/flow/validate';

/** A flow is read on each check of its neighbours; a bigger file is not a flow (AFD-128). */
const MAX_BYTES = 2 * 1024 * 1024;
const cache = new Map<string, { stamp: string; key?: string }>();

/** The key near the top of `flow:`, without reading the whole flow; else from the flow. */
function keyOf(text: string): string | undefined {
  const quick = /^flow:[ \t]*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+key:[ \t]*["']?([\w-]+)["']?[ \t]*\r?$/m;
  return quick.exec(text)?.[1] ?? parseFlow(text).doc?.flow?.key;
}

/** File names of the other flows beside `file` with the key `key`. */
export function sameKeyBeside(file: string, key: string | undefined): string[] {
  if (!key) return [];
  const dir = dirname(file);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => /\.flow\.ya?ml$/.test(n) && n !== basename(file))
    .filter((n) => {
      const path = join(dir, n);
      try {
        const st = statSync(path);
        if (!st.isFile() || st.size > MAX_BYTES) return false;
        const stamp = `${st.mtimeMs}:${st.size}`;
        let known = cache.get(path);
        if (known?.stamp !== stamp) {
          known = { stamp, key: keyOf(readFileSync(path, 'utf8')) };
          cache.set(path, known);
        }
        return known.key === key;
      } catch {
        return false;
      }
    })
    .sort();
}

/** Said where generated files are written, and by the problem below. */
export function sameKeyText(key: string, others: readonly string[]): string {
  const one = others.length === 1;
  return `${others.join(', ')} ${one ? 'has' : 'have'} the key "${key}" too and write${one ? 's' : ''} the same generated/${key}.yml: the flow saved last stands there. Give one of them another key`;
}

export function sameKeyFindings(file: string, key: string | undefined): Finding[] {
  const others = sameKeyBeside(file, key);
  if (!key || !others.length) return [];
  return [
    {
      code: 'generated-clash',
      severity: 'warning',
      message: sameKeyText(key, others),
      path: ['flow', 'key'],
    },
  ];
}
