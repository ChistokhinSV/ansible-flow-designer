// AFD-275: a script step runs a repository script through Ansible: on the targets with `script`,
// on the controller with `command`; inputs go in as JSON, outputs come from the JSON it prints.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { checklist } from '../../../src/core/catalog/draft';
import { bindingTask } from '../../../src/core/engine/binding';
import { optionA } from '../../../src/core/engine/optionA';
import { CommandError, planCommand } from '../../../src/core/flow/commands';
import { parseFlow } from '../../../src/core/flow/document';
import { createIdFactory } from '../../../src/core/flow/ids';
import { buildModel } from '../../../src/core/flow/model';
import { createSchemaValidator } from '../../../src/core/flow/schema';
import type { FlowDocument, FlowNode, ImplBinding } from '../../../src/core/flow/types';
import { validateFlow } from '../../../src/core/flow/validate';
import { subLine } from '../../../src/core/view/nodeFace';
import { repoFileFindings } from '../../../src/node/repoFiles';

const STEP = '01M6GPM979RJPCDJ0XFF22GBSV';

const flowWith = (impl: string, format = 2) => `schema_version: ${format}
flow:
  id: 01M6GPM95NZM7QW2BDFB073CNN
  key: inv
  name: Inventory check
  version: 1
  inputs:
    devices: {type: host_list, required: true, targets: true}
    site: {type: string, default: lab}
nodes:
- {id: 01M6GPM95RHBYFR7H44Z8GD2HB, key: start, type: start, title: Start}
- {id: 01M6GPM95RHBYFR7H44Z8GD2HC, key: done, type: end, title: Done, outcome: success}
- id: ${STEP}
  key: collect
  type: task
  title: Collect facts
  inputs:
    site: {type: string, from: flow.site}
  outputs:
    serial: {type: string}
    result: {type: dict, from: impl.register}
${impl ? `  impl: ${impl}\n` : ''}edges:
- {id: 01M6GPM95RHBYFR7H44Z8GD2HD, from: {node: 01M6GPM95RHBYFR7H44Z8GD2HB, port: ok_hosts}, to: {node: ${STEP}, port: in}}
- {id: 01M6GPM97W4B2AMEW6HFHXRBCG, from: {node: ${STEP}, port: ok_hosts}, to: {node: 01M6GPM95RHBYFR7H44Z8GD2HC, port: in}}
`;

const docOf = (text: string): FlowDocument => {
  const doc = parseFlow(text).doc;
  if (!doc) throw new Error('does not parse');
  return doc;
};
const stepOf = (text: string): FlowNode =>
  docOf(text).nodes.find((n) => n.key === 'collect') as FlowNode;

/** The plays of the generated playbook, parsed. */
function plays(text: string): Record<string, unknown>[] {
  const result = optionA.generate(docOf(text), { source: 'inv.flow.yaml' });
  expect(result.ok, JSON.stringify(result.findings)).toBe(true);
  return parse(result.files[0]?.text ?? '') as Record<string, unknown>[];
}

/** Every task of the step's play, blocks flattened. */
function stepTasks(text: string): Record<string, unknown>[] {
  const play = plays(text).find((p) => String(p.name).startsWith('[collect]'));
  const out: Record<string, unknown>[] = [];
  const walk = (list: unknown) => {
    for (const t of (list as Record<string, unknown>[]) ?? []) {
      if (t.block) walk(t.block);
      else out.push(t);
    }
  };
  walk(play?.tasks);
  return out;
}

// The JSON starts the value: no space before it (AFD-416).
const INPUT_JSON = "{{ {'site': site | default(none)} | to_json }}";
const CHECK_MODE = "{{ ansible_check_mode | ternary('true', 'false') }}";

