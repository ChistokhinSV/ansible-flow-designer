// AFD-564: which links that lead out of the folder matter to a run. Without what they lead to,
// Ansible would read less and say nothing (group_vars), or fail oddly (a role), so these refuse the
// run. Any other one (docs/hosts, latest -> ../sibling) is left out and named in the run's output.
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { FlowDocument } from '../../core/flow/types';

/** What a run reads besides the folders Ansible looks into by their names. */
export interface Reads {
  doc?: FlowDocument;
  playbook?: string;
  inventory?: string;
}

const ALWAYS =
  /(^|\/)(inventor(y|ies)(\.\w+)?|group_vars|host_vars|roles|collections|library|module_utils|([a-z]+_)?plugins|files|templates|tasks|ansible\.cfg)(\/|$)/;
/** Keys whose value is a path also where it is one bare word (`src: motd`, not `state: latest`). */
const PATH_KEY =
  /^(src|paths?|dir|directory|files?|chdir|with_\w+|template|script|inventory|library|(include|import)_\w+|\w+_(paths?|files?|plugins))$/;
/** Texts for people: they may speak of a path the run does not read. */
const WORDS = new Set(['title', 'description', 'intent', 'goal', 'reason', 'annotations', 'text']);

/** The paths a text names, relative ones only; a template in one is a `*`, and names its own. */
function pathsIn(text: string): string[] {
  const out: string[] = [];
  let key = '';
  const inside: string[] = [];
  const plain = text.replace(/\{\{(.*?)\}\}/g, (_, code: string) => {
    inside.push(code);
    return '*';
  });
  for (const word of `${plain} ${inside.join(' ')}`.split(/[\s"'=,:;()[\]{}\\]+/)) {
    if (/[/.]/.test(word) || PATH_KEY.test(key)) {
      const path = word.startsWith('/')
        ? ''
        : posix.normalize(word).replace(/^((\.\.?|\*)\/)+/, '');
      if (/[^./*]/.test(path)) out.push(path);
    }
    key = word;
  }
  return out;
}

const under = (path: string, dir: string) => !dir || path === dir || path.startsWith(`${dir}/`);

/** The links of a folder that lead out of it, told apart. */
export function linksOut(
  root: string,
  /** The ones that lead out. */
  outs: readonly string[],
  /** The others, with where they lead in the folder: what is behind one that matters does too. */
  ins: readonly (readonly [string, string])[],
  reads: Reads = {},
): { matters?: string; left: string[] } {
  if (!outs.length) return { left: [] };
  let cfg = '';
  try {
    cfg = readFileSync(join(root, 'ansible.cfg'), 'utf8').replace(/^\s*[#;].*$/gm, '');
  } catch {
    // None.
  }
  const { doc, playbook = '', inventory = '' } = reads;
  const said = JSON.stringify(doc ?? {}, (k, v) => (WORDS.has(k) ? undefined : v));
  const named = pathsIn(`${said.replace(/\\[nrt]/g, ' ')} ${cfg}`)
    .concat([playbook, inventory].filter(Boolean).map((p) => posix.normalize(p)))
    .map((p) => p.replace(/\/$/, ''));
  // A path in a playbook starts at its folder, or at one above it for the flow's own files.
  const from = [''];
  for (let d = posix.dirname(playbook); d !== '.' && d !== '/'; d = posix.dirname(d)) from.push(d);
  const behind: string[] = [];
  const matters = (f: string) =>
    ALWAYS.test(f) ||
    behind.some((dir) => under(f, dir)) ||
    from
      .filter((d) => under(f, d))
      .map((d) => (d ? f.slice(d.length + 1) : f))
      .some(
        (v) =>
          v &&
          named.some((p) => {
            const open = p.replace(/[^/]*[*?].*$/, '');
            return open === p
              ? under(p, v) || under(v, p)
              : open !== '' && (v.startsWith(open) || under(open, v));
          }),
      );
  for (let more = true; more; ) {
    more = false;
    for (const [f, to] of ins)
      if (!behind.includes(to) && matters(f)) {
        behind.push(to);
        more = true;
      }
  }
  const first = outs.find(matters);
  const left = outs.filter((f) => !matters(f)).sort();
  return { ...(first ? { matters: first } : {}), left };
}

/** What a person can do about it, also for a link Git has. */
export const advice = (f: string) =>
  `Put the files into the folder, or, if the run does not need the link, name it in .gitignore and take it out of Git: git rm --cached "${f}"`;
