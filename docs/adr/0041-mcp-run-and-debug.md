# ADR-0041: Run and debug a flow from the MCP server and the chat tools

- Status: accepted (2026-11-29, AFD-392; build AFD-398). The product owner took every proposal: go for 1.3 with both slices, check mode only, `check_mode: false` steps refused, production-looking hosts refused unless a user setting allows them, the vault password from a file named in user settings, a lock file across processes, a visible debug session in VS Code, no real runs from tools.
- Context: the designer's tools (`TOOL_SPECS`, served by the stdio MCP server `src/mcp/main.ts`
  and by Copilot's language-model tools `src/extension/ai/lmTools.ts`) write and check flows,
  but the only Ansible they start is `flow_scenarios verify`: every step as its stub, on
  local-connection hosts. An agent never sees a real run. Ansible Flow Server's MCP already has
  `run_check`, `run_launch`, `run_status`, `run_output`, `run_stop`, `run_step` and
  `run_inspect` (AFS-24, AFS-177, AFS-179), but only for a flow pushed to a server project and
  only with a token made to allow run control.

## What agents need it for

Jobs that scenarios cannot do, because scenarios never run a module or read a real variable:

1. "This flow fails on sw-edge-01: find out why and fix it." Run in check mode with a pause on
   failure, read the failed task and message, look at the host's inputs and variables, evaluate
   the condition that sent it down the fail port, change the flow, Retry the step.
2. "Check my change against the lab." Run the changed flow (or one step of it, a partial run)
   in check mode and report where each host ended and the first errors.
3. "Why does fw-01 take the other branch?" Pause before a step with a condition, watch the
   expression across hosts.
4. "What does this step get as input?" Pause before it and read Step inputs, instead of guessing
   from `from:` paths.

Scenarios stay the tool for routing (which host ends where when a step fails); they run in
seconds and touch nothing. These jobs are about data and modules.

## What exists (checked in the code)

- **The MCP server runs outside VS Code.** Set Up AI Assistants copies `mcp.js`, `elk.js` and
  `probe/` to `<global storage>/mcp/` and registers it with Claude Code, Codex, Gemini CLI,
  Cursor, Antigravity, Devin and Kiro (`src/extension/ai/launcher.ts`, `src/node/ai/hosts.ts`).
  It works in the client's roots, or `AFD_MCP_ROOTS`, or the working directory.
- **It already finds the run environment without VS Code** (AFD-126,
  `src/node/env/userSettings.ts`): `afd.environment.*` and `ansible.executionEnvironment.*` from
  the user's own `settings.json` of VS Code, Insiders, VSCodium, Cursor or Windsurf
  (`AFD_USER_SETTINGS` names one); the workspace's `.vscode/settings.json` only with
  `AFD_MCP_WORKSPACE_ENVIRONMENT=1`. `resolveEnvironment` gives local, container, WSL or SSH.
- **The runner has no VS Code in it.** `src/node/run/runFlow.ts` (AFD-271) writes the run folder,
  starts `ansible-playbook`, follows events, redacts and keeps the run; the extension only adds
  the questions (inputs, real-run confirmation, vault password) and the terminal task
  (`src/extension/run/runner.ts`). Ansible Flow Server uses the same function.
- **The debugger is driven through `StepDriver`**, not through DAP: `send` (step, continue,
  pause, stop, retry), `setPoints`, `setFailures`, `paused`, `inspect(op, args)`. The channel is
  files in the run folder (`control.json`, `request-<n>.json`/`answer-<n>.json`, AFD-370), with
  an ssh relay for SSH runs. The DAP adapter (`src/node/debug/adapter.ts`) is one client of it;
  the server's pages are another. Masking, lookup refusal, the 2 s render limit, 64 KB per value
  and 1 MB per answer happen inside the run (ADR-0040 §3-§5), so any client gets masked data.
- **Missing outside VS Code:** the inventory facts need a probe (`ProbeManager` lives in the
  extension; `src/node/env/probeClient.ts` and `src/node/run/facts.ts` do not); input values
  remembered per flow are VS Code workspace state; the vault password and secret inputs are
  asked in VS Code's input boxes; `afd.run.inventory` and `afd.run.*` are read through VS Code's
  configuration.

