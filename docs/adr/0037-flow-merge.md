# ADR-0037: Merging flows by their steps

- Status: accepted (2026-11-15, AFD-283)
- Context: several people change one flow apart (two clones, pushes through Ansible Flow Server, a
  live session whose branch moved on: AFS-75, AFS-76). Git merged the YAML as lines: edits on
  neighbouring lines collided, and a clean text merge could break the flow's rules.

## Decision

- **A three-way merge of the flow model** in core (`core/flow/merge.ts`, `mergeFlows`), pure, so
  the git driver, the designer and the server use the same code. Each version is taken apart into
  steps, wires and notes with the level each is on, matched by ID (flows written by key get the
  IDs their keys give, as Complete IDs would). A step moved into a subflow is a change of its
  level, not a removal and an addition.
- **Field by field**, records a few levels deep (a step's settings, inputs, binding parameters).
  What one side changed is taken; both sides changing one value differently is a conflict with a
  stable id (`node:<id>:<field>`, `port:<node>.<port>`, ...). Positions never conflict (ours). The
  flow's version moves past both when both moved it. Decisions merge as a set.
- **Rules a merge could break are conflicts too:** a step removed on one side and changed, wired
  or filled on the other; two wires on one output port (one per port is the flow's rule). Wires
  whose ends went with a removal go with them.
- **One format** (`core/flow/mergeFormat.ts`): where one side was upgraded, the versions in the
  earlier format get the same upgrade in memory (the base too), so only what people changed differs.
  The result is in the newer format. It was one conflict about the format before, which lost all the
  rest of the side not picked. A format the designer does not know is still not merged.
- **Wires are compared on the merged levels** (`core/flow/mergeWires.ts`): a step in another subflow
  is the same step, so each version's wires are first written as they run through the merged flow's
  levels (out by the subflow's port, in at its first step), and then compared port by port. A wire
  that would enter a new subflow at a second step is a conflict (`group:<id>`). As a last look, every
  port is followed through all levels in the versions and the result: a wire a side added or
  changed, or neither removed, that leads elsewhere is named in `unplaced`, and nothing saves it
  unasked.
- **Choices re-run the merge:** `mergeFlows(base, ours, theirs, choices)`; a conflict not chosen
  is ours in the text. There is no partial merged state to keep in step; changing a choice back works.
- **Written over ours's text** with byte-preserving edits (`core/flow/mergeText.ts`): steps, wires
  and notes matched by ID in their lists, anything else replaced where it differs. Comments,
  quoting and order stay.
- **Comments and formatting of both sides** (`core/flow/mergeComments.ts`): the merged flow is
  written over each of the three texts. They then say one flow and differ only in how it is written,
  so their lines are merged as text; the result is taken only if it still says that flow. Where both
  wrote on the same lines ours stay, with theirs's comments put to them. Comments without a place
  (their step is gone) are listed. A file only one side touched is taken byte for byte.
- **A copy of a shared subflow is one thing** (`core/flow/mergeCopies.ts`): the same version on both
  sides is one copy, two versions are one conflict. Update derives the copy's inner IDs from the
  copy's ID and the source's, so both sides get the same steps; copies made before have IDs of their
  own, and the merge matches their steps by key.
- **A git merge driver** (`dist/afd-merge.js`, `src/cli/merge.ts`), put into a repository by Set
  Up Flow Merging (with `.gitattributes` and this clone's `git config`; git settings are per
  clone). On a conflict it writes the flow with ours at each conflict, no text markers, keeps the
  three versions in `<git dir>/afd-merge/` (never the work tree) and exits 1, so git reports the
  file. A merged flow that breaks a rule neither side broke is also left for a person. Something
  that is not a readable flow goes to `git merge-file`.
- **Whose side is whose** (`node/mergeSides.ts`): git's ours is the other person's in a rebase and for
  a stash put back. The authors of the commits that changed the file on each side tell it; "Mine" is
  one's own side alone, chosen by itself only when the file holds it. Else both go by their commits.
- **Commands that stage, commit, push or pull ask first** (`node/runner/unfinished.ts`): a flow
  without markers would pass as settled in `git add`.
- **Resolve on the canvas:** a flow with a waiting merge shows a Merge note (Mine / Theirs per
  conflict). Each choice is one edit of the document (one undo step); Finish saves,
  removes the state and runs `git add`.

## Consequences

- Without the driver setting a clone merges flows as text, as before; the setting is one line.
- Branches merged both ways have several common versions, which git merges into one with the same
  driver first. A second driver (`merge.ansible-flow.recursive`) writes that one: where they
  disagree it keeps both, and the merge itself takes a value only when it is right for each of them.
- The driver needs Node.js on the path of whoever merges (developers, CI that merges).
- The driver is a copy in each repository and ages there. It carries a number (`MERGE_DRIVER_MARK`),
  raised when merging changes; the designer renews an earlier copy, after asking where git tracks
  it, and never replaces a later one.
- A choice is itself a three-way merge onto the file as it is (`node/mergeChoice.ts`): from the
  stored merge with the other side at that conflict, to the one with the chosen side. So hand edits
  made during the merge stay; where the choice would take one away, the designer names it and asks.
- Ansible Flow Server can call `mergeFlows` / `mergeFlowTexts` for pushes it passes on and for
  live sessions.

## Alternatives considered

- **Text merge with a flow-aware conflict view:** keeps git's markers, so the file is no longer a
  flow until fixed by hand, and neighbouring-line collisions stay.
- **CRDT of the YAML text:** merges always, but can produce a flow that breaks its rules with no
  one told.
- **A conflict view in the Changes lens:** the lens compares two versions; a merge has three, and
  the choices belong with the conflicts, so a note of its own.
