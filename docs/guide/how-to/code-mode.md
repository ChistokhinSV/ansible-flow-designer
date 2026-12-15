# Code mode: design vs code

Switch the top bar to **Code** to see the same graph against the code it runs. Nothing
is changed for you; every difference comes with actions for both sides. The graph only reads here
(no moving, wiring or deleting). Bindings and task settings can be changed, in a node's Details and
through the drift actions.

![Code mode](../images/implementation-light.png)

## Re-sync from Git

**Re-sync from Git** (at the top of the Design vs code panel) compiles, in your Ansible
environment:
- the flow's generated playbook;
- every bound role entry point;
- every bound playbook.

It uses Ansible's own loader, not text search. It labels the result with the branch, the HEAD
commit and its time, and counts uncommitted files. It runs on the first visit and again after each
save.

## Reading the nodes

Nodes show what they run (`role: netops_validate`, `module: …`, `playbook: …`) with its version
(the collection's, from your environment) and a summary such as "3 tasks · drift: outputs differ".
A step your environment cannot run as bound says so beside the summary: **not in environment**,
**removed** or **deprecated**. Select a node to see its tasks with file and line; click one to open
it.

## Code edited by hand

A generated playbook changed in a text editor is left alone by every save from then on, so it no
longer follows the design. The Design vs code panel lists each such file of this flow first, under
**Edited by hand**, with the steps whose code it holds (click one to go to it):

- **Show Changes** opens the file beside what Generate Code would write now: your edits on the
  right, still editable.
- **Overwrite…** writes that one file again from the flow, after asking. Other edited files are left
  alone.
- **Keep, with Reason…** keeps the file as you edited it and records why in the flow, with your
  Git user name. While the file and the steps in it stay as they are:
  - Problems has no warning for it and the Flows view says "code edited by hand, kept";
  - saving still leaves it alone, and Generate Code skips it without asking;
  - a run goes ahead and uses it. The Run panel says so, naming the file.

  An edit to the file, or a change to which steps the flow puts in it, ends the choice: the card
  asks again. **Reopen** on a kept card takes the choice back.

Without one of the three, a run from VS Code is refused while a generated file is edited by hand:
it would not run what the flow says.

Until then, each of those steps says **edited by hand** on the canvas in Code mode, **Generate
Code** in the top bar has a dot (its tooltip names the files), and the flow panel says so at its
top with a link here. Keep a change you need in a role or playbook you bind, then overwrite.

## Environment

**Environment**, at the top of the Design vs code panel, names the execution environment and lists
what it cannot run as the steps are bound:

- a module, role or playbook that is not in the environment;
- one the catalog marks removed or deprecated;
- a collection whose installed version does not meet `collections/requirements.yml`;
- a step that runs in another environment than the flow's (a note: the checks describe the
  flow's).

Each has **Open Details** where a binding can fix it and **Accept with Reason…** to keep it, with
the reason recorded in the flow; **Reopen** removes that. Below them, **Collections in use** and
**Execution environments** fold open to the versions installed and the steps that use each. The
section reads the environment's catalog, so it is there before the first sync finishes; a host
without a catalog shows none.

## Drift items

The **Design vs code** panel lists the nodes matched by ID and the drift items:

| Kind                | Example                                                            | Actions                                                                                                                                |
| ------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| contract mismatch   | "Design expects `validation_result`, code registers `diff_report`" | _Update Design_ (renames the output and its readers), _Open Code_                                                                      |
| code without design | a role task the subflow does not show                              | _Add to Subflow_, _Accept with Reason…_                                                                                                |
| design without code | an unbound node                                                    | _Generate Stub_ (a role with a TODO task, output facts and argument specs from the node's inputs; bound in the same edit), _Bind Role_ |
| notes               | roles without argument specs, dynamic includes                     | _Write argument_specs_                                                                                                                 |

**Accept with Reason…** asks for a reason and records it in the flow with your Git user (an
`accepted` decision with `finding: drift:<item>`; `drift_ignored` in a format 1 flow).
Ignored items stay listed, with _Reopen_.

Select a node for its Details: the **Code** tab shows what it runs and its drift, the **Binding**
tab changes the binding.
