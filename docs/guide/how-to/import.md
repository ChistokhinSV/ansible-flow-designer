# Import playbooks and AWX templates

Turn automation you already have into flows: playbooks and folders of playbooks (with their roles,
task files, handlers and variables), AWX job templates and AWX workflows. The playbooks and AWX
are only read, and the new flow is yours to change. A flow imported as is from a playbook can take
the playbook's later changes: [Re-import from Source](#re-import-from-the-source).

New to it? [Tutorial 5](../tutorials/05-import-playbooks.md) imports a sample repository step by step:
**Open Sample Flow…** → _Playbooks to import: edge-baseline_ copies it into an empty folder.

## Import playbooks

Command Palette → **Ansible Flow: Import Ansible Playbooks…**, or right-click a playbook or a
folder in the Explorer.

- **A playbook** becomes one flow. Pick its key (the folder under `flows/`).
- **A folder** lists the playbooks it finds. Those no other playbook imports (like `site.yml`)
  are selected; each one you keep becomes its own flow, with a key from its file name.

The first flow opens in the designer. **Show notes** lists what did not map one to one, in the
_Ansible Flow_ output. The flow stores no positions, as a new flow does: the canvas lays every level out, and _Tidy Up_ keeps a
layout.

The result is a faithful copy: one step per task, in the playbook's order. Running the flow does
what the playbook did. This is checked in Ansible 2.19 to 2.21 by running a playbook and its import
side by side.

### How playbooks map

