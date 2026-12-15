// Dev-only harness: runs the real webview against an in-page fake host that reuses src/core
// (commands, validation) and the ELK auto-layout, with a theme switcher approximating VS Code's
// default themes. `just harness`, then http://localhost:5178/harness/index.html?flow=os-upgrade
import edgeBaseline from '../../../examples/edge-baseline.flow.yaml?raw';
import osUpgrade from '../../../examples/os-upgrade.flow.yaml?raw';
import firewallUpgrade from '../../../samples/firewall-upgrade.flow.yaml?raw';
import hello from '../../../samples/hello.flow.yaml?raw';
import awxImport from '../../../test/fixtures/awx/import/edge-upgrade.flow.yaml?raw';
import awxJob from '../../../test/fixtures/awx/job-events.json';
import awxE2e from '../../../test/fixtures/awx/repo/flows/awx-e2e/awx-e2e.flow.yaml?raw';
import builtin from '../../../test/fixtures/catalog/files/ansible.builtin@2.19.4.json';
import utils from '../../../test/fixtures/catalog/files/ansible.utils@5.1.2.json';
import eos from '../../../test/fixtures/catalog/files/arista.eos@10.0.1.json';
import ios from '../../../test/fixtures/catalog/files/cisco.ios@9.0.3.json';
import edgeDrift from '../../../test/fixtures/drift/flows/edge-drift/edge-drift.flow.yaml?raw';
import driftScan from '../../../test/fixtures/drift/scan.json';
import annotated from '../../../test/fixtures/flows/annotated.flow.yaml?raw';
import handWritten from '../../../test/fixtures/flows/hand-written.flow.yaml?raw';
import valueOrigin from '../../../test/fixtures/flows/value-origin.flow.yaml?raw';
import valueOriginRepo from '../../../test/fixtures/flows/value-origin-repo.flow.yaml?raw';
import wireLanes from '../../../test/fixtures/flows/wire-lanes.flow.yaml?raw';
import sampleImport from '../../../test/fixtures/import/sample-site.flow.yaml?raw';
import lensFixture from '../../../test/fixtures/lens/facts.json';
import lensE2e from '../../../test/fixtures/lens/flows/lens-e2e/lens-e2e.flow.yaml?raw';
import { awxEventsToLines, playNodes } from '../../core/awx/events';
import type { AwxJobEvent } from '../../core/awx/types';
import { badgesOf, metaOf } from '../../core/catalog/rank';
import type { CatalogPlugin, CollectionFile } from '../../core/catalog/types';
import type { CodeScan } from '../../core/drift/types';
import { engineFor } from '../../core/engine/engines';
import { codePreview } from '../../core/engine/preview';
import { type FlowCommand, planCommand } from '../../core/flow/commands';
import { completeIds } from '../../core/flow/completeIds';
import { parseFlow } from '../../core/flow/document';
import { createIdFactory } from '../../core/flow/ids';
import { buildModel, ROOT } from '../../core/flow/model';
import { openFailPorts } from '../../core/flow/openPorts';
import { quietRepoReads, repoFindings } from '../../core/flow/origin';
import { nodeDesigns } from '../../core/flow/semantic';
import { newFlowText } from '../../core/flow/template';
import type { FlowDocument } from '../../core/flow/types';
import { validateFlow } from '../../core/flow/validate';
import { SECRET } from '../../core/import/secrets';
import type { VarIndex } from '../../core/inventory/varIndex';
import { type HistoryEntry, timingStats } from '../../core/lens/history';
import type { CodeFacts, InventoryFacts, LensId } from '../../core/lens/types';
import type { CatalogRequest, HostMessage, Snapshot, WebviewMessage } from '../../core/protocol';
import { type RecordedInput, type RunSummary, summarizeRun } from '../../core/run/events';
import { type LaunchFacts, launchFields } from '../../core/run/launch';
import type { PausePoint } from '../../core/run/step';
import { planScenarioEdit, type ScenarioRequest } from '../../core/scenario/edit';
import { followPaths, pathChanges } from '../../core/scenario/follow';
import { checkLive, simulatedEnds } from '../../core/scenario/live';
import { scenarioTemplate } from '../../core/scenario/scenarios';
import type { ThemeKind } from '../../core/theme';
import { autoPositions, layoutLevel, shownLayout } from '../../node/autoLayout';
import { applyStandaloneTheme } from '../theme/standalone';
import { fakeVarIndex } from './repoVars';

/** IDs that are the same on every load (`01JDGKS…0001`, `…0002`, …). */
function fixedIds(): () => string {
  let n = 0;
  return () => `01JDGKS${String(++n).padStart(19, '0')}`;
}

