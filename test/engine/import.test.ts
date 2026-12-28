// AFD-26: an imported playbook does what the playbook did. The fictional netops repository's
// site.yml and the flow imported from it (as is) run side by side in each Ansible image, against
// the same simulated switches: every host must write the same files with the same contents, and the
// same hosts must end failed. Opt-in (Docker): `just test-engine`.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../src/core/engine/optionA';
import { createIdFactory } from '../../src/core/flow/ids';
import { flowText } from '../../src/core/flow/text';
import type { FlowDocument } from '../../src/core/flow/types';
import { importPlaybook } from '../../src/core/import/playbook';
import { readPlaybook } from '../../src/core/import/source';
import { fsSource, NETOPS } from '../unit/core/helpers';

const IMAGES = (
  process.env.AFD_ENGINE_IMAGES ?? 'ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21'
).split(',');

/** Values the prompts and the vault would give; fictional. */
const ENABLE = 'example-enable';
const COMMUNITY = 'public-example-ro';

/** Every file under a folder, relative path → contents. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out[relative(root, full).replaceAll('\\', '/')] = readFileSync(full, 'utf8');
    }
  };
  walk(root);
  return out;
}

/** Hosts the recap shows failed or unreachable. */
function notOk(output: string): string[] {
  const hosts: string[] = [];
  for (const m of output.matchAll(/^(\S+)\s*:\s*ok=\d+.*?unreachable=(\d+)\s+failed=(\d+)/gm))
    if (Number(m[2]) > 0 || Number(m[3]) > 0) hosts.push(m[1] as string);
  return hosts.sort();
}

describe.each(IMAGES)('imported playbook on %s', (image) => {
  let dir = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'afd-import-'));
    const repo = join(dir, 'repo');
    cpSync(NETOPS, repo, { recursive: true });
    const read = await readPlaybook(fsSource(repo), 'site.yml');
    if (!read.playbook) throw new Error(read.notes.join('\n'));
    const result = importPlaybook(read.playbook, {
      key: 'site',
      newId: createIdFactory(),
      generatedDir: 'flows/site/generated',
    });
    const text = flowText(result.doc);
    mkdirSync(join(repo, 'flows/site/generated'), { recursive: true });
    writeFileSync(join(repo, 'flows/site/site.flow.yaml'), text);
    const gen = optionA.generate(parse(text) as FlowDocument, { source: 'site.flow.yaml' });
    if (!gen.ok) throw new Error(JSON.stringify(gen.findings));
    for (const f of gen.files) writeFileSync(join(repo, 'flows/site/generated', f.name), f.text);
    writeFileSync(
      join(dir, 'flow-vars.json'),
      JSON.stringify({
        devices: ['edge'],
        out_dir: '/work/flow',
        enable_secret: ENABLE,
        snmp_community: COMMUNITY,
      }),
    );
    writeFileSync(
      join(dir, 'run.sh'),
      [
        '#!/bin/sh',
        'cd /work/repo',
        'export ANSIBLE_CONFIG=/work/repo/ansible.cfg ANSIBLE_HOST_PATTERN_MISMATCH=ignore ANSIBLE_LOCALHOST_WARNING=False',
        // AFD-403: Ansible runs an executable vault password file as a script, and a Windows bind
        // mount shows every file executable ("Exec format error"): a plain copy is read as text.
        'cp .vault-pass /tmp/vault-pass && chmod 600 /tmp/vault-pass',
        `ansible-playbook site.yml -e out_dir=/work/orig -e enable_secret=${ENABLE} --vault-password-file /tmp/vault-pass > /work/orig.txt 2>&1; echo $? > /work/orig.rc`,
        'ansible-playbook flows/site/generated/site.yml -e @/work/flow-vars.json > /work/flow.txt 2>&1; echo $? > /work/flow.rc',
      ].join('\n'),
    );
    execFileSync('docker', ['run', '--rm', '-v', `${dir}:/work`, image, 'sh', '/work/run.sh'], {
      stdio: 'pipe',
      timeout: 600_000,
    });
  }, 660_000);

  afterAll(() => {
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  it('both ran (the playbook with the vault, the flow with its inputs)', () => {
    const orig = readFileSync(join(dir, 'orig.txt'), 'utf8');
    const flow = readFileSync(join(dir, 'flow.txt'), 'utf8');
    expect(orig, orig).toContain('PLAY RECAP');
    expect(flow, flow).toContain('PLAY RECAP');
    // The unreachable switch makes both fail: rc 4 (unreachable) for the playbook, 2 for the flow.
    expect(Number(readFileSync(join(dir, 'orig.rc'), 'utf8'))).toBe(4);
    expect(Number(readFileSync(join(dir, 'flow.rc'), 'utf8'))).toBe(2);
  });

  it('every host writes the same files with the same contents', () => {
    const orig = tree(join(dir, 'orig'));
    const flow = tree(join(dir, 'flow'));
    expect(Object.keys(orig).length).toBeGreaterThan(40);
    expect(flow).toEqual(orig);
    // The canary switch went through rescue and always; the others did not roll back.
    expect(orig['sw-edge-04/rollback.txt']).toBe('rolled back\n');
    expect(orig['sw-edge-04/attempt.txt']).toBe('attempted\n');
    expect(orig['sw-edge-01/rollback.txt']).toBeUndefined();
    expect(orig['sw-edge-01/saved.txt']).toBe('saved\n');
    expect(orig['sw-edge-02/aaa.cfg']).toContain('aaa new-model');
  });

  it('the same hosts end failed or unreachable', () => {
    const orig = notOk(readFileSync(join(dir, 'orig.txt'), 'utf8'));
    const flow = notOk(readFileSync(join(dir, 'flow.txt'), 'utf8'));
    expect(orig).toEqual(['sw-edge-05']);
    expect(flow).toEqual(orig);
  });
});

