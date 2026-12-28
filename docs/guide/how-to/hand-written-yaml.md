# Hand-written YAML and Complete IDs

A flow file is YAML you can read and write. The designer uses 26-character IDs (ULIDs) so that
renames never break anything. You do not have to write them: name nodes by **key**, and let
**Complete IDs** add the IDs.

## Write a flow by key

```yaml
schema_version: 2
flow:
  key: ntp-check
  name: NTP check
  version: 1
  inputs:
    devices: { type: host_list, required: true, targets: true }
nodes:
  - { key: start, type: start, title: Start }
  - { key: check-ntp, type: task, title: Check NTP, intent: Read the NTP peers }
  - { key: done, type: end, title: Done, outcome: success }
edges:
  - from: { node: start, port: ok_hosts }
    to: { node: check-ntp, port: in }
  - from: { node: check-ntp, port: ok_hosts }
    to: { node: done, port: in }
```

- `schema_version` is the file's format: 2 for new flows. A flow in format 1 still opens and
  runs; **Upgrade Flow Format** (the banner over the canvas, or the Command Palette) moves it to 2
  in one edit, and one undo reverts it. Nothing is upgraded without asking.
  A file of a format newer than the designer reads opens read-only, and a banner says to update.
- Keys are lowercase letters, digits and dashes, unique on their level.
- Input, output and `register` names become Ansible variables: a letter or `_`, then letters,
  digits and `_` (`retry_count`, not `retry-count`). Python and Jinja keywords (`in`, `not`,
  `true`, `none`, `class`) are not names either. Any other name is a `bad-name` problem. The name of an Ansible function (`q`, `lookup`,
  `now`, `range`, `dict`) is a warning: where the variable is not set, a text gets the function.
- Wires, subflow entries and exits, decisions and layout may name nodes by key.
- The [flow file format](../reference/flow-format.md) lists every field. A field in the wrong place
  is not read: a `when` beside `params` is an error that names its place (a `become` or `tags` a warning)
  (`impl.keywords.when`, `settings.become`), a name nothing knows is a warning.

### Values as Ansible reads them

A step's parameters and keywords, and the defaults of inputs and outputs, are for Ansible, so an
unquoted value there means what it means in a playbook. Ansible follows YAML 1.1:

| You write          | Ansible gets                             | For the text, write |
| ------------------ | ---------------------------------------- | ------------------- |
| `mode: 0600`       | the number 384, file mode 0600           | `mode: "0600"`      |
| `answer: no`       | false (also `off`; `yes` and `on`: true) | `answer: "no"`      |
| `count: 1_000`     | the number 1000                          | `count: "1_000"`    |
| `at: 12:30:00`     | the number 45000 (seconds)               | `at: "12:30:00"`    |
| `build: 1e3`, `08` | the texts `1e3` and `08`                 | the same            |

The canvas, the diffs and the generated code show the value Ansible gets. What the designer writes
is quoted where it needs to be. The default of a `string` input is always text.

A whole number written with a point is the one thing a flow cannot hold: `version: 17.0` is given to
the run as 17, and a warning says so. Write `"17.0"` where the `.0` matters, as in a version.

Anchors and merge keys work as in a playbook, anywhere in the file:

```yaml
keywords:
  environment:
    <<: *proxy # or a list, [*proxy, *common]: the first one wins
    EXTRA: x
```

The mapping's own keys win over merged ones. The generated code holds the merged values. Edits on
the canvas leave the anchor as it is: a merged value can be set anew for the step, and taken away
only in the text. A `"<<"` in quotes is an ordinary key.

A disabled step stays out of the generated code also when it shares data with another step. Where a
disabled step cannot be taken out (it has no ID of its own, for example) no code is generated, and
Problems says why.

### Notes, sections and text

Format 2 flows can carry words that explain them and never run: `annotations:` next to `nodes:`
(and `subflow.annotations` inside a subflow). Changing them changes no version and keeps tested
steps tested.

```yaml
annotations:
  - kind: note
    on: check-ntp # a note on a node: x, y count from the node, and it moves with it
    x: 232
    y: 0
    text: |-
      Read-only: **safe** to rerun.
      Runbook: https://wiki.example.net/ntp
  - { kind: section, x: 40, y: 120, width: 520, height: 360, color: blue, text: Change window }
  - { kind: text, size: l, x: 40, y: -60, text: NTP check }
```

Leave `id:` and `key:` out here too: Complete IDs adds them (`note-1`, `section-1`, `text-1`) and
turns `on: check-ntp` into the node's ID. The text is Markdown: `**bold**`, `*italic*`,
`` `code` ``, `- ` lists and `[links](https://...)`.

## Complete the IDs

The designer opens such a file with a **Written by hand** banner. It shows the flow, but locks
canvas edits, runs and code generation until the IDs are there. The Problems panel lists each gap
(`missing-id`).

![The written-by-hand banner](../images/hand-written-light.png)

Click **Complete IDs** in the banner, use the lightbulb quick fix in the text editor, or run
**Ansible Flow: Complete IDs**. It adds every ID and turns key references into ID references, in one
edit that one undo reverts. Comments and formatting stay as they are.

Paste does the same for snippets ([copy and paste](copy-paste.md)).

## Edit with the Red Hat YAML extension

With the Red Hat YAML extension installed, **Open in Text Editor** gets completion, hovers and validation
from the flow schema. The schema is registered for `*.flow.yaml`.

## Keep in mind

- Do not edit `flow.version`, `layout` or files in `generated/`. The designer bumps the version on
  save (once per commit) and regenerates the code.
- Every fail port needs a wire or a `decisions:` entry with a reason. In format 2 every decision
  is `kind: accepted`, with the `node` and what it accepts in `finding`: `port:failed_hosts`,
  `drift:<item>`, `lens:<finding id>`, or `check:<code>[:<subject>]` for a warning kept as it is
  (e.g. `check:binding-unknown-var:ntp_servers` for a variable set in `group_vars`).
- In format 2 the designer keeps `status` in line with what each node has; write what you like,
  the next edit of the node sets it again (a hand-written mismatch shows as a note in Problems).
  `status: tested` needs a `tested:` record on the node: `run`, `flow_version` and `commit` from a
  passing run, or `reason`, `by` and `at` by hand. In format 1 it is a `finding_accepted` decision
  `status:tested|<node id>`.
- In format 2 `flow.runtime` names only the AWX `template`; whether it runs as a job or a workflow
  follows from the flow.
