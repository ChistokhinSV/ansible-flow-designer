// AFD-291: a relative file a step reads (template src, copy src, a script, a vars file) is the
// repository's: the generator writes it from {{ afd_repo_root }}, which the generated play sets,
// and the host warns when the file is not in the repository.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { optionA } from '../../../src/core/engine/optionA';
import { parseFlow } from '../../../src/core/flow/document';
import { localFileOf, rootedParams } from '../../../src/core/flow/localFiles';
import { stepTemplates } from '../../../src/core/inventory/fileReads';
import { repoFileFindings } from '../../../src/node/repoFiles';

describe('files a step reads from the repository', () => {
  it('names a relative, untemplated path of a file-reading module only', () => {
    expect(localFileOf('ansible.builtin.template', { src: 'templates/motd.j2' })).toEqual({
      param: 'src',
      path: 'templates/motd.j2',
    });
    expect(localFileOf('copy', { src: './files/hello.txt', dest: '/x' })?.path).toBe(
      'files/hello.txt',
    );
    expect(localFileOf('ansible.builtin.script', { cmd: 'scripts/check.sh --fast' })).toEqual({
      param: 'cmd',
      path: 'scripts/check.sh',
    });
    expect(localFileOf('include_vars', { file: 'vars/site.yml' })?.path).toBe('vars/site.yml');
    // Not a repository file: absolute, templated, remote, another module.
    expect(localFileOf('template', { src: '/etc/motd.j2' })).toBeUndefined();
    expect(localFileOf('template', { src: '{{ afd_repo_root }}/t.j2' })).toBeUndefined();
    expect(localFileOf('copy', { src: 'a.txt', remote_src: true })).toBeUndefined();
    expect(localFileOf('copy', { content: 'x', dest: '/x' })).toBeUndefined();
    expect(localFileOf('ansible.builtin.debug', { msg: 'templates/x' })).toBeUndefined();
  });

  it('writes it from afd_repo_root, keeping a script its arguments', () => {
    expect(rootedParams('template', { src: 'templates/motd.j2', dest: '/etc/motd' })).toEqual({
      src: '{{ afd_repo_root }}/templates/motd.j2',
      dest: '/etc/motd',
    });
    expect(rootedParams('script', { cmd: 'scripts/check.sh --fast' })).toEqual({
      cmd: '{{ afd_repo_root }}/scripts/check.sh --fast',
    });
    const absolute = { src: '/etc/motd.j2' };
    expect(rootedParams('template', absolute)).toBe(absolute);
  });

  // The network action plugin looks for a relative src beside the play, which is in generated/.
  it.each([
    'cisco.ios.ios_config',
    'cisco.nxos.nxos_config',
    'arista.eos.eos_config',
    'junipernetworks.junos.junos_config',
    'cisco.iosxr.iosxr_config',
    'ios_config',
  ])('the src of %s is a repository file too', (module) => {
    expect(rootedParams(module, { src: './files/x.j2', backup: true })).toEqual({
      src: '{{ afd_repo_root }}/files/x.j2',
      backup: true,
    });
    const asWritten = [
      { src: '/srv/x.cfg' },
      { src: 'flash:x.cfg' },
      { src: '{{ inventory_hostname }}.cfg' },
      { lines: ['hostname a'] },
      { replace_src: 'x.cfg' },
    ];
    for (const params of asWritten) expect(rootedParams(module, params)).toBe(params);
  });

  // Ansible 2.19 and 2.21 look for these beside the play too, and do not find them.
  it.each([
    ['template', 'src'],
    ['copy', 'src'],
    ['unarchive', 'src'],
    ['include_vars', 'file'],
    ['script', 'cmd'],
    ['cisco.ios.ios_config', 'src'],
    ['ansible.netcommon.net_put', 'src'],
  ])('%s: a template after a folder is from the root, one in front is not', (module, param) => {
    const at = (path: string) =>
      (rootedParams(module, { [param]: path }) as Record<string, unknown>)[param];
    const root = '{{ afd_repo_root }}/';
    for (const path of [
      'configs/{{ inventory_hostname }}.cfg',
      'configs/{{ site }}/{{ inventory_hostname }}.cfg',
      'configs/core-{% if spare %}b{% else %}a{% endif %}.cfg',
    ]) {
      expect(at(path)).toBe(root + path);
      expect(at(`./${path}`)).toBe(root + path);
      expect(localFileOf(module, { [param]: path })?.folder).toBe('configs');
    }
    for (const path of [
      '{{ folder }}/a.cfg',
      '{{ inventory_hostname }}.cfg',
      '{{ afd_repo_root }}/configs/{{ inventory_hostname }}.cfg',
      'core-{{ inventory_hostname }}.cfg',
      '/srv/{{ inventory_hostname }}.cfg',
    ])
      expect(at(path)).toBe(path);
  });

  // AFD-560: found from generated/ by Ansible 2.19 and 2.21; from the root it is another file.
  it('a path that climbs is left as written where the generated code always had it so', () => {
    for (const [module, param] of [
      ['template', 'src'],
      ['copy', 'src'],
      ['include_vars', 'file'],
      ['script', 'cmd'],
      ['cisco.ios.ios_config', 'src'],
    ] as const) {
      const params = { [param]: '../../../configs/{{ inventory_hostname }}.cfg' };
      expect(rootedParams(module, params)).toBe(params);
    }
    for (const module of ['cisco.ios.ios_config', 'net_put']) {
      const params = { src: '../../../configs/r1.cfg' };
      expect(rootedParams(module, params)).toBe(params);
    }
    // Always from the root before: a folder beside the repository.
    expect(rootedParams('template', { src: '../common/motd.j2' })).toEqual({
      src: '{{ afd_repo_root }}/../common/motd.j2',
    });
  });

  it('a script keeps its arguments, net_put the name on the device, with a template too', () => {
    expect(rootedParams('script', { cmd: 'scripts/{{ os }}.sh --to {{ x }}' })).toEqual({
      cmd: '{{ afd_repo_root }}/scripts/{{ os }}.sh --to {{ x }}',
    });
    expect(rootedParams('net_put', { src: 'images/{{ image }}' })).toEqual({
      src: '{{ afd_repo_root }}/images/{{ image }}',
      dest: 'images/{{ image }}',
    });
    // Not a file whose text can be read: which one it is, the run says.
    const impl = { kind: 'module', ref: 'template', params: { src: 'templates/{{ x }}.j2' } };
    expect(stepTemplates({ impl } as never)).toEqual([]);
  });

  it('net_put keeps the name the file gets on the device; net_get names a file there', () => {
    const src = '{{ afd_repo_root }}/images/a.bin';
    expect(rootedParams('ansible.netcommon.net_put', { src: 'images/a.bin' })).toEqual({
      src,
      dest: 'images/a.bin',
    });
    expect(rootedParams('net_put', { src: 'images/a.bin', dest: 'flash:/a' })).toEqual({
      src,
      dest: 'flash:/a',
    });
    expect(localFileOf('ansible.netcommon.net_get', { src: 'images/a.bin' })).toBeUndefined();
  });

  it('the generated play sets afd_repo_root and the task reads the file from it', () => {
    const text = `schema_version: 2
flow:
  id: 01M6GPM95NZM7QW2BDFB073CNN
  key: motd
  name: MOTD
  version: 1
  inputs:
    devices: {type: host_list, required: true, targets: true}
nodes:
- {id: 01M6GPM95RHBYFR7H44Z8GD2HB, key: start, type: start, title: Start}
- {id: 01M6GPM95RHBYFR7H44Z8GD2HC, key: done, type: end, title: Done, outcome: success}
- id: 01M6GPM979RJPCDJ0XFF22GBSV
  key: motd
  type: task
  title: Write the MOTD
  status: implemented
  impl: {kind: module, ref: ansible.builtin.template, params: {src: templates/motd.j2, dest: /etc/motd}}
edges:
- {id: 01M6GPM95RHBYFR7H44Z8GD2HD, from: {node: 01M6GPM95RHBYFR7H44Z8GD2HB, port: ok_hosts}, to: {node: 01M6GPM979RJPCDJ0XFF22GBSV, port: in}}
- {id: 01M6GPM97W4B2AMEW6HFHXRBCG, from: {node: 01M6GPM979RJPCDJ0XFF22GBSV, port: ok_hosts}, to: {node: 01M6GPM95RHBYFR7H44Z8GD2HC, port: in}}
`;
    for (const [module, file] of [
      ['ansible.builtin.template', 'motd'],
      ['cisco.ios.ios_config', 'motd'],
      ['ansible.builtin.template', '{{ inventory_hostname }}'],
      ['cisco.ios.ios_config', '{{ inventory_hostname }}'],
    ] as const) {
      const doc = parseFlow(
        text
          .replace('ansible.builtin.template', module)
          .replace('templates/motd.j2', `"templates/${file}.j2"`),
      ).doc;
      if (!doc) throw new Error('does not parse');
      const out = optionA
        .generate(doc, { source: 'motd.flow.yaml' })
        .files.map((f) => f.text)
        .join('\n');
      expect(out).toContain(`src: "{{ afd_repo_root }}/templates/${file}.j2"`);
      expect(out).toContain(
        'afd_repo_root: "{{ (playbook_dir ~ \'/../../..\') | ansible.builtin.realpath }}"',
      );
    }
  });
});