// AFD-28: Tutorial 5's sample playbooks, as the tutorial uses them: imported as is, run for real
// next to site.yml (same files, nobody failed), and run as a skeleton (check mode): every host gets
// through, the canary switch by the rescue path.
describe.each(IMAGES)('the sample playbooks of Tutorial 5 on %s', (image) => {
  let dir = '';
  const SAMPLE = join(__dirname, '../../samples/playbooks/edge-baseline');

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'afd-sample-'));
    const repo = join(dir, 'repo');
    cpSync(SAMPLE, repo, { recursive: true });
    const read = await readPlaybook(fsSource(repo), 'site.yml');
    if (!read.playbook) throw new Error(read.notes.join('\n'));
    const result = importPlaybook(read.playbook, {
      key: 'site',
      newId: createIdFactory(),
      generatedDir: 'flows/site/generated',
    });
    const text = flowText(result.doc);
    mkdirSync(join(repo, 'flows/site/generated'), { recursive: true });
    writeFileSync(join(repo, 'flows/site/site.flow.yaml'), text);
    const gen = optionA.generate(parse(text) as FlowDocument, { source: 'site.flow.yaml' });
    if (!gen.ok) throw new Error(JSON.stringify(gen.findings));
    for (const f of gen.files) writeFileSync(join(repo, 'flows/site/generated', f.name), f.text);
    const vars = (out: string) =>
      JSON.stringify({ devices: ['edge'], out_dir: out, enable_secret: ENABLE });
    writeFileSync(join(dir, 'flow-vars.json'), vars('/work/flow'));
    writeFileSync(join(dir, 'check-vars.json'), vars('/work/check'));
    writeFileSync(
      join(dir, 'run.sh'),
      [
        '#!/bin/sh',
        'cd /work/repo',
        'export ANSIBLE_CONFIG=/work/repo/ansible.cfg ANSIBLE_HOST_PATTERN_MISMATCH=ignore ANSIBLE_LOCALHOST_WARNING=False',
        `ansible-playbook site.yml -e out_dir=/work/orig -e enable_secret=${ENABLE} > /work/orig.txt 2>&1; echo $? > /work/orig.rc`,
        'ansible-playbook flows/site/generated/site.yml -e @/work/flow-vars.json > /work/flow.txt 2>&1; echo $? > /work/flow.rc',
        'ansible-playbook flows/site/generated/site.yml --check -e @/work/check-vars.json > /work/check.txt 2>&1; echo $? > /work/check.rc',
      ].join('\n'),
    );
    execFileSync('docker', ['run', '--rm', '-v', `${dir}:/work`, image, 'sh', '/work/run.sh'], {
      stdio: 'pipe',
      timeout: 600_000,
    });
  }, 660_000);

  afterAll(() => {
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  it('runs for real like site.yml: the same files, nobody failed', () => {
    const rc = (name: string) => Number(readFileSync(join(dir, `${name}.rc`), 'utf8'));
    const orig = readFileSync(join(dir, 'orig.txt'), 'utf8');
    expect(rc('orig'), orig).toBe(0);
    expect(rc('flow'), readFileSync(join(dir, 'flow.txt'), 'utf8')).toBe(0);
    const files = tree(join(dir, 'orig'));
    expect(Object.keys(files).length).toBeGreaterThan(40);
    expect(tree(join(dir, 'flow'))).toEqual(files);
    expect(files['sw-edge-04/rollback.txt']).toBe('rolled back\n');
  });

  it('runs as a skeleton: every host gets through, the canary by the rescue, nothing written', () => {
    const out = readFileSync(join(dir, 'check.txt'), 'utf8');
    expect(Number(readFileSync(join(dir, 'check.rc'), 'utf8')), out).toBe(0);
    expect(notOk(out)).toEqual([]);
    // The rescue step's play ran for the canary switch only.
    const rescue = out.split('PLAY [').find((s) => s.startsWith('[record-the-rollback]')) ?? '';
    expect(rescue).toContain('sw-edge-04');
    expect(rescue).not.toContain('sw-edge-01');
    // Only the report folders (check_mode: false); no file is written in check mode.
    expect(Object.keys(tree(join(dir, 'check')))).toEqual([]);
  });
});