const FLOWS: Record<string, string> = {
  'edge-baseline': edgeBaseline,
  // AFD-65: edge-baseline in format 2 with notes, a section and text.
  annotated,
  'os-upgrade': osUpgrade,
  // AFD-22: the bundled sample, and a flow as New Flow makes it (screenshots for the guides).
  'firewall-upgrade': firewallUpgrade,
  // AFD-74: the smallest sample, for the README and How flows work.
  hello,
  // Fixed IDs: the screenshots come out the same on every run.
  new: newFlowText('NTP baseline', 'ntp-baseline', fixedIds()),
  'hand-written': handWritten,
  'edge-drift': edgeDrift,
  'awx-e2e': awxE2e,
  'lens-e2e': lensE2e,
  'awx-import': awxImport,
  // AFD-28: the sample playbooks imported as is (Tutorial 5).
  'playbook-import': sampleImport,
  // AFD-345: wires that share a line run side by side.
  'wire-lanes': wireLanes,
  // AFD-339: where a value comes from (tooltips, Details rows, Data lens titles).
  'value-origin': valueOrigin,
  // AFD-340: and with the repository's variables (a fake repository, repoVars.ts).
  'value-origin-repo': valueOriginRepo,
  // AFD-16: an empty *.flow.yaml, and one that is not a flow.
  empty: '',
  broken: 'flow: [not closed\n',
};
/** Lens facts (M8) as the host would gather them for the lens-e2e fixture. */
let lensTargets = 'edge_switches';
let lensOpen: LensId | null = null;
/** AFD-340: the fake repository's variables, once sent. */
let vars: VarIndex | undefined;
const params = new URLSearchParams(location.search);
/** The root playbook with the level's first two steps in it, as an edited file would list them. */
function harnessHandEdits() {
  const doc = parseFlow(text).doc;
  const steps = (doc?.nodes ?? []).filter((n) => n.type !== 'start' && n.type !== 'end');
  return [
    {
      name: `${doc?.flow.key ?? 'flow'}.yml`,
      nodes: steps.slice(0, 2).map((n) => n.id),
      finding: 'code:hand-edit:harness',
      // AFD-451: `?edited=kept` shows it kept with a reason.
      ...(params.get('edited') === 'kept'
        ? {
            accepted: {
              reason: 'A vendor workaround until the role handles it',
              by: 'Dana Whitfield',
            },
          }
        : {}),
    },
  ];
}

let text = FLOWS[params.get('flow') ?? 'edge-baseline'] ?? edgeBaseline;
/** The flow as loaded: the Changes lens's "HEAD" (AFD-57). */
const committed = text;
let version = 1;
const undo: string[] = [];
const newId = createIdFactory();

/** The harness's theme buttons and `?theme=` values, as kinds of the standalone theme. */
const THEMES: Record<string, ThemeKind> = { light: 'light', dark: 'dark', hc: 'hc-dark' };

function setTheme(name: string) {
  applyStandaloneTheme(document, THEMES[name] ?? 'light');
}

/**
 * AFD-116: the flow's scenarios file, as the host keeps it: none until New Scenario.
 */
let scenarios: string | undefined;
const scenarioUndo: (string | undefined)[] = [];

/**
 * AFD-414: a starter scenarios file and a server's latest checks of it: the first failed at a
 * commit, the second passed before the flow changed (stale), the rest not checked yet.
 */
function readonlyScenarios(): void {
  const doc = parseFlow(text).doc;
  if (!doc) return;
  const starter = scenarioTemplate(doc);
  scenarios = `${starter}${starter.slice(starter.indexOf('  - name:')).replace(/name: .*/, 'name: second scenario')}`;
  const check = checkLive(doc, scenarios);
  sendCheck();
  const [first, second] = check.results;
  toWebview({
    type: 'scenarioResults',
    keys: Object.fromEntries(check.names.map((n) => [n, `key-${n}`])),
    results: [
      ...(first
        ? [
            {
              name: first.name,
              key: `key-${first.name}`,
              state: 'failed' as const,
              label: 'at a1b2c3d, Ansible',
              at: new Date(Date.now() - 300_000).toISOString(),
              result: {
                ...first,
                passed: false,
                hosts: first.hosts.map((h, i) => (i ? h : { ...h, actual: 'not run' })),
              },
            },
          ]
        : []),
      ...(second
        ? [{ name: second.name, key: 'key-old', state: 'passed' as const, commit: '4c5d6e7f' }]
        : []),
    ],
  });
}

/** The live check the host sends after each change (AFD-115). */
function sendCheck(): void {
  const doc = parseFlow(text).doc;
  if (!doc) return;
  toWebview({ type: 'scenarioCheck', check: checkLive(doc, scenarios), undo: scenarioUndo.length });
}

