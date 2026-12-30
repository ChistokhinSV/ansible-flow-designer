# Copy and paste nodes

Copied nodes are plain YAML on the clipboard. You can paste them into another flow, or into a text
file to keep as a snippet.

## Copy

Select one or more nodes, then press **Ctrl+C**, use **Copy** in the Details or the selection
panel, or run **Ansible Flow: Copy Nodes**. In the right-click menu, _Copy_ takes the node you
right-clicked.

The clipboard holds:
- the nodes, with their inner levels;
- the wires between them;
- their layout;
- their open-on-purpose decisions.

## Paste

Press **Ctrl+V** on any flow's canvas, or run **Ansible Flow: Paste Nodes**. The nodes land on the
open level, at the pointer, in one undo step. _Paste Here_ in the right-click menu puts them where
you clicked.

- Every pasted node, inner node and wire gets a new ID.
- A key the level already has gets `-2`, `-3`, …, and `from:` references between the pasted nodes
  follow it. References to nodes that were not copied stay as written.
- `tested` becomes `implemented`: the copy has not run here.
- Wires to nodes that were not copied are dropped. Start nodes are not pasted.
- Pasted into an empty subflow, the first node becomes its entry.

## Paste a snippet written by hand

One node, a list of nodes, or a `nodes:` mapping pastes too:

```yaml
- { type: task, title: Check NTP, intent: Compare the NTP servers with the standard }
```

## Paste Ansible tasks

Copy a part of a playbook, a role or a web page and press **Ctrl+V** on the canvas. The tasks become
steps, mapped as [an import](import.md#how-playbooks-map) maps them:

```yaml
- name: Set the NTP servers
  cisco.ios.ios_ntp_global:
    config:
      servers:
        - server: 192.0.2.10
  register: ntp_result
```

| Copied                             | Pasted                                                                                                                                                            |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One task                           | A step bound to the module, with its parameters, `register`, `when`, `loop` and other keywords                                                                    |
| Several tasks                      | A step each, wired in order. To put them in a subflow, select them and extract it                                                                                 |
| A `block` with `rescue` / `always` | A subflow with its failure path                                                                                                                                   |
| A whole play                       | One subflow, with the play's `vars` as its inputs. It runs on the hosts that arrive at it, not on the play's `hosts`, and gathers facts first if the play does so |

The selection does not have to be tidy: extra indentation, a missing first `-` or a first line cut
in the middle is fine. Text that starts below the first line of a task is refused.

A message says what needs a look; with more than a few words, **Show notes** lists it in the
_Ansible Flow_ output:

- **Relative paths** (`src`, `include_tasks`, `vars_files`, `playbook_dir`) stay as written: the
  copied text does not say which folder they start from. Write them from the repository root, for
  example `{{ afd_repo_root }}/templates/ntp.j2`.
- **Variables** the tasks read but do not set: one that is a flow input is connected to it; the
  others are listed.
- **Vaulted values** are never copied. Each becomes a flow input to give when the flow runs.
- **Passwords in plain text** are copied, and named so that you can take them out before you save.
- **Handlers** that were not copied: the `notify` is left out. One notified by a templated name
  (`restart {{ svc }}`) does not run in the flow; the message names the handler it may mean.
- **Roles** are found by name in the repository; a role that is not there is named: add it to `roles/`,
  or bind the step to another.

## Duplicate and cut

**Ctrl+D** duplicates the selection next to it. **Ctrl+X** cuts it.
