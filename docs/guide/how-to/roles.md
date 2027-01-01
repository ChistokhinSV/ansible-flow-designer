# Roles in a flow

A role runs as one step: the step is bound to the role and its hosts leave by `ok_hosts` or
`failed_hosts` as the role's tasks went. When the parts of a role need routing of their own (a
failed check that should go round the change, a restart only on some hosts), expand it into a
subflow.

## Roles or shared subflows

|                       | A role                                       | A shared subflow                                   |
| --------------------- | -------------------------------------------- | -------------------------------------------------- |
| What it is            | Ansible's unit: tasks, handlers, files, vars | steps of another flow, copied here                 |
| Routing inside        | none: the role runs whole                    | per step: each step has its ports                  |
| Where it is edited    | its folder under `roles/`, or as a flow      | the flow it comes from, then Update Shared Subflow |
| Used outside the flow | yes: any playbook can run it                 | no: flows only                                     |

Keep a role for what configures one thing and travels with its files. Use a
[shared subflow](subflows.md#shared-subflows) for a process with steps and decisions that several flows repeat.

## Expand into Subflow

Right-click a step bound to a role and choose **Expand into Subflow** (flow format 2). The step
becomes a subflow in its place, with its key, wires and position:

- A role without dependencies whose `tasks/main.yml` only includes task files becomes a step per file, each still the
  role (`include_role` with `tasks_from`). Its handlers, defaults and files work as before.
- Any other role is copied: a step per task, read as an import reads a playbook. Its handlers become
  [notify links](handlers.md), its defaults and vars (and what the step passed to the role) the
  subflow's inputs, and its templates and files are read from the role's folder (from the
  repository root when the flow runs). The roles its `meta/main.yml` depends on are steps before them.

A value the step passed that is one of its own inputs (`afs_token: '{{ token }}'`) stays wired:
the subflow's input takes it from where the step's input does. Defaults and vars kept as a folder
(`defaults/main/*.yml`) are read like `main.yml`. Variables the tasks read that neither the role
nor the step sets are named when the expansion is done: those your inventory or group_vars set are
said with their file, and only the rest are unknown variables.
A role default that holds a template (`seed_hosts: "{{ groups['lab'] }}"`) stays a template: the
generated code renders it. An input of the subflow marked required with no source and no default
is a warning: pick its source, give it a default, or clear Required when your inventory sets it.

A copy is no longer the role: inventory and group_vars can now set the role's `vars`, which they
could not before, and a change to the role does not reach the copy by itself. The designer shows a
role that changed since as information on the subflow, with **Update Expanded Role**, which reads
the role again (changes made in the subflow are lost; it asks first).

A step that runs one task file of a role (`tasks_from`) and a role of a collection cannot be
expanded.

### A playbook step

A step bound to a playbook expands the same way, and for it the gain is larger. Ansible imports a
playbook whole: a host that fails in it gets no recovery, and when all its hosts fail the run ends,
with the rollbacks of other branches undone. As steps, failed hosts leave the subflow by
`failed_hosts` and the run goes on.

- Plays on `"{{ afd_hosts }}"` run on the hosts that arrive. A play that names other hosts keeps
  them, as an **Inventory target** on its subflow.
- The values the step gives the playbook win over the `vars` of its plays. All of them become inputs
  of the subflow.
- A message names what an import does differently, such as handlers of a role that run when its step
  ends. Read it before the first real run, and run a check.

It is refused, with the reason, where the steps would do something else than the playbook: a
`group_vars` or `host_vars` folder beside the playbook (and no inventory there), a play in batches of
several sizes, an `import_playbook` with a condition or variables, hosts that arrive mixed with
others, tasks that read `afd_hosts`. The step then stays as it is.

**Update Expanded Playbook** and **Collapse to Playbook Step** work as for a role.

## Collapse to Role Step

While the subflow is as it was made, **Collapse to Role Step** turns it back into the role step,
with its binding and inputs as before. Once its steps were changed, it stays a subflow.

## Edit Role as Flow

To change a role itself, open it as a flow: right-click its folder under `roles/` in the Explorer,
right-click a step bound to it, or run **Ansible Flow: Edit Role as Flow** and pick it. The
designer shows the role's tasks in order, one step per task, and its handlers after them:

- A block is a subflow; its `rescue` and `always` are subflows wired to its failure and after it.
- A task file the role includes once (`include_tasks: users.yml`) is a subflow of that file's tasks.
- The role's defaults are the flow's inputs. A vaulted default shows as a required input, never its
  value.
- `tags`, `become`, `become_user`, `timeout`, `retries`, `delay` and `until` are the step's settings.

What a block or an include sets for the tasks inside it (`when`, `become`, `tags`, `vars` and others) is
not on its subflow. The designer says which ones have such keys when the role opens, and Save never
writes over them.

Save writes the change into the role's own files, and only what changed: a task you did not touch
stays as it is written, to the letter, also when it moves. Comments, quotes, values such as
`mode: 0644`, key order, blank lines and keys the designer does not show stay. You can rename a task, change its
module, parameters and keywords, add, delete and reorder tasks and handlers, and change, add or
remove defaults. Blocks and includes keep their shape, but they can be renamed and their tasks edited; a
block also takes `tags`, `become` and `become_user`.

A role holds tasks that run one after another, so Save refuses what it cannot hold and says why,
and the files stay as they were: a decision, an approval or a new subflow, a step off the path from
the start, or a failure wire to anything but the end (or a block's rescue). The same goes for every
field you changed that a role has no place for: a step switched off, an undo, **Serial**, what a step
does, a default taken away without deleting its input. Save names the step and the field; set it back
and save again. It is refused too while one of the role's files has unsaved changes in an editor: save
or revert them first. If the role's files were changed elsewhere since you opened it, close it and open it
again.

Save also refuses a change it cannot write without touching something else, and names the task: a
value marked `!vault` or `!unsafe` inside what you changed, a task that shares its YAML with another
one (an anchor), tasks written in one `[ ]` list. Make that change in the role's YAML.

A role opened as a flow is not run or turned into code: run the flows and playbooks that use it.
A role of a collection is not in the repository and cannot be opened.

## For agents

`flow_edit` takes `expand_role` (`node`; on an expanded subflow it reads the role again,
`replace_changes: true` when it was changed since) and `collapse_role` (`node`). Both take a playbook
step too.

## See also

- [Subflows](subflows.md)
- [Handlers: notify and listen](handlers.md)
- [Files from the repository](repository-files.md)
