# npm packages for other hosts

The code that is not tied to VS Code is also built as npm packages, so another program can read,
check, change and run flows the way the extension does. The first user is Ansible Flow Server.
The decision and its reasons are in [ADR-0036](adr/0036-packages-for-other-hosts.md).

| Package                  | Contents                                                             |
| ------------------------ | -------------------------------------------------------------------- |
| `@ansible-flow/core`     | The flow model, commands, validation, code generation, run summaries |
| `@ansible-flow/assets`   | The Python probe, the events callback, the schemas, the contract     |
| `@ansible-flow/node`     | Layout, runs, the probe client, the AWX client, the catalog, SSH     |
| `@ansible-flow/designer` | The designer for a web page                                          |

On npm from 0.85.0. Every release of the extension publishes all packages with the extension's
version (see [Publishing](#publishing)).

## Build them

```sh
just packages
```

stages each package in `dist/packages/<name>/` and checks it: a dry-run `npm pack`, an import of
every module from a plain Node script, a flow parsed, validated and generated through the package,
and a TypeScript file that imports it. CI runs the same. `node scripts/packages.mjs --pack` also
writes the tarballs a release publishes to `out/npm/`; they can be installed in another project
with `npm install <file>.tgz` to try a change before it is released.

The manifests are written by `scripts/packages.mjs`. The version and the version of each
dependency come from the root `package.json`; there is no second place to edit.

## Use a package

- **ES modules only.** `import`, not `require`.
- **A module is imported by its path in the source tree:** `src/core/flow/document.ts` is
  `@ansible-flow/core/flow/document`. There is no single entry file. A folder's `index.ts` is
  `<folder>/index`.
- **TypeScript:** set `"moduleResolution": "bundler"`. The type files import each other without
  file extensions.
- **Pin the exact version.** Before 1.0 a release may change any module.

```ts
import { engineFor } from '@ansible-flow/core/engine/engines';
import { parseFlow } from '@ansible-flow/core/flow/document';
import { createSchemaValidator } from '@ansible-flow/core/flow/schema';
import { validateFlow } from '@ansible-flow/core/flow/validate';

const parsed = parseFlow(text);
if (parsed.doc) {
  const findings = validateFlow(parsed.doc, createSchemaValidator()(parsed.doc)).findings;
  const code = engineFor(parsed.doc).generate(parsed.doc, { source: 'os-upgrade.flow.yaml' });
}
```

**Merging two versions of a flow** (three-way, by the steps' IDs): `mergeFlows(base, ours,
theirs, choices)` in `@ansible-flow/core/flow/merge` gives the merged document and its conflicts
(each with a stable `id`; `choices` maps ids to `'ours'` or `'theirs'`, ours by default), and
`writeMergedFlow(oursText, doc)` in `@ansible-flow/core/flow/mergeText` writes it over ours's text
keeping its comments. For an undo, pass the earlier texts as a third argument,
`writeMergedFlow(currentText, doc, [beforeText])`: one that says exactly `doc` is returned as it was
written, so an edit and its undo leave no change in the file. To merge three texts, use
`mergeFlowTexts` in `@ansible-flow/node/flowMerge`: it keeps the comments and formatting of both
sides, `broken` names the rules only the merged flow breaks and the wires of a side that have no
place in it (do not save it then), and `lost` lists the comments that found no place. (After
`mergeFlows` alone, `unplaced` names those wires.) A new subflow and a wire that cannot enter it are
one conflict (`group:<id>`). A copy of a shared subflow is merged as one thing: two versions of
it are one conflict (`node:<id>:ref`). Where one version is in an earlier format, it is upgraded for
the merge and the result is in the newer one. See [Merging flows in git](guide/how-to/merging-flows.md).

**One copy of the core.** A flow's model is cached per document (`modelOf`), and objects are
compared by identity. Install one version of `@ansible-flow/core`, and do not copy its modules
into a bundle that also imports the package.

## `@ansible-flow/assets`

Files a host hands to Python or to a schema tool by path. The package says where they are:

```ts
import { contractDir, probeDir, schemaDir } from '@ansible-flow/assets';
```

- `probeDir` holds `afd_probe/` (the probe: `python -m afd_probe serve`),
  `callback_plugins/afd_events.py` (the callback that writes a run's events) and
  `callback_plugins/afd_inventory.py` (ends a run before its first play when Ansible could not
  read its inventory to the end, and names the hosts of the `AFD_WANTED` file that it lacks). It is the `probe`
  path that `runProcess` and `probeProcess` of the core take.
- `schemaDir` holds `flow.schema.json` and `scenarios.schema.json`.
- `contractDir` holds the contract with Ansible Flow Server (AFD-280): `server-api.json`, the
  exchanges a client relies on, and `repo/`, the project they run against. The server replays
  them against its routes, a client against a mock; `contract/README.md` says how to read them.
  Version 2 of the contract speaks of operations (`/operations` routes, the `operations` feature
  in `meta`), as Ansible Flow Server 1.4 does; a client tests for that feature before it calls them.
  Version 3 speaks the server's 2.0 API: `/api/v2` routes, `GET /api/meta` read first, an
  `Idempotency-Key` header on a launch and the `expect` a check answers.

## `@ansible-flow/node`

For Node 22.13 or later. It depends on `@ansible-flow/core` at exactly its own version and imports
it by name, so a host that uses both has one copy of the core.

| Module                                | Main exports                                                                                                                                                                      |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `autoLayout`                          | `layoutLevel`, `layoutAll`, `autoPositions`, `shownPositions`                                                                                                                     |
| `env/probeClient`                     | `ProbeClient`                                                                                                                                                                     |
| `scenario/runner`                     | `runScenarios`                                                                                                                                                                    |
| `run/runFlow`, `run/exec`, `run/ids`  | `runFlow`; `startProcess`; `stamp`                                                                                                                                                |
| `run/segments`                        | `runSegments`; `segmentOutcome`, `nextSegment`, `segmentInputs`, `segmentsSummary`                                                                                                |
| `run/facts`                           | `launchFacts`, `inventoryGroups`, `repositoryCallbacks`                                                                                                                           |
| `run/pastRuns`, `run/audit`           | `listRuns`, `loadRun`, `keepRun`; `appendAudit`, `auditFile`                                                                                                                      |
| `run/storage`, `run/tail`, `run/stop` | `pruneRuns`, `dropVars`; `tailFile`; `stopStarted`                                                                                                                                |
| `ai/checkModeScan`                    | `realInCheckRun`: the steps that act in a check run, and those not known, read from the repository; `mayKeepPlugins(files)`: whether a flow of module steps alone needs that scan |
| `awx/client`, `awx/awxWorkflow`       | `AwxClient`; the workflow follower                                                                                                                                                |
| `catalog/catalogIndex`                | the module catalog index (`node:sqlite`)                                                                                                                                          |
| `ssh/remote`, `ssh/sync`, `ssh/exec`  | runs and the probe on a remote Linux host                                                                                                                                         |
| `flowMerge`                           | `mergeFlowTexts` (three texts merged into ours's), the waiting-merge state                                                                                                        |

Two modules are programs, not libraries: they do their work when loaded. `catalog/catalogWorker`
is started as a worker thread and `ssh/sshRun` as a process; find their files with
`import.meta.resolve('@ansible-flow/node/catalog/catalogWorker')`.

### Running a flow

`run/runFlow` is the run the extension's own local run uses, without VS Code. The host generates
the code, resolves the environment, collects the inputs and asks what it asks (a confirmation, a
vault password); `runFlow` does the rest:

```ts
import { engineFor } from '@ansible-flow/core/engine/engines';
import { resolveEnvironment } from '@ansible-flow/core/run/environment';
import { probeDir } from '@ansible-flow/assets';
import { stamp } from '@ansible-flow/node/run/ids';
import { runFlow } from '@ansible-flow/node/run/runFlow';

const code = engineFor(doc).generate(doc, { source: 'os-upgrade.flow.yaml' });
// ...write code.files into flows/os-upgrade/generated/ of the checkout at `root`...
const run = await runFlow(
  {
    id: stamp(),
    startedAt: new Date().toISOString(),
    mode: 'check',
    doc,
    code,
    env, // an Environment: a container image, a local Python, WSL or an SSH host
    environment: 'afd-ee:2.19 (docker)',
    root,
    probeDir,
    playbook: 'flows/os-upgrade/generated/os-upgrade.yml',
    inventory: 'inventory/lab.ini',
    storage: '/var/lib/flows', // runs/<flow id>/<run id>/ and audit.jsonl go here
    inputs: { devices: ['edge'], target_version: '17.9.4' },
    audit: { user: 'dana', mode: 'check' },
    signal: abort.signal, // aborting stops the run
  },
  { report: (view) => publish(view), log: (line) => appendToLog(line) },
);
```

- `report` gets the run's `RunView` when it starts, at most every 500 ms as its events come, and
  when it ends. It is what the designer shows (`{ type: 'run', run }`).
- Secret inputs (names that look secret) and the vault password reach the process in its
  environment only. `vars.json` holds the other inputs and is removed when the run ends; the kept
  events have the secret values taken out.
- Values a host knows as secrets and hands to the run another way (a variable of the container, a
  value its flow looks up) go in a JSON file, a list or an object by name, whose path in the run is
  `AFD_EXTERNAL_SECRETS_FILE`. The events, the output and the debugger lose them as they lose a
  secret input: as written, as JSON writes them, URL-quoted and in base64, also inside a longer
  one. An event's results, hosts and steps stay as they are, also when such a value is an ordinary
  word.
- `inputs` reach Ansible as data: a string is marked unsafe (`{"__ansible_unsafe": "..."}`), so `{{ }}`
  in it is never rendered. Two are left as they are: a string equal to the flow input's own default,
  which the flow's author wrote, and the words true and false. A map input with the key
  `__ansible_unsafe` or `__ansible_vault` refuses the run. A host does not mark or escape anything.
- The finished run is kept as `run.json` beside its events (`run/pastRuns`: `listRuns`,
  `loadRun`) and the launch and the finish go to the audit log (`run/audit`) when `audit` is given.
- `runFlow` never rejects: a run that cannot start or is stopped resolves with `state: 'error'`.
  So does one that ended without Ansible's last event. `errorCode: 'lost'` is a run whose
  connection broke, or that a stop did not reach: it may still go on, so it has no `rc`.
- `beside` in the view, and the hook `beside(words)` before the start, say that an earlier run of
  the same folder still goes on on the SSH host. The hook answers whether to run all the same;
  without it the run goes ahead with the words in its view.
- A `RunView` with `notStarted` (`'run'`, `'step'`, `'debug'` or `'awx'`) is a launch that was
  refused before anything ran; the Run panel names it "Debug run (not started)" and the like,
  not a local run. A host may set it on the error view it sends for a refused launch. Not on one
  whose answer was lost: that run may have started.
- Hooks for a host with its own way: `execute` (start the process yourself; the extension uses a
  terminal task), `started` (get the function that stops the run), `watchQuiet` and `quiet` (no
  event for 20 s), `ended`, `finished`.
- `root` need not be a Git checkout: a folder unpacked from `git archive` runs the same. Give its
  commit as `commit`: the audit log's launch names it, and an SSH host gets every file of the
  folder rather than the ones Git lists (a folder above it may be another repository).

Before a run: `run/facts` has `launchFacts` (the hosts the targets match, what looks like
production, whether a vault is used), `inventoryGroups` and `repositoryCallbacks`, each asked of a
`ProbeClient`; `targetsOf` and the launch dialog's rules are in `@ansible-flow/core/run/launch`.

### Running a flow with approval gates

A flow with top-level approvals is generated in segments as well (`code.segments`, the files
`<key>.seg_*.yml`): `start` runs until hosts wait at an approval, `<approval>-approved` and
`<approval>-rejected` go on after a decision, `finish` runs when nobody reached the approval.
`run/segments` chains them outside AWX.

```ts
import { runSegments } from '@ansible-flow/node/run/segments';

const run = await runSegments(request, code.segments ?? [], {
  report: (view) => show(view), // view.approvals: each gate's waiting, approved, rejected or timed out
  decide: async (gate, view) => ({ decision: await askSomeone(gate), by: 'dana' }),
});
```

- `decide` resolves with `approved`, `rejected` or `timeout`; a timeout takes the approval's
  `timeout` port (AWX cannot tell it from a rejection; here the next segment is told with
  `afd_gate_outcome`). A `decide` that throws stops the run, its approval still waiting.
- A host that must not wait in one process (a server that may restart) runs one segment at a time
  with `runFlow`, and between them: `segmentOutcome(segment, events)` reads what the segment
  carried and whether hosts wait at its gate; `nextSegment(segments, name, decision)` names the next
  one (`'empty'` when nobody waited: `finish`); `segmentInputs(inputs, carried, decision)` are its
  inputs; `segmentsSummary([events...], code.routes)` is the run as one.
- Flows whose approvals cannot be split (`awx-segments`: inside a subflow, or two waiting at once)
  have no `code.segments`.
- `held` on a segment with a gate: the steps that run after the decision for the hosts that wait,
  because another branch brings them there too. Generated code without `held` (packages before it)
  ran such steps too early, twice or not at all: refuse a flow with an approval beside another
  branch there.

### Scenario tests

`scenario/runner` runs a flow's scenarios (`<key>.scenarios.yaml`) in Ansible, each as the flow's
scenario build (every step as its stub) on a local-connection inventory: no device is reached and
no credential is used.

```ts
import { parseScenarios, scenarioKey } from '@ansible-flow/core/scenario/scenarios';
import { runScenarios } from '@ansible-flow/node/scenario/runner';

const file = parseScenarios(text).file; // the scenarios file, read
const key = scenarioKey(doc, file, 'registry.example.com/afd-ee:2.19', 'edge-baseline.flow.yaml');
if (verdicts.has(key)) return verdicts.get(key); // nothing the check depends on changed

const results = await runScenarios({
  env, // where ansible-playbook runs (the image the key names)
  root, // the repository at the commit: a checkout, or a `git archive` snapshot
  commit: 'a1b2c3d', // a snapshot's commit: Git is not asked about the folder
  probeDir,
  flowFile: join(root, 'flows/edge-baseline/edge-baseline.flow.yaml'),
  doc,
  file,
  workDir, // each scenario's folder is made here, and removed after
  onResult: (result) => post(result), // each scenario as it ends, before the next starts
  mask: (text) => masker(text), // every text of the results and every log line
  log: (line) => appendToLog(line),
  signal: abort.signal,
});
```

- `scenarioKey(doc, file, image, source?)` is a SHA-256 of the flow's scenario build, the
  scenarios file and the image. Equal keys give equal verdicts, so a commit that changed only a
  README, or a step's binding the stubs never run (a script included), reuses the verdict before. Key order and
  comments in the file do not count. `source` is the flow file's name (default
  `<key>.flow.yaml`); give the same one each time. A key of one scenario is the key of a file
  holding it alone. The key also changes when a release judges scenarios differently: compare a
  kept verdict's key with the key now before you trust it, at the same commit too.
- `runScenarios` and `simulateScenario` check the file themselves: a scenario with an error in it (no
  hosts, nothing expected, a step that does not exist, a `flow:` of another flow) is not passed, with
  the reason in `error`.
- `onResult` gets each `ScenarioResult` as its scenario ends; one that throws is logged and the run
  goes on. `runScenarios` resolves with all of them, in file order.
- `mask` passes every string of the results and every log line; object keys (host names, node
  ids) are kept.
- `execute` starts the process yourself, as `runFlow`'s hook does (default: a child process).

## `@ansible-flow/designer`

The designer for a web page: one script, one stylesheet. React, the canvas and the icon font are
inside; the page needs nothing else.

```html
<link rel="stylesheet" href="/designer/index.css" />
<div id="root"></div>
<script type="module">
  import { mount } from '/designer/index.js';

  const socket = new WebSocket('wss://flows.example.net/designer/os-upgrade');
  const designer = mount(document.getElementById('root'), {
    theme: 'auto',
    transport: {
      hostName: 'The server',
      post: (message) => socket.send(JSON.stringify(message)),
      subscribe(listener) {
        const onMessage = (event) => listener(JSON.parse(event.data));
        socket.addEventListener('message', onMessage);
        return () => socket.removeEventListener('message', onMessage);
      },
      getState: () => JSON.parse(localStorage.getItem('designer') ?? 'null') ?? undefined,
      setState: (state) => localStorage.setItem('designer', JSON.stringify(state)),
    },
  });
</script>
```

With a bundler: `import { mount } from '@ansible-flow/designer'` and
`import '@ansible-flow/designer/index.css'`.

- **The transport** (`DesignerTransport`) is the designer's only way to its host: `post` sends a
  `WebviewMessage`, `subscribe` delivers each `HostMessage` (both in
  `@ansible-flow/core/protocol`), `getState` and `setState` keep the viewport and panel widths.
  `hostName` is named when a request goes unanswered.
- **The host does what the extension does:** it answers `ready` with `config`, `catalogStatus` and
  a `snapshot`, and answers every message that has a `reqId` with an `ack` (or its own reply). The
  designer says `ready` again when the person draws it again after an error. It never computes file
  text: the host applies each command with `planCommand` and sends
  the next snapshot.
- **Text not saved yet:** in a web page the designer sends `unsavedText` (`texts`: a list of
  `{ field, node?, state }`, never the text) each time the list changes. A field in it holds text the
  flow does not: `typed` (not sent yet, or held back because the value changed elsewhere meanwhile),
  `saving` (sent, not answered) or `refused` (the host's `ack` was not ok, or none came). An empty
  list: all is saved. Leaving a field (`blur()` on the frame's `document.activeElement`) sends its
  text; a text held back or refused is never sent again by itself. A host uses the list to offer its
  Save while someone types, and to ask before it takes the canvas away. The designer itself has the
  browser ask before a reload or a closed tab (`beforeunload`). VS Code is sent nothing, and a host
  that does not know the message ignores it.
- **The designer is the whole page.** As in a VS Code webview, its stylesheet styles `<body>`, its
  keys are handled on the window and its menus open on `<body>`. Give it a page or an iframe of its
  own.
- **Theme:** `light`, `dark`, `hc-dark`, `hc-light` or `auto` (light or dark as the browser
  prefers). `mount` returns `{ setTheme, setPalette, unmount }`.
- **The page's own colours:** `palette` gives the canvas the page's colours as values of the
  `--vscode-*` variables it reads, laid over the theme's in light and dark (high contrast keeps
  its own). Only colours are taken (`#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`, `hsl()`,
  `hsla()`, `transparent`); other names and values are ignored. Give the colours of the theme in
  use, and call `setPalette` with new ones when the page's theme changes; `setPalette(undefined)`
  goes back to the theme's.

  ```js
  const designer = mount(root, {
    transport,
    theme: 'dark',
    palette: {
      '--vscode-editor-background': '#12171e',
      '--vscode-sideBar-background': '#0f141a',
      '--vscode-button-background': '#3ccfb8',
      '--vscode-button-foreground': '#06231f',
    },
  });
  ```

  A designer older than this ignores `palette` and has no `setPalette`, so call it as
  `designer.setPalette?.(...)`.
- **Open the socket first or queue:** the designer posts `ready` as soon as it is mounted.
- The bundle carries its own copy of the core's code. Messages are plain data, so that copy never
  meets the one a server runs.

### The snapshot a host sends

A `snapshot` is the flow as the file has it now, with what the designer cannot work out by itself.
Send one after `ready`, and one each time the text changes:

```ts
import { parseFlow } from '@ansible-flow/core/flow/document';
import { openFailPorts } from '@ansible-flow/core/flow/openPorts';
import { createSchemaValidator } from '@ansible-flow/core/flow/schema';
import { validateFlow } from '@ansible-flow/core/flow/validate';
import type { Snapshot } from '@ansible-flow/core/protocol';
import { shownPositions } from '@ansible-flow/node/autoLayout';

const schema = createSchemaValidator();

async function snapshotOf(text: string, docVersion: number, last?: Snapshot): Promise<Snapshot> {
  const { doc, errors } = parseFlow(text);
  if (!doc)
    return {
      // The last flow that could be read stays on the canvas; null when there was none.
      ...(last ?? { doc: null, findings: [], openPorts: [], autoPositions: {} }),
      docVersion,
      stale: true,
      parseError: errors[0]?.message,
      file: 'os-upgrade.flow.yaml',
    };
  const { findings, model } = validateFlow(doc, schema(doc));
  const { stored, auto } = await shownPositions(model);
  const idGaps = findings.filter((f) => f.code === 'missing-id' || f.code === 'unknown-key').length;
  return {
    docVersion,
    doc: { ...model.doc, layout: stored },
    stale: false,
    findings,
    openPorts: openFailPorts(model),
    autoPositions: auto,
    ...(idGaps > 0 ? { idGaps } : {}),
  };
}

send({ type: 'snapshot', snapshot: await snapshotOf(text, version) });
```

- `docVersion` goes up with every change of the text. A snapshot with a lower number than the one
  shown is ignored, so a slow answer cannot bring back an older flow.
- `stale: true`: the text cannot be read. The designer shows `parseError` and edits nothing; the
  host refuses commands until the text can be read again.
- `autoPositions` places the steps that `doc.layout` does not. It is never written to the file.
- `idGaps`: the file was written by hand and lacks IDs. `model.doc` has them filled in for showing;
  the designer offers Complete IDs before the first edit.
- `plays` (optional): each step's generated code, by node ID, for its Code tab.

### A viewer: show and run, change nothing

A host that only shows flows and runs them asks for a viewer: `viewer: true` in its `config`
message, or in `mount(element, { transport, viewer: true })`. Once on, it stays on.

- The designer stays in Run mode, where the canvas and a step's Details only read. The mode switch,
  the palette, lenses, scenarios, Generate Code, the canvas menu, exports and the links into the
  editor (text, guide, feedback) are not shown. Run as Skeleton, Run for Real, Stop, earlier runs
  and a run's output stay.
- Only these messages leave the page (`VIEWER_MESSAGES` in `@ansible-flow/core/viewer`):
  `ready`; `run`, `launchCheck`, `launchRun`, `launchCancel`, `stopRun`, `showRun`, `runOutput`,
  `showRunOutput`, `approve`; `runScenarios` (a read-only Scenarios panel, below); `catalog`,
  `copyText`, `openLink`; `inspectResult`, `pngRendered`,
  `cspViolation`, `perf`. Anything else is dropped in the page, and a request is answered there
  with "This view only shows and runs the flow".
- **The host must refuse the rest as well**, with `viewerAllows(message.type)` from the same
  module: a page can be changed by whoever opens it.

A page that holds the viewer says what it shows itself and what the person may do with `embed`
(`ViewerEmbed`) in `config`; each part defaults to the canvas's own controls:

- `runShown: true`: the page shows the run (its state, hosts, outputs, approvals, Stop and Run
  again). The bar has no run status or run buttons, and the Run panel only points to the steps; a
  step still shows what each host did there.
- `mayRun: false`: no Run as Skeleton or Run for Real. `mayStop: false`: no Stop while a run goes.
  The host still refuses what the person may not do; this only keeps the buttons away.

A page that edits a draft and runs only saved flows sends `mayRun: false` without `viewer`. Two more
parts of `embed` say what the Run tab offers there while no run is shown:

- `mayCheckDraft: true`: the page can check-run the draft as it is, unsaved. The Run tab says so and
  has a **Check run** button that sends `{ type: 'checkDraft' }` (no fields): the page opens its
  own check run of the draft. Send it again with `embed` when it changes; a `config` without it
  takes the button away.
- `whyNoDraftCheck`: a sentence shown there when it cannot and the person should know why ("You may
  not run this flow.").

Without them the Run tab says that a real run uses the saved flow, and has no button. An older
designer ignores both. A viewer never sends `checkDraft`.

A page with a debug toolbar of its own (Step, Continue, Pause, Retry, Stop) sets
`hostToolbar: true` in `config`. Off by default, as in VS Code.

- The canvas shows no run text the page shows itself: no failure bar, no "Paused after …" or
  "Paused before …" in the bar, and the Run panel has no step bar (where the run waits, the hosts
  waiting there, its buttons) while the run goes. A step paused before shows no table of waiting
  hosts; the hosts and results of steps that ran stay, and so does an ended run's step summary.
- A pause does not switch the canvas to Run mode or open a panel by itself; the page decides.
- The node badges stay: paused here, failed, waiting. F10 and F8 still drive the run while the
  canvas has the focus.
- The designer sends `nodeSelected` (`node`: an id, or null for none or several) when the selection
  changes. A viewer may send it.
- The host may send `revealNode` (`node`): the canvas opens the level that holds it, selects it and
  scrolls it into view.
- `stepRun` carries `pause`, the id of the pause on the canvas (`step.paused.id`), when the run waits
  at one: a host should refuse Step, Continue and Retry when the run waits at another pause by then.
- The host may send `highlightHost` (`host`, or null to clear): in Run mode the canvas marks the
  steps that host went through and the step it is paused at (a subflow holding them is marked on
  its parent's level), and dims the rest.
- The host may send `editPausePoint` (`node`: a step's id): the canvas opens its own Edit Pause
  Point… dialog for that step, as the step's menu does, and saves through `setPausePoint` and
  `setFailureFilters` as usual. It needs `hostToolbar`, `stepRuns` and `debugRuns` in `config`;
  otherwise, and for a node that is not in the flow or cannot hold a pause point (start, end, a
  subflow, a disabled step), it is ignored. An older designer ignores it too. The dialog sends
  no `setPausePoint` for a condition that cannot be a Jinja expression (an operator with nothing
  after it, an unclosed quote or bracket, two operators in a row, a lone `!`): it stays open and
  says why. `conditionProblem` in `@ansible-flow/core/run/condition` is that check.

A host that neither writes the generated code nor compiles it (Ansible Flow Server's pages) sets
`codegen: false` in `config`; `hostToolbar: true` implies it. The top bar then has no Generate
Code, and Code mode does not offer Re-sync as the way to compile: the host's answer to `sync` is
all it says. Absent, both are there, as in VS Code; an older designer ignores the field.

A host that writes code can tell the canvas which generated files were edited by hand: the
optional `handEdits` of the `repoState` message, a list of `{ name, nodes, finding?, accepted? }` (the file's name in
`generated/`, the ids of the steps whose plays it holds, the finding id a keep-with-a-reason
decision names, and that decision's `{ reason, by? }` when the flow records it). The canvas then lists them in Code
mode and sends `{ type: 'handEdit', action: 'diff' | 'overwrite', file }` from their buttons. A
host that sends no list shows nothing more, and one that ignores the message loses only the
buttons' effect.

A host that saves subflows to a library (Ansible Flow Server) sets `saveToLibrary: true` in
`config`. Off by default, as in VS Code; an older designer ignores it.

- In Design mode, a subflow's menu and its Details offer **Save to Library…**. It sends
  `saveToLibrary` (`node`: the subflow's id) and changes nothing: the host opens its own dialog.
  It is disabled, with the reason, on a library copy, on a subflow without steps and on one holding
  a node with an error finding. A viewer never shows it.
- The host builds the library flow with `libraryFlowFromSubflow(doc, nodeId, {key, name, owner})`
  from `@ansible-flow/core/flow/library`: `{doc, text, needs, reads, design}`. `doc` is format 2,
  version 1: Start, the subflow (its id, key and inner ids kept) and End, a Failed end for its fail
  ports, and the subflow's inputs and outputs as the flow's (with a `host_list` targets input
  when the contract has none). `needs` lists the steps that run a playbook, a role or a file of
  the repository (`{step, title, kind, path}`); those steps are `draft` in the library flow.
  `reads` lists what steps read from the flow around the contract (`{step, title, name, from}`).
  `saveToLibraryRefusal(model, id, errorNodes)` says why a subflow cannot be saved.
- To make the subflow the library's copy, the host applies the command
  `{kind: 'adoptReference', node, ref: {from, version, design, commit?}, source?}` with `planCommand`:
  only `ref` is written, so its id, key, wires, inner steps and pause points stay, and undo takes
  it back in one step. For every command, `say` in the answer of `planCommand` holds what the person
  has to read (something of theirs that Update Shared Subflow, Dissolve or Paste could not keep, or
  kept although the source differs): show it, for example with `notify`. `ref.design` is the `design` that `libraryFlowFromSubflow` gave; a subflow
  changed since is refused, as is one that is already a copy. `source`, when given, is the library
  flow's subflow and must have the same key.

### Menu items the host carries out

Most items of the canvas menu are edits: the designer sends a `command` and the host applies it
with `planCommand`. A few need work only the host can do. Each sends its own message, and a host
that drops the message leaves an item that does nothing.

| Menu item                                               | Message                             | What the host does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Expand into Subflow, Update Expanded Role (or Playbook) | `expandRole` (`node`)               | Reads the role or playbook with `expandRoleSource(io, step, newId)` from `@ansible-flow/core/import/expandRole` (`io` reads the repository's files; for an expanded subflow, `step` is the step kept in its `expanded_from`). It applies the `expandRole` command with what that gave, using `planCommand`, sends the next `snapshot` and says the notes with `notify`. An `error` in the answer: `notify` with it, and no change. Before updating a subflow changed since it was expanded, ask the person: the update replaces its steps. |
| Insert Shared Subflow…                                  | `insertShared` (`level`, `at`)      | Lets the person pick a subflow of another flow, then applies the `addReference` command at `at` on `level`. Nothing to share: `notify`.                                                                                                                                                                                                                                                                                                                                                                                                    |
| Paste Here                                              | `requestPaste` (`at`)               | Reads the clipboard and answers `clipboard` (`action: 'paste'`, the `text`, the same `at`). The designer then sends the paste as a `command`. A host that also takes Ansible tasks gives the text of each `pasteNodes` command to `pasteSource(text, options)` from `@ansible-flow/core/import/pasteTasks` first: apply the command with the `text` it answers and say its `notes`, or answer the `ack` with its `error`.                                                                                                                  |
| Open in Text Editor                                     | `openText` (`path`)                 | Shows the flow's text at the node's `path`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Peek Code                                               | `peekCode` (`node`)                 | Shows the node's generated play beside the canvas. Only offered in VS Code.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Run from Here, Run This Step (Skeleton)                 | `runPartial` (`node`, `only`)       | Starts a skeleton run of part of the flow: `launch` with a plan, or a `run` at once.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Save to Library…                                        | `saveToLibrary` (`node`)            | Opens its own dialog. Offered only with `saveToLibrary: true` in `config` (below).                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Add, Remove and Edit Pause Point                        | `togglePausePoint`, `setPausePoint` | Keeps the flow's pause points. Offered only with `stepRuns` (and `debugRuns`) in `config`.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

A host says which of the first six it handles with `hostActions` in `config`: a list of the message
names (`HOST_ACTIONS` in `@ansible-flow/core/flow/canvasMenu`). The menu leaves out an item whose
message is not listed.

```ts
listener({ type: 'config', /* … */ hostActions: ['expandRole', 'requestPaste'] });
```

- No `hostActions` at all: every item is offered, as in VS Code and for hosts written before the
  list. An older designer ignores the field.
- `hostActions: []`: none of the six is offered. Names the designer does not know are ignored.
- `expandPlaybook` in the list offers Expand into Subflow and Update Expanded Playbook on playbook
  steps too. They send `expandRole` as well, so list it once your handler passes steps of both kinds
  to `expandRoleSource`.
- A real run of a flow with a playbook step or batches can be cut short by Ansible. `cutShort(model,
  findings)` from `@ansible-flow/core/run/cutShort` lists these steps in words: ask before the run.
- Collapse to Role Step is a plain edit (`collapseRole`), so it stays without `expandRole`.
- Ctrl+V still sends `requestPaste`; only the menu follows the list.

A host that checks scenarios itself (Ansible Flow Server checks each commit) sets
`scenarios: 'readonly'` in `config`. Off by default, as in VS Code; an older designer ignores it,
and the new message below.

- The Scenarios tab shows each scenario, what it plants, where each host must end, and the host's
  latest result. Nothing edits them: no New Scenario, Rename, Duplicate, Delete, Accept New Ends,
  Undo or Open File, so the canvas sends no `scenarioEdit`, `scenarioUndo` or `openScenarios`. A
  viewer shows the top bar's Scenarios chip when the flow has scenarios.
- **Run:** Verify All in Ansible, each scenario's Verify in Ansible and Run ▾ › Run Scenarios send
  the existing `runScenarios` (`names`: the scenarios to run; none: all), as in VS Code. The canvas
  runs nothing: the host checks them and answers with `scenarioResults`. A host whose person may
  not check scenarios (a read-only role) also sets `mayCheckScenarios: false` in `config`: then
  none of the three is offered. Absent, they are (older hosts, VS Code); an older designer ignores
  the field.
- **Edit mode:** a page that edits the flow (a draft) and checks scenarios itself sends
  `scenarios: 'readonly'` there too, with the `scenarioCheck` and `scenarioResults` of the
  commit it edits from: the canvas then never offers Add Scenarios or New Scenario, and shows what
  the host sent. Until that answer comes,
  the rows asked read **being checked** (the last result's words stay). A viewer may send
  `runScenarios` (it is in `VIEWER_MESSAGES`); the host decides who may run them. Ansible Flow
  Server's viewer passes it to its page as `afs-run-scenarios`.
- The scenarios come from `scenarioCheck` (`undo: 0`), made with `checkLive(doc, text)` from
  `@ansible-flow/core/scenario/live` (`text` undefined: the flow has no scenarios file). Until a
  scenario has a result, it shows the simulation's verdict.
- The host's results come in `scenarioResults` (through the transport's listener, as every host
  message); each message replaces the last:

  ```ts
  listener({
    type: 'scenarioResults',
    // each scenario's scenarioKey now, by name (a file holding that scenario alone)
    keys: { 'Apply fails on one switch': 'b7e1…' },
    results: [
      {
        name: 'Apply fails on one switch',
        key: '9c4d…', // the key it was checked on: not the one now, so it reads stale
        state: 'failed', // passed | failed | error | queued | running
        label: 'at a1b2c3d, Ansible',
        commit: 'a1b2c3d',
        at: '2026-12-04T14:02:00Z',
        result, // the ScenarioResult; with `summary` it can show on the canvas
      },
    ],
  });
  ```

  A result is **stale** when the host says so (`stale: true`) or its `key` differs from the
  scenario's in `keys`. `label` is shown as it is; without one, the commit's first 7 characters.
  A failed result lists each host that ended elsewhere, from `result.hosts`. A result for a name
  the check does not hold is listed after the others.
- **Show on Canvas** shows the host's `result` as a run when it has a `summary`, else the
  simulation's; it asks nothing of the host.
- The `scenarios` message takes an optional `label` ("at a1b2c3d, Ansible"), shown beside the
  Run panel's scenario results.
- A host can send `state: 'queued'` or `'running'` for a scenario as soon as it takes the request,
  and each result as that scenario ends: every `scenarioResults` replaces the last whole list.

A run's `approvals` (`RunApproval` per approval node) show on the canvas and in a step's Run tab;
one with `mayDecide: true` gets Approve and Reject with a comment, which send `approve`. Set it
only where the person looking may decide. `approve` has a `reqId`: answer it with an `ack`, `ok:
false` with an `error` when the decision was not taken, and the card shows why and asks again (with
no answer it says so after 2 minutes). Its `run` is the id of the run the card showed: refuse a
decision when another run is shown by now. An older designer sends neither. While it waits, an optional `notHere` (`name`, `words`,
`reason`) lists the run's hosts that did not get to it, and the card names them.

An approval's optional `evidence` (`ApprovalEvidence`) is how the run compares with the earlier
check of its operation, as Ansible Flow Server keeps it: `state`, `version`, and `checkRun` with
its `number` and `compared` facts (`commit`, `inputs`, `selection`, `devices`, `inventory`, each
`same`, `differs` or `not verified`). While the approval waits the card shows it in one line that
names the facts, never their values, and `approve` sends `evidenceVersion` back, the `version` it
showed. A host passes it to the server, which refuses a decision made on evidence that has changed
since. A host without evidence leaves it out; an older designer ignores it.

### Summaries

An approval or an end of the flow can have a `summary`: a template the generated playbook renders
once for the hosts that reach the step, recorded with `set_stats` as `afd_summaries` (node id ->
text, Markdown with HTML allowed).

- `recordedSummaries(custom)` from `@ansible-flow/core` reads them from a playbook's stats (the
  `custom` of the `stats` event): text only, blank ones left out, each cut at `SUMMARY_MAX`. A
  runner that waits at a gate reads the stats of the segment that ended there.
- `summarizeRun` puts them in `RunSummary.summaries`; a host that shows a waiting approval before
  the run has a summary of its own sets `RunApproval.summary`.
- An approval's `message` is rendered the same way, into `afd_messages` (node id -> text):
  `recordedSummaries(custom, 'afd_messages')` reads it, `summarizeRun` puts it in
  `RunSummary.messages`, and a host sets `RunApproval.message` to show it before the run's summary
  has it. The canvas shows the rendered message as it shows a summary; without one it shows the
  `message` as written.
- The canvas shows them in the Run panel and a step's Run tab as Markdown and HTML through an
  allowlist; with `hostToolbar: true` it shows none, the page does. A page that renders the HTML
  must sanitise it too: the text comes from the flow and from values of the run.
- `summaryHtml` in `config` says how much HTML: `safe` (the default: text marks, lists, tables,
  headings, links) or `trusted` (also `style` and `class` attributes and pictures from `https` or
  inline `data:` images). Scripts, event handlers, forms, frames and `<style>` elements are
  removed at both levels. A host that sends `trusted` must let its page load style attributes
  (`style-src-attr 'unsafe-inline'`) and `https:` pictures, or they stay hidden. A
  `{ type: 'summaryHtml', level }` message changes it later; designers before 1.4 ignore both.

### Where runs go

`runWhere` in `config` names where the run menu's runs go: `here`, the local environment in
words (`WSL: Debian`), and `server`, the Ansible Flow Server set up (its host). The main Run
button's tooltip and **Run for Real…** name `here`; **Run on Server** reads
`Run on Server (<server>)`. Both are optional; a `{ type: 'runWhere', where }` message changes
them later. Designers before 1.4 ignore both. A viewer host that runs flows itself has no need
of it.

A run in `runs` may carry `place`, which flow it ran in words (`branch lab, commit 9111590ab3d4`):
the list of runs shows it. A run in `run` says it in `environment`. The canvas draws a run on the
flow shown by step id, whatever version it ran: a host whose runs may be of another branch or commit
sends only those that had the same steps. Designers before 2.0.0 ignore `place`.

What a viewer host answers:

| The designer sends          | The host answers                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `ready`                     | `config` (with `viewer: true`), `catalogStatus`, `snapshot`, and `runs` when there are earlier runs                    |
| `run` (`check` or `real`)   | `launch` with a `LaunchPlan` (the dialog), or a `run` at once                                                          |
| `launchCheck`               | `launchFacts` for the hosts typed so far                                                                               |
| `launchRun`                 | `run` with a `RunView`, again as the run goes on (about twice a second), and a last one when it ends                   |
| `launchCancel`              | nothing                                                                                                                |
| `launchServer`              | only when the plan has `server`: the host checks the working copy elsewhere; a `run` follows                           |
| `stopRun`                   | the last `run`                                                                                                         |
| `showRun`                   | `run` with `past: true`                                                                                                |
| `runOutput` (has a `reqId`) | `runOutputReply`                                                                                                       |
| `showRunOutput`             | the host's own page for the run's log, if it has one                                                                   |
| `approve`                   | decides the approval (`node`, `approved` or `rejected`, `comment`, `evidenceVersion`), then a `run` showing it decided |
| `catalog` (has a `reqId`)   | `catalogReply`, `ok: false` when it has no catalog                                                                     |

A `catalog` request names what it asks in `request.op`. `script` (with `path`, a repository path)
asks for a script's text, from which the canvas reads what the script takes: answer
`{ path, text }`, or `null` when the file cannot be read or is larger than 256 KB. A host that answers
`ok: false` to an `op` it does not know loses only that list: the Binding tab then offers no fields.

## Documented entry points of `@ansible-flow/core`

A breaking change to one of these gets a line under "Packages" in the changelog. Every other module
can be imported and is internal: it changes without notice.

| Module                                                   | Main exports                                                                                    |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `flow/document`                                          | `parseFlow`, `ParsedFlow`                                                                       |
| `flow/types`                                             | `FlowDocument`, `FlowNode`, `ImplBinding`, `Ulid` and the other file types                      |
| `flow/model`                                             | `modelOf`, `buildModel`, `FlowModel`                                                            |
| `flow/schema`                                            | `createSchemaValidator`                                                                         |
| `flow/openPorts`                                         | `openFailPorts`, `OpenPort`                                                                     |
| `flow/validate`                                          | `validateFlow`, `Finding`                                                                       |
| `flow/collections`                                       | `flowCollections`, `mergeRequirements`, `requirementsYaml`: the collections a flow's steps need |
| `flow/commands`, `yaml/edits`                            | `FlowCommand`, `planCommand`; `applyEdits`, `TextEdit`                                          |
| `flow/save`                                              | `planSave`                                                                                      |
| `flow/library`                                           | `libraryFlowFromSubflow`, `saveToLibraryRefusal`, `errorNodes`: Save to Library                 |
| `flow/segments`                                          | `planSegments` (approval gates split a flow into segments)                                      |
| `engine/engines`, `engine/types`                         | `engineFor`; `GenerateOptions`, `GenerateResult`, `Route`, `SegmentFile`                        |
| `engine/writePlan`, `engine/partial`                     | `planGenerated`; `partialFlow`                                                                  |
| `run/environment`, `run/command`                         | `resolveEnvironment`, `settingsFromJson`; `runProcess`, `probeProcess`                          |
| `run/events`, `run/view`                                 | `createSummarizer`, `summarizeRun`, `hostOutput`; `runStates`, `runPassed`                      |
| `run/launch`, `run/redact`                               | `launchFields`, `parseInput`, `LaunchPlan`; `redactLine`, `secretValues`                        |
| `protocol`                                               | `HostMessage`, `WebviewMessage`, `Snapshot`, `RunView`                                          |
| `viewer`                                                 | `VIEWER_MESSAGES`, `viewerAllows`                                                               |
| `scenario/scenarios`, `scenario/simulate`                | `parseScenarios`, `checkScenarios`, `scenarioKey`; `simulateScenario`                           |
| `scenario/live`                                          | `checkLive`: a flow's scenarios checked and simulated, as `scenarioCheck` carries them          |
| `awx/events`, `awx/workflow`, `awx/import`, `awx/survey` | `awxEventsToLines`; `workflowFromApi`; `importWorkflow`; `surveyFor`                            |
| `ai/specs`, `ai/handlers`                                | `TOOL_SPECS`; `FlowIO`, `runTool`                                                               |
| `inventory/files`, `inventory/edit`                      | `readInventory`, `InventoryFs`; `editInventory`, `InventoryOp`                                  |
| `export/drawio`, `export/svg`                            | `toDrawio`; `toSvg`                                                                             |

### An inventory on a host's own pages

`inventory/model`, `inventory/plan` and `maskedValue` of `inventory/edit` let a host show and
change an inventory as the designer's `inventory` tool does, with the same rules. Static YAML and
INI files only: a dynamic source, a host of a range and a vaulted file are read-only, with the
reason said.

What a person types for a value goes through `parseValue(text, was)` of `inventory/edit`. `was` is the
value it replaces: leave it out for a new variable, and pass it for a change, so that a text stays a
text (`0600` changed to `0644` or `120`).

| Module            | Main exports                                                                        |
| ----------------- | ----------------------------------------------------------------------------------- |
| `inventory/model` | `inventoryModel`, `InventoryModel`, `ModelGroup`, `ModelHost`, `ModelVar`           |
| `inventory/plan`  | `planInventoryChanges`, `InventoryChangeOp`, `InventoryPlan`, `InventoryPlanError`  |
| `inventory/edit`  | `maskedValue`, `deepMaskedValue`, `NESTED_SECRET_MASK`, `secretName`, `SECRET_NAME` |

```ts
import { maskedValue } from '@ansible-flow/core/inventory/edit';
import { readInventory } from '@ansible-flow/core/inventory/files';
import { inventoryModel } from '@ansible-flow/core/inventory/model';
import { planInventoryChanges } from '@ansible-flow/core/inventory/plan';

const data = await readInventory(fs, ''); // what ansible.cfg names; fs reads the repository
const model = inventoryModel(data, { hostVars: false }); // the overview of a large inventory
const plan = planInventoryChanges(data, [
  { op: 'add_host', host: 'sw-edge-03', group: 'edge' },
  { op: 'set_var', group: 'edge', key: 'ntp_server', value: '192.0.2.123' },
]);
if ('error' in plan) throw new Error(plan.error); // or offer plan.choose for an add_group
// Write plan.renames first, then plan.writes; plan.lines say each change in words.
```

- **The model** lists the sources (`changeable`, and the `reason` when not), the groups in the
  order written with `all` and `ungrouped` as Ansible has them (`parents`, `children`, the hosts
  right under it, `hostLines` as written, `hostCount` with the groups under it), the hosts with
  the groups they are written under, the variables of each with the file and zero-based line
  (`where`: `inventory`, `host_vars` or `group_vars`), the variables files, and `problems`.
  `hostVars: false` or a list of names leaves other hosts' variables out. Variables are in the
  order Ansible reads them: of one name, the last is the one a run uses. `problems` also names
  variables files that Ansible does not read, or that `fs` did not give.
- **Values are masked** before they are put in the model: a vaulted value reads "(vaulted)" and
  one whose name matches `password|passwd|secret|token|key` (or has a word such as `pass`, `pwd`, `psk`, `community`) reads "(hidden: the name looks like a
  secret)", with no `value`. A value that holds a secret-looking name or a vaulted value anywhere
  inside it (`creds: {password: …}`, a list of mappings with `token:`, a dict written as INI
  text), or a URL with a password in it (`https://user:password@host`), reads "(hidden: a value in it looks like a secret)" (`NESTED_SECRET_MASK`), whole, with
  no `value`. `maskedValue(v)` is that rule, for a host that masks other values: pass `value` to
  have it looked into (without it, only the name and `vaulted` count). `deepMaskedValue(value)`
  returns `{ value, changed }`: the value with each secret inside it masked, for a host that
  wants to show the rest.
- **The plan** takes the `inventory` tool's ops (`set_var` with `where`: `file` or `inventory`;
  `set_var` and `remove_var` with `file`: the variable's `file` from the model, for the change of
  one row; without it, the value a run uses is changed)
  and applies them all on the files in memory, or none: `{error}` names the op and why, and
  `choose` lists the files a new group could go to. Comments, order and layout of the files stay.
  It writes nothing.

### Import from AWX or Ansible Automation Platform

`awx/api`, `awx/schedules` and `awx/launch` give a host what it needs to import AWX templates
the way the designer reads them. AWX is read through an `AwxReader` (`get` and `all`), which
`AwxClient` of `@ansible-flow/node` is; the readers ask for `/api/v2/` paths.

| Module          | Main exports                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| `awx/api`       | `findApiBase`, `onApiBase`, `API_BASES`; `listTemplates`, `allTemplates`, `TemplateRow`                         |
| `awx/schedules` | `scheduleFromRrule`, `schedulesFromApi`, `schedulesFromExport`, `ScheduleSource`, `ScheduleOwn`, `ScheduleWhen` |
| `awx/launch`    | `launchSettingsOf`, `LaunchSettings`, `splitVars`                                                               |

```ts
import { findApiBase, listTemplates, onApiBase } from '@ansible-flow/core/awx/api';
import { launchSettingsOf } from '@ansible-flow/core/awx/launch';
import { schedulesFromApi } from '@ansible-flow/core/awx/schedules';
import { jobTemplateFromApi } from '@ansible-flow/core/awx/workflow';

const found = await findApiBase(client); // { base: '/api/controller/v2/', version: '4.6.7' } on AAP 2.5
const awx = onApiBase(client, found.base);
const page = await listTemplates(awx, { search: 'edge', page: 1 }); // 25 a page, with schedule counts
const source = await jobTemplateFromApi(awx, page.templates[0].id);
const settings = launchSettingsOf(source); // inventory, credentials, limit, start values, image
const schedules = await schedulesFromApi(awx, 'job', page.templates[0].id);
```

- **The API base:** `/api/v2/` is tried first, then `/api/controller/v2/` (AAP 2.5 and later). A
  base counts only when its `ping/` answers with a version, so a gateway's web page is not taken
  for the API.
- **Templates:** `listTemplates` reads one page of job and workflow templates by name
  (`search` asks AWX; `name` is one exact name), each with its survey, its schedule count and, for
  a workflow, its step count (`steps: false` leaves that request out). `allTemplates` reads every
  page.
- **Schedules:** each has `when`: `{cron, timezone, start}` (five fields, in AWX's time zone),
  `{once, at, timezone}` (AWX writes one run as `COUNT=1`), or `{unsupported}` with the reason.
  Every N days, weeks, months or years past 1, the nth weekday, `BYSETPOS`, `COUNT` past 1,
  `UNTIL` and extra dates are never guessed. A schedule's own variables come without the
  secret-looking ones (`secretVars` names them). `own` holds what else it sets for its runs in place
  of the template: `jobType`, `tags`, `skipTags`, `inventory`, `branch`, `environment`, `other`.
- **Launch settings** of a template from the API or from an export file (with
  `--execution_environments` for the image): the inventory and the credentials by name (AWX
  gives no secret), the limit, the extra variables split into `extraVars` and the names left out
  as secret-looking (`secretVars`), the execution environment and its image when the steps agree
  on one, and `notes` for what could not be said one to one.

### How each host of a run ended

`run/outcome` says how each host of a finished run ended, from the flow and the run's summary,
in the words a run page lists: one line per host.

| Module        | Main exports                                                                          |
| ------------- | ------------------------------------------------------------------------------------- |
| `run/outcome` | `hostOutcomes`, `outcomeText`, `HostOutcome`, `HostOutcomeKind`, `HostOutcomeOptions` |
| `run/events`  | `RunSummary.changed`: per step, the hosts its tasks changed                           |

```ts
import { hostOutcomes } from '@ansible-flow/core/run/outcome';
import { secretValues } from '@ansible-flow/core/run/redact';

const lines = hostOutcomes(doc, view.summary, {
  hosts: ['sw-edge-01', 'sw-edge-02', 'sw-edge-03'], // the run's hosts: one it never got to is "not reached"
  stopped: run.state === 'cancelled',
  stoppedAt: view.stoppedAt, // the step a stopped run was in, when its summary names none running
  stoppedAfter: !!view.step?.stopped?.after, // stopped at a failure pause, after the step
  secrets: secretValues(secretInputs),
});
// [{ name: 'sw-edge-04', outcome: 'failed', ok: true, putBack: true, handled: true,
//    step: { id, key: 'apply', title: 'Apply config' }, error: 'Commit failed' }, ...]
```

- **`outcome`** is `changed`, `not changed`, `failed`, `unreachable`, `stopped` (the run ended
  before the host reached an end) or `not reached`. A run whose events do not say what changed
  (kept from before 1.3, or read from AWX) has `went well` instead of changed or not changed.
- **`step`** is where the host went wrong: its earliest failing step, the inner step of a
  subflow, except in a rolling subflow, which is one play (the subflow). For a stopped host it is
  the step the run stopped it at, and `stoppedWhere` says how: `before` a step it had not
  started, `in` the step it had started and not finished, `after` the step a failure pause was
  stopped at, `at` an approval it waited at. New values may be added.
- **`outcomeText(line)`** says it in words without the name: "failed at Apply config", "stopped
  before Hold the host", "changed". The words match a run header that says "3 stopped before the
  end (before Hold the host)".
- **`error`** is the first failed task's message for the host, on one line, with `secrets`
  masked and cut at 300 characters (`errorLength`).
- **`putBack`** is true only when the host passed a step whose purpose is rollback, left it by
  a port that is not a failure, and the run did not fail it after: `outcome` is then `failed`
  (where it failed) and `ok` is true, as a failure the flow handled counts as going well.
  `handled` marks every host whose failure a wired fail port took on.
- **`end`** is the end the host is counted at. When its parallel branches reached different ends, a
  failed end comes first; a host that failed in one branch and reached only ends that did not fail
  in others has no `end` and is counted as failed. **`ends`** then lists every end it reached. In a
  run that was stopped, a host with a branch still before it is `stopped`, also when another branch
  had reached an end.
- `RunSummary.work` holds what each step did on each host, in the run's order (`run/work`): what
  `hostOutcomes` and `hostEffects` say of a rollback, a recovery and an effect rests on it. Keep it
  with the summary. A host that joins summaries itself must not put one run's `work` beside
  another's `nodes`: summarize the events of all segments together. Without `work`, less is claimed.
  A group's `open`, `looked` and `acts` (known when `work.looks` is true) say whether a step that
  verifies changed the host itself and did not look at it again: such a step verifies nothing.
- `RunSummary.others` names the machines that are no hosts of the run and on which a task may have
  changed something (`delegate_to` a backup server; in a check, would change), each with its steps.
  They are in no count and have no outcome. The controller (`localhost`) is not among them.
- What Ansible itself decides about a host is kept in optional fields, absent from older runs.
  `dropped`: hosts it gave up on because of another host (`any_errors_fatal`, a `run_once` task
  that failed, a failure percentage); they are `stopped` in their step. `targetFailed`: per step
  with a target of its own, the target's hosts it failed on; they are `failed` at that step, also
  when the flow handled it. `passedOver`: per step whose own target had no host in the run and may
  be empty, why; its hosts went on and no work was done. `unchecked`: per step, the hosts a check skipped a task for (a command,
  a module that cannot check); they are `went well`, never `not changed`, with an unknown effect.
- A failure a playbook rescued or cleared itself is in no `failures`. A host lost at a task with
  `ignore_unreachable` is in `unreachable` until a task on the host itself goes well again, and
  `runVerdict` does not call such a run ok, whatever code Ansible ended with.
- Runs also record what changed: `RunSummary.changed` holds, per step, the hosts its tasks
  changed (in a check run, would change), routing left out; `{}` when nothing changed.
- The event callback also writes a `host` event (`host`, `node`) the first time a step's play
  starts a task on a host, so `RunSummary.hosts` counts a host stopped in a step's first task. A
  summarizer that does not know it skips it. A local run someone stopped sets `stoppedAt` to the
  step that was running, which the canvas then reads as "stopped while running" (with no hosts
  there yet) or "stopped · N hosts".

### What a run may do

`run/impact` reads from a flow what a run of it may do, before it runs: which steps may change
the devices (in a check a module reports it; what is inside a role or an included file is not read), which run for real even in a check (`check_mode` not true), which the flow
cannot vouch for (a playbook, a script, or the shell, command, raw and script modules), the
approvals a check passes by itself, and whether the run reaches the devices at all. The launch
dialog, Check Flow and the AI tools say it in these words, and so does Ansible Flow Server. No
reading says a run changes nothing. The codes and cases are in the contract (`impact.json`).

| Module       | Main exports                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------- |
| `run/impact` | `impactOf`, `impactCodes`, `impactLines`, `contactText`, `runsForReal`, `IMPACT_CODES`, `FlowImpact` |

```ts
import { impactCodes, impactLines, impactOf } from '@ansible-flow/core/run/impact';

const impact = impactOf(doc);
impactCodes(impact, 'check'); // ['may-change', 'runs-in-check', 'approvals-skipped']
impactLines(impact, 'check');
// ['It reports what would change, where a step supports it',
//  'These steps change devices even in a check: Save the running config',
//  'No approval wait in a check: its approvals pass by themselves']
```

## Publishing

The `npm` job of `.github/workflows/publish.yml` publishes the tarballs the build job made, a
package after the ones it depends on, with provenance. It installs nothing. A version that is
already on npm is skipped, so the job can be run again after a failure. It does not block the
VSIX, and the VSIX does not block it.

It publishes by npm Trusted Publishing only: the job proves to npm that it is this repository's
`publish.yml` in the `release` environment, and npm lets it publish. There is no token to store,
leak or renew, and npm attaches provenance by itself. npm's granular tokens that bypass two-factor
authentication are being withdrawn, so the job reads none.

npm sets a trusted publisher on a package that exists, so each package's first version is
published by hand. Once, by the owner of the npm account:

1. Create the npm organisation `ansible-flow`.
2. On the release's tag, run `just packages-publish` in a terminal where `npm login` is done. It
   builds and checks the packages and publishes those whose version is not on npm yet; npm asks
   for the second factor. Nothing is stored.
3. On npmjs.com, in each package's settings, add a trusted publisher: GitHub Actions, this
   repository, the workflow `publish.yml`, the environment `release`. Then choose "Require
   two-factor authentication and disallow tokens".
4. Set the repository variable `NPM_PUBLISH` to `true`.

A new trusted publisher must publish successfully within 2 days or npm expires it, so do steps 3
and 4 at most 2 days before the next release. An expired one is deleted and added again.

A package added later (a fifth one) is first published the same way: `just packages-publish`
leaves the versions that are on npm as they are.

The job needs npm 11.5.1 or later (Node 24 has it) and fails with a message on an older one.

A manual run with `dry_run` builds and checks the packages and uploads the tarballs as the
artifact `npm`; it publishes nothing.

## Rules for this repository

- A file under `src/core` may import only from `src/core`, from `schema/` and from packages listed
  under `dependencies` in `package.json`. It may not import a Node built-in: the core also runs in a
  browser. `just packages` fails otherwise.
- A file under `src/node` may import only from `src/node`, from `src/core`, Node built-ins and
  packages listed under `dependencies`.
- A module of `src/node` that runs when loaded is listed under `programs` in
  `scripts/packages.mjs`, so the check does not import it.
- Import a file of a package without an `exports` map with its extension
  (`ajv/dist/2020.js`), or Node cannot load the built module.
- `src/webview/bus.ts` reaches the host only through its transport. Nothing else in `src/webview`
  may call `acquireVsCodeApi` or listen for host messages on the window.
- Moving or renaming a file under `src/core` or `src/node` changes an import path of a package. For a
  documented entry point, say so in the changelog.
