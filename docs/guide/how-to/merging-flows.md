# Merging flows in git

Two people change one flow on different branches, or in two clones, and git has to put the two
together. As text, that goes wrong easily: edits on neighbouring lines collide, and a "clean" text
merge can leave a flow that breaks its own rules (two wires on one output port). With flow merging
set up, git merges a flow by its steps instead. Back to the [guide](../README.md).

## Set it up

Run **Ansible Flow: Set Up Flow Merging in Repository** once in the repository. It:

- copies the merge driver to `.afd/afd-merge.js` at the top of the repository, also when only a folder
  inside it is open,
- adds to `.gitattributes` there:

  ```
  *.flow.yaml merge=ansible-flow
  *.flow.yml merge=ansible-flow
  ```

- and sets this clone's git to use it.

Commit `.afd/afd-merge.js` and `.gitattributes`. Git keeps the driver setting per clone, so each
person runs the command once in their clone. Where there is no VS Code (a CI machine that merges),
set it with git, in three lines:

```bash
git config merge.ansible-flow.driver 'node .afd/afd-merge.js 2>/dev/null; if test $? = 2; then node .afd/afd-merge.js %O %A %B %P; else echo Ansible Flow: merging %P as text, node or .afd/afd-merge.js does not run here >&2; git merge-file -L HEAD -L base -L incoming %A %O %B; fi'
git config merge.ansible-flow-ancestor.driver 'node .afd/afd-merge.js --ancestor %O %A %B %P 2>/dev/null || git merge-file --marker-size=%L -L HEAD -L base -L incoming %A %O %B'
git config merge.ansible-flow.recursive ansible-flow-ancestor
```

The last two are for branches that were merged both ways (below). Clones set up before 2.0 do not
have them: the designer adds them when it starts with the repository open; on other machines run the
lines again.

Node.js 22 or later must be on the path git sees. Without it, setup says so and sets nothing. A
clone without the setting merges flows as text, as before, with markers where both sides changed a
line. So does a clone that is set up and has lost Node.js, or is on a branch without
`.afd/afd-merge.js`. An older setting kept only your version there: the designer replaces it when
it starts with the repository open.

## After an upgrade of the designer

`.afd/afd-merge.js` is a copy, so a repository set up with an earlier version keeps merging the
earlier way, which can lose comments and wires without a word. The designer looks at it when it
starts with the repository open:

- The file is in git: a notice asks once whether to renew it. **Renew** changes the file; commit it,
  as others and CI machines get the new driver only with that commit. After **Not Now**, run
  **Set Up Flow Merging in Repository** when you want it.
- Git does not track the file: it is renewed, and a message says so.
- The file is of a later version than your designer: it stays, also when you run the set up.
- It cannot be written, or your Node.js is too old for the new one: a message says why, and the
  earlier file stays.
- In Restricted Mode nothing is looked at or changed until you trust the workspace.

Without the extension, copy the file from an up-to-date repository. `node .afd/afd-merge.js` prints
its number, such as `ansible-flow merge driver r3`; one that prints none is from before 2.0. An older
branch that still has the earlier file merges the earlier way while it is checked out.

## What merges by itself

Steps are matched by their IDs on every level, so a step one side moved into a subflow is still the
same step. Then, field by field:

- What only one side changed is taken: a new step, a removed step nobody else touched, a title,
  a wire, a note.
- Both sides changed different parts of one step: both are kept (a timeout here, retries there;
  a step's settings, inputs and binding parameters are merged a few levels deep).
- One side grouped steps into a subflow, or dissolved one, while the other wired them: the wires
  leave and enter the subflow by its ports, and a step added between grouped steps goes inside.
- Positions never conflict: those of the branch merged into win.
- The flow's version moves past both when both moved it.
- The file keeps the comments and formatting of both sides. Where both changed the same comment,
  both comments are there. A comment on something the other side removed cannot stay: git's output
  and the message after **Finish merge** name it.
- One side upgraded the flow's format and the other changed the flow as it was: the other side is
  upgraded in the merge, and then both are merged by their steps. The result is in the newer format.
- A copy of a shared subflow that both sides updated to the same version is one copy.

A step marked tested on one side and changed on the other is `implemented` again: the step as merged
never ran. A name one side renamed and a new step of the other still reads breaks the flow: the merge
waits for you and names it.

## Branches merged both ways

Two long-lived branches (`prod` and `lab`) that were merged into each other can each have settled a
conflict its own way. When they are merged again, such a place is a conflict again, and neither side
wins by itself. The rest merges by steps as before. Where the steps do not fit one version, the file
gets git's text markers instead of the **Merge** note.

## Conflicts

A conflict is a place both sides changed differently:

- the same field of the same step (both retitled it),
- a step removed on one side and changed or wired on the other,
- two wires from one output port,
- a new subflow one side made and a wire of the other side to a step inside it that is not its first
  (hosts enter a subflow at one step): keep the subflow or the wire,
- a copy of a shared subflow that each side updated to another version, or that one side updated and
  the other edited or unlinked: one conflict for the whole copy.

The driver then leaves the file with the value of the branch merged into (git's `HEAD`) at each
conflict, with no `<<<<<<<` markers, so it is still a flow the designer opens. Git reports the file as conflicted.
Without the driver git writes the markers into the file: the designer then says that a merge left
both versions, and on which line.

Open the flow: a **Merge** note above the canvas lists each conflict with **Mine** and **Theirs**.
Picking one changes the flow at once (one undo step each), and a conflict on a step shows the step
when you click its name. A choice can be changed back.

You can edit the flow during a merge, on the canvas or in the YAML, before and after a choice. A
choice changes only what belongs to its conflict; the rest of the flow stays as you have it, saved
or not. Where it would replace something you changed by hand, it names that and asks first:
**Cancel** keeps your change. While the YAML does not read, nothing is chosen or finished.

**Mine** is what you wrote and **Theirs** what somebody else did, however the merge started: a merge, a
rebase (**Pull** makes one), changes put back from a stash, a cherry-pick. The authors of the commits
tell it. Where the flow has the value of **Theirs**, as in a rebase, nothing is chosen until you
choose. Where git cannot tell whose is whose (both sides are yours, or several people changed one),
the two go by their commit, author and subject, and again nothing is chosen for you.

When all is as it should be, **Finish
merge** saves the flow and marks the file as merged (`git add`); commit to finish the merge. It
stops and says so when a place is not chosen yet, and when the flow does not have a side you chose,
for example after an undo. An older merge driver may have stopped at a flow one side had upgraded and
left the other side's file: the note then names what is missing, and **Finish merge** offers **Put
Them In** (look the flow over, then finish) or **Finish Without Them**. In a rebase, `git rebase --continue` goes on after it.

Until then **Commit & Push**, **Pull**, **Update** and a dev run on the server refuse and name the flow.
When your own changes are only in a stash, they name the stash entry too.

The note goes when the merge ends another way: `git merge --abort`, or `git add` of the file.

The three versions wait in the repository's git folder (`.git/afd-merge/`), never in the work
tree. A merged flow that breaks a rule neither side broke, or has no place for a wire of one side, is
also left for you, with what is wrong named in the note. **Finish merge** asks first while it is
still so.

A file that is not a flow the designer can read (broken YAML on either side) is merged as text, as
git would.