## Options

- **A. No run tools; point agents at a server's MCP.** Nothing to build here. It needs a server,
  a pushed commit and a run-control token, so it does not cover "my working copy against my lab"
  and is useless to someone with only the extension.
- **B. Check-mode runs only, no debugging.** Launch, status, stop. Covers job 2. The agent sees
  where each host ended and the error text, but cannot look at variables; job 1 becomes "read
  the error and guess".
- **C. Check-mode runs and debugging.** B plus step, retry and inspect over the existing
  `StepDriver`. Covers all four jobs. The engine, masking and limits already exist; the new code
  is a run registry in the MCP process and the tool texts.

## Decision (proposed)

**C, in two slices:** first `flow_run_check`, `flow_run_launch` and `flow_run_status` (B), then
`flow_run_step` and `flow_run_inspect`. Check mode only from tools; a real run always needs a
person. Names mirror the server's tools with the `flow_` prefix the designer's tools have.

### Tools

| Tool                         | Inputs                                                                                                                                                                                          | Answer                                                                                                                                                                                     | Effort |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ |
| `flow_run_check` (read-only) | `path`, `inputs?`, `partial? {node, only?}`                                                                                                                                                     | environment, inventory, hosts per target, what looks like production, inputs missing, vault needed, steps with `check_mode: false`, or what is in the way; nothing runs                    | S      |
| `flow_run_launch`            | `path`, `inputs?`, `partial?`, `debug?` (bool), `points?` (step keys, or `{node, condition?, hits?, log?}`), `failures? {failed, unreachable}`, `stop_on_entry?`, `wait_s?` (0-120, default 30) | run id, then the status as `flow_run_status` gives it once the run pauses, ends or `wait_s` passes                                                                                         | M      |
| `flow_run_status`            | `run`, `output_tail?` (characters, at most 20 000)                                                                                                                                              | state; each step's hosts by port; the pause (reason line, failed hosts with task and message, attempt, Retry refused and why); first errors; the flow's outputs; the output's end if asked | S      |
| `flow_run_step`              | `run`, `command` (step, continue, pause, stop, retry), `wait_s?`                                                                                                                                | as `flow_run_status` after the next pause or the end (or `wait_s`)                                                                                                                         | S      |
| `flow_run_inspect`           | `run`, `op` (scopes, vars, facts, eval, watch), `host?`, `hosts?`, `scope?` (inputs, host, flow, facts), `path?`, `start?`, `count?`, `expr?`, `exprs?`                                         | the engine's answer as is: masked values say `masked: <why>`, refusals and errors as text                                                                                                  | S      |
- Steps are named by key (`subflow/step` inside a subflow), as in the other tools, and turned
  into node ids here; `flow_run_inspect` takes the server's arguments unchanged.
- `flow_run_launch` and `flow_run_step` wait for the next pause or the end, at most `wait_s`, so
  an agent does not poll. Debugging MCP servers that bridge DAP (for example mcp-debugger for
  Python) do the same: a step answers with where it stopped.
- `stop` works at any time, not only at a pause (the server has `run_stop` for that; one tool is
  enough here).
- Words come from `src/core/run/debug.ts` and `step.ts` (`reasonLine`, `failedLines`,
  `stoppedLine`), so the agent reads what the canvas and VS Code's debugger say.
- The common part (below) is M-L: a run registry, a probe and settings outside VS Code, limits,
  audit, and the VS Code path.

### Safety

- **Check mode only.** No tool takes `mode`. A real run needs a person: in VS Code
  `flow_run_launch` with `real: true` could open the launch dialog filled in and answer "waiting
  for you to press Run" (the person's choice, as in AFD-82); outside VS Code it answers "run it
  from VS Code or a server". Check mode still connects to the hosts with real credentials and
  runs tasks marked `check_mode: false` for real: `flow_run_check` lists those steps and
  `flow_run_launch` refuses a flow that has them unless the user allows it (decision 2).
