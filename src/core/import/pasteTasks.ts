// Ansible tasks on the clipboard (AFD-524): tasks, blocks or plays copied out of a playbook become
// the text of flow nodes, which the pasteNodes command adds in one edit. The mapping is the
// playbook import's; what differs is that nobody knows which folder the text came from, and that
// the nodes join a flow that exists. The host runs this before the command: reading roles is async.
import { CLIP_HEADER, parseClip } from '../flow/clipboard';
import { SELF_ALIAS } from '../flow/document';
import { type IdFactory, uniqueKey } from '../flow/ids';
import { refsIn } from '../flow/jinja';
import { buildModel, type Level, ROOT } from '../flow/model';
import type { Contract, FlowDocument, FlowNode, Position, Ulid } from '../flow/types';
import { walkNodes } from '../flow/walk';
import { renderBlock, type YamlValue } from '../yaml/render';
import { builtinFqcn } from './builtins';
import { nested, UNKNOWN_NOTE } from './expandRole';
import { flatPlays, importPlaybook, OPAQUE } from './playbook';
import {
  isMapping,
  isVaultFile,
  type Plain,
  type PlainMap,
  parseAnsible,
  type SourceIO,
} from './read';
import { isTaskKey, moduleOf, type ReadOptions, readPlaybook } from './source';

export interface PasteOptions {
  newId: IdFactory;
  /** The flow's inputs: a pasted step that reads one of these names is wired to it. */
  flowInputs?: Contract;
  /** The repository, for the roles the tasks name; without it they are drafts. */
  io?: SourceIO;
  resolveModule?: ReadOptions['resolveModule'];
  /** Where the repository sets a variable (a file), for the note on what nothing pasted sets. */
  setBy?(name: string): string | undefined;
  /** Positions of the pasted level (`layoutLevel`); without it the nodes stand in one column. */
  layout?(level: Level): Promise<Record<Ulid, Position>>;
}

export type PasteSource =
  /** Text for the pasteNodes command, and what did not come over one to one. */
  { text: string; notes: string[]; error?: undefined } | { error: string };

const NEITHER =
  'The clipboard holds neither flow nodes nor Ansible tasks: copy nodes from a flow, or tasks, a block or a play from a playbook';

const VIRTUAL = '.afd-paste.yml';
const NO_FILES: SourceIO = { read: async () => undefined, list: async () => [] };

/** Text the pasteNodes command takes: flow nodes as they are, Ansible tasks as flow nodes. */
export async function pasteSource(text: string, opts: PasteOptions): Promise<PasteSource> {
  const clip = parseClip(text);
  if (typeof clip !== 'string') return { text, notes: [] };
  if (clip === SELF_ALIAS) return { error: clip };
  const found = playbookOf(text, opts.resolveModule);
  if (!found) return { error: NEITHER };

  const io = opts.io ?? NO_FILES;
  const source: SourceIO = {
    list: (dir) => io.list(dir),
    read: (path) => (path === VIRTUAL ? Promise.resolve(found.text) : io.read(path)),
  };
  const read = await readPlaybook(source, VIRTUAL, {
    pasted: true,
    ...(opts.resolveModule ? { resolveModule: opts.resolveModule } : {}),
  });
  if (!read.playbook?.plays.length) return { error: NEITHER };
  const result = importPlaybook(
    read.playbook,
    {
      key: 'pasted',
      newId: opts.newId,
      generatedDir: 'flows/pasted/generated',
      pasted: { flowInputs: opts.flowInputs ?? {}, plays: found.plays },
      // The vars of one play are its subflow's inputs, which what a step sets wins over.
      allInputs: read.playbook.plays.length === 1,
    },
    read.notes,
  );
  const { nodes, edges } = bare(result.doc);
  if (!nodes.length) return { error: 'The copied Ansible text has no tasks to paste' };
  for (const n of walkNodes(nodes)) delete n.origin;
  const given = Object.fromEntries(
    Object.entries(result.doc.flow.inputs ?? {}).filter(([, f]) => f?.type !== 'host_list'),
  );
  const playVars = flatPlays(read.playbook).flatMap((p) => [
    ...Object.keys(p.vars),
    ...p.varsPrompt.map((v) => v.name),
  ]);
  const inputs = found.plays ? ontoSubflows(nodes, given, playVars) : given;

  const positions =
    nodes.length > 1 && opts.layout
      ? await opts
          .layout(buildModel({ ...result.doc, nodes, edges }).levels.get(ROOT) as Level)
          .catch(() => ({}))
      : {};
  const value: Record<string, unknown> = {
    nodes,
    ...(edges.length ? { edges } : {}),
    ...(Object.keys(positions).length ? { layout: positions } : {}),
    ...(Object.keys(inputs).length ? { inputs } : {}),
  };
  const lines = renderBlock(value as YamlValue, 0, {
    eol: '\n',
    indentUnit: 2,
    seqIndentless: true,
  });
  return {
    text: `${CLIP_HEADER}\n${lines.join('\n')}\n`,
    notes: [
      ...result.notes
        .filter((n) => !n.startsWith(UNKNOWN_NOTE))
        .map((n) => n.replaceAll(/\.afd-paste\.yml(:\d+)?/g, 'the pasted text')),
      ...unknownNotes(result.unknown ?? [], opts.setBy),
    ],
  };
}

