// The flow debugger's engine (ADR-0040; AFD-361, AFD-370, AFD-371, AFD-372, AFS-223) against real
// ansible-core. One container per image runs every scenario in turn, as a container run does (the
// run folder is a bind mount); this process is the driver: it reads the pause events, sends
// requests the way StepDriver.inspect does (localInspector) and answers in control.json.
// Opt-in (Docker): `just test-engine`.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { optionA } from '../../src/core/engine/optionA';
import type { GenerateResult } from '../../src/core/engine/types';
import { stringLiterals } from '../../src/core/flow/jinja';
import { buildModel } from '../../src/core/flow/model';
import type { FlowDocument } from '../../src/core/flow/types';
import { summarizeRun } from '../../src/core/run/events';
import {
  answer,
  type InspectAnswer,
  type InspectArgs,
  type InspectOp,
  inspectRequest,
  type PointSpec,
  type StepControl,
  startControl,
  stepState,
} from '../../src/core/run/step';
import { localInspector } from '../../src/node/run/inspect';
import { writeControl } from '../../src/node/run/stepChannel';
import { BACKSLASHES, TEXTS } from '../shared/backslashCases';

const IMAGES = (
  process.env.AFD_ENGINE_IMAGES ?? 'ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21'
).split(',');
const REPO = resolve(__dirname, '../..');
const CONTENT = join(REPO, 'test/fixtures/engine/content');
const DEBUG = join(REPO, 'test/fixtures/engine/debug');
const PROBE = join(REPO, 'probe');

const EDGE = 'examples/edge-baseline.flow.yaml';
const RETRY = 'test/fixtures/engine/debug-retry.flow.yaml';
const LEVELS = 'test/fixtures/engine/routing-levels.flow.yaml';
const LAB = ['h01', 'h02', 'h03', 'h04', 'h05', 'h06', 'h07'];
const EDGE_HOSTS = ['sw-edge-01', 'sw-edge-02', 'sw-edge-03', 'sw-edge-04'];
const EDGE_VARS = {
  devices: EDGE_HOSTS,
  afd_simulate: { precheck: { failed: ['sw-edge-04'] }, validate: { failed: ['sw-edge-02'] } },
};
// Secret values of the fixtures, each of which must never leave a run in any form.
const SECRETS = [
  'Fict-Vault-9Kq2',
  'Snmp-Comm-5Rt4',
  'Fict-Nested-4Lm8',
  'Fict-WholeFile-3Zp6',
  'Fict-Vault-Pass-0042',
  'Cred-Fict-11aa',
  'Cred-Api-33cc',
  'Ext-Fict-44dd',
  'Ext-Json-55ee',
  'Db-Plain-7Hx2',
  'Env-Fict-88hh',
];
const forms = (s: string) => [
  s,
  s.toUpperCase(),
  Buffer.from(s).toString('base64'),
  encodeURIComponent(s),
];

const docOf = (flow: string) => parse(readFileSync(join(REPO, flow), 'utf8')) as FlowDocument;
const idOf = (flow: string, key: string) =>
  [...buildModel(docOf(flow)).nodes.values()].find((n) => n.node.key === key)?.node.id as string;
const keyOf = (flow: string) => {
  const keys = new Map(
    [...buildModel(docOf(flow)).nodes.values()].map((n) => [n.node.id, n.node.key]),
  );
  return (id: string) => keys.get(id) ?? id;
};

type Pause = NonNullable<ReturnType<typeof stepState>['paused']>;
type Ask = (op: InspectOp, args?: InspectArgs, pause?: string) => Promise<InspectAnswer>;
/** The driver's answer to the n-th pause (0-based), after any requests it makes there. */
type Decide = (
  pause: Pause,
  n: number,
  ask: Ask,
  sdir: string,
) => Promise<StepControl | undefined> | StepControl | undefined;

interface Scenario {
  name: string;
  /** A flow (generated) or one of the debug fixture's playbooks. */
  flow?: string;
  playbook?: string;
  vars: Record<string, unknown>;
  start: StepControl;
  decide: Decide;
  /** Not a debug run (AFD_DEBUG unset). */
  plain?: boolean;
  check?: boolean;
}

interface Outcome {
  rc: number;
  events: Record<string, unknown>[];
  text: string;
  out: string;
  pauses: Pause[];
  answers: Record<string, InspectAnswer>;
  code?: GenerateResult;
}

const cont =
  (points: PointSpec[] = []): Decide =>
  (p) =>
    answer('continue', points, p.id);
const failures = { failed: true };

/** A condition with its variables as their texts, each backslash and control character by its number. */
const withTexts = (condition: string): string => {
  const strings = stringLiterals(condition);
  const text = (v: unknown) =>
    `(${String(v)
      .split(/([^ -[\]-~])/)
      .map((s) => (/^[ -[\]-~]*$/.test(s) ? `'${s}'` : `'%c' % ${s.charCodeAt(0)}`))
      .map((s) => `(${s})`)
      .join(' ~ ')})`;
  return condition.replaceAll(/\w+/g, (name, at: number) =>
    name in TEXTS && !strings.some((s) => at > s.start && at < s.end) ? text(TEXTS[name]) : name,
  );
};

/** Each reads a masked value through templates; one watch request holds them all, some twice. */
const AGAIN = [
  'tpl_vault',
  'tpl_vault[1:]',
  'tpl_vault | reverse | join',
  'tpl_vault | list',
  'tpl_vault | length',
  "tpl_vault == 'a-guess'",
  'tpl_vault_far[1:]',
  'tpl_vault_far[2:]',
  'tpl_name[1:]',
  'tpl_name | length',
  'tpl_cred[1:]',
  'tpl_cred | length',
  'tpl_ext[1:]',
  'tpl_ext | length',
  'tpl_lookup[1:]',
  'tpl_lookup | length',
  'tpl_lookup_dyn[1:]',
  'tpl_other[1:]',
  'tpl_other[2:]',
  'tpl_loop_b[1:]',
  'tpl_loop_a[1:]',
  'ansible_become_password[1:]',
  "hostvars['h02'].tpl_vault[1:]",
  "hostvars['h02'].tpl_vault | length",
  "hostvars['h01'].shadowed[1:]",
  "hostvars['h01'].shadowed | length",
  'chain_25[1:]',
  'chain_25 | length',
];

