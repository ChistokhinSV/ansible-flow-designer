# ADR-0025 · Flow format versions and the explicit upgrade

Status: Accepted · 2026-11-01 · AFD-49 · amends ADR-0004

## Context

ADR-0004 fixed `schema_version: 1` and allowed only additive fields since. Wave 4 of the
improvement program (KB AFD-A-17) changes the shape of the file: `tested` becomes a record, the
three kinds of decision become one, settings move, unfinished ports go. Product-owner decision 9
(2026-10-31): a **schema v2, applied by an explicit upgrade**. Files in Git are read by people,
reviewed in pull requests and opened by older copies of the extension, so they must not change
just because someone opened them.

## Decision

- **Two formats.** `schema_version` is 1 or 2 (`schema/flow.schema.json`). A format 1 file stays
  readable, editable and generatable forever. New flows (New Flow, Create a flow here, both
  importers, the AI tools' `flow_new`) and the shipped samples are written in the current format,
  `CURRENT_FORMAT` (2).
- **Nothing is written on open.** The upgrade runs only when someone asks for it: the
  **Upgrade Flow Format** command (`afd.flow.upgradeFormat`), the button on the designer's format
  banner, or the AI op `upgrade_format`.
- **Steps** (`core/flow/migrate.ts`): ordered `MigrationStep`s keyed by the version they read. Each
  makes its own edits; `migrate` then sets `schema_version` to the next version, until the current
  one. Each step also says what it changes in the document (`notes`), which the banner lists before
  anyone upgrades.
- **One transaction.** The upgrade is a flow command (`upgradeFormat`) planned like every edit: one
  `YamlTransaction`, so it is one WorkspaceEdit, one undo step, and the bytes outside the changed
  nodes (comments, order, quoting) stay. It is a format change, not a design change: no node goes
  back from `tested` over it.
- **Refusals.** A file already current says so (`format-current`); a file newer than the extension
  reads asks to update the extension (`format-newer`). An edit that needs a field format 1 does not
  have calls `requireFormat(doc, 2, what)`, which refuses with the way out (`needs-format`: "… run
  Upgrade Flow Format, then try again") instead of writing something a format 1 reader rejects.
  The AI tools and the MCP server pass that message on as the op's error.
- **The banner** shows on a format 1 flow while it can be edited, with what upgrading changes (or
  that the design stays as it is), the button, and a close button for the panel.

## Consequences

- Wave 4 tickets add their steps and their `requireFormat` checks (AFD-50 tested records, AFD-51
  decisions, AFD-52 settings, AFD-54 ports); until then the step from 1 changes only the version.
- An older extension (before 0.28) rejects `schema_version: 2` with a schema error; that is the
  price of the new format, and the reason format 1 files are never upgraded behind anyone's back.
- The examples and most test fixtures stay format 1, so both formats stay covered; every one of
  them is upgraded in a unit test with its design and generated code unchanged.

## Amendment: the status lifecycle (AFD-50, 2026-11-01)

Format 2 is where the status follows the content (product-owner decision 10 and the plan's
"derived statuses"):

- **One rule** (`core/flow/status.ts`): a step is implemented by a binding, specified by inputs or
  outputs, else draft; a control node is implemented once complete (a decision by its condition;
  approval, parallel and join as they are); a subflow with steps is as far as its least finished
  step; tested only on implemented content. `planCommand` applies it to every node a command
  changes and to the subflows around it, deepest first (`settleStatuses`), so the designer, the AI
  tools and MCP all write the same statuses. A status set by hand is refused unless it is the one
  the content gives, which is how Clear Tested works.
- **Tested keeps its evidence on the node:** `tested: {run, flow_version, commit}` from a passing
  run (the run panel's proposal sends the run), or `{reason, by, at}` from Mark Tested… (the host
  adds the Git user name and the day). The record goes with the status when the design changes.
- **Format 1 is left as it was** (AFD-31: statuses by hand, bind → implemented, unbind →
  specified, the overclaim warnings): applying the rule there rewrote the stored statuses of every
  node an edit touched, noise in a file nobody upgraded.
- **Runtime:** `flow.runtime.kind` is worked out in format 2 (`runtimeKind`): AWX when a template is
  named, a workflow when approvals split the flow, else a job; without a template, a playbook run.
  Set Up AWX Template writes only the template.
- **The upgrade step** sets every status from the content (bottom-up), turns tested into a record (the
  AFD-44 reason by hand when there is one, else "tested in flow format 1, before runs were
  recorded" with the flow version), removes those decisions and `runtime.kind`, and lists all of it
  in the banner before anyone upgrades.
- **Checks:** `status-out-of-step` (info) for a hand-written status that disagrees with the content,
  `tested-without-record` (warning), and `runtime-kind` for a kind still written in format 2.

## Amendment: one kind of decision (AFD-51, 2026-11-01)

- **One record.** Format 2 writes every decision as `{kind: accepted, node, finding, reason, by}`,
  where `finding` names what is accepted: `port:<port>` (open on purpose), `drift:<item>`,
  `lens:<finding id>`, or `check:<code>[:<subject>]` for a validator warning. The node stays in
  its own field, so Complete IDs resolves keys in hand-written files as before.
- **One reader.** `core/flow/decisions.ts` (`acceptedOf`, `acceptedAll`, `findAccepted`,
  `portAccepted`) reads both formats; the open-ports rule and bubbling, the engine's comments, drift,
  lenses, exports, the clipboard and the AI description all read through it, so the generated
  code is the same before and after the upgrade. Writers go through `decisionItem`, in the
  document's format; a pasted port decision takes the target's format.
- **Accepting a warning** (format 2 only; `requireFormat` explains the upgrade on format 1):
  `acceptCheck {node, code, subject?}` / `clearCheckAccept`. Findings carry an optional `subject`
  (the variable `binding-unknown-var` is about), and `validateFlow` drops warnings someone
  accepted. Entry points: Accept… in the Details problems list, the Problems panel's quick fix
  (`afd.flow.acceptProblem`), and the AI op `accept` with `finding: check:…`. Open fail ports keep
  their own decision.
- **AI:** `accept` / `unaccept` cover all four; `leave_open` and `reopen` stay as aliases for one
  release.
- **The upgrade step** rewrites each old decision in place (after the status step has moved the
  tested-by-hand ones onto their nodes) and says how many in the banner.

## Amendment (AFD-52, 2026-11-01): `handler` is called `purpose`

A node's `handler` (rollback, notify, retry, exclude) marks what it is for in failure handling; it
runs in the play like any step, so the name, which reads like an Ansible handler, misled. Format 2
calls it `purpose`. Readers take either (`purposeOf`), writers use the document's name
(`purposeKey`): the patterns, Add Node, the Details field and the AI ops (which still take
`handler` for one release). The upgrade step renames the key in place, and the node's design
fingerprint treats both names as one, so a run recorded in format 1 still proposes `tested`.
Format 2 warns about a `handler` left in a node (`renamed-field`).

## Amendment (AFD-54, 2026-11-01): the undo and cancelled ports go

The upgrade step `portsStep` removes `undo` and `cancelled` from `ports:` (the key when nothing
is left), every wire from or to them on any level and every subflow exit through them, and says
how many. A node's `undo` binding stays (Rollback binds its undo steps to it). The node design
fingerprint ignores legacy ports, so tested records still match after the upgrade.

## Amendment (AFD-472, 2027-01-01): 2.0 stays on format 2; when the next format comes

A format 3 was planned for 2.0, for the fields 2.0 adds. It is dropped.

- **Why.** A new format protects people on an older designer, and 1.3.1, the last stable release
  before 2.0, has very few. The cost falls on everyone else: an upgrade question before a new field
  can be set, in a release meant for first-time users.
- **What 1.3.1 does with a 2.0 flow** (its schema, tried field by field):
  - `flow.policy`, `stops_run`, `result`, `summary`, `verifies_recovery` and `verifies_change` are
    schema errors, so it generates nothing.
  - An input's `secret` and the settings `target_mode`, `target_optional` and `max_fail_per_batch`
    pass without a word. It goes by an input's name alone to tell a secret, and runs the step
    without the setting. This is accepted: the answer is to update to 2.0.
- **Format 2 is what 2.0 reads.** Files of 2.0 release candidates need no change.

**The rule from 2.0 on.** A change to the file raises the format when a designer that does not know
it would do harm by going on:

| The change                                                                                   | Format                            |
| -------------------------------------------------------------------------------------------- | --------------------------------- |
| decides which hosts a step runs on, whether, when or in what order it runs, or what stops it | raise                             |
| decides what is secret, or who the run acts as                                               | raise                             |
| renames or removes a field, or gives an old value another meaning                            | raise, with an upgrade step       |
| only describes or shows something (a label, a note, a position)                              | keep; an optional field is enough |

What goes with it:

- **The schema is not enough.** It refuses an unknown field on a node or on the flow, but not in
  `settings` or in an input. Ask what the last stable release does with the new file, and try it.
- **How a designer since 2.0 meets a newer format:** it opens the flow read-only, says which
  formats it reads, and generates nothing (`newerFormat`). Raising the number is therefore safe.
- **Collect such changes** into one format per release, rather than one format per field.
- **The next format must split `CURRENT_FORMAT`.** Today it is the newest format read, the one new
  flows get and the one the upgrade leads to. A format written only where a flow needs it makes
  these different numbers, and the upgrade banner, the merge and the copies of shared subflows
  each have to take the right one.
- **Setting a field of a newer format** offers the upgrade with the edit, as one undo step. An
  upgrade that must come first would leave a file in a format it does not use yet.
- **The server** lists the formats it reads in its contract fixtures; its pin of the designer and
  that list move together.

ADR-0031 widened format 2 for templated retries and delay. Under this rule that stays right: an
older designer refuses such a flow.