function scenarioEdit(request: ScenarioRequest): { ok: boolean; error?: string } {
  const doc = parseFlow(text).doc;
  if (!doc) return { ok: false, error: 'The flow does not read' };
  let cmd = request;
  if (request.kind === 'acceptEnds') {
    const s = checkLive(doc, scenarios).scenarios.find((x) => x.name === request.name);
    if (!s) return { ok: false, error: `No scenario named "${request.name}"` };
    cmd = { kind: 'setExpect', name: s.name, expect: simulatedEnds(doc, s) };
  } else if (request.kind === 'add' && Object.keys(request.scenario.expect ?? {}).length === 0)
    cmd = {
      ...request,
      scenario: { ...request.scenario, expect: simulatedEnds(doc, request.scenario) },
    };
  if (cmd.kind === 'acceptEnds') return { ok: false, error: 'Nothing to accept' };
  try {
    const plan = planScenarioEdit(scenarios, cmd, doc);
    scenarioUndo.push(scenarios);
    scenarios = plan.text;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

function toWebview(m: HostMessage) {
  window.postMessage(m, '*');
}

async function snapshot(): Promise<Snapshot> {
  const parsed = parseFlow(text);
  if (!parsed.doc) {
    return {
      docVersion: version,
      doc: null,
      stale: true,
      parseError: parsed.errors[0]?.message,
      ...(parsed.errors.length === 1 && !text.replace(/#.*$/gm, '').trim() ? { empty: true } : {}),
      file: `${params.get('flow') ?? 'harness'}.flow.yaml`,
      findings: [],
      openPorts: [],
      autoPositions: {},
    };
  }
  const { model, findings: checked } = validateFlow(parsed.doc);
  // AFD-340: as the host adds them when it has read the repository.
  const findings = vars
    ? [...quietRepoReads(checked, model, vars), ...(repoFindings(model, vars) as typeof checked)]
    : checked;
  // As the host shows it (AFD-23).
  const layout = shownLayout(model);
  const shown = layout === model.doc.layout ? model.doc : { ...model.doc, layout };
  const preview = findings.some((f) => f.severity === 'error')
    ? undefined
    : codePreview(parsed.doc, 'harness.flow.yaml');
  // Written by hand (AFD-19): the flow as shown has its missing IDs filled.
  const gaps = findings.filter((f) => f.code === 'missing-id' || f.code === 'unknown-key').length;
  return {
    docVersion: version,
    doc: shown,
    stale: false,
    findings: [...findings, ...(preview?.findings ?? [])],
    openPorts: openFailPorts(model),
    autoPositions: Object.assign(
      {},
      ...(await Promise.all([...model.levels.values()].map((l) => autoPositions(l, shown.layout)))),
    ),
    plays: preview?.plays,
    ...(gaps > 0 ? { idGaps: gaps } : {}),
  };
}

function apply(input: FlowCommand): {
  ok: boolean;
  error?: string;
  created?: string;
  pasted?: string[];
} {
  const cmd = input.kind === 'setDecision' && !input.by ? { ...input, by: 'harness-user' } : input;
  try {
    const r = planCommand(text, cmd, { newId });
    if (r.edits.length > 0) {
      // AFD-115: renamed and moved steps are renamed in the scenarios file too.
      const before = parseFlow(text).doc;
      const after = parseFlow(r.text).doc;
      if (scenarios !== undefined && before && after)
        scenarios = followPaths(scenarios, pathChanges(before, after))?.text ?? scenarios;
      undo.push(text);
      text = r.text;
      version++;
    }
    return { ok: true, created: r.created, pasted: r.pasted };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// No SQLite in a browser: the harness catalog is the test fixture with word matching.
const PLUGINS = ([builtin, ios, eos, utils] as unknown as CollectionFile[]).flatMap(
  (f) => f.plugins,
);
const CTX = { collections: ['cisco.ios', 'ansible.utils'], platforms: ['cisco.ios'] };

const CHECK_BGP = `#!/usr/bin/env python3
import argparse, json, os

parser = argparse.ArgumentParser()
parser.add_argument("--site", required=True, help="Site the report is for")
parser.add_argument("--timeout", type=int, default=30, help="Seconds to wait for a device")
parser.add_argument("--no-color", action="store_true", help="Plain output")
args = parser.parse_args()
data = json.loads(os.environ["AFD_INPUT"])
print(json.dumps({"vrf": data.get("vrf")}))
`;

function catalogAnswer(r: CatalogRequest): unknown {
  switch (r.op) {
    case 'search': {
      const words = r.query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 2);
      return PLUGINS.filter((p) => !r.types || r.types.includes(p.type))
        .map((p) => {
          const hay = `${p.fqcn} ${p.short_description} ${p.description}`.toLowerCase();
          return { p, score: words.filter((w) => hay.includes(w)).length };
        })
        .filter((x) => x.score > 0 || words.length === 0)
        .sort((a, b) => b.score - a.score)
        .map(({ p, score }) => {
          const badges = badgesOf(p, metaOf(p), CTX);
          return {
            fqcn: p.fqcn,
            type: p.type,
            collection: p.collection,
            short_description: p.short_description,
            score,
            match: '',
            badges,
            dimmed: badges.includes('other-platform'),
          };
        });
    }
    case 'names':
      return PLUGINS.filter((p) => p.type === r.type).map((p) => ({
        name: p.collection === 'ansible.builtin' ? p.name : p.fqcn,
        fqcn: p.fqcn,
        doc: p.short_description,
      }));
    case 'doc': {
      const p = PLUGINS.find((x) => x.fqcn === r.fqcn) as CatalogPlugin | undefined;
      const file = ([builtin, ios, eos, utils] as unknown as CollectionFile[]).find(
        (f) => f.collection === p?.collection,
      );
      return p ? { ...p, collection_version: file?.version } : null;
    }
    case 'roles':
      return [
        {
          name: 'ios_upgrade',
          path: 'roles/ios_upgrade',
          tasks: ['main', 'stage', 'reload'],
          entry_points: {
            main: {
              short_description: 'Upgrade IOS images',
              description: '',
              options: { image: { type: 'str', description: 'Image file name', required: true } },
            },
          },
        },
        { name: 'notify', path: 'roles/notify', tasks: ['main'], entry_points: {} },
      ];
    case 'script':
      // AFD-458: one script the harness knows; any other path is a file it cannot read.
      return r.path === 'scripts/check_bgp.py' ? { path: r.path, text: CHECK_BGP } : null;
    case 'playbooks':
      return [
        {
          path: 'playbooks/backup.yml',
          plays: [{ name: 'Back up configs', hosts: '{{ afd_hosts }}' }],
        },
      ];
    default:
      return { state: 'ready' };
  }
}

// No probe in a browser: Re-sync answers with the drift fixture's real scan (M6).
function fakeScan(): CodeScan {
  return {
    at: new Date().toISOString(),
    environment: 'harness (scan fixture)',
    git: {
      branch: 'main',
      commit: '4f2c1a9',
      when: new Date(Date.now() - 5 * 60_000).toISOString(),
      dirty: [],
    },
    ...(driftScan as unknown as Omit<CodeScan, 'at' | 'environment' | 'git'>),
  };
}

async function onMessage(m: WebviewMessage) {
  switch (m.type) {
    case 'sync':
      toWebview({ type: 'sync', state: 'syncing' });
      toWebview({ type: 'lensFacts', facts: { code: lensFixture.code as unknown as CodeFacts } });
      setTimeout(() => toWebview({ type: 'sync', state: 'done', scan: fakeScan() }), 300);
      break;
    case 'handEdit':
      console.info('[host] hand edit', m.action, m.file);
      break;
    case 'driftAction':
      console.info('[host] drift action', m.action);
      toWebview({ type: 'ack', reqId: m.reqId, ok: true });
      break;
    case 'catalog':
      setTimeout(
        () =>
          toWebview({
            type: 'catalogReply',
            reqId: m.reqId,
            ok: true,
            result: catalogAnswer(m.request),
          }),
        60,
      );
      break;
    case 'ready':
      // AFD-270: `?viewer=1` shows the designer as a host that only shows and runs flows gets it.
      toWebview({
        type: 'config',
        testMode: true,
        expandSubflows: true,
        ...(params.has('viewer') ? { viewer: true } : {}),
        // AFD-346: `?run=step` (paused) and `?run=stepped` (stopped) as VS Code runs them.
        ...(params.get('run')?.startsWith('step') || params.has('steps') ? { stepRuns: true } : {}),
        // ADR-0040: `?run=failure` a debug run paused where a host failed; `?debug=1` debug runs.
        ...(params.get('run') === 'failure' || params.has('debug')
          ? { stepRuns: true, debugRuns: true }
          : {}),
        // AFD-414: `?scenarios=readonly` as Ansible Flow Server shows a flow's checked scenarios.
        ...(params.get('scenarios') === 'readonly' ? { scenarios: 'readonly' as const } : {}),
      });
      if (params.get('scenarios') === 'readonly') readonlyScenarios();
      // AFD-73: hidden, so other screenshots stay as they were; its own shot shows it.
      toWebview({ type: 'firstFlow', hidden: true, done: [] });
      toWebview({
        type: 'catalogStatus',
        status: { state: 'ready', environment: 'harness fixture', platforms: CTX.platforms },
      });
      // AFD-340: the fake repository's variables, for the flow that shows them (or `?vars=1`).
      if (params.get('flow') === 'value-origin-repo' || params.has('vars')) {
        const doc = parseFlow(text).doc;
        if (doc) {
          vars = await fakeVarIndex(doc);
          toWebview({ type: 'varIndex', index: vars, openFiles: true });
        }
      }
      toWebview({ type: 'snapshot', snapshot: await snapshot() });
      sendCheck();
      // AFD-341: `?run=past` shows a finished run with the values each step's inputs had.
      // AFD-346: a step-by-step run paused before a step, or stopped there, with a pause point.
      if (['step', 'stepped', 'failure'].includes(params.get('run') ?? '')) {
        const doc = parseFlow(text).doc;
        if (doc) {
          const run = stepRunView(
            doc,
            params.get('run') === 'stepped',
            params.get('run') === 'failure',
          );
          pausePoints = run.points;
          toWebview({ type: 'pausePoints', points: pausePoints });
          toWebview({ type: 'run', run: run.view });
          useUi.getState().setMode('run');
        }
      }
      if (params.get('run') === 'past') {
        const doc = parseFlow(text).doc;
        if (doc) {
          toWebview({ type: 'run', run: pastRun(doc) });
          useUi.getState().setMode('run');
        }
      }
      // AFD-93: a clean workspace, so the first screen is measured as a newcomer sees it;
      // `?repo=problems` shows the line a workspace with problems gets.
      toWebview({
        type: 'repoState',
        state:
          params.get('repo') === 'problems'
            ? { flows: 7, withErrors: 1, editedByHand: 1, outOfDate: 2 }
            : { flows: 7, withErrors: 0, editedByHand: 0, outOfDate: 0 },
        // AFD-450: `?edited` shows the flow's root playbook as edited by hand.
        ...(params.has('edited') ? { handEdits: harnessHandEdits() } : {}),
      });
      break;
    case 'completeIds': {
      const done = completeIds(text, newId);
      if (done.text !== text) {
        undo.push(text);
        text = done.text;
        version++;
      }
      toWebview({ type: 'snapshot', snapshot: await snapshot() });
      break;
    }
    case 'initFlow':
      undo.push(text);
      text = newFlowText('Empty', 'empty', createIdFactory());
      version++;
      toWebview({ type: 'snapshot', snapshot: await snapshot() });
      break;
    case 'command': {
      const result = apply(m.command);
      toWebview({ type: 'ack', reqId: m.reqId, ...result });
      toWebview({ type: 'snapshot', snapshot: await snapshot() });
      sendCheck();
      break;
    }
    // AFD-116: scenario changes from the designer, as the host makes them.
    case 'scenarioEdit': {
      const result = scenarioEdit(m.request);
      sendCheck();
      toWebview({ type: 'ack', reqId: m.reqId, ...result });
      break;
    }
    case 'scenarioUndo': {
      const had = scenarioUndo.length > 0;
      if (had) scenarios = scenarioUndo.pop();
      sendCheck();
      toWebview({
        type: 'ack',
        reqId: m.reqId,
        ok: had,
        ...(had ? {} : { error: 'No scenario change to undo' }),
      });
      break;
    }
    case 'openScenarios':
      // The harness shows the file in the console, as a text editor would.
      console.log(scenarios);
      break;
    case 'tidyUp': {
      const doc = parseFlow(text).doc;
      const level = doc ? buildModel(doc).levels.get(m.level ?? ROOT) : undefined;
      if (level) apply({ kind: 'tidyUp', positions: await layoutLevel(level) });
      toWebview({ type: 'snapshot', snapshot: await snapshot() });
      break;
    }
    // AFD-82: the designer's Run opens the launch dialog; its Run starts the fake run below.
    case 'run': {
      const doc = parseFlow(text).doc;
      if (!doc) break;
      launchMode = m.mode;
      toWebview({
        type: 'launch',
        plan: {
          token: 'harness',
          mode: m.mode,
          flow: doc.flow.name,
          // AFD-95: with groups to pick, the hosts start empty, and each group says what it holds.
          fields: launchFields(doc, {}, m.mode === 'check', false),
          groups: ['core', 'edge', 'lab'],
          groupHosts: {
            core: { count: 2, hosts: ['core-sp-01', 'core-sp-02'] },
            edge: { count: 3, hosts: ['edge-sw-01', 'edge-sw-02', 'edge-sw-03'] },
            lab: { count: 4, hosts: ['lab-sw-01', 'lab-sw-02', 'lab-sw-03', 'lab-sw-04'] },
          },
          factsError: 'Pick the hosts to run on: a group below, or host names',
          vault: false,
          environment: 'harness (fake)',
          inventory: 'inventory/lab.ini',
          // AFD-346: VS Code offers step by step; Run Step by Step ticks it.
          ...(params.has('steps') || params.has('debug')
            ? { steps: { on: m.step === true, ...(m.debug ? { debug: true } : {}) } }
            : {}),
        },
      });
      break;
    }
    // AFD-346: the buttons and the node menu, on the fake run.
    case 'stepRun':
      console.log('harness: step-by-step command', m.command);
      break;
    case 'setPausePoint':
      pointSettings = pointSettings.filter((p) => p.node !== m.node);
      if (m.point === null) pausePoints = pausePoints.filter((n) => n !== m.node);
      else {
        if (!pausePoints.includes(m.node)) pausePoints = [...pausePoints, m.node];
        if (typeof m.point !== 'string' && (m.point.condition || m.point.hits || m.point.log))
          pointSettings.push(m.point);
      }
      toWebview({ type: 'pausePoints', points: pausePoints, settings: pointSettings });
      break;
    case 'setFailureFilters':
      toWebview({
        type: 'pausePoints',
        points: pausePoints,
        settings: pointSettings,
        failures: m.failures,
      });
      break;
    case 'togglePausePoint':
      pausePoints = pausePoints.includes(m.node)
        ? pausePoints.filter((n) => n !== m.node)
        : [...pausePoints, m.node];
      toWebview({ type: 'pausePoints', points: pausePoints });
      break;
    case 'launchCheck': {
      const hosts = Object.values(m.inputs).filter(Array.isArray).flat().map(String);
      toWebview({ type: 'launchFacts', token: m.token, facts: harnessFacts(hosts) });
      break;
    }
    case 'launchCancel':
    case 'launchSwitch':
    case 'launchSave':
      break;
    case 'launchRun': {
      // No Ansible in a browser: fake a happy-path run so the run UI can be looked at.
      const mode = launchMode;
      const doc = parseFlow(text).doc;
      if (!doc) break;
      const startedAt = new Date().toISOString();
      const base = {
        id: 'harness',
        mode,
        startedAt,
        environment: 'harness (fake)',
        source: 'local' as const,
      };
      toWebview({ type: 'run', run: { ...base, state: 'running' } });
      const { routes } = engineFor(doc).generate(doc, { source: 'harness.flow.yaml' });
      const hosts = ['sw-edge-01', 'sw-edge-02'];
      const nodes: Record<string, Record<string, string[]>> = {};
      const happy = Object.values(routes).filter((r) =>
        /^(ok_hosts|true|approved|branch_[0-9]+)$/.test(r.port),
      );
      const empty = { outcome: {}, failures: [], unreachable: [], hosts, stoppedEarly: false };
      // AFD-81: a live run, one step every 700 ms (the host pushes at most every 500 ms).
      const order = [...new Set(happy.map((r) => r.node))];
      order.forEach((node, i) => {
        setTimeout(
          () => {
            for (const r of happy.filter((x) => x.node === order[i - 1]))
              nodes[r.node] = { ...nodes[r.node], [r.port]: hosts };
            const summary = { ...empty, nodes: structuredClone(nodes), running: node };
            toWebview({ type: 'run', run: { ...base, state: 'running', summary } });
          },
          300 + i * 700,
        );
      });
      setTimeout(
        () => {
          for (const r of happy) nodes[r.node] = { ...nodes[r.node], [r.port]: hosts };
          const summary = { ...empty, nodes };
          toWebview({
            type: 'run',
            run: { ...base, state: 'done', rc: 0, finishedAt: new Date().toISOString(), summary },
          });
        },
        300 + order.length * 700,
      );
      break;
    }
    case 'runOutput':
      toWebview({
        type: 'runOutputReply',
        reqId: m.reqId,
        entries: [
          { task: 'Gather the facts', status: 'ok', changed: false },
          {
            task: 'Say hello',
            status: 'ok',
            changed: false,
            out: { msg: `Hello from ${m.host}` },
          },
        ],
      });
      break;
    case 'launchAwx': {
      // Replays the lab's real AWX job of awx-e2e (test/fixtures/awx) for Run mode checks.
      const doc = parseFlow(text).doc;
      if (!doc) break;
      const { routes } = engineFor(doc).generate(doc, { source: 'harness.flow.yaml' });
      const summary = summarizeRun(
        awxEventsToLines(awxJob.events as AwxJobEvent[], playNodes(doc)),
        routes,
      );
      const awx = {
        jobId: awxJob.job.id,
        url: `https://awx.example.net/#/jobs/playbook/${awxJob.job.id}/output`,
        template: `AFD · ${doc.flow.key}`,
        status: 'running',
        revision: awxJob.job.scm_revision,
        revisionMismatch: true,
      };
      const base = {
        id: 'harness-awx',
        mode: 'real' as const,
        startedAt: awxJob.job.started,
        source: 'awx' as const,
        flowVersion: doc.flow.version,
        design: nodeDesigns(doc),
        environment: `AWX: ${awx.template}`,
      };
      toWebview({ type: 'run', run: { ...base, state: 'running', awx } });
      setTimeout(() => {
        const done = { ...awx, status: awxJob.job.status };
        const finishedAt = awxJob.job.finished ?? undefined;
        toWebview({
          type: 'run',
          run: { ...base, state: 'done', rc: 2, finishedAt, awx: done, summary },
        });
      }, 1200);
      break;
    }
    case 'lens': {
      lensOpen = m.lens;
      if (!m.lens) break;
      toWebview({
        type: 'lensFacts',
        facts: {
          code: lensFixture.code as unknown as CodeFacts,
          timing: timingStats(lensFixture.history as HistoryEntry[]),
        },
      });
      if (m.lens === 'changes') {
        const base = parseFlow(committed).doc;
        toWebview({
          type: 'lensFacts',
          facts: {
            compare: {
              state: 'ready',
              ref: 'HEAD',
              label: 'HEAD (main)',
              refs: [
                { ref: 'HEAD', label: 'HEAD (main)' },
                { ref: '4f2a9c1', label: '4f2a9c1 Add the approval gate · 2026-10-30' },
              ],
              base,
            },
          },
        });
      }
      if (m.lens === 'inventory' || m.lens === 'access') {
        toWebview({
          type: 'lensFacts',
          facts: { inventory: { state: 'loading', targets: lensTargets } },
        });
        setTimeout(() => {
          const facts = { ...(lensFixture.inventory as InventoryFacts), targets: lensTargets };
          toWebview({
            type: 'lensFacts',
            facts: { inventory: { state: 'ready', facts, targets: lensTargets } },
          });
        }, 400);
      }
      break;
    }
    case 'setTargets': {
      const t = window.prompt('Flow targets', lensTargets);
      if (t) lensTargets = t;
      void onMessage({ type: 'lens', lens: lensOpen, refresh: true });
      break;
    }
    case 'requestPaste':
      toWebview({
        type: 'clipboard',
        action: 'paste',
        text: (window as unknown as { harnessClip?: string }).harnessClip ?? '',
        at: m.at,
      });
      break;
    case 'copyText':
      // The page's own clipboard stands in for VS Code's (AFD-17); harnessClip shows what was sent.
      (window as unknown as { harnessClip?: string }).harnessClip = m.text;
      void navigator.clipboard?.writeText(m.text).catch(() => undefined);
      console.info(`[clipboard] ${m.count} node(s)`);
      break;
    case 'perf':
      console.info(`[perf] ${m.event} v${m.docVersion}: ${m.ms.toFixed(1)} ms`);
      break;
    case 'cspViolation':
      console.warn('[csp]', m.detail);
      break;
    default:
      console.info('[host]', m);
  }
}

// `?keep`: the canvas state survives a reload, as VS Code keeps it for a hidden panel (AFD-455).
const KEEP = new URLSearchParams(location.search).has('keep') ? 'afd-harness-state' : null;
let state: unknown;
try {
  if (KEEP) state = JSON.parse(sessionStorage.getItem(KEEP) ?? 'null') ?? undefined;
} catch {
  state = undefined;
}
(window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
  postMessage: (m: WebviewMessage) => void onMessage(m),
  getState: () => state,
  setState: (s: unknown) => {
    state = s;
    try {
      if (KEEP) sessionStorage.setItem(KEEP, JSON.stringify(s));
    } catch {
      // A full or blocked store: the state lasts until the reload, as without ?keep.
    }
  },
});

window.addEventListener('keydown', async (e) => {
  if (
    (e.ctrlKey || e.metaKey) &&
    e.key === 'z' &&
    undo.length > 0 &&
    !(e.target instanceof HTMLInputElement)
  ) {
    text = undo.pop() ?? text;
    version++;
    toWebview({ type: 'snapshot', snapshot: await snapshot() });
  }
});

const bar = document.createElement('div');
bar.style.cssText =
  'position:fixed;right:330px;bottom:8px;z-index:50;display:flex;gap:4px;font:12px sans-serif';
for (const name of Object.keys(THEMES)) {
  const b = document.createElement('button');
  b.textContent = name;
  b.dataset.theme = name;
  b.onclick = () => setTheme(name);
  bar.append(b);
}
document.body.append(bar);
// `just docs-shots` (AFD-22): no harness controls in the screenshots.
if (params.has('shots')) bar.style.display = 'none';
setTheme(params.get('theme') ?? 'light');
(window as unknown as { afdText: () => string }).afdText = () => text;

// The webview store, so the browser pane can set what a pointer cannot (a group selection).
const { useUi } = await import('../store');
(window as unknown as { afdUi: unknown }).afdUi = useUi;
// The guide's screenshots show what they are about, not the format banner of the format 1
// examples (AFD-49); closed before the first render, so the opening view is the same.
if (params.has('shots')) useUi.setState({ formatDismissed: true });
await import('../main');
// Model builds, for the UX baseline's builds-per-snapshot metric (AFD-33).
(window as unknown as { afdModelStats: unknown }).afdModelStats = (
  await import('../../core/flow/model')
).modelStats;

/** The mode of the launch dialog the harness opened last. */
let launchMode: 'check' | 'real' = 'check';

/** The facts the harness shows for the dialog's hosts (AFD-82): every name counts as a host. */
function harnessFacts(hosts: string[]): LaunchFacts {
  return {
    sources: ['inventory/lab.ini (harness)'],
    count: hosts.length,
    hosts,
    unknown: [],
    uses: [],
    prod: hosts.filter((h) => /prod/.test(h)),
    vault: false,
    environment: 'harness (fake)',
  };
}

/**
 * AFD-341: a finished run of the flow on the fake repository's hosts, every host on the happy path,
 * with recorded input values: a default as written, a flow input's default, one host given
 * another value than the flow predicts, secret-looking names not recorded, the rest undefined.
 */
/** AFD-346: the pause points of the fake host. */
let pausePoints: string[] = [];
let pointSettings: PausePoint[] = [];

/**
 * AFD-346: a step-by-step run of the flow: the first steps done on three hosts, paused before the
 * next one (or stopped there), and a pause point further on.
 */
function stepRunView(doc: FlowDocument, stopped: boolean, failure = false) {
  const { routes } = engineFor(doc).generate(doc, { source: 'harness.flow.yaml' });
  const hosts = ['edge-ams-01', 'edge-ams-02', 'edge-ams-03'];
  const happy = Object.values(routes).filter((r) => /^(ok_hosts|true)$/.test(r.port));
  const order = [...new Set(happy.map((r) => r.node))].filter(
    (n) => doc.nodes.find((x) => x.id === n)?.type === 'task',
  );
  // The edge sample: done Pre-checks, waiting before Backup config, a pause point on Validate.
  const byKey = (key: string) => doc.nodes.find((n) => n.key === key)?.id;
  const known = byKey('backup-config');
  if (known)
    order.splice(
      0,
      order.length,
      ...[byKey('precheck'), known, byKey('validate')].filter((n): n is string => !!n),
    );
  const at = order[Math.min(1, order.length - 1)] ?? doc.nodes[0]?.id ?? '';
  const nodes: RunSummary['nodes'] = {};
  const start = doc.nodes.find((n) => n.type === 'start')?.id;
  const before = (n: string) =>
    n === start || (order.includes(n) && order.indexOf(n) < order.indexOf(at));
  for (const r of happy.filter((x) => before(x.node)))
    nodes[r.node] = { ...nodes[r.node], [r.port]: hosts };
  const summary: RunSummary = {
    hosts,
    nodes,
    outcome: {},
    failures: [],
    unreachable: [],
    stoppedEarly: false,
  } as RunSummary;
  const points = order.slice(-1);
  const startedAt = new Date(Date.now() - 95_000).toISOString();
  const base = {
    id: 'harness-step',
    mode: 'check' as const,
    startedAt,
    environment: 'docker: afd-ee:2.19',
    source: 'local' as const,
    summary,
  };
  const view = stopped
    ? {
        ...base,
        state: 'error' as const,
        rc: 2,
        errorCode: 'cancelled' as const,
        error: `Stopped before ${doc.nodes.find((n) => n.id === at)?.title ?? at}`,
        finishedAt: new Date().toISOString(),
        stoppedAt: at,
        step: {
          every: true,
          points,
          pauses: 2,
          stopped: { node: at, hosts, reason: 'driver' as const },
        },
      }
    : {
        ...base,
        state: 'running' as const,
        step: {
          every: true,
          points,
          pauses: 2,
          paused: {
            id: 'harness-2',
            node: at,
            play: 'step',
            hosts,
            since: Date.now() / 1000 - 30,
            timeout: 3600,
            // ADR-0040 §7: edge-ams-02 failed the step (fictional).
            ...(failure
              ? {
                  kind: 'failure' as const,
                  debug: true,
                  attempt: 1,
                  failed: [
                    {
                      host: 'edge-ams-02',
                      task: 'Push config',
                      msg: 'interface Gi0/3 rejected the change',
                    },
                  ],
                }
              : {}),
          },
        },
      };
  return { view, points };
}

function pastRun(doc: FlowDocument) {
  const { routes } = engineFor(doc).generate(doc, { source: 'harness.flow.yaml' });
  const hosts = ['core-ams-01', 'edge-ams-01', 'edge-ams-02'];
  const nodes: RunSummary['nodes'] = {};
  for (const r of Object.values(routes))
    if (/^(ok_hosts|true|approved|branch_[0-9]+)$/.test(r.port))
      nodes[r.node] = { ...nodes[r.node], [r.port]: hosts };
  const inputs: NonNullable<RunSummary['inputs']> = {};
  for (const node of doc.nodes) {
    const fields = Object.entries(node.inputs ?? {});
    if (fields.length === 0 || !nodes[node.id]) continue;
    inputs[node.id] = Object.fromEntries(
      hosts.map((host, i) => [
        host,
        Object.fromEntries(
          fields.map(([name, field], k): [string, RecordedInput] => {
            if (SECRET.test(name)) return [name, { missing: 'secret' }];
            const flowInput = field?.from?.startsWith('flow.')
              ? doc.flow.inputs?.[field.from.slice(5)]?.default
              : undefined;
            const value = field?.default ?? flowInput;
            if (value === undefined) return [name, { missing: 'undefined' }];
            // The last host had another value for the step's first input (the inventory's).
            if (i === hosts.length - 1 && k === 0 && typeof value === 'string')
              return [name, { value: '198.51.100.77' }];
            return [name, { value }];
          }),
        ),
      ]),
    );
  }
  const finishedAt = new Date().toISOString();
  return {
    id: 'harness-past',
    mode: 'real' as const,
    state: 'done' as const,
    rc: 0,
    startedAt: finishedAt,
    finishedAt,
    environment: 'harness (fake)',
    source: 'local' as const,
    flowVersion: doc.flow.version,
    summary: {
      nodes,
      outcome: {},
      failures: [],
      unreachable: [],
      hosts,
      stoppedEarly: false,
      inputs,
    } satisfies RunSummary,
  };
}