/** AFD-571: each reads the environment or the files of the controller, and what refuses it says. */
const READS: [string, RegExp][] = [
  ["'$LAB_API_KEY' | expandvars | reverse", /expandvars filter is not allowed in Evaluate/],
  ["'$LAB_API_KEY' | ansible.builtin.expandvars | length", /expandvars filter is not allowed in E/],
  ["['$LAB_API_KEY'] | map('expandvars') | map('reverse') | list", /expandvars filter is not al/],
  ["['$LAB_API_KEY'] | map('ansible.legacy.expandvars') | list", /expandvars filter is not allow/],
  ["['$LAB_API_KEY'] | map(name_of_filter) | map('reverse') | list", /expandvars .* debugging/],
  ['lazy_env | reverse', /expandvars filter is not allowed while debugging/],
  ["hostvars['h02'].lazy_env | length", /expandvars filter is not allowed while debugging/],
  ["'~' | expanduser", /expanduser filter is not allowed in Evaluate/],
  ['lazy_home', /expanduser filter is not allowed while debugging/],
  ["'/etc/*' | fileglob", /fileglob filter is not allowed in Evaluate: it looks at the files/],
  ["'/etc/mtab' | realpath", /realpath filter is not allowed in Evaluate/],
  ["['x'] | map('unvault', 'y') | list", /unvault filter is not allowed in Evaluate/],
  ["'/etc/passwd' is file", /file test is not allowed in Evaluate: it looks at the files/],
  ["'/etc/passwd' is not ansible.builtin.exists", /exists test is not allowed in Evaluate/],
  ["['/etc/passwd'] | select('file') | list", /file test is not allowed in Evaluate/],
  ["[{'p': '/etc'}] | selectattr('p', 'directory') | list", /directory test is not allowed in/],
  ["['/etc/passwd'] | reject(name_of_test) | list", /exists test is not allowed while debugging/],
  ['lazy_file', /file test is not allowed while debugging/],
  ["'LAB_API_KEY' | lab_env | reverse", /environment is not readable while .* reads LAB_API_KEY/],
];
/** The same words where nothing is read. */
const READS_NOTHING: [string, unknown][] = [
  ["'/etc/../etc/hosts' | normpath | basename", 'hosts'],
  ["'/etc' is abs", true],
  ["[{'file': 1}] | map(attribute='file') | first", 1],
  ["[{'file': 1}] | selectattr('file', 'equalto', 1) | list | length", 1],
  ["['$LAB_API_KEY'] | map('upper') | first", '$LAB_API_KEY'],
  ["'NOT_THERE' | lab_env", 'unset'],
];

/** Requests at the mask playbook's second pause (before n-check), kept by name for the tests. */
const maskRequests: Record<string, [InspectOp, InspectArgs]> = {
  scopes: ['scopes', { host: 'h01' }],
  scopesFacts: ['scopes', { host: 'h01', facts: true }],
  host: ['vars', { host: 'h01', scope: 'host' }],
  flow: ['vars', { host: 'h01', scope: 'flow' }],
  inputs: ['vars', { host: 'h01', scope: 'inputs' }],
  big: ['vars', { host: 'h01', scope: 'host', path: ['big_value'] }],
  many: ['vars', { host: 'h01', scope: 'host', path: ['many'], start: 200, count: 100 }],
  dict: ['vars', { host: 'h01', scope: 'host', path: ['via_dict', 'lst'] }],
  facts: ['facts', { host: 'h01' }],
  evalVault: ['eval', { host: 'h01', expr: 'vault_secret' }],
  evalDerived: ['eval', { host: 'h01', expr: "vault_secret | b64encode ~ '|' ~ api_cred" }],
  evalDict: ['eval', { host: 'h01', expr: "{'a': 1, 'nested': nested_vault}" }],
  evalName: ['eval', { host: 'h01', expr: 'db_password | upper' }],
  evalPlain: ['eval', { host: 'h02', expr: "site_tier ~ '/' ~ (ntp_servers | length)" }],
  evalLookup: ['eval', { host: 'h01', expr: "lookup('pipe', 'id')" }],
  evalQuery: ['eval', { host: 'h01', expr: "query('file', '/etc/passwd')" }],
  evalUnvault: ['eval', { host: 'h01', expr: "'x' | unvault" }],
  reads: ['watch', { hosts: ['h01'], exprs: READS.map(([e]) => e) }],
  readsNothing: ['watch', { hosts: ['h01'], exprs: READS_NOTHING.map(([e]) => e) }],
  readsEval: ['eval', { host: 'h01', expr: 'lazy_env | reverse' }],
  evalLazy: ['eval', { host: 'h01', expr: 'lazy_pipe' }],
  evalSlow: ['eval', { host: 'h01', expr: 'range(10 ** 9) | sum', timeout: 1 }],
  evalBad: ['eval', { host: 'h01', expr: 'nope.missing' }],
  evalSetFact: ['eval', { host: 'h01', expr: 'via_cred' }],
  evalNoLog: ['eval', { host: 'h01', expr: 'reg_nolog.stdout' }],
  watch: ['watch', { exprs: ['site_tier', 'via_b64', 'inventory_hostname'] }],
  // AFD-373: a filter that changes a masked value's text still reads it (taint by reference).
  leakReverse: ['eval', { host: 'h01', expr: 'vault_secret | reverse | join' }],
  leakRegex: ['eval', { host: 'h01', expr: "vault_secret | regex_replace('-', '_')" }],
  leakList: ['eval', { host: 'h01', expr: 'vault_secret | list' }],
  leakLength: ['eval', { host: 'h01', expr: 'vault_secret | length' }],
  leakCompare: ['eval', { host: 'h01', expr: "vault_secret == 'a-guess'" }],
  leakCopy: ['eval', { host: 'h01', expr: 'via_set_fact | reverse | join' }],
  leakSlice: ['eval', { host: 'h01', expr: 'db_password[0:4]' }],
  leakStarts: ['eval', { host: 'h01', expr: "db_password.startswith('D')" }],
  leakHash: ['eval', { host: 'h01', expr: "db_password | hash('sha1')" }],
  leakCred: ['eval', { host: 'h01', expr: 'cred_password[:-1]' }],
  leakExternal: ['eval', { host: 'h01', expr: "ext_value | list | join(' ')" }],
  leakB64Part: ['eval', { host: 'h01', expr: 'api_cred[2:] | b64encode' }],
  leakNoLog: ['eval', { host: 'h01', expr: 'reg_nolog.stdout | length' }],
  leakHostvars: ['eval', { host: 'h01', expr: "hostvars['h02'].vault_secret | reverse | join" }],
  leakHostvarsDyn: [
    'eval',
    { host: 'h01', expr: 'hostvars[inventory_hostname].db_password | list' },
  ],
  leakVarsDyn: ['eval', { host: 'h01', expr: "vars['db' ~ '_password'] | list" }],
  // AFD-379: a name made of constants is that variable: its own reason.
  leakVarsVault: ['eval', { host: 'h01', expr: "vars['vault' ~ '_secret'] | reverse | join" }],
  regSetFact: ['vars', { host: 'h01', scope: 'host', path: ['reg_setfact'] }],
  leakNested: ['eval', { host: 'h01', expr: 'nested_vault | dict2items' }],
  okPlainPart: ['eval', { host: 'h01', expr: 'via_dict.lst[1] + 1' }],
  okHostvars: ['eval', { host: 'h01', expr: "hostvars['h02'].ntp_servers | length" }],
  okHostname: ['eval', { host: 'h01', expr: 'inventory_hostname | upper' }],
  okPlainFilter: ['eval', { host: 'h02', expr: 'site_tier | reverse | join' }],
  refusedUnderscore: ['eval', { host: 'h01', expr: '_x | default(1)' }],
  // AFD-560: as a decision and a `when:` read them.
  readsAsWhen: [
    'watch',
    {
      hosts: ['h01'],
      exprs: [
        String.raw`('a' ~ '\n' ~ 'b').split('\n') | length`,
        String.raw`'17.9' is match('^\\d+')`,
        "'}}' in 'a }} b'",
      ],
    },
  ],
  // AFD-560: the probe has the generator's rules for backslashes.
  backslashes: ['watch', { hosts: ['h01'], exprs: BACKSLASHES.map(([c]) => withTexts(c)) }],
  evalUnclosed: ['eval', { host: 'h01', expr: 'foo(' }],
  evalUnquoted: ['eval', { host: 'h01', expr: "'abc | upper" }],
  leakWatch: ['watch', { exprs: ['vault_secret | reverse | join', 'db_password | length'] }],
  // AFD-557: the same question again, and others that read the same templates.
  again: ['watch', { hosts: ['h01', 'h02'], exprs: AGAIN }],
  againError: ['eval', { host: 'h01', expr: 'tpl_vault | extract({})' }],
  againErrorTwice: ['eval', { host: 'h01', expr: 'tpl_vault | extract({})' }],
  hiddenError: ['eval', { host: 'h01', expr: "('Fict-Vault' ~ '-9Kq2') | extract({})" }],
  againPlain: [
    'watch',
    {
      hosts: ['h01'],
      exprs: ['tpl_plain', 'tpl_plain | length', 'tpl_lookup_plain', 'shadowed | upper'],
    },
  ],
  nobody: ['scopes', { host: 'h99' }],
};