// The parts of a playbook an import once changed: free-form texts, handlers of handlers, inherited
// environment and module_defaults, nested blocks without a name.
describe.each(IMAGES)('a playbook whose texts must stay as they are on %s', (image) => {
  let dir = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'afd-faithful-'));
    const repo = join(dir, 'repo');
    cpSync(join(__dirname, '../fixtures/import/faithful'), repo, { recursive: true });
    const read = await readPlaybook(fsSource(repo), 'site.yml');
    if (!read.playbook) throw new Error(read.notes.join('\n'));
    const result = importPlaybook(read.playbook, {
      key: 'site',
      newId: createIdFactory(),
      generatedDir: 'flows/site/generated',
    });
    const text = flowText(result.doc);
    mkdirSync(join(repo, 'flows/site/generated'), { recursive: true });
    const gen = optionA.generate(parse(text) as FlowDocument, { source: 'site.flow.yaml' });
    if (!gen.ok) throw new Error(JSON.stringify(gen.findings));
    for (const f of gen.files) writeFileSync(join(repo, 'flows/site/generated', f.name), f.text);
    // A run gives the inputs their defaults, as the launcher does.
    const given = Object.entries(result.doc.flow.inputs ?? {}).map(([k, f]) => [k, f.default]);
    writeFileSync(
      join(dir, 'flow-vars.json'),
      JSON.stringify({ ...Object.fromEntries(given), out_dir: '/work/flow' }),
    );
    writeFileSync(
      join(dir, 'run.sh'),
      [
        '#!/bin/sh',
        'cd /work/repo',
        'export ANSIBLE_CONFIG=/work/repo/ansible.cfg ANSIBLE_LOCALHOST_WARNING=False',
        'ansible-playbook site.yml -e out_dir=/work/orig > /work/orig.txt 2>&1; echo $? > /work/orig.rc',
        'ansible-playbook flows/site/generated/site.yml -e @/work/flow-vars.json > /work/flow.txt 2>&1; echo $? > /work/flow.rc',
        "sed -i 's#/work/flow#/work/orig#g' /work/flow/*/log",
      ].join('\n'),
    );
    execFileSync('docker', ['run', '--rm', '-v', `${dir}:/work`, image, 'sh', '/work/run.sh'], {
      stdio: 'pipe',
      timeout: 600_000,
    });
  }, 660_000);

  afterAll(() => {
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  it('writes the same on every host, and ends the same', () => {
    const files = tree(join(dir, 'orig'));
    expect(Object.keys(files)).toHaveLength(9);
    expect(files['sw-edge-01/log']).toContain('validated\nrestarted\n');
    expect(tree(join(dir, 'flow'))).toEqual(files);
    expect(readFileSync(join(dir, 'flow.rc'), 'utf8')).toBe('0\n');
    expect(readFileSync(join(dir, 'orig.rc'), 'utf8')).toBe('0\n');
  });
});