describe('a missing repository file is a warning', () => {
  const root = mkdtempSync(join(tmpdir(), 'afd-localfiles-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('warns for a relative or rooted path that is not there; not for one that is', () => {
    mkdirSync(join(root, 'templates'));
    writeFileSync(join(root, 'templates', 'motd.j2'), 'x\n');
    const node = (key: string, ref: string, params: Record<string, unknown>) =>
      `- id: 01M6GPM979RJPCDJ0XFF22G${key}
  key: s-${key.toLowerCase()}
  type: task
  title: Step ${key}
  impl: {kind: module, ref: ${ref}, params: ${JSON.stringify(params)}}`;
    const text = `schema_version: 2
flow: {id: 01M6GPM95NZM7QW2BDFB073CNN, key: f, name: F, version: 1}
nodes:
${node('BSA', 'template', { src: 'templates/motd.j2', dest: '/x' })}
${node('BSB', 'template', { src: 'templates/gone.j2', dest: '/x' })}
${node('BSC', 'copy', { src: '{{ afd_repo_root }}/files/gone.txt', dest: '/x' })}
${node('BSD', 'copy', { src: 'gone.txt', dest: '/x', remote_src: true })}
edges: []
`;
    const doc = parseFlow(text).doc;
    if (!doc) throw new Error('does not parse');
    const found = repoFileFindings(doc, root);
    expect(found.map((f) => [f.code, f.message])).toEqual([
      [
        'binding-file-missing',
        '"Step BSB" reads templates/gone.j2, which is not in the repository: a relative path is from the repository root when the flow runs',
      ],
      [
        'binding-file-missing',
        '"Step BSC" reads files/gone.txt, which is not in the repository: a relative path is from the repository root when the flow runs',
      ],
    ]);
    expect(repoFileFindings(doc)).toEqual([]);
  });

  it('names the src of a network module, and where a file in templates/ is', () => {
    mkdirSync(join(root, 'templates'), { recursive: true });
    writeFileSync(join(root, 'templates', 'motd.j2'), 'x\n');
    const found = (src: string) => {
      const doc = parseFlow(`schema_version: 2
flow: {id: 01M6GPM95NZM7QW2BDFB073CNN, key: f, name: F, version: 1}
nodes:
- {id: 01M6GPM979RJPCDJ0XFF22GBSA, key: push, type: task, title: Push,
  impl: {kind: module, ref: cisco.nxos.nxos_config, params: {src: "${src}"}}}
edges: []
`).doc;
      if (!doc) throw new Error('does not parse');
      return repoFileFindings(doc, root).map((f) => [f.code, f.fix]);
    };
    expect(found('templates/motd.j2')).toEqual([]);
    expect(found('{{ afd_repo_root }}/files/gone.j2')).toEqual([
      ['binding-file-missing', undefined],
    ]);
    expect(found('motd.j2')).toEqual([
      ['binding-file-missing', 'Write the path from the repository root: templates/motd.j2.'],
    ]);
    // With a template in it only its folder is known.
    mkdirSync(join(root, 'templates', 'edge'), { recursive: true });
    expect(found('templates/{{ inventory_hostname }}.j2')).toEqual([]);
    expect(found('{{ afd_repo_root }}/templates/{{ inventory_hostname }}.j2')).toEqual([]);
    expect(found('{{ folder }}/x.j2')).toEqual([]);
    expect(found('configs/{{ inventory_hostname }}.cfg')).toEqual([
      ['binding-file-missing', undefined],
    ]);
    expect(found('{{ afd_repo_root }}/configs/{{ inventory_hostname }}.cfg')).toHaveLength(1);
    expect(found('edge/{{ inventory_hostname }}.j2')).toEqual([
      [
        'binding-file-missing',
        'Write the path from the repository root: templates/edge/{{ inventory_hostname }}.j2.',
      ],
    ]);
  });

  it('AFD-560: says when a path that climbs leads nowhere', () => {
    const top = mkdtempSync(join(tmpdir(), 'afd-climb-'));
    try {
      const at = join(top, 'repo');
      for (const path of ['repo/configs/fw-01.cfg', 'common/motd.j2']) {
        mkdirSync(join(top, path, '..'), { recursive: true });
        writeFileSync(join(top, path), 'x');
      }
      const said = (ref: string, src: string, flow?: string) => {
        const doc = parseFlow(`schema_version: 2
flow: {id: 01M6GPM95NZM7QW2BDFB073CNN, key: f, name: F, version: 1}
nodes:
- {id: 01M6GPM979RJPCDJ0XFF22GBSA, key: push, type: task, title: Push,
  impl: {kind: module, ref: ${ref}, params: {src: "${src}"}}}
edges: []
`).doc;
        if (!doc) throw new Error('does not parse');
        return repoFileFindings(doc, at, flow).map((f) => [f.message, f.fix]);
      };
      const each = 'configs/{{ inventory_hostname }}.cfg';
      expect(said('template', `../../../${each}`)).toEqual([]);
      expect(said('ios_config', '../../../configs/fw-01.cfg')).toEqual([]);
      expect(said('template', '../common/motd.j2')).toEqual([]);
      expect(said('template', `{{ afd_repo_root }}/../common/{{ x }}.j2`)).toEqual([]);
      // Generated code one folder deeper.
      expect(said('template', `../../../${each}`, join(at, 'a', 'flows', 'f'))).toEqual([
        [
          `"Push" reads ../../../${each}, but the folder ../../../configs is not there: this path is taken from the folder of the generated code when the flow runs`,
          `Write the path from the repository root: ${each}.`,
        ],
      ]);
      expect(said('copy', '../../../configs/fw-01.cfg')).toEqual([
        [
          '"Push" reads ../../../configs/fw-01.cfg, which is not there: this path is from the repository root when the flow runs',
          'Write the path from the repository root: configs/fw-01.cfg.',
        ],
      ]);
      expect(said('copy', '../gone.cfg')).toHaveLength(1);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });

  it('says when a network step sends another file than the code generated before', () => {
    const both = mkdtempSync(join(tmpdir(), 'afd-both-'));
    try {
      const put = (path: string, text: string) => {
        mkdirSync(join(both, path, '..'), { recursive: true });
        writeFileSync(join(both, path), text);
      };
      put('base.cfg', 'new\n');
      put('templates/base.cfg', 'old\n');
      put('same.cfg', 'x\n');
      put('templates/same.cfg', 'x\n');
      put('configs/fw-01.cfg', 'x\n');
      put('templates/configs/fw-01.cfg', 'x\n');
      const said = (src: string, ref = 'cisco.ios.ios_config') => {
        const doc = parseFlow(`schema_version: 2
flow: {id: 01M6GPM95NZM7QW2BDFB073CNN, key: f, name: F, version: 1}
nodes:
- {id: 01M6GPM979RJPCDJ0XFF22GBSA, key: push, type: task, title: Push,
  impl: {kind: module, ref: ${ref}, params: {src: "${src}"}}}
edges: []
`).doc;
        if (!doc) throw new Error('does not parse');
        return repoFileFindings(doc, both).map((f) => `${f.code}: ${f.message} | ${f.fix}`);
      };
      const each = 'configs/{{ inventory_hostname }}.cfg';
      expect(said('base.cfg')).toEqual([
        'binding-file-in-templates: "Push" now sends base.cfg. A run of code generated before sent templates/base.cfg, and the two files differ | Write templates/base.cfg to keep the file sent before, or {{ afd_repo_root }}/base.cfg to send this one without the warning.',
      ]);
      expect(said('base.cfg', 'ansible.netcommon.net_put')).toHaveLength(1);
      expect(said(each)).toEqual([
        `binding-file-in-templates: "Push" now reads ${each} from the folder configs at the repository root. A run of code generated before took it from templates/configs when the file was there. Both folders exist | Write templates/${each} to keep the file sent before, or {{ afd_repo_root }}/${each} to send this one without the warning.`,
      ]);
      // The same bytes, a choice already written, another module.
      expect(said('same.cfg')).toEqual([]);
      for (const src of ['base.cfg', each]) {
        expect(said(`templates/${src}`)).toEqual([]);
        expect(said(`{{ afd_repo_root }}/${src}`)).toEqual([]);
        expect(said(src, 'template')).toEqual([]);
      }
    } finally {
      rmSync(both, { recursive: true, force: true });
    }
  });

  // AFD-416: a playbook binding's playbook and a script step's script are repository files too.
  it('warns for a missing playbook and script; not for ones that are there', () => {
    mkdirSync(join(root, 'playbooks'), { recursive: true });
    writeFileSync(join(root, 'playbooks', 'site.yml'), '- hosts: all\n');
    const step = (key: string, impl: string) => `- id: 01M6GPM979RJPCDJ0XFF22G${key}
  key: s-${key.toLowerCase()}
  type: task
  title: Step ${key}
  impl: ${impl}`;
    const text = `schema_version: 2
flow: {id: 01M6GPM95NZM7QW2BDFB073CNN, key: f, name: F, version: 1}
nodes:
${step('BPA', '{kind: playbook, ref: playbooks/site.yml}')}
${step('BPB', '{kind: playbook, ref: ./playbooks/gone.yml}')}
${step('BPC', '{kind: script, ref: scripts/gone.py}')}
edges: []
`;
    const doc = parseFlow(text).doc;
    if (!doc) throw new Error('does not parse');
    expect(repoFileFindings(doc, root).map((f) => f.message)).toEqual([
      '"Step BPB" reads playbooks/gone.yml, which is not in the repository: a relative path is from the repository root when the flow runs',
      '"Step BPC" reads scripts/gone.py, which is not in the repository: a relative path is from the repository root when the flow runs',
    ]);
    // AFD-418: the script's fix gives a script path as its example, not a template's.
    expect(repoFileFindings(doc, root).map((f) => f.fix)).toEqual([
      undefined,
      'Write the path from the repository root (scripts/check.py), or add it there.',
    ]);
  });
});