- **Hosts that look like production** (`LaunchFacts.prod`) are refused unless allowed
  (decision 3).
- **Secrets never pass through the agent.** No vault password or secret input as a tool
  argument, and no MCP elicitation for them (the MCP specification forbids asking for sensitive
  data in form elicitation). A flow that needs one is refused with words (decision 4).
- **Masking:** all variable data comes from the engine already masked (ADR-0040 §4, taint by
  reference); output and errors go through `redactText` with the run's known secrets; paths are
  shown relative to the roots (`hidePaths`, AFD-165).
- **Limits:** a check run from a tool is stopped after 15 minutes (`afd.ai.runTimeout`, at most
  60); an unanswered pause after 10 minutes (instead of `STEP_TIMEOUT_S`, one hour); a tool's
  answer at most 40 000 characters (the server's `MAX_TEXT`), `vars` pages at most 200 rows,
  output tail at most 20 000 characters; `eval` and `watch` keep the engine's 2 s and 10 s.
- **One live run per flow** in a process, and at most two live runs per process. A lock file in
  `runs/<flow id>/` would also stop VS Code and an MCP process debugging the same flow at once
  (decision 5).
- **Lifetime:** the stdio server's runs belong to it. When the client closes stdin, every live
  run is stopped (`AbortSignal`, then `stopStarted`), so no container or ssh relay is left.
- **Audit:** each launch goes to `audit.jsonl` as a VS Code run does, plus `source: "mcp"` or
  `"chat"`, the client's name and version, `debug`, and never input values.
- **Confirmation:** VS Code asks before each language-model tool call that is not read-only
  (`prepareInvocation` with `confirmationMessages`); the launch message names the flow, the
  environment, the host count, "check mode" and whether it pauses. `flow_run_status` and
  `flow_run_inspect` are read-only and ask nothing. Terminal agents ask by their own rules; the
  tools say `readOnlyHint`, `destructiveHint: false` and `openWorldHint: true`, and the MCP
  instructions say "only when the user asked you to run or debug".

### Where it runs

- **VS Code (Copilot's tools):** through the extension's own `runFlow`, so the run has its
  terminal task, the canvas follows it and it is kept in the run history. A debug run starts a
  real VS Code debug session (`vscode.debug.startDebugging` with a `launch` id), so the person
  sees the threads, variables and canvas, and can press Continue too; the adapter already shows
  a pause that ended elsewhere (`continued`). The agent drives the same `StepDriver`.
- **Standalone (`mcp.js` for Claude Code and the others):** headless. The registry calls
  `runFlow` with a child process, a probe from `probeClient.ts`, the environment as
  `verifyScenarios` finds it, `afd.run.inventory` from the workspace's settings, and storage
  next to `mcp/` (the extension's global storage), so finished runs show in VS Code's run
  history. Limits: nobody sees a live standalone run in VS Code; input values are not remembered
  (defaults or the agent's values); a run ends with the agent's session.
- **The server's MCP stays as it is.** An agent working on a server project uses `run_*` there.

### Not now

Real runs from tools, setting a variable, attaching to a run a person started in VS Code (the
request numbers of two drivers would collide), approvals in a tool run (they auto-approve in
local check runs, as today), AWX.

## Tests

- Unit: the registry with a fake `StepDriver` (one run per flow, two per process, timeouts,
  stop on stdin close, waits that end at a pause), the answer texts and size cuts, key to node id
  for points, refusals (real mode, production, `check_mode: false`, vault, secret inputs).
- A masked value never appears in a tool's text: a fake driver that answers masked values, and an
  output with a secret.
- `lmTools`: the confirmation texts; read-only tools ask nothing.
- Docker (`*Docker.test.ts`): the stdio server started by an MCP client, a flow where h02 fails:
  launch with debug, the failure pause, inspect and a refused lookup, Retry, Continue, status at
  the end. Run in a container and over SSH as `test/integration/debugRun.test.ts` was.
- VS Code integration: a Copilot tool call starts a debug session the debugger shows.

## Effort

About M-L in all: the common part M-L, `flow_run_check` S, `flow_run_launch` M,
`flow_run_status` S, `flow_run_step` S, `flow_run_inspect` S, the VS Code debug-session path M,
docs (`docs/guide/`, the skill, the MCP instructions) S. Slice 1 (check, launch, status) is about
half of it.

## Decisions for the product owner

1. Go or no-go for 1.3, and whether slice 2 (step, inspect) ships with slice 1.
2. Steps with `check_mode: false`: refuse, or run with a warning in the confirmation.
3. Hosts that look like production: refuse in tool runs, or allow with a user setting.
4. Flows that need the vault password: refuse, or let the user name a password file in their
   user settings (read by the run, never by the agent).
5. A lock across processes (VS Code and an MCP server on the same flow), or one run per flow per
   process only.
6. In VS Code: an agent's debug run as a visible VS Code debug session (proposed), or headless as
   in the standalone server.
7. Whether `flow_run_launch` with `real: true` may open the launch dialog for a person, or tools
   never mention real runs.

## Consequences

- Agents close the loop on a working copy without a server: run, pause at a failure, read,
  fix, Retry.
- The tool list grows from 12 to 17; agents that limit tool counts (Cursor) feel it.
- The MCP process holds runs: tool calls of the run tools must not wait in the one-at-a-time edit
  queue of `main.ts`, or a 30 s wait would block every edit.

## As built (AFD-398)

- `src/core/ai/runTools.ts`: the arguments, the refusals before a run (`blockers`), key to node id
  for points, the answers (`statusText`, `checkText`, `inspectText`) and the confirmation texts
  (`runConfirmation`). The specs are in `TOOL_SPECS`; the handlers send `flow_run_*` to
  `FlowIO.runs`, so a server's read-only flow tools do not offer them.
- `src/node/ai/agentRuns.ts`: the registry (limits, waits, time limit, stop on close, audit
  fields, the vault file read). `runPrepare.ts` reads the flow, fills inputs, trims a partial run,
  generates its code and finds `check_mode` that is not true on bindings and, through
  `checkModeScan.ts`, in the repository's roles, playbooks and task files the steps call, parsed as
  YAML and followed through includes, role dependencies and imports (AFD-486). What it cannot read
  is listed as not known, with why, and does not refuse the run. `src/node/run/lock.ts`: `runs/<flow id>/debug.lock`, taken by every
  agent run and by VS Code's step-by-step and debug runs; a lock whose process is gone is taken
  over.
- Standalone: `src/mcp/runBackend.ts` generates into `<flow folder>/.afd-agent-<run>/` (removed at
  the end), probes the inventory with `ProbeClient`, runs through `runFlow` with a child process
  and keeps the output (colours stripped, the vault password replaced). Storage: the folder above
  `mcp/` (the extension's), or `AFD_MCP_STORAGE`. Run tools skip the edit queue; stdin closing
  stops every run.
- VS Code: `src/extension/ai/chatRuns.ts` runs through the extension's runner with
  `RunOptions.agent` (id, reports, driver, points, the 10-minute pause, audit fields; it asks
  nothing). A debug run goes through `debugFlow`, so it is a visible session. The agent's points
  join the session's breakpoints when the run starts; a later Breakpoints change replaces them.
- Bundles: the run tools' code is loaded on the first run tool call, from `dist/chat-runs.js`
  (VS Code; the runner, debugger, probes and workspace lookups are handed to it, so no state is
  copied) and `dist/mcp-runs.js` (copied beside `mcp.js` by the setup). `extension.js` and
  `mcp.js` stay within their budgets (1,330 and 1,263 KB). The lock's in-process map is on
  `globalThis`, shared by both copies of `lock.ts`. `runToolNames.ts` is what the start bundles
  need of the run tools.
- Settings (machine scope, read from user settings only by the MCP server too):
  `afd.ai.allowProductionHosts`, `afd.ai.vaultPasswordFile`, `afd.ai.runTimeout`.
- Decision 7: the tools never mention real runs; a `mode` other than check (or `real`,
  `check: false`) is refused with "check mode only", nothing else.