/** The import's level without the start and the Done end it adds around the steps. */
function bare(doc: FlowDocument): Pick<FlowDocument, 'nodes' | 'edges'> {
  const own = new Set(
    doc.nodes
      .filter((n) => n.type === 'start' || (n.type === 'end' && n.key === 'done'))
      .map((n) => n.id),
  );
  return {
    nodes: doc.nodes.filter((n) => !own.has(n.id)),
    edges: doc.edges.filter((e) => !own.has(e.from.node) && !own.has(e.to.node)),
  };
}

/**
 * The vars of pasted plays become inputs of the subflows that read them, so they do not turn into
 * inputs of the whole flow. A value that must be given (a secret, a prompt) stays a flow input the
 * subflow's input reads. Returns the flow inputs that are left.
 */
function ontoSubflows(nodes: FlowNode[], given: Contract, playVars: string[]): Contract {
  const left: Contract = {};
  for (const play of nodes) {
    const inner = [...walkNodes(play.subflow?.nodes ?? [])];
    // Inside, `<key>.<name>` means a step of that key first: the play's key must differ.
    const taken = new Set([...inner, ...nodes.filter((n) => n !== play)].map((n) => n.key));
    if (taken.has(play.key)) {
      const was = play.key;
      play.key = uniqueKey(was, taken);
      for (const other of nodes)
        if (other !== play)
          for (const n of walkNodes([other]))
            for (const f of Object.values(n.inputs ?? {}))
              if (f?.from?.startsWith(`${was}.`)) f.from = play.key + f.from.slice(was.length);
    }
    for (const n of inner) {
      const asked = Object.entries(n.inputs ?? {}).flatMap(([name, f]) =>
        f?.from === `flow.${name}` ? [name] : [],
      );
      // A template, a role or a task file reads the play's vars where nobody sees it.
      if (n.impl?.kind === 'role' || OPAQUE.test(n.impl?.ref ?? '')) asked.push(...playVars);
      const seen = new Set<string>();
      while (asked.length) {
        const name = asked.pop() as string;
        const field = Object.hasOwn(given, name) ? given[name] : undefined;
        if (!field || seen.has(name)) continue;
        seen.add(name);
        if (n.inputs?.[name] && n.inputs[name].from !== `flow.${name}`) continue;
        n.inputs = { ...n.inputs, [name]: { type: field.type, from: `${play.key}.${name}` } };
        const value = field.default;
        if (value === undefined) left[name] = field;
        play.inputs = {
          ...play.inputs,
          [name]: value === undefined ? { type: field.type, from: `flow.${name}` } : field,
        };
        // A var written with another one needs that one where it is read.
        asked.push(...refsIn(value));
      }
    }
  }
  return left;
}

function unknownNotes(names: string[], setBy: PasteOptions['setBy']): string[] {
  const known = names.flatMap((n) => {
    const where = setBy?.(n);
    return where ? [`${n} (${where})`] : [];
  });
  const left = names.filter((n) => !setBy?.(n));
  return [
    ...(known.length ? [`Read from the repository's variables: ${known.join(', ')}.`] : []),
    ...(left.length
      ? [
          `Read but not set in the pasted tasks: ${left.join(', ')}. Wire them from the steps that set them, or add them as inputs.`,
        ]
      : []),
  ];
}

// ---- what the text is ------------------------------------------------------------------------------

const SECTIONS = new Set(['pre_tasks', 'tasks', 'post_tasks', 'handlers']);