| Playbook                                                                                                                      | Flow                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| one play                                                                                                                      | its steps on the top level                                                                                                                                                                                                                                                                                              |
| several plays, `import_playbook`                                                                                              | a subflow each                                                                                                                                                                                                                                                                                                          |
| the first play's `hosts`                                                                                                      | the default of the `devices` input (the hosts the flow runs on)                                                                                                                                                                                                                                                         |
| a later play on other hosts                                                                                                   | its subflow runs on them (_Inventory target_), whatever `devices` you pick; each of them goes its own way through it, as in the play: one that fails or ends there does not hold the others back, and one that failed in an earlier play is not in it; when none of them is in the run it is passed over, as in Ansible |
| `gather_facts` (on by default)                                                                                                | a _Gather facts_ step                                                                                                                                                                                                                                                                                                   |
| a task                                                                                                                        | a step bound to its module, with its parameters; `when`, `loop`, `ignore_errors` and the like stay as [task keywords](binding-and-catalog.md#task-keywords)                                                                                                                                                             |
| `register`, `set_fact`, `vars_files`                                                                                          | outputs; the steps that read them get inputs (`from:`)                                                                                                                                                                                                                                                                  |
| `block` with `rescue` / `always`                                                                                              | a subflow; its `failed_hosts` lead to the rescue steps. The always steps run once after both paths: hosts that failed are marked first and fail after them                                                                                                                                                              |
| a plain `block`                                                                                                               | its tasks, with the block's keywords on each                                                                                                                                                                                                                                                                            |
| `include_tasks` / `import_tasks` of a file                                                                                    | a subflow named after the file (a file of one task: that step, on the level); an `include_tasks` with `when` gets a decision in front (checked once, as Ansible does), an `import_tasks` puts it on each task                                                                                                           |
| `include_tasks` in a loop, or of a file that includes itself                                                                  | a step bound to `include_tasks` with the file, its `vars`, `loop` and `when`: it runs as in the playbook                                                                                                                                                                                                                |
| `meta: end_play` / `end_host` / `end_batch`                                                                                   | an end node (after a decision on its `when`): those hosts stop there, without the always steps. In a later play on other hosts they are in the next play again, and an `end_play` there ends the play for all its hosts, also those that did not come to it                                                             |
| a role                                                                                                                        | a step bound to the role                                                                                                                                                                                                                                                                                                |
| a role without dependencies whose `main.yml` only includes task files                                                         | a subflow bound to the role, one step per file (`tasks_from`)                                                                                                                                                                                                                                                           |
| handlers                                                                                                                      | handler steps after the play's tasks, named in Notifies by the steps that notified them (a `when` on their changes when those are in a block); see [Handlers](handlers.md)                                                                                                                                              |
| play `vars`, `vars_prompt`                                                                                                    | flow inputs; vault values and prompted secrets by name only. Play vars that something else sets too stay with their steps: see [Play vars](#play-vars)                                                                                                                                                                  |
| `template` / `copy` sources, the `src` of network modules (`ios_config`), vars files, `{{ playbook_dir }}/…` in any parameter | paths from the repository root: `{{ afd_repo_root }}/…`, which the generated plays set                                                                                                                                                                                                                                  |
| a rescue task reading `ansible_failed_result`                                                                                 | reads `afd_failed_result` (and `afd_failed_task`), which the failed step keeps                                                                                                                                                                                                                                          |

A failure the playbook does not handle stops that host, as Ansible does. The imported flow says so
itself (**Flow › Unwired fail ports: Stop the failed host**), so such ports are not reported. Set it
to **Must be wired or accepted** when you want the banner to ask about each one.

### Play vars

A flow input is given to Ansible as an extra var, and an extra var wins over everything. Play `vars`
are among the weakest: a `set_fact`, `register`, `include_vars`, a vars file, a role's own vars and
the vars of a task or block all win over them. So a play var becomes a flow input only when nothing
else sets it and every play that reads it has the same value. Otherwise the steps that read it get
it as an input with a default, which gives way as in the playbook. The import notes name these
variables and what sets them.

Where the flow cannot rank two values as the playbook does, the notes say so:

- a prompted or secret variable is given when the flow runs, and wins over a `set_fact` of the same
  name;
- `vars_files` are loaded by a step, and their values win over a role's or a task's `vars` of the
  same name.

`with_items` stays as it is unless its items are a plain list without lists or templates in it,
which becomes a `loop`: `with_items` takes a list inside the list apart, `loop` does not.

The text of `shell`, `command`, `script` and `raw` stays as it is written, with its lines, comments
and quotes; `chdir`, `creates` and the other options in it become parameters, as Ansible takes them
out. `environment` and `module_defaults` of the play, the blocks and the task add up. An `!unsafe`
text is written so that its braces stay text: `{{ '{{' }} name }}`.

Values are read as Ansible reads them: `0600`, `no` and `12:30:00` are a number, false and a number
([more](hand-written-yaml.md#values-as-ansible-reads-them)).

A flow imported with an earlier version keeps its flow inputs and values. Re-import updates the
bindings but no inputs, so import the playbook again if it relies on any of this.

**After an upgrade, check flows of playbooks with several plays.** In a flow imported with an earlier
version, the hosts of a later play go through it as one: a decision, a rescue or a failure of one host
counts for all of them. Such a flow still runs like that, and the problems say so on the play's
subflow (`target-leaves-together`). Import the playbook again as a new flow (Re-import does not change
this), or set `target_mode: play` in the subflow's settings in the flow file and generate the code
again. A play with `meta: end_play` and a `when` needs the new import: Ansible asks one host there, and
an earlier import asks each.

These have no one-to-one form and are noted; the import counts them "to check" next to the steps
ready to run:
- an include with a templated file name: a draft step;
- a task file kept as `include_tasks` that reads `playbook_dir` itself, or includes files found
  only next to the playbook: noted. From `generated/`, `playbook_dir` is the flow's folder; write
  paths in the file as `{{ afd_repo_root | default(playbook_dir) }}/…`, which works from the
  playbook and from the flow;
- `meta` tasks other than `flush_handlers`, `noop` and the end ones: a draft step;
- a key Ansible does not know (`whne`, `sudo`), or one a block cannot have (`loop`): Ansible refuses
  such a file. The note names the key and where it is, and the step, or each step of the block, is
  switched off, since without the key it may run where it should not. Correct the file and import
  again. For a key of a play (`seriel`) there is only the note;
- a module with an unknown short name: a step bound as the playbook writes it (implemented in a
  format 2 flow, since its status follows the binding), to check;
- play `any_errors_fatal` around a block with a rescue: when one host fails, all hosts take the rescue
  and the always steps, as in the playbook. A `max_fail_percentage` is not set on the steps of such a
  block: Ansible does not count a failure that a rescue takes, so only the failed hosts roll back;
- play `serial`, `any_errors_fatal` and `max_fail_percentage`: they apply to each step. The playbook
  takes a batch of hosts through all steps before the next and stops when a batch fails; in the flow
  a step that fails no longer keeps the steps before it from the other hosts. With `serial`,
  `max_fail_percentage` is a share of each batch, as in the playbook (`max_fail_per_batch`), counted at
  each step for itself. A `serial` with
  several batches (`[1, "100%"]`) is left out. A lost device counts for the limit of a step; in a
  playbook it does for `any_errors_fatal` and not for `max_fail_percentage`. Run the flow on a few hosts first, then on the rest;
- `become`, `any_errors_fatal`, `max_fail_percentage` or `gather_facts` given by a template: left out;
- a handler notified by a templated name (`restart {{ svc }}`), or one that belongs to a role: it does
  not run in the flow. The note names the handler it may mean;
- a key written twice in one place (two `hosts:` in a play, two `shell:` in a task): the last one
  counts, as in Ansible. The note names the key and its line;
- a later play on other hosts, when all the hosts the flow started on have failed or ended before it:
  it does not run in the flow, where Ansible would still run it;
- hosts added with `add_host`: a later play on the same hosts as the first one runs in the flow only on
  the hosts it started with. The note names the play and the step; with an **Inventory target** and
  `target_mode: play` on its subflow the added hosts are in it;
- `ansible_play_hosts_all` in a step: the hosts that come to the step, without those that failed or
  ended earlier in the play. The note names the steps; roles and task files are not searched for it;
- a role named twice, or needed by two roles: Ansible runs it once in a play, the flow each time;
- a file loop (`with_fileglob`, `with_first_found`, `with_file`) or an `include_vars` folder whose path
  is not there, or is known only at run time. Paths that are found are written from the repository root;
- `strategy` and `order`: left out;
- a pause with a prompt that has a `when`: the approval is asked every time;
- an answer typed at such a pause (`register`): an approval keeps none. A pause with `seconds` or
  `minutes` goes on by itself, so it stays a pause;
- steps after such a pause that read gathered facts, a registered result or a group made on the way:
  a run that waits at an approval goes on without them;
- a `lookup` of a file by a relative path: noted. Write it in the step that needs it, with the path
  from the repository root: `lookup('file', afd_repo_root ~ '/files/a.txt')`;
- the handlers of a role: they run when the role's step ends, not at the end of the play;
- a task whose text has a quote or a template that is not closed: Ansible does not run such a
  playbook. The step has the text as written, to check;
- a step that notifies a handler and whose `register` a later step uses again: the handler does not
  see its change. Give the step a register of its own;
- a play, block or task tagged `never`: its steps keep the tag. A flow run asks for no tags, so
  Ansible skips such a step and nothing behind it runs. The import and the flow check name them:
  take the tag off to run a step, or disable it to pass it by;
- a role that runs cannot find (not in `roles/` at the top of the repository, nor on `roles_path`):
  move it to `roles/` at the top, or add its folder to `roles_path` in `ansible.cfg`.

### Re-import from the source

The playbook keeps changing after the import? With the flow open, Command Palette → **Ansible
Flow: Re-import from Source** reads the playbook again (from `imported_from`) and merges it into
the flow, keeping what you changed. Each imported step remembers its task (`origin`: the file, the
task name and which occurrence) and how it looked when imported, so the command can tell your
changes from the playbook's.

| The task                                 | The step                                                                         |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| changed in the playbook, not in the flow | takes the playbook's version (title, intent, binding, settings, ports)           |
| changed in both                          | a conflict: yours stays unless you pick it, then it takes the playbook's version |
| changed in the flow only, or in neither  | stays as it is                                                                   |
| new in the playbook                      | a new step after the step of the task before it, on its success wire             |
| no longer in the playbook                | stays, flagged with the warning `import-gone`: delete it, or keep it             |

A list shows the merge first: the playbook's changes, new steps and gone tasks are picked,
conflicts are not. **OK** applies the picked ones as one edit (one undo step). A change you leave
unpicked is noted on the step, so it is not offered again until the playbook changes that task
again. Wires you drew, inputs, outputs and decisions stay as they are.

The hosts of a play, conditions, start values, the values steps get (play variables), roles, the
shape of blocks and the order of steps are not merged. Where the flow and the playbook differ in them, the command lists it, whoever made the
change: check those by hand.

Flows imported before 0.39 do not record their tasks: import the playbook again to re-import it
later. AWX imports and AI-assisted imports are not re-imported.

## With an AI assistant

The import commands ask how to make the flow: **As is** (above), or **With an AI assistant**. An
assistant designs the flow by intent: a few subflows by purpose (pre-checks, backup, the change,
verification, rollback), steps named by what they achieve, and the same modules, parameters and
keywords as the playbook.

- **Copilot Chat** opens in agent mode with the prompt filled in; read it and send it.
- **Another assistant** (Claude Code, Codex, Gemini CLI, …): the prompt is on the clipboard; paste
  it there. The assistant needs the Ansible Flow tools: run _Set Up AI Assistants…_ once.

The prompt names the source and the flow to write. The assistant reads the source with
`source_outline` (each task's binding, ready to copy), builds the flow with `flow_new` and
`flow_edit`, keeps failures open where the playbook does, checks the layout, and reports what it
grouped, changed or left out. Review the flow on the canvas like any change.

The assistant never sees the canvas. Before it finishes it runs the layout check (`flow_describe`
with `layout`), which lists what you would spot at a glance: a wire through a step, a wire label
on a step or on another label, steps on top of each other, wires crossing. It moves steps until
the level reads well. Wires step round the steps in their way by themselves, so several failure
wires into one rescue step run beside the steps they skip, also after _Tidy Up_.

You can also just ask, for example "turn site.yml into a flow, grouped by purpose", or "import
site.yml as is" (the assistant then uses `flow_import`). See [AI assistants](ai-assistants.md).

## Import an AWX workflow or job template

Command Palette → **Ansible Flow: Import AWX Workflow or Job Template…**
- **From AWX:** uses `afd.awx.url` and the stored token ([AWX](awx.md)). On Ansible Automation
  Platform 2.5 and later, `afd.awx.url` can be the platform's address: the import finds the
  controller's API under `/api/controller/v2/`.
- **From an export file…:** a file made with
  `awx export --workflow_job_templates --job_templates > awx-export.json`.

Pick a workflow template or a job template, then the new flow's key. The flow opens, laid out
top-down at every level; its description shows where it came from.

![An imported flow](../images/awx-import-light.png)

- **A job template** becomes a flow whose step is the template:
  - its limit is the default of the hosts input, and also holds for its plays on hosts of their own;
  - its survey and extra vars are flow inputs;
  - its credential and execution environment are settings.
- **A playbook in this repository** (the template's project checked out here) is imported into
  steps, as above, inside the template's step. A playbook the designer generated stays one step.
- **A playbook that is not here** stays one playbook step to check; the notes name the project and
  where it lives. Check the project out and import again to get its steps.
- **With an AI assistant**, the command writes `flows/<key>/source/awx-export.json` for the
  assistant to read: the template, its nodes and edges, and the job templates, with secret values
  left out (only their names stay). The AWX token never leaves VS Code.

### How workflows map

| AWX                                                                   | Flow                                                                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| job template node                                                     | a subflow of its playbook's steps when the playbook is here; else a step bound to the playbook, a **draft**  |
| node limit, tags, extra data, machine credential, EE, become, timeout | settings of the node; extra data and become reach each step of an imported playbook                          |
| nested workflow                                                       | a subflow                                                                                                    |
| approval                                                              | an approval, with its timeout                                                                                |
| project or inventory sync                                             | a draft task                                                                                                 |
| `success` / `failure` edge                                            | `ok_hosts` / `failed_hosts`                                                                                  |
| `always` edge                                                         | both `ok_hosts` and `failed_hosts` (AWX counts it as a failure handler)                                      |
| `failure` or `always` edge of a job that stays a whole playbook       | the same wire, with a warning in Problems and a note: Ansible cannot send hosts on that failed in a playbook |
| several children                                                      | a parallel node; several roots start in parallel                                                             |
| convergence "all"                                                     | a join; AWX runs the node only when all its parents ran, see below                                           |
| a failure with no AWX path                                            | an open fail port: the banner shows what AWX would fail on                                                   |
| survey questions, extra vars                                          | flow inputs; passwords, `$encrypted$` values and secret-looking names by name only                           |

**Convergence "all"** in AWX means every parent ran and took an edge to the node; a parent that did
not run keeps the node from running. A join here asks for the branches a host took. Where the two
differ, the import never lets a step run that AWX would not, and the notes say what it did:
- an edge that can never run the node, because another parent does not run then, gets no wire;
- a node AWX never runs (its parents exclude each other) has nothing leading to it;
- a node some path would reach without one of its parents has nothing leading to it either: check
  when it should run, and wire it by hand.
