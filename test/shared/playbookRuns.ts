// Stages the playbook cases for one container run and reads what came of it.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { optionA } from '../../src/core/engine/optionA';
import type { GenerateResult } from '../../src/core/engine/types';
import { createIdFactory } from '../../src/core/flow/ids';
import { flowText } from '../../src/core/flow/text';
import type { FlowDocument } from '../../src/core/flow/types';
import { importPlaybook } from '../../src/core/import/playbook';
import { readPlaybook } from '../../src/core/import/source';
import type { PlaybookCase } from './playbookCases';

export interface StagedCase {
  doc: FlowDocument;
  build: GenerateResult;
  notes: string[];
}

const INVENTORY = `[all:vars]
ansible_connection=local
ansible_python_interpreter=auto_silent
[web]
h1
h2
[db]
h3
h4
`;

/** Writes `c<i>/` per case and `run-all.sh`, which runs each playbook and its flow. */
export async function stagePlaybooks(dir: string, cases: PlaybookCase[]): Promise<StagedCase[]> {
  const out: StagedCase[] = [];
  const run: string[] = [];
  for (const [i, c] of cases.entries()) {
    const at = join(dir, `c${i}`);
    mkdirSync(join(at, 'flows/site/generated'), { recursive: true });
    writeFileSync(join(at, 'inventory.ini'), INVENTORY);
    const files: Record<string, string> = { ...c.files, 'site.yml': c.playbook };
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(at, p)), { recursive: true });
      writeFileSync(join(at, p), text);
    }
    const read = await readPlaybook(
      {
        read: (p) => Promise.resolve(files[p]),
        list: () => Promise.resolve([]),
        exists: (p) => Promise.resolve(p in files),
      },
      'site.yml',
    );
    if (!read.playbook) throw new Error(`${c.name}: ${read.notes.join('\n')}`);
    const made = importPlaybook(read.playbook, {
      key: 'site',
      newId: createIdFactory(),
      generatedDir: 'flows/site/generated',
    });
    const doc = parse(flowText(made.doc)) as FlowDocument;
    const build = optionA.generate(doc, { source: 'site.flow.yaml' });
    if (!build.ok) throw new Error(`${c.name}: ${JSON.stringify(build.findings)}`);
    for (const f of build.files) writeFileSync(join(at, 'flows/site/generated', f.name), f.text);
    writeFileSync(join(at, 'vars.json'), JSON.stringify({ devices: c.devices ?? 'all' }));
    out.push({ doc, build, notes: [...read.notes, ...made.notes] });
    const both = (name: string, file: string, more = '') =>
      `mkdir -p ${name}; ANSIBLE_CALLBACKS_ENABLED=afd_events ANSIBLE_ROLES_PATH=$PWD/roles AFD_EVENTS=$PWD/${name}.jsonl ansible-playbook -i inventory.ini ${file} -e out=$PWD/${name} ${more} ${c.args ?? ''} > ${name}.txt 2>&1; echo $? > ${name}.rc`;
    run.push(
      '(',
      `cd /work/c${i}`,
      both('book', 'site.yml'),
      both('flow', 'flows/site/generated/site.yml', '-e @vars.json'),
      // Side by side: one after the other, a busy machine took longer than the test waits.
      ') &',
      ...(i % 4 === 3 ? ['wait'] : []),
    );
  }
  writeFileSync(join(dir, 'run-all.sh'), `${run.join('\n')}\nwait\n`);
  return out;
}

export interface RanCase {
  /** What each host did, in order. */
  logs: Record<string, string[]>;
  rc: number;
  text: string;
  events: string;
}

export function ranPlaybook(dir: string, i: number, name: 'book' | 'flow'): RanCase {
  const at = join(dir, `c${i}`);
  const read = (f: string) => (existsSync(join(at, f)) ? readFileSync(join(at, f), 'utf8') : '');
  const logs: RanCase['logs'] = {};
  for (const h of existsSync(join(at, name)) ? readdirSync(join(at, name)) : [])
    logs[h] = read(`${name}/${h}`).trim().split('\n');
  return {
    logs,
    rc: Number(read(`${name}.rc`)),
    text: read(`${name}.txt`),
    events: read(`${name}.jsonl`),
  };
}