/** The copied text as a playbook the import reads; undefined when it is not Ansible tasks. */
function playbookOf(
  text: string,
  resolve: ReadOptions['resolveModule'],
): { text: string; plays: boolean } | undefined {
  if (isVaultFile(text)) return undefined;
  for (const candidate of readings(text.replace(/^\ufeff/, '').replaceAll(/\r\n?/g, '\n'))) {
    const { value, error } = parseAnsible(candidate);
    if (error || !value || typeof value !== 'object') continue;
    if (isMapping(value)) {
      const keys = Object.keys(value);
      const lists = keys.filter((k) => Array.isArray(value[k]));
      // `tasks:` copied with the list under it (`handlers:` alone would run nothing).
      if (
        lists.length === keys.length &&
        keys.every((k) => SECTIONS.has(k)) &&
        keys.some((k) => k !== 'handlers') &&
        keys.every((k) => areTasks(value[k] as Plain[], resolve))
      )
        return { text: play(nested(candidate, '  ')), plays: false };
      // One task or play without its dash.
      const listed = asItem(candidate);
      if (isPlay(value)) return { text: listed, plays: true };
      if (areTasks([value], resolve)) return { text: tasks(listed), plays: false };
    } else if (Array.isArray(value) && value.length) {
      if (value.every(isPlay)) return { text: candidate, plays: true };
      if (areTasks(value, resolve)) return { text: tasks(candidate), plays: false };
    }
  }
  return undefined;
}

const play = (sections: string) => `- hosts: all\n  gather_facts: false\n${sections}\n`;
const tasks = (list: string) => play(`  tasks:\n${nested(list, '    ')}`);

const blank = (line: string) => /^\s*(#.*)?$/.test(line);
const indentOf = (line: string) => line.length - line.trimStart().length;

/** A mapping's text as the one item of a list. */
function asItem(text: string): string {
  let first = true;
  return text
    .split('\n')
    .map((line) => {
      if (blank(line)) return line;
      const lead = first ? '- ' : '  ';
      first = false;
      return lead + line;
    })
    .join('\n');
}

/**
 * The ways to read text cut out of a file: as it is, and, when the selection began in the middle
 * of its first line, with that line moved back to the column it stood at.
 */
function* readings(text: string): Generator<string> {
  yield dedent(text);
  const lines = text.split('\n');
  const at = lines.findIndex((l) => !blank(l));
  const rest = lines.slice(at + 1).filter((l) => !blank(l));
  if (at < 0 || !rest.length) return;
  const head = (lines[at] as string).trimStart();
  const column = Math.min(...rest.map(indentOf));
  const items = rest.filter((l) => indentOf(l) === column).every((l) => l.trimStart()[0] === '-');
  const dash = /^-\s+/.exec(head)?.[0].length ?? 0;
  const moved = (indent: number, line: string) =>
    dedent(
      [...lines.slice(0, at), ' '.repeat(Math.max(0, indent)) + line, ...lines.slice(at + 1)].join(
        '\n',
      ),
    );
  // More items follow at the column of the first one's dash, else only its own keys do.
  if (items) yield moved(column, dash ? head : `- ${head}`);
  yield moved(column - dash, head);
}

function dedent(text: string): string {
  const lines = text.split('\n');
  const indents = lines.filter((l) => !blank(l)).map(indentOf);
  const by = indents.length ? Math.min(...indents) : 0;
  return by ? lines.map((l) => l.slice(Math.min(by, indentOf(l)))).join('\n') : text;
}

const isPlay = (v: Plain): boolean =>
  isMapping(v) &&
  (v['ansible.builtin.import_playbook'] !== undefined ||
    v.import_playbook !== undefined ||
    (v.hosts !== undefined && !moduleKeys(v).some((k) => k.includes('.'))));

const moduleKeys = (v: PlainMap) => Object.keys(v).filter((k) => !isTaskKey(k));

const areTasks = (list: Plain[], resolve: ReadOptions['resolveModule']): boolean =>
  list.length > 0 && list.every((v) => isTask(v, resolve));

/**
 * Whether a mapping is a task. Any YAML may be on the clipboard, so a module nobody knows counts
 * only with a sign of a task: a keyword besides its name, or a name and value modules have.
 */
function isTask(v: Plain, resolve: ReadOptions['resolveModule']): boolean {
  if (!isMapping(v)) return false;
  const others = moduleKeys(v);
  if (Array.isArray(v.block))
    return (
      !others.length &&
      [v.block, v.rescue, v.always].every(
        (part) =>
          part === undefined ||
          part === null ||
          (Array.isArray(part) && (part.length === 0 || areTasks(part, resolve))),
      )
    );
  const found = moduleOf(v);
  const direct = v.action === undefined && v.local_action === undefined;
  if (!found || others.length !== (direct ? 1 : 0)) return false;
  const { module, value } = found;
  if (!/^[A-Za-z_]\w*(\.\w+)*$/.test(module)) return false;
  if (!direct || module === 'include' || builtinFqcn(module) || resolve?.(module, [])) return true;
  const keywords = Object.keys(v).filter(
    (k) => isTaskKey(k) && !['name', 'tags', 'port', 'vars'].includes(k),
  );
  return keywords.length > 0 || (module.includes('_') && isMapping(value));
}