// Round 2 of 2.0: patterns whose flow did something else without a word (R2T5-6, -10, -12), and
// texts that reach a step through a Jinja expression (R2T5-13), each next to ansible-playbook.
const TEXTS: Record<string, string> = {
  path: 'C:\\temp\\new',
  folder: 'C:\\temp\\',
  quote: "Don't touch",
  both: `say "it's" \\"now\\"`,
  regex: '^mtu\\s+\\d+$',
  braces: 'a {% b %} }} {# c',
  lines: 'one\ntwo\r\nthree\\',
  unicode: 'Zürich ☃ \\u0041',
  empty: '',
};
const log = (what: string) =>
  `ansible.builtin.shell: echo "${what}" >> {{ logs }}/{{ inventory_hostname }}`;
const PATTERNS = `- name: Patterns
  hosts: all
  gather_facts: false
  handlers:
    - name: restart web
      ${log('RESTARTED')}
  tasks:
    - name: Change
      block:
        - name: Write
          ${log('configured')}
          notify: restart web
        - name: Test it
          ansible.builtin.command: test {{ inventory_hostname }} != h1
      rescue:
        - name: Put the old one back
          ${log('old')}
        - name: Restart now
          ansible.builtin.meta: flush_handlers
    - name: Install the keys
      ${log('key {{ item | basename }}')}
      with_fileglob: files/keys/*.pub
    - name: The settings of the host
      ansible.builtin.include_vars: "{{ item }}"
      with_first_found: ["{{ inventory_hostname }}.yml", default.yml]
    - name: Say them
      ${log('site {{ site }}')}
    - name: By import
      ansible.builtin.import_tasks: more.yml
      notify: restart web
    - name: By one host
      ansible.builtin.include_tasks: more.yml
      run_once: true
`;