const CONDITIONS: PointSpec[] = [
  { node: idOf(EDGE, 'backup-config'), condition: "inventory_hostname == 'sw-edge-02'" },
  { node: idOf(EDGE, 'push-baseline'), condition: "inventory_hostname == 'nobody'" },
  // AFD-373: a condition that reads a masked value is not checked (it would tell its value).
  { node: idOf(EDGE, 'precheck'), condition: 'cred_password | length > 3' },
  { node: idOf(EDGE, 'validate'), condition: 'undefined_thing.x > 1' },
];
const HITS: PointSpec[] = [
  {
    node: idOf(EDGE, 'precheck'),
    log: '{{ inventory_hostname }} of {{ devices | length }} cred={{ cred_password }} n={{ cred_password | length }}',
  },
  { node: idOf(EDGE, 'push-baseline'), log: "{{ lookup('pipe', 'id') }}" },
  { node: idOf(EDGE, 'backup-config'), hits: 2 },
  { node: idOf(EDGE, 'validate'), hits: 10, log: '{{ inventory_hostname }} {{ missing_var.x }}' },
];

// AFD-557: templates that read a secret, in a condition and more than once in a log message.
const TPL_POINTS: PointSpec[] = [
  { node: 'n-prep', condition: "tpl_vault_far[0] == 'F' or tpl_vault[0] == 'F'" },
  {
    node: 'n-check',
    log: '{{ inventory_hostname }} {{ tpl_vault }} {{ tpl_vault[1:] }} {{ tpl_vault | length }} {{ tpl_cred[1:] }} {{ tpl_plain }}',
  },
];

// AFD-571: a condition that looks at files, and a log message that reads the environment.
const READ_POINTS: PointSpec[] = [
  { node: 'n-prep', condition: "'/etc/passwd' is file" },
  { node: 'n-check', log: '{{ inventory_hostname }} {{ lazy_env | reverse }}' },
];