describe('script step code', () => {
  // AFD-469: Ansible fails only the host a run_once task ran on; the others left the block without
  // its rescue and reached no end. The task now ignores its error and a task after it fails every
  // host on the shared result, so all of them take failed_hosts.
  it('run once: the failure of the one run fails every host, unless errors are ignored', () => {
    for (const impl of [
      '{kind: script, ref: scripts/collect.py, params: {run_on: controller}, keywords: {run_once: true}}',
      '{kind: module, ref: ansible.builtin.command, params: {cmd: "true"}, keywords: {run_once: true}}',
    ]) {
      const tasks = stepTasks(flowWith(impl));
      const at = tasks.findIndex((t) => t.name === '[collect] Collect facts');
      expect(tasks[at]?.run_once, impl).toBe(true);
      expect(tasks[at]?.ignore_errors, impl).toBe(true);
      expect(tasks[at + 1], impl).toEqual({
        name: '[collect] the run-once result fails every host',
        'ansible.builtin.debug': {
          msg: "{{ collect_result.msg | default('The step failed') }}{{ (': ' ~ collect_result.stderr) if (collect_result.stderr | default('')) else '' }}",
        },
        failed_when: 'collect_result is failed',
      });
    }
    const ignored = stepTasks(
      flowWith(
        '{kind: script, ref: scripts/collect.py, params: {run_on: controller}, keywords: {run_once: true, ignore_errors: true}}',
      ),
    );
    expect(ignored.some((t) => String(t.name).includes('run-once result'))).toBe(false);
    const each = stepTasks(flowWith('{kind: script, ref: scripts/collect.py}'));
    expect(each.find((t) => t.name === '[collect] Collect facts')?.ignore_errors).toBeUndefined();
  });

  // AFD-560: `stdin:` alone failed the task when the script ended without reading it.
  const FEED = `sh -c 'AFD_INPUT=$(cat); export AFD_INPUT; printf "%s\\n" "\${AFD_INPUT-}" 2>/dev/null | "$@"' sh`;

  it('on the controller: command, delegated to localhost, inputs on stdin and in AFD_INPUT', () => {
    const tasks = stepTasks(
      flowWith(
        '{kind: script, ref: ./scripts/collect.py, params: {run_on: controller, args: "--site {{ site }}"}}',
      ),
    );
    expect(tasks.find((t) => t.name === '[collect] Collect facts')).toEqual({
      name: '[collect] Collect facts',
      'ansible.builtin.command': {
        cmd: `${FEED} {{ ansible_playbook_python }} '{{ afd_repo_root }}/scripts/collect.py' --site {{ site }}`,
        chdir: '{{ afd_repo_root }}',
        stdin: INPUT_JSON,
      },
      delegate_to: 'localhost',
      // Not the inputs: Ansible writes these into a command line.
      environment: { AFD_CHECK_MODE: CHECK_MODE },
      changed_when: false,
      register: 'collect_result',
      ignore_unreachable: true,
    });
    // An output without from is the key of its name in the printed JSON; one read from the
    // register is not copied.
    // AFD-416: a command skipped by creates is an ok result with "skipped, since … exists" on
    // stdout and no start time; its outputs stay unset. Text that is not one JSON object fails
    // the host with a message that says so.
    const printed =
      "collect_result is not skipped and (collect_result.start | default(none)) is not none and collect_result.stdout | default('') | trim | length > 0";
    const names = tasks.map((t) => String(t.name));
    expect(names.indexOf('[collect] check the script printed JSON')).toBe(
      names.indexOf('[collect] keep output serial') - 1,
    );
    expect(tasks.find((t) => t.name === '[collect] check the script printed JSON')?.when).toBe(
      `${printed} and not ((collect_result.stdout | trim).startswith('{') and (collect_result.stdout | trim).endswith('}') and (collect_result.stdout | trim) is not search('}[ \\t\\r]*\\n[ \\t\\r]*{'))`,
    );
    expect(tasks.filter((t) => String(t.name).includes('keep output'))).toEqual([
      {
        name: '[collect] keep output serial',
        'ansible.builtin.set_fact': {
          afd_collect__serial: "{{ (collect_result.stdout | from_json)['serial'] }}",
        },
        when: `${printed} and 'serial' in (collect_result.stdout | from_json)`,
      },
    ]);
  });

  it('on the targets: the script module, with its interpreter, creates and the keywords given', () => {
    const tasks = stepTasks(
      flowWith(
        '{kind: script, ref: scripts/collect.sh, params: {interpreter: bash, creates: /tmp/done}, keywords: {changed_when: "true", environment: {LANG: C}}}',
      ),
    );
    const run = tasks.find((t) => t.name === '[collect] Collect facts');
    expect(run?.['ansible.builtin.script']).toEqual({
      cmd: "'{{ afd_repo_root }}/scripts/collect.sh'",
      executable: "{{ afd_over_ssh | ternary(afd_hang_up, '') }}bash",
      creates: '/tmp/done',
    });
    expect(run?.changed_when).toBe('true');
    expect(run?.delegate_to).toBeUndefined();
    expect(run?.environment).toEqual({
      LANG: 'C',
      AFD_INPUT: INPUT_JSON,
      AFD_CHECK_MODE: CHECK_MODE,
    });
  });

  it('AFD-560: an environment written as a template or a list reaches the script', () => {
    const environment = (where: string, own: string) =>
      stepTasks(
        flowWith(
          `{kind: script, ref: scripts/collect.sh, params: {run_on: ${where}}, keywords: {environment: ${own}}}`,
        ),
      ).find((t) => t.name === '[collect] Collect facts')?.environment;
    // After the step's own: those names are the product's.
    const controller = { AFD_CHECK_MODE: CHECK_MODE };
    const targets = { AFD_INPUT: INPUT_JSON, AFD_CHECK_MODE: CHECK_MODE };
    for (const [where, ours] of [
      ['controller', controller],
      ['targets', targets],
    ] as const) {
      expect(environment(where, '"{{ proxy_env }}"')).toEqual(['{{ proxy_env }}', ours]);
      expect(environment(where, '["{{ proxy_env }}", {LANG: C}]')).toEqual([
        '{{ proxy_env }}',
        { LANG: 'C' },
        ours,
      ]);
      expect(environment(where, '{LANG: C}')).toEqual({ LANG: 'C', ...ours });
      expect(environment(where, 'null')).toEqual(ours);
    }
  });

  // AFD-492 (R1T8-10), AFD-503 (R1T6-15). Both run in test/engine/engine.test.ts too.
  it('on the targets: reads standard output alone, and runs a .py without a #! line', () => {
    const task = (impl: string) =>
      stepTasks(flowWith(impl)).find((t) => t.name === '[collect] Collect facts');
    const run = task('{kind: script, ref: scripts/collect.py}');
    // Over SSH a terminal mixes standard error into the output the JSON is read from. Without one
    // the script needs the watcher, or it goes on after the run was stopped (measured with sshd).
    const names = ['afd_over_ssh', 'afd_hang_up', 'ansible_ssh_use_tty'];
    expect(Object.keys((run?.vars ?? {}) as object)).toEqual(names);
    expect(run?.vars).toMatchObject({ ansible_ssh_use_tty: '{{ not afd_over_ssh }}' });
    const executable = (t: typeof run) =>
      (t?.['ansible.builtin.script'] as Record<string, string> | undefined)?.executable;
    const watcher = "{{ afd_over_ssh | ternary(afd_hang_up, '') }}";
    expect(executable(run)).toMatch(/^\{\{ afd_over_ssh .*startswith\('#!'\) else 'python3' \}\}$/);
    const own = task(
      '{kind: script, ref: scripts/collect.sh, keywords: {vars: {ansible_ssh_use_tty: true, x: 1}}}',
    );
    expect(own?.vars).toMatchObject({ ansible_ssh_use_tty: true, x: 1 });
    expect(executable(own)).toBe(watcher);
    // Where it is not known to work, the terminal stays: another become method, another host's
    // connection. A script on the controller has none.
    for (const more of [
      'keywords: {become_method: su}',
      'keywords: {delegate_to: jump-01}',
      'params: {run_on: controller}',
    ]) {
      const other = task(`{kind: script, ref: scripts/collect.sh, ${more}}`);
      expect(other?.vars, more).toBeUndefined();
      expect(executable(other), more).toBeUndefined();
    }
  });

  // Measured against a real sshd too: Stop, a killed ssh client and the step's timeout.
  it.skipIf(process.platform === 'win32')(
    'the watcher: the script ends with its input, and else keeps its output and exit code',
    async () => {
      const run = stepTasks(flowWith('{kind: script, ref: scripts/collect.sh}')).find(
        (t) => t.name === '[collect] Collect facts',
      );
      const hangUp = (run?.vars as Record<string, string> | undefined)?.afd_hang_up;
      const go = async (script: string, holdMs: number) => {
        // sshd gives each command a session of its own, so the signal reaches this group alone.
        const child = spawn('sh', ['-c', `${hangUp}sh -c '${script}'`], {
          detached: true,
        });
        const out = { stdout: '', stderr: '' };
        for (const k of ['stdout', 'stderr'] as const)
          child[k].on('data', (d) => {
            out[k] += String(d);
          });
        const end = setTimeout(() => child.stdin.end(), holdMs);
        const [code, signal] = await once(child, 'close');
        clearTimeout(end);
        child.stdin.destroy();
        return { ...out, code, signal };
      };
      expect(await go('echo note >&2; echo out; exit 4', 20_000)).toEqual({
        stdout: 'out\n',
        stderr: 'note\n',
        code: 4,
        signal: null,
      });
      const cut = await go('echo a; sleep 30; echo b', 500);
      expect(cut).toMatchObject({ stdout: 'a\n', code: null, signal: 'SIGHUP' });
    },
    15_000,
  );

  it('a timeout ends the script on the device too, without outputs (AFD-513)', () => {
    const task = (settings: string, impl = '{kind: script, ref: scripts/collect.sh}') =>
      stepTasks(
        flowWith(impl)
          .replace(/ {2}outputs:\n( {4}.*\n)+/, '')
          .replace('  impl:', `  settings: ${settings}\n  impl:`),
      ).find((t) => t.name === '[collect] Collect facts');
    const timed = task('{timeout: 30s, retries: 2}');
    expect(timed).toMatchObject({
      timeout: 30,
      retries: 2,
      vars: { ansible_ssh_use_tty: '{{ not afd_over_ssh }}' },
      'ansible.builtin.script': { executable: "{{ afd_over_ssh | ternary(afd_hang_up, '') }}" },
    });
    // Without a timeout it runs as it did, on a terminal.
    const plain = task('{retries: 2}');
    expect(plain?.vars).toBeUndefined();
    expect(plain?.['ansible.builtin.script']).not.toHaveProperty('executable');
  });

  it('sets afd_repo_root for the play, and a .sh on the controller runs with bash', () => {
    const text = flowWith('{kind: script, ref: tools/x.sh, params: {run_on: controller}}');
    const play = plays(text).find((p) => String(p.name).startsWith('[collect]'));
    expect((play?.vars as Record<string, unknown> | undefined)?.afd_repo_root).toBe(
      "{{ (playbook_dir ~ '/../../..') | ansible.builtin.realpath }}",
    );
    const step = stepOf(text);
    const task = bindingTask(step, step.impl as ImplBinding);
    expect((task['ansible.builtin.command'] as Record<string, unknown>).cmd).toBe(
      `${FEED} bash '{{ afd_repo_root }}/tools/x.sh'`,
    );
    // Without an interpreter the file itself.
    const own = stepOf(flowWith('{kind: script, ref: tools/x, params: {run_on: controller}}'));
    expect(bindingTask(own, own.impl as ImplBinding)['ansible.builtin.command']).toMatchObject({
      cmd: `${FEED} '{{ afd_repo_root }}/tools/x'`,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'a script that ends without reading its input is not cut off, however long that is (AFD-560)',
    () => {
      const step = stepOf(
        flowWith('{kind: script, ref: x.sh, params: {run_on: controller, interpreter: sh -c}}'),
      );
      const task = bindingTask(step, step.impl as ImplBinding);
      const { cmd } = task['ansible.builtin.command'] as Record<string, string>;
      const input = `{"a": "%s ${'x'.repeat(100_000)}"}`;
      const go = (script: string) =>
        spawnSync(
          'sh',
          ['-c', (cmd as string).replace("'{{ afd_repo_root }}/x.sh'", '"$SCRIPT"')],
          {
            env: { ...process.env, SCRIPT: script },
            input,
            encoding: 'utf8',
          },
        );
      expect(go('echo done; exit 4')).toMatchObject({ stdout: 'done\n', stderr: '', status: 4 });
      expect(go('cat')).toMatchObject({ stdout: `${input}\n`, status: 0 });
      expect(go('printf %s "$AFD_INPUT"')).toMatchObject({ stdout: input, status: 0 });
    },
  );

  it('leaves a flow without script steps as it was', () => {
    const text = optionA.generate(docOf(flowWith('{kind: module, ref: ansible.builtin.ping}')), {
      source: 'inv.flow.yaml',
    }).files[0]?.text;
    expect(text).not.toContain('AFD_INPUT');
    expect(text).not.toContain('from_json');
  });
});

describe('script step checks', () => {
  const codes = (text: string) =>
    validateFlow(docOf(text))
      .findings.filter((f) => f.code === 'script-binding')
      .map((f) => f.message);

  it('accepts a repository path and its params', () => {
    expect(
      codes(flowWith('{kind: script, ref: scripts/a.py, params: {run_on: controller}}')),
    ).toEqual([]);
    expect(createSchemaValidator()(docOf(flowWith('{kind: script, ref: scripts/a.py}')))).toEqual(
      [],
    );
  });

  it('says which timeouts leave the work going, and which settings do nothing (AFD-513)', () => {
    const found = (settings: string, impl: string) =>
      validateFlow(docOf(flowWith(impl).replace('  impl:', `  settings: ${settings}\n  impl:`)))
        .findings.filter((f) => ['timeout-goes-on', 'timing-not-applied'].includes(f.code))
        .map((f) => `${f.code} ${f.path?.at(-1)}`);
    const goesOn = ['timeout-goes-on timeout'];
    const script = (more: string) => `{kind: script, ref: scripts/a.sh${more}}`;
    for (const more of [
      ', keywords: {delegate_to: jump-01}',
      ', keywords: {become_method: su}',
      ', keywords: {connection: local}',
      ', params: {run_on: controller}',
    ])
      expect(found('{timeout: 30s, retries: 2}', script(more)), more).toEqual(goesOn);
    for (const more of ['', ', keywords: {become_method: sudo}'])
      expect(found('{timeout: 30s}', script(more)), more).toEqual([]);
    expect(found('{retries: 2}', script(', keywords: {become_method: su}'))).toEqual([]);

    const shell = (more: string) => `{kind: module, ref: ansible.builtin.shell, ${more}}`;
    expect(found('{timeout: 30s}', shell('params: {cmd: /opt/backup}'))).toEqual(goesOn);
    expect(found('{retries: 2}', shell('params: {cmd: /opt/backup}'))).toEqual([]);
    expect(found('{timeout: 30s}', shell('params: {cmd: timeout 20 /opt/backup}'))).toEqual([]);
    expect(
      found('{timeout: 30s}', shell('params: {cmd: /opt/backup}, keywords: {async: 20, poll: 5}')),
    ).toEqual([]);
    expect(
      found(
        '{timeout: 30s}',
        '{kind: module, ref: cisco.ios.ios_command, params: {commands: [x]}}',
      ),
    ).toEqual([]);

    expect(found('{timeout: 30s, retries: 2}', '{kind: playbook, ref: playbooks/a.yml}')).toEqual([
      'timing-not-applied timeout',
      'timing-not-applied retries',
    ]);
    expect(found('{timeout: 30s, retries: 2}', '{kind: role, ref: backup}')).toEqual([
      'timing-not-applied retries',
    ]);
  });

  it('refuses a path outside the repository, unknown params and a format 1 flow', () => {
    expect(codes(flowWith('{kind: script, ref: /usr/local/bin/a.py}'))[0]).toContain(
      'relative to the repository root',
    );
    expect(codes(flowWith('{kind: script, ref: ../other/a.py}'))[0]).toContain(
      'inside the repository',
    );
    expect(codes(flowWith('{kind: script, ref: a.py, params: {run_on: everywhere}}'))[0]).toContain(
      'run_on is targets or controller',
    );
    expect(codes(flowWith('{kind: script, ref: a.py, params: {site: x}}'))[0]).toContain(
      'AFD_INPUT',
    );
    expect(codes(flowWith('{kind: script, ref: a.py}', 1))[0]).toContain('flow format 2');
  });

  // AFD-416: each problem says the one change it needs, not every change a script can need.
  it('gives each refusal its own fix', () => {
    const fixes = (impl: string, format = 2) =>
      validateFlow(docOf(flowWith(impl, format)))
        .findings.filter((f) => f.code === 'script-binding')
        .map((f) => f.fix);
    const all = [
      fixes('{kind: script, ref: /usr/local/bin/a.py}'),
      fixes('{kind: script, ref: "scripts/{{ name }}.sh"}'),
      fixes('{kind: script, ref: a.py, params: {run_on: everywhere}}'),
      fixes('{kind: script, ref: a.py, params: {args: [1]}}'),
      fixes('{kind: script, ref: a.py, params: {site: x}}'),
      fixes('{kind: script, ref: a.py}', 1),
    ].map((f) => f[0]);
    expect(all[0]).toMatch(/^Put the script in the repository/);
    expect(all[1]).toMatch(/^Use a plain path/);
    expect(all[2]).toMatch(/^Set run_on to targets/);
    expect(all[3]).toMatch(/^Write interpreter, args and creates as text/);
    expect(all[4]).toMatch(/^Remove the other params/);
    expect(all[5]).toMatch(/^Run Upgrade Flow Format/);
    expect(new Set(all).size).toBe(all.length);
  });

  it('Save binding refuses what the generator could not run', () => {
    const ctx = { newId: createIdFactory() };
    const bind = (text: string, ref: string) =>
      planCommand(text, { kind: 'setBinding', id: STEP, impl: { kind: 'script', ref } }, ctx);
    expect(() => bind(flowWith(''), '/etc/a.sh')).toThrow(CommandError);
    expect(() => bind(flowWith('', 1), 'scripts/a.sh')).toThrow(/flow format 2/);
    const done = bind(flowWith(''), 'scripts/a.sh').text;
    expect(stepOf(done).impl).toEqual({ kind: 'script', ref: 'scripts/a.sh' });
  });

  it('the checklist says how inputs and outputs travel and that a check run skips it', () => {
    const text = flowWith('{kind: script, ref: scripts/a.py}');
    const model = buildModel(docOf(text));
    expect(checklist(model, stepOf(text), {}).map((i) => i.text)).toEqual([
      'Inputs reach it as JSON in AFD_INPUT: site',
      'Outputs come from the JSON object it prints: serial',
      'No check mode: a skeleton run skips the script, and its outputs stay unset',
    ]);
  });

  it('the canvas says it is a script, and where it runs', () => {
    expect(subLine(stepOf(flowWith('{kind: script, ref: ./scripts/a.py}')))).toBe(
      'script scripts/a.py',
    );
    expect(
      subLine(stepOf(flowWith('{kind: script, ref: scripts/a.py, params: {run_on: controller}}'))),
    ).toBe('script scripts/a.py · on the controller');
  });
});

describe('a missing script is a warning', () => {
  const root = mkdtempSync(join(tmpdir(), 'afd-script-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('warns while the script is not in the repository', () => {
    const doc = docOf(flowWith('{kind: script, ref: scripts/a.py}'));
    expect(repoFileFindings(doc, root).map((f) => [f.code, f.path])).toEqual([
      ['binding-file-missing', ['nodes', 2, 'impl', 'ref']],
    ]);
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'scripts', 'a.py'), 'print("{}")\n');
    expect(repoFileFindings(doc, root)).toEqual([]);
  });
});