describe.each(IMAGES)('playbook patterns and texts on %s', (image) => {
  let dir = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'afd-patterns-'));
    const put = (path: string, text: string) => {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    put('site.yml', PATTERNS);
    put('more.yml', `- name: More\n  ${log('more')}\n`);
    put('files/keys/a.pub', 'a\n');
    put('files/keys/b.pub', 'b\n');
    put('vars/h1.yml', 'site: first\n');
    put('vars/default.yml', 'site: other\n');
    put('hosts', 'h1\nh2\nh3\n[all:vars]\nansible_connection=local\n');
    const read = await readPlaybook(fsSource(dir), 'site.yml');
    if (!read.playbook) throw new Error(read.notes.join('\n'));
    const { doc } = importPlaybook(read.playbook, {
      key: 'site',
      newId: createIdFactory(),
      generatedDir: 'flows/site/generated',
    });
    // The step inside reads each text as an input of its subflow, whose default it is.
    const id = createIdFactory();
    const [start, sub, step, done] = [id(), id(), id(), id()] as [string, string, string, string];
    const field = (from?: string) =>
      Object.fromEntries(
        Object.entries(TEXTS).map(([k, v]) => [
          k,
          from ? { type: 'string', from: `${from}.${k}` } : { type: 'string', default: v },
        ]),
      );
    const texts = {
      ...doc,
      flow: { ...doc.flow, id: id(), key: 'texts', inputs: { devices: doc.flow.inputs?.devices } },
      nodes: [
        { id: start, key: 'start', type: 'start', title: 'Start' },
        {
          id: sub,
          key: 'group',
          type: 'subflow',
          title: 'Group',
          inputs: field(),
          subflow: {
            nodes: [
              {
                id: step,
                key: 'show',
                type: 'task',
                title: 'Show',
                inputs: field('group'),
                impl: {
                  kind: 'module',
                  ref: 'ansible.builtin.copy',
                  params: {
                    dest: '{{ logs }}/texts.json',
                    content: `{{ {${Object.keys(TEXTS)
                      .map((k) => `'${k}': ${k}`)
                      .join(', ')}} | to_json }}`,
                  },
                  keywords: { run_once: true },
                },
              },
            ],
            edges: [],
            boundary: { in: step, outputs: { ok_hosts: [{ node: step, port: 'ok_hosts' }] } },
          },
        },
        { id: done, key: 'done', type: 'end', title: 'Done', outcome: 'success' },
      ],
      edges: [
        { id: id(), from: { node: start, port: 'ok_hosts' }, to: { node: sub, port: 'in' } },
        { id: id(), from: { node: sub, port: 'ok_hosts' }, to: { node: done, port: 'in' } },
      ],
    } as unknown as FlowDocument;
    for (const flow of [doc, texts]) {
      const gen = optionA.generate(parse(flowText(flow)) as FlowDocument, {
        source: 'x.flow.yaml',
      });
      if (!gen.ok) throw new Error(JSON.stringify(gen.findings));
      for (const f of gen.files) put(`flows/${flow.flow.key}/generated/${f.name}`, f.text);
    }
    const play = (book: string, out: string) =>
      `mkdir -p /work/${out}; chmod 777 /work/${out}; ansible-playbook -i hosts ${book} -e '{"devices":["all"],"logs":"/work/${out}"}' > /work/${out}.txt 2>&1`;
    put(
      'run.sh',
      [
        'cd /work',
        'export ANSIBLE_HOST_PATTERN_MISMATCH=ignore ANSIBLE_LOCALHOST_WARNING=False',
        play('site.yml', 'orig'),
        play('flows/site/generated/site.yml', 'flow'),
        play('flows/texts/generated/texts.yml', 'texts'),
        'true',
      ].join('\n'),
    );
    execFileSync('docker', ['run', '--rm', '-v', `${dir}:/work`, image, 'sh', '/work/run.sh'], {
      stdio: 'pipe',
      timeout: 600_000,
    });
  }, 660_000);

  afterAll(() => {
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  it('every host does what the playbook does, in its order', () => {
    const orig = tree(join(dir, 'orig'));
    // A glob gives its files in the order of the folder: any order is right.
    const lines = (t: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(t).map(([h, s]) => [
          h,
          s.replace(/(key .*\n)+/, (k) => [...k.split('\n')].sort().join()),
        ]),
      );
    expect(orig.h1?.match(/RESTARTED/g)).toHaveLength(2);
    expect(orig.h2).toContain('site other');
    expect(lines(tree(join(dir, 'flow')))).toEqual(lines(orig));
  });

  it('a text arrives as it is written', () => {
    const said = readFileSync(join(dir, 'texts.txt'), 'utf8');
    expect(JSON.parse(tree(join(dir, 'texts'))['texts.json'] ?? 'null'), said).toEqual(TEXTS);
  });
});