const SCENARIOS: Scenario[] = [
  {
    name: 'a condition and a log message that read the environment or files',
    playbook: 'mask.yml',
    vars: { ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    start: startControl(false, READ_POINTS),
    decide: cont(READ_POINTS),
  },
  {
    name: 'templates of secrets in a condition and a log message',
    playbook: 'mask.yml',
    vars: { ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    start: startControl(false, TPL_POINTS),
    decide: cont(TPL_POINTS),
  },
  {
    name: 'mask: variables, facts, evaluate and watch at a pause, secrets masked',
    playbook: 'mask.yml',
    vars: { want_facts: true, ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    start: startControl(true),
    decide: async (p, n, ask) => {
      if (n === 1)
        for (const [name, [op, args]] of Object.entries(maskRequests))
          answers.set(name, await ask(op, args));
      return answer('step', [], p.id);
    },
  },
  {
    name: 'stale: a request for another pause is gone',
    playbook: 'mask.yml',
    vars: { ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    start: startControl(true),
    decide: async (p, n, ask) => {
      if (n === 1) answers.set('stale', await ask('scopes', { host: 'h01' }, 'someone-else-1'));
      return answer('step', [], p.id);
    },
  },
  {
    name: 'plain: no debug, the pause is as in 1.1',
    playbook: 'mask.yml',
    vars: { ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    plain: true,
    start: startControl(true),
    decide: (p) => answer('step', [], p.id),
  },
  {
    name: 'conditions: per host, all hosts pause, an error does not pause',
    flow: EDGE,
    vars: EDGE_VARS,
    check: true,
    start: { ...startControl(false, CONDITIONS), failures: { failed: false } },
    decide: async (p, _n, ask) => {
      answers.set(
        'conditionEval',
        await ask('eval', { host: 'sw-edge-02', expr: 'inventory_hostname' }),
      );
      answers.set('edgeInputs', await ask('vars', { host: 'sw-edge-02', scope: 'inputs' }));
      return { ...answer('continue', CONDITIONS, p.id), failures: { failed: false } };
    },
  },
  {
    name: 'hits and log points: the Nth arrival pauses, a log point never does',
    flow: EDGE,
    vars: { ...EDGE_VARS, cred_password: 'Cred-Fict-11aa' },
    check: true,
    start: { ...startControl(false, HITS), failures: { failed: false } },
    decide: (p) => ({ ...answer('continue', HITS, p.id), failures: { failed: false } }),
  },
  {
    name: 'failure: continue at each failure pause routes as without',
    flow: EDGE,
    vars: EDGE_VARS,
    check: true,
    start: { ...startControl(false), failures },
    decide: async (p, n, ask) => {
      if (n === 0 && p.kind === 'failure') {
        answers.set(
          'failedResult',
          await ask('eval', { host: 'sw-edge-04', expr: 'afd_failed_node' }),
        );
        answers.set('failedScopes', await ask('scopes', { host: 'sw-edge-04' }));
      }
      return answer('continue', [], p.id);
    },
  },
  {
    name: 'failure: stop at the first failure pause',
    flow: EDGE,
    vars: EDGE_VARS,
    check: true,
    start: { ...startControl(false), failures },
    decide: (p) => answer('stop', [], p.id),
  },
  {
    name: 'stop: retry fails again, then stop',
    flow: EDGE,
    vars: EDGE_VARS,
    check: true,
    start: { ...startControl(false), failures },
    decide: (p, n) =>
      n === 0
        ? { ...answer('retry', [], p.id), after: 'continue' as const, failures }
        : answer('stop', [], p.id),
  },
  {
    name: 'stop: step past a failure by its fail port, then stop before the next step',
    flow: EDGE,
    vars: EDGE_VARS,
    check: true,
    start: { ...startControl(false), failures },
    decide: (p, n) =>
      n === 0 ? { ...answer('step', [], p.id), failures } : answer('stop', [], p.id),
  },
  {
    name: 'hard: a failure outside the rescue names its task and message, no Retry',
    playbook: 'hard.yml',
    vars: { ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    start: { ...startControl(false), failures },
    decide: (p) => answer('continue', [], p.id),
  },
  {
    name: 'include: a failed include the step took on',
    playbook: 'include.yml',
    vars: { ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    start: { ...startControl(false), failures },
    decide: (p) => answer('continue', [], p.id),
  },
  {
    name: 'retry: a second failure pauses again, then continue',
    flow: EDGE,
    vars: EDGE_VARS,
    check: true,
    start: { ...startControl(false), failures },
    decide: (p, n) =>
      n === 0
        ? { ...answer('retry', [], p.id), after: 'continue' as const, failures }
        : { ...answer('continue', [], p.id), failures },
  },
  {
    name: 'retry: the step succeeds the second time',
    flow: RETRY,
    vars: { devices: ['h01', 'h02', 'h03'], marker_dir: '' },
    start: { ...startControl(false), failures },
    decide: (p, _n, _ask, sdir) => {
      if (p.kind !== 'failure') return answer('continue', [], p.id);
      for (const f of p.failed ?? []) writeFileSync(join(sdir, `marker-${f.host}`), '');
      return { ...answer('retry', [], p.id), after: 'continue', failures };
    },
  },
  {
    name: 'retry: off without failure filter, as a plain run',
    flow: RETRY,
    vars: { devices: ['h01', 'h02', 'h03'], marker_dir: '' },
    start: { ...startControl(false), failures: { failed: false } },
    decide: cont(),
  },
  {
    name: 'unreachable: the filter pauses for a host routed unreachable',
    flow: LEVELS,
    vars: {
      devices: LAB,
      afd_simulate: { 'stage/prepare': { failed: ['h02'] }, gate: { failed: ['h03', 'h04'] } },
    },
    start: { ...startControl(false), failures: { failed: true, unreachable: true } },
    decide: (p) => ({
      ...answer('continue', [], p.id),
      failures: { failed: true, unreachable: true },
    }),
  },
  {
    name: 'leak: failure messages with vaulted and secret-named values, debug run',
    playbook: 'leak.yml',
    vars: { ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    start: { ...startControl(false), failures },
    decide: (p) => answer('continue', [], p.id),
  },
  {
    name: 'leak: the same failures, step-by-step run without the debugger',
    playbook: 'leak.yml',
    vars: { ext_value: 'Ext-Fict-44dd', cred_password: 'Cred-Fict-11aa' },
    plain: true,
    start: startControl(false),
    decide: cont(),
  },
];
// The marker flow's folders must match the scenario index.
const RETRY_OK = SCENARIOS.findIndex((s) => s.name === 'retry: the step succeeds the second time');
const RETRY_OFF = SCENARIOS.findIndex((s) => s.name.startsWith('retry: off'));
const answers = new Map<string, InspectAnswer>();

function stage(dir: string): (GenerateResult | undefined)[] {
  cpSync(CONTENT, join(dir, 'content'), { recursive: true });
  cpSync(DEBUG, join(dir, 'debug'), { recursive: true });
  // Markers already there for h01 and h03 in the marker flow: only h02 fails its check.
  for (const i of [RETRY_OK, RETRY_OFF]) {
    mkdirSync(join(dir, `s${i}`), { recursive: true });
    for (const h of ['h01', 'h03']) writeFileSync(join(dir, `s${i}`, `marker-${h}`), '');
  }
  const lines = [
    '#!/bin/sh',
    'export ANSIBLE_ROLES_PATH=/work/content/roles',
    'cp /work/debug/vault-pass.txt /tmp/vp && chmod 600 /tmp/vp',
  ];
  const results = SCENARIOS.map((s, i) => {
    const sdir = join(dir, `s${i}`);
    mkdirSync(sdir, { recursive: true });
    let result: GenerateResult | undefined;
    let playbook = `/work/debug/${s.playbook}`;
    let inventory = '/work/debug/inventory.ini';
    if (s.flow) {
      result = optionA.generate(docOf(s.flow), { source: basename(s.flow), simulate: true });
      if (!result.ok) throw new Error(JSON.stringify(result.findings));
      mkdirSync(join(sdir, 'generated'), { recursive: true });
      for (const f of result.files) writeFileSync(join(sdir, 'generated', f.name), f.text);
      playbook = `generated/${result.files[0]?.name}`;
      if (s.flow !== RETRY) inventory = '/work/content/inventory.ini';
    }
    const vars = 'marker_dir' in s.vars ? { ...s.vars, marker_dir: `/work/s${i}` } : s.vars;
    writeFileSync(join(sdir, 'vars.json'), JSON.stringify(vars));
    writeFileSync(join(sdir, 'control.json'), JSON.stringify(s.start));
    const env = Object.entries({
      ANSIBLE_STRATEGY: 'afd_step',
      ANSIBLE_STRATEGY_PLUGINS: '/afd/strategy_plugins',
      AFD_STEP_CONTROL: `/work/s${i}/control.json`,
      AFD_STEP_TIMEOUT: '120',
      AFD_EVENTS: `/work/s${i}/events.jsonl`,
      AFD_SECRETS_FILE: '/work/debug/secrets.json',
      AFD_EXTERNAL_SECRETS_FILE: '/work/debug/external.json',
      AFD_VAULT_FILE: '/tmp/vp',
      // As in a run (core/run/command.ts): this vars plugin reads the environment.
      ANSIBLE_VARS_PLUGINS: '/afd/vars_plugins',
      ANSIBLE_VARS_ENABLED: 'host_group_vars,afd_repo_vars',
      AFD_REPO_ROOT: '/work/debug',
      // A credential given in the environment (AFD-571).
      LAB_API_KEY: 'Env-Fict-88hh',
      ...(s.plain ? {} : { AFD_DEBUG: '1' }),
    })
      .map(([k, v]) => `${k}=${v} `)
      .join('');
    const check = s.check ? '--check' : '';
    lines.push(
      `cd /work/s${i} && ${env}ansible-playbook -i ${inventory} -e @vars.json -e @/work/debug/secrets.json --vault-password-file /tmp/vp ${check} ${playbook} > out.txt 2>&1; echo $? > rc.tmp; mv rc.tmp rc`,
    );
    return result;
  });
  lines.push(
    'if [ -e /tmp/afd-side-effect-lazy ]; then echo ran; else echo none; fi > /work/side.tmp; mv /work/side.tmp /work/side.txt',
  );
  writeFileSync(join(dir, 'run-all.sh'), `${lines.join('\n')}\n`);
  return results;
}

const readEvents = (sdir: string) => {
  try {
    return readFileSync(join(sdir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function drive(sdir: string, s: Scenario): Promise<Omit<Outcome, 'code'>> {
  const pauses: Pause[] = [];
  const inspector = localInspector(sdir, 20_000);
  let asked = 0;
  const deadline = Date.now() + 300_000;
  while (!existsSync(join(sdir, 'rc'))) {
    if (Date.now() > deadline) throw new Error(`${s.name}: no end`);
    const paused = stepState(readEvents(sdir)).paused;
    if (paused && !pauses.some((p) => p.id === paused.id)) {
      pauses.push(paused);
      const ask = (op: InspectOp, args: InspectArgs = {}, pause = paused.id) => {
        asked += 1;
        return inspector.ask(asked, inspectRequest(asked, pause, op, args));
      };
      const control = await s.decide(paused, pauses.length - 1, ask, sdir);
      if (control) await writeControl(sdir, control);
    }
    await sleep(20);
  }
  const text = readFileSync(join(sdir, 'events.jsonl'), 'utf8');
  return {
    rc: Number(readFileSync(join(sdir, 'rc'), 'utf8').trim()),
    events: readEvents(sdir),
    text,
    out: readFileSync(join(sdir, 'out.txt'), 'utf8'),
    pauses,
    answers: {},
  };
}

const results = (o: Outcome) =>
  o.events
    .filter((e) => e.event === 'result')
    .map((e) => `${e.host} ${e.status} ${e.task}`)
    .sort();
/** AFD_KEEP_EVENTS=<folder>: a scenario's events.jsonl kept there as a fixture (the 2.21 image). */
function keep(name: string, o: Outcome): void {
  const to = process.env.AFD_KEEP_EVENTS;
  if (to) writeFileSync(join(to, `${name}.events.jsonl`), o.text);
}
const leaks = (text: string) =>
  SECRETS.flatMap((s) => forms(s).filter((f) => text.toLowerCase().includes(f.toLowerCase())));
const child = (a: InspectAnswer | undefined, name: string | number) =>
  a?.children?.find((c) => c.name === name);

describe.each(IMAGES)('debugger engine on %s', (image) => {
  let dir = '';
  const outcomes = new Map<string, Outcome>();
  let side = '';

  beforeAll(async () => {
    answers.clear();
    dir = mkdtempSync(join(tmpdir(), 'afd-debug-'));
    const codes = stage(dir);
    const name = `afd-debug-${process.pid}-${image.replace(/\W/g, '')}`;
    execFileSync('docker', [
      'run',
      '-d',
      '--rm',
      '--name',
      name,
      '-v',
      `${dir}:/work`,
      '-v',
      `${PROBE}:/afd:ro`,
      '-e',
      'ANSIBLE_CALLBACK_PLUGINS=/afd/callback_plugins',
      '-e',
      'ANSIBLE_CALLBACKS_ENABLED=afd_events',
      '-e',
      'ANSIBLE_COLLECTIONS_PATH=/work/content/collections:/usr/share/ansible/collections',
      '-e',
      'ANSIBLE_HOST_PATTERN_MISMATCH=ignore',
      '-e',
      'ANSIBLE_HOST_KEY_CHECKING=False',
      '-e',
      'ANSIBLE_LOCALHOST_WARNING=False',
      '-e',
      'PYTHONDONTWRITEBYTECODE=1',
      image,
      'sh',
      '/work/run-all.sh',
    ]);
    // One scenario at a time: the answers map is shared.
    for (const [i, s] of SCENARIOS.entries()) {
      const o = await drive(join(dir, `s${i}`), s);
      outcomes.set(s.name, { ...o, code: codes[i] });
    }
    const deadline = Date.now() + 60_000;
    while (!existsSync(join(dir, 'side.txt')) && Date.now() < deadline) await sleep(100);
    side = existsSync(join(dir, 'side.txt')) ? readFileSync(join(dir, 'side.txt'), 'utf8') : '';
  }, 900_000);

  afterAll(() => {
    if (dir && process.env.AFD_KEEP)
      writeFileSync(
        join(dir, 'answers.json'),
        JSON.stringify(Object.fromEntries(answers), null, 1),
      );
    if (dir && !process.env.AFD_KEEP) rmSync(dir, { recursive: true, force: true });
  });

  const get = (name: string) => outcomes.get(name) as Outcome;
  const a = (name: string) => answers.get(name);

  it('captures only at pauses: the events hold no variable values and no secret', () => {
    const o = get('mask: variables, facts, evaluate and watch at a pause, secrets masked');
    expect(o.rc).toBe(0);
    expect(o.pauses.map((p) => p.node)).toEqual(['n-prep', 'n-check']);
    expect(o.pauses[0]).toMatchObject({ kind: 'step', debug: true });
    expect(o.text).not.toContain('via_b64');
    expect(leaks(o.text)).toEqual([]);
    // Lazy lookups never ran: not while listing, nor while evaluating.
    expect(side.trim()).toBe('none');
  });

  it('prints none of the deprecation warnings the debugger caused (AFD-379)', () => {
    for (const [name, o] of outcomes) {
      expect({ name, strategy: /third party strategy plugins/.test(o.out) }).toEqual({
        name,
        strategy: false,
      });
      expect({ name, env: /`environment` attribute/.test(o.out) }).toEqual({ name, env: false });
    }
  });

  it('lists scopes with names, types and sizes, no values; facts only when asked', () => {
    const scopes = a('scopes')?.scopes ?? [];
    expect(scopes.map((s) => s.id)).toEqual(['inputs', 'host', 'flow', 'facts']);
    const host = scopes.find((s) => s.id === 'host')?.vars ?? [];
    const names = host.map((v) => v.name);
    expect(names).toContain('via_b64');
    expect(names).toContain('reg_plain');
    expect(names).not.toContain('hostvars');
    expect(names).not.toContain('vars');
    expect(names).not.toContain('ansible_facts');
    expect(host.every((v) => v.value === undefined)).toBe(true);
    expect(host.find((v) => v.name === 'ntp_servers')).toMatchObject({ type: 'list', count: 2 });
    expect(scopes.find((s) => s.id === 'facts')).toEqual({
      id: 'facts',
      name: 'Facts',
      expensive: true,
    });
    const inputs = scopes.find((s) => s.id === 'inputs')?.vars ?? [];
    expect(inputs.map((v) => v.name).sort()).toEqual([
      'shadowed',
      'step_input_secret_password',
      'step_input_vlan',
    ]);
    const withFacts = a('scopesFacts')?.scopes?.find((s) => s.id === 'facts')?.vars ?? [];
    expect(withFacts.length).toBeGreaterThan(5);
    const facts = a('facts');
    expect(facts?.scope).toBe('facts');
    expect(child(facts, 'hostname') ?? child(facts, 'nodename')).toBeTruthy();
    expect(a('nobody')?.error).toMatch(/h99/);
    // AFD-379: a registered set_fact lists as many rows as its count says.
    const reg = host.find((v) => v.name === 'reg_setfact');
    expect(reg?.type).toBe('dict');
    expect(a('regSetFact')?.children).toHaveLength(reg?.count ?? -1);
  });

  it('masks each kind of secret, with its reason and never its size', () => {
    const host = a('host');
    const m = (n: string) => child(host, n);
    expect(m('vault_secret')).toEqual({ name: 'vault_secret', type: 'masked', masked: 'vault' });
    expect(m('via_set_fact')?.masked).toBe('vault');
    expect(m('wf_secret')?.masked).toBe('vault');
    expect(m('via_wholefile')?.masked).toBe('vault');
    expect(m('via_b64')?.masked).toBe('vault');
    expect(m('via_to_json')?.masked).toBe('vault');
    expect(m('via_concat')?.masked).toBe('vault');
    expect(m('via_upper')?.masked).toBe('vault');
    expect(m('reg_nolog')?.masked).toBe('no_log');
    expect(m('db_password')?.masked).toBe('name');
    expect(m('via_db_copy')?.masked).toBe('name');
    expect(m('via_cred')?.masked).toBe('credential');
    expect(m('via_cred_b64')?.masked).toBe('credential');
    expect(m('via_external')?.masked).toBe('external');
    // A provider value that is also a credential's variable reads external (the server's case).
    expect(m('via_both')?.masked).toBe('external');
    // The one accepted leak: a plain secret under a harmless name no list knows.
    expect(m('via_pin')?.value).toBe('Fict-Pin-7Wd1');
    // AFD-494: an SNMP community is known by its name.
    expect(m('via_snmp')?.masked).toBe('name');
    expect(m('templated_ref')).toMatchObject({ type: 'template' });
    expect(m('reg_plain')?.type).toBe('dict');
    for (const e of host?.children ?? []) if (e.masked) expect(e.size).toBeUndefined();
    // Inside containers: each leaf.
    const lst = a('dict');
    expect(lst?.children?.[0]).toMatchObject({ name: 0, type: 'masked', masked: 'vault' });
    expect(lst?.children?.[1]).toMatchObject({ name: 1, type: 'int', value: 1 });
    const flow = a('flow');
    expect(child(flow, 'ext_value')?.masked).toBe('external');
    // A credential's value under a secret-looking name reads credential (AFS-252).
    expect(child(flow, 'cred_password')?.masked).toBe('credential');
    expect(child(flow, 'want_facts')?.value).toBe(true);
    const inputs = a('inputs');
    expect(child(inputs, 'step_input_vlan')?.value).toBe(120);
    expect(child(inputs, 'step_input_secret_password')?.masked).toBe('name');
    expect(leaks(JSON.stringify([...answers.values()]))).toEqual([]);
  });

  it('cuts a large value and pages a long list', () => {
    const big = a('big');
    expect(big).toMatchObject({ name: 'big_value', type: 'str', cut: 70000 });
    expect(String(big?.value).length).toBe(64 * 1024);
    const many = a('many');
    expect(many).toMatchObject({ type: 'list', total: 250, start: 200 });
    expect(many?.children).toHaveLength(50);
    expect(many?.children?.[0]).toMatchObject({ name: 200, value: 200 });
    expect(many?.more).toBeUndefined();
  });

  it('evaluates with the masking, refuses lookups and vault filters, stops at the time limit', () => {
    expect(a('evalVault')).toMatchObject({ type: 'masked', masked: 'vault' });
    expect(a('evalDerived')?.type).toBe('masked');
    expect(a('evalSetFact')).toMatchObject({ masked: 'credential' });
    expect(a('evalName')).toMatchObject({ masked: 'name' });
    expect(a('evalNoLog')).toMatchObject({ type: 'masked', masked: 'no_log' });
    // A result built from a value with a masked part is masked whole (AFD-373).
    expect(a('evalDict')).toMatchObject({ type: 'masked', masked: 'vault' });
    expect(a('evalPlain')).toMatchObject({ type: 'str', value: 'gold/2' });
    for (const k of ['evalLookup', 'evalQuery', 'evalUnvault'])
      expect(a(k)).toMatchObject({ refused: true });
    expect(a('evalLazy')?.error).toMatch(/not allowed while debugging/);
    expect(a('evalSlow')).toMatchObject({ timeout: true });
    expect(a('evalSlow')?.ms).toBeLessThan(3000);
    expect(a('evalBad')?.error).toMatch(/nope|undefined/i);
    const rows = a('watch')?.results ?? [];
    expect(rows).toHaveLength(9);
    const tier = rows.filter((r) => r.expr === 'site_tier').map((r) => `${r.host}=${r.value}`);
    expect(tier.sort()).toEqual(['h01=silver', 'h02=gold', 'h03=silver']);
    expect(rows.filter((r) => r.expr === 'via_b64').every((r) => r.masked === 'vault')).toBe(true);
  });

  it('masks what reads a masked value, whatever filter changes it (taint by reference)', () => {
    const kinds: Record<string, string> = {
      leakReverse: 'vault',
      leakRegex: 'vault',
      leakList: 'vault',
      leakLength: 'vault',
      leakCompare: 'vault',
      leakCopy: 'vault',
      leakSlice: 'name',
      leakStarts: 'name',
      leakHash: 'name',
      leakCred: 'credential',
      leakExternal: 'external',
      leakB64Part: 'credential',
      leakNoLog: 'no_log',
      leakHostvars: 'vault',
      leakHostvarsDyn: 'name',
      leakNested: 'vault',
    };
    for (const [k, kind] of Object.entries(kinds))
      expect({ k, ...a(k) }).toMatchObject({ k, type: 'masked', masked: kind });
    // vars[<a name chosen at run time>]: every variable is read; the first masked one names it.
    expect(a('leakVarsDyn')).toMatchObject({ type: 'masked', masked: 'name' });
    expect(a('leakVarsVault')).toMatchObject({ type: 'masked', masked: 'vault' });
    // A plain part of a value with a masked part is shown.
    expect(a('okPlainPart')).toMatchObject({ type: 'int', value: 2 });
    expect(a('okHostvars')).toMatchObject({ type: 'int', value: 2 });
    // After a no_log step, a host's name is not taken for a secret (AFD-376).
    expect(a('okHostname')).toMatchObject({ type: 'str', value: 'H01' });
    expect(a('okPlainFilter')).toMatchObject({ type: 'str', value: 'dlog' });
    expect(a('refusedUnderscore')).toMatchObject({ refused: true });
    expect(a('refusedUnderscore')?.error).toMatch(/Names starting with _/);
    // Plain words, not Jinja's parser terms.
    expect(a('evalLookup')?.error).toMatch(/lookups are not allowed in Evaluate/);
    // AFD-379: an expression not finished is an error, not a refusal.
    expect(a('readsAsWhen')?.results?.map((r) => r.value)).toEqual([2, true, true]);
    expect(a('backslashes')?.results?.map((r, i) => [BACKSLASHES[i]?.[0], r.value])).toEqual(
      BACKSLASHES.map(([c, , , now]) => [c, now]),
    );
    expect(a('evalUnclosed')).toMatchObject({ error: 'A bracket (() is not closed' });
    expect(a('evalUnclosed')?.refused).toBeUndefined();
    expect(a('evalUnquoted')?.error).toBe("A quote (') is not closed");
    expect(a('evalUnquoted')?.refused).toBeUndefined();
    const rows = a('leakWatch')?.results ?? [];
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.type === 'masked')).toBe(true);
    expect(leaks(JSON.stringify([...answers.values()]))).toEqual([]);
  });

  it('reads neither the environment nor files of the controller, however it is asked (AFD-571)', () => {
    const said = a('reads')?.results ?? [];
    expect(said).toHaveLength(READS.length);
    for (const [i, [expr, words]] of READS.entries()) {
      expect({ expr, value: said[i]?.value }).toEqual({ expr, value: undefined });
      expect(said[i]?.error, expr).toMatch(words);
    }
    // In plain words, without what Ansible puts around them.
    expect(a('readsEval')?.error).toMatch(/^The expandvars filter is not allowed while debugging/);
    expect((a('readsNothing')?.results ?? []).map((r) => r.value ?? r.error)).toEqual(
      READS_NOTHING.map(([, value]) => value),
    );
    const o = get('a condition and a log message that read the environment or files');
    // The run's own templating reads both as ever: mask.yml asserts it.
    expect(o).toMatchObject({ rc: 0, pauses: [] });
    const logs = o.events.filter((e) => e.event === 'log').map((e) => String(e.error ?? ''));
    expect(logs.join('\n')).toMatch(/file test is not allowed in a condition/);
    expect(logs.join('\n')).toMatch(/expandvars filter is not allowed while debugging/);
  });

  it('judges every question from a clean start: a template asked about again stays masked', () => {
    const rows = a('again')?.results ?? [];
    expect(rows).toHaveLength(AGAIN.length * 2);
    expect(rows.filter((r) => r.type !== 'masked')).toEqual([]);
    for (const k of ['againError', 'againErrorTwice'])
      expect(a(k)).toMatchObject({ type: 'masked', masked: 'vault' });
    // An error that quotes a known secret is masked too.
    expect(a('hiddenError')?.error).toBeTruthy();
    expect(a('hiddenError')?.error).not.toContain('9Kq2');
    expect((a('againPlain')?.results ?? []).map((r) => r.value)).toEqual([
      '192.0.2.250',
      11,
      'none',
      'PLAIN',
    ]);
  });

  it('templates of secrets in a condition and a log message are masked each time', () => {
    const o = get('templates of secrets in a condition and a log message');
    expect(o.pauses).toEqual([]);
    const logs = stepState(o.events).logs ?? [];
    const cond = logs.filter((l) => l.source === 'condition');
    expect(cond.map((l) => l.host).sort()).toEqual(['h01', 'h02', 'h03']);
    expect(cond.every((l) => /reads a masked value/.test(l.error ?? ''))).toBe(true);
    const lines = logs.filter((l) => l.node === 'n-check').map((l) => l.message);
    expect(lines.sort()).toEqual(
      ['h01', 'h02', 'h03'].map((h) => `${h} ******** ******** ******** ******** 192.0.2.250`),
    );
  });

  it('answers a request for another pause as gone; a plain run pauses as in 1.1', () => {
    expect(a('stale')).toMatchObject({ gone: true });
    const plain = get('plain: no debug, the pause is as in 1.1');
    const pause = plain.events.find((e) => e.event === 'pause');
    expect(Object.keys(pause ?? {}).sort()).toEqual(
      ['event', 'hosts', 'id', 'node', 'play', 'timeout', 'ts'].sort(),
    );
    expect(plain.rc).toBe(0);
  });

  it('pauses where a condition matches any host, naming it; all hosts wait', () => {
    const o = get('conditions: per host, all hosts pause, an error does not pause');
    const key = keyOf(EDGE);
    expect(o.pauses.map((p) => key(p.node))).toEqual(['backup-config']);
    expect(o.pauses[0]).toMatchObject({ kind: 'condition', matched: ['sw-edge-02'] });
    expect(o.pauses[0]?.hosts.sort()).toEqual(['sw-edge-01', 'sw-edge-02', 'sw-edge-03']);
    const errors = (stepState(o.events).logs ?? []).filter((l) => l.source === 'condition');
    expect(errors.filter((l) => key(l.node) === 'validate').length).toBeGreaterThan(0);
    // A condition that reads a masked value: not checked, said so per host, no pause.
    const masked = errors.filter((l) => key(l.node) === 'precheck');
    expect(masked.map((l) => l.host).sort()).toEqual(EDGE_HOSTS);
    expect(masked.every((l) => /reads a masked value \(credential\)/.test(l.error ?? ''))).toBe(
      true,
    );
    expect(errors.every((l) => ['validate', 'precheck'].includes(key(l.node)) && l.error)).toBe(
      true,
    );
    expect(a('conditionEval')?.value).toBe('sw-edge-02');
    // The step's own inputs, also one the flow data gives; not the generator's afd_repo_root.
    const inputs = (a('edgeInputs')?.children ?? []).map((c) => String(c.name));
    expect(inputs).toContain('devices');
    expect(inputs).not.toContain('afd_repo_root');
  });

  it('counts arrivals for hit counts and writes masked log lines without pausing', () => {
    const o = get('hits and log points: the Nth arrival pauses, a log point never does');
    const key = keyOf(EDGE);
    expect(o.pauses.map((p) => key(p.node))).toEqual(['backup-config']);
    expect(o.pauses[0]?.kind).toBe('condition');
    const state = stepState(o.events);
    expect(state.hits?.[idOf(EDGE, 'backup-config')]).toBe(3);
    expect(state.hits?.[idOf(EDGE, 'validate')]).toBeLessThan(10);
    const lines = (state.logs ?? []).filter((l) => key(l.node) === 'precheck');
    expect(lines.map((l) => l.host).sort()).toEqual(EDGE_HOSTS);
    const one = lines.find((l) => l.host === 'sw-edge-01');
    expect(one).toMatchObject({
      message: 'sw-edge-01 of 4 cred=******** n=********',
      masked: ['credential'],
    });
    // AFD-374: the lines are in the run's output too, masked the same way.
    expect(o.out).toContain('sw-edge-01: sw-edge-01 of 4 cred=******** n=********');
    expect(leaks(o.out)).toEqual([]);
    // A log template that holds a lookup: refused, and said so.
    const refused = (state.logs ?? []).filter((l) => key(l.node) === 'push-baseline');
    expect(refused.some((l) => l.source === 'log' && /lookup/.test(l.error ?? ''))).toBe(true);
    const errs = (state.logs ?? []).filter((l) => key(l.node) === 'validate');
    expect(errs.length).toBeGreaterThan(0);
    expect(errs.every((l) => /missing_var/.test(l.error ?? ''))).toBe(true);
    expect(leaks(o.text)).toEqual([]);
  });

  it('pauses after a step hosts failed, with each host, task and message; continue routes as before', () => {
    const o = get('failure: continue at each failure pause routes as without');
    const key = keyOf(EDGE);
    const fails = o.pauses.filter((p) => p.kind === 'failure');
    expect(fails.map((p) => key(p.node))).toEqual(['precheck', 'validate']);
    expect(fails[0]?.failed?.map((f) => f.host)).toEqual(['sw-edge-04']);
    expect(fails[0]?.failed?.[0]?.task).toBeTruthy();
    expect(fails[0]?.attempt).toBe(1);
    expect(fails[0]?.hosts.sort()).toEqual(EDGE_HOSTS);
    expect(a('failedResult')?.value).toBe('precheck');
    // AFD-379: the generator's own facts are not Host variables (Evaluate still reads them).
    const hostVars = (a('failedScopes')?.scopes ?? []).find((s) => s.id === 'host')?.vars ?? [];
    expect(hostVars.length).toBeGreaterThan(0);
    expect(hostVars.filter((v) => String(v.name).startsWith('afd_'))).toEqual([]);
    const off = summarizeRun(o.text, o.code?.routes ?? {});
    expect(off.nodes[idOf(EDGE, 'precheck')]?.failed_hosts).toEqual(['sw-edge-04']);
    expect(o.rc).toBe(2);
  });

  it('stop at a failure pause ends the run there', () => {
    const o = get('failure: stop at the first failure pause');
    expect(o.pauses).toHaveLength(1);
    // AFD-375: stopped after the step; the failed host stays failed there, the others stop after.
    expect(stepState(o.events).stopped).toMatchObject({
      reason: 'driver',
      after: true,
      failed: ['sw-edge-04'],
    });
    expect(stepState(o.events).stopped?.hosts.sort()).toEqual(EDGE_HOSTS.slice(0, 3));
    expect(o.events.some((e) => String(e.task ?? '').startsWith('[backup-config]'))).toBe(false);
    expect(o.rc).not.toBe(0);
    // AFD-379: the summary leaves the failed host failed at the step, not by its fail port.
    const precheck = idOf(EDGE, 'precheck');
    const s = summarizeRun(o.text, o.code?.routes ?? {});
    expect(s.nodes[precheck]?.failed_hosts ?? []).toEqual([]);
    expect(s.nodes[precheck]?.ok_hosts).toEqual(EDGE_HOSTS.slice(0, 3));
    expect(s.failures.map((f) => [f.host, f.node])).toEqual([['sw-edge-04', precheck]]);
    expect(s.failures[0]?.task).toBeTruthy();
    expect(s.outcome).toEqual({});
    keep('stop-at-failure', o);
  });

  it('retry that fails again, then stop: stopped after the step, the host failed at it', () => {
    const o = get('stop: retry fails again, then stop');
    const precheck = idOf(EDGE, 'precheck');
    expect(o.pauses.map((p) => `${p.kind}#${p.attempt}`)).toEqual(['failure#1', 'failure#2']);
    expect(stepState(o.events).stopped).toMatchObject({
      node: precheck,
      after: true,
      failed: ['sw-edge-04'],
    });
    const s = summarizeRun(o.text, o.code?.routes ?? {});
    expect(s.nodes[precheck]?.failed_hosts ?? []).toEqual([]);
    expect(s.failures.map((f) => [f.host, f.node])).toEqual([['sw-edge-04', precheck]]);
    expect(s.outcome).toEqual({});
    keep('retry-then-stop', o);
  });

  it('a host that went on by its fail port, then stop before a step: it keeps that route', () => {
    const o = get('stop: step past a failure by its fail port, then stop before the next step');
    const precheck = idOf(EDGE, 'precheck');
    expect(o.pauses.map((p) => p.kind)).toEqual(['failure', 'step']);
    const stopped = stepState(o.events).stopped;
    expect(stopped?.after).toBeUndefined();
    expect(stopped?.failed).toBeUndefined();
    expect(stopped?.node).toBe(o.pauses[1]?.node);
    const s = summarizeRun(o.text, o.code?.routes ?? {});
    expect(s.nodes[precheck]?.failed_hosts).toEqual(['sw-edge-04']);
    expect(s.failures).toEqual([]);
    keep('fail-port-then-stop', o);
  });

  it('a failure outside the rescue names its task and message; Retry is not offered, said once', () => {
    const o = get('hard: a failure outside the rescue names its task and message, no Retry');
    const fail = o.pauses.find((p) => p.kind === 'failure');
    expect(fail?.failed).toHaveLength(1);
    expect(fail?.failed?.[0]).toMatchObject({ host: 'h02', hard: true });
    expect(fail?.failed?.[0]?.task).toMatch(/include the role/);
    expect(fail?.failed?.[0]?.msg).toMatch(/no_such_role_here/);
    expect(fail?.retryRefused).toMatch(/^Ansible took the failed host out of the run/);
    expect(o.out).toMatch(/h02: \[prep\] include the role: .*no_such_role_here/);
  });

  it('pauses for a failed include the step took on, without the localhost in its play', () => {
    const o = get('include: a failed include the step took on');
    const fail = o.pauses.find((p) => p.kind === 'failure');
    expect(fail?.failed?.map((f) => f.host)).toEqual(['h02']);
    expect(fail?.failed?.[0]?.msg).toMatch(/no_such_tasks_here/);
    expect(fail?.retryRefused).toBeUndefined();
    expect(fail?.hosts).toContain('h01');
    expect(fail?.hosts).not.toContain('localhost');
  });

  it('retry runs the step again for the failed hosts; a second failure pauses again', () => {
    const o = get('retry: a second failure pauses again, then continue');
    const key = keyOf(EDGE);
    const fails = o.pauses.filter((p) => p.kind === 'failure');
    expect(fails.map((p) => `${key(p.node)}#${p.attempt}`)).toEqual([
      'precheck#1',
      'precheck#2',
      'validate#1',
    ]);
    const retry = o.events.find((e) => e.event === 'retry');
    expect(retry).toMatchObject({ hosts: ['sw-edge-04'], attempt: 2 });
    // AFD-375: after a Retry that fails again, every host still waits at the pause.
    expect(fails[1]?.hosts.sort()).toEqual(EDGE_HOSTS);
    expect(fails[1]?.failed?.map((f) => f.host)).toEqual(['sw-edge-04']);
    // The summary forgets the first attempt: the same routes as a run without Retry.
    const plain = get('failure: continue at each failure pause routes as without');
    const s = summarizeRun(o.text, o.code?.routes ?? {});
    expect(s.nodes).toEqual(summarizeRun(plain.text, plain.code?.routes ?? {}).nodes);
    expect(o.rc).toBe(plain.rc);
  });

  it('pauses for an unreachable host when the filter asks, beside failed ones', () => {
    const o = get('unreachable: the filter pauses for a host routed unreachable');
    const key = keyOf(LEVELS);
    const fails = o.pauses.filter((p) => p.kind === 'failure');
    expect(fails.map((p) => key(p.node))).toEqual(['prepare', 'connect', 'gate']);
    expect(fails[1]?.failed).toEqual([
      { host: 'h07', task: '', msg: 'Unreachable', unreachable: true },
    ]);
    // Hosts of one task fail in the order Ansible's workers report them: either may come first.
    expect(fails[2]?.failed?.map((f) => f.host).sort()).toEqual(['h03', 'h04']);
  });

  it('retry: the step succeeds the second time and the host goes on by ok', () => {
    const o = get('retry: the step succeeds the second time');
    const fails = o.pauses.filter((p) => p.kind === 'failure');
    expect(fails).toHaveLength(1);
    expect(fails[0]?.failed?.map((f) => f.host)).toEqual(['h02']);
    expect(o.rc).toBe(0);
    const s = summarizeRun(o.text, o.code?.routes ?? {});
    const check = s.nodes[idOf(RETRY, 'check')] ?? {};
    expect(check.ok_hosts).toEqual(['h01', 'h02', 'h03']);
    expect(check.failed_hosts ?? []).toEqual([]);
    expect(s.nodes[idOf(RETRY, 'fix')]).toBeUndefined();
    expect(s.outcome).toEqual({});
    const off = get('retry: off without failure filter, as a plain run');
    expect(off.pauses).toHaveLength(0);
    expect(off.rc).toBe(2);
    expect(results(off).some((r) => r.startsWith('h02 ok [fix]'))).toBe(true);
  });

  // AFD-401: inspecting a variable masked it; a failure message, a pause reason and the terminal
  // showed its plain text.
  it('masks vaulted and secret-named values in messages, pause reasons and output', () => {
    const o = get('leak: failure messages with vaulted and secret-named values, debug run');
    const fail = o.pauses.find((p) => p.kind === 'failure');
    expect(fail?.failed?.map((f) => f.host).sort()).toEqual(['h02', 'h03']);
    expect(fail?.failed?.find((f) => f.host === 'h02')?.msg).toMatch(
      /^bad login \*{8} for db \*{8} \(/,
    );
    expect(fail?.failed?.find((f) => f.host === 'h03')?.msg).toBe('whole-file ********');
    const failed = o.events.filter((e) => e.event === 'result' && e.status === 'failed');
    expect(failed.map((e) => e.msg)).toContainEqual(expect.stringMatching(/^bad login \*{8}/));
    expect(o.out).toMatch(/bad login \*{8} for db \*{8}/);
    expect(o.out).toMatch(/login \*{8} \/ \*{8} \/ \*{8}/);
    for (const name of [
      'leak: failure messages with vaulted and secret-named values, debug run',
      'leak: the same failures, step-by-step run without the debugger',
    ]) {
      const r = get(name);
      expect(r.out).toMatch(/whole-file \*{8}/);
      expect(leaks(r.text)).toEqual([]);
      expect(leaks(r.out)).toEqual([]);
    }
  });
});
