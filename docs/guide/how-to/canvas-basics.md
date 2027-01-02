# Canvas basics

A `*.flow.yaml` file opens in the **Ansible Flow Designer** editor. The canvas shows one level at a
time: the top of the flow, or the inside of one subflow.

![The designer](../images/canvas-light.png)

## The screen

- **Top bar:**
  - the breadcrumb;
  - the mode toggle: **Design**, **Code** (design vs code) and **Run** (the last run); each says in
    its tooltip what it is for;
  - the **Lens** dropdown, once the flow has a step;
  - the same actions in every mode: **Run as Skeleton** (with **Run for Real…**, **Run Scenarios**
    and **Launch in AWX** under its arrow; while a run goes the button is **Stop**), **Generate
    Code**, and a "…" menu with _Tidy Up_, _Open in Text Editor_, _Check Flow_, _Find Node…_,
    _Export as draw.io Diagram…_, _Export as Image…_, the panel switches, _Keyboard Shortcuts_ and
    _User Guide_. What cannot run now is greyed out; its tooltip says why.
- **Palette** (left, Design mode): the node types a first flow needs (Task, Subflow, Decision,
  Approval; Parallel, Join, Start, End and **Shared Subflow…** under **More node types**), the failure patterns once
  the level has a step that can fail, and annotations. **? Legend** shows what the port and wire
  styles mean and what each port is for. The arrow at its top folds it to icons for a wider canvas;
  in a designer narrower than 1200 px (a laptop's web page) it starts folded, and it folds when the
  window gets that narrow. Code and Run modes read the graph, so the palette folds away there.
- **Folds:** rarer fields sit behind a line that says what is inside (**More**, **More node
  types**, **More ports**, Quick Add's **Extra ports**, each group of **How it runs**). A fold opens by itself when
  something in it is set or has a problem, and otherwise stays as you left it.
- **Canvas** (middle): nodes, ports and wires.
- **Messages** (bottom of the canvas): what **Generate Code**, **Check Flow**, **Tidy Up**, copy and
  paste came to. They close by themselves (errors stay longer); × closes one now. **Saving…** shows
  there while an edit waits for VS Code longer than a moment.
- **Right panel:** the flow (name, goal and **Run inputs**; key, ID, version, owner, runtime and
  maintenance window under **More**; readiness once there is a step) when nothing is selected; the
  **Details** of the selected node (tabs **Step**, **Binding**, **Data** and **Behavior**; Code and
  Run modes add theirs; Open in Text Editor, Copy, Widen and Delete are in its ⋯ menu, and its
  problems are one line that opens to the list); a selected wire (which hosts take it, and Insert,
  Rewire or Disconnect); or the selection panel for several nodes. Drag
  its left edge to resize it (or focus the edge and use the arrow keys); **Expand** in the Details
  widens it for the catalog docs. Double-click the edge (or press Enter on it), or "…" › _Hide Side
  Panel_, to fold it to a strip; its button brings it back.
- A level with only Start and End shows a card to begin: **Add a Step** (between Start and End), or
  a flow from playbooks, an AWX workflow or a sample; **Get Started** opens the walkthrough.
- **Your first flow** (bottom left, on a flow with one to five steps): four things that make a first
  flow, ticked as you do them: add a step, see the playbook it makes, decide what happens when it
  fails, run it as a skeleton. **Show Me** does each, or opens where it is done. **Hide Checklist**
  hides it for good; "…" › _Show First-Flow Checklist_ brings it back.
- **"?"** beside the Details tabs and some panel titles opens the guide page about them.

![The first-flow checklist](../images/first-flow-light.png)

The **Ansible Flows** icon in the Activity Bar lists the flows in the workspace; with no folder or
no flow yet it offers Open Folder, New Flow, Open Sample Flow, Import Ansible Playbooks and Get
Started.

## Keep a warning as it is

Some warnings are known and fine: a binding reads a variable that `group_vars` sets, for example.
In a format 2 flow, **Accept…** next to the warning in the node's Details, or **Accept with
Reason…** on it in the Problems panel, asks why and records it in the flow (with your Git user
name); the warning stops showing for that node and that variable. Remove the decision from
`decisions:` to see it again. A format 1 flow offers Upgrade Flow Format first.

## Find a node

**Ctrl+F** (or "…" › _Find Node…_, or right-click the canvas) opens a box at the top right of the
canvas. It searches every level by title, key or binding (a module, role or playbook); each result
says which subflows it is in. The arrow keys move through the results and **Enter** shows one,
opening its subflow; the box stays open for the next one. **Esc** closes it and leaves the node
selected.

**Filters** narrow the search, alone or with words. They list matching steps on every level at
once:

| Filter                           | Finds                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `status:draft`, `status:tested`… | steps with that status (a draft is not implemented yet)                                                                           |
| `type:approval`, `type:decision` | steps of that type (`task`, `subflow`, `decision`, `approval`, …)                                                                 |
| `open:fail`                      | steps with a fail port nobody handles                                                                                             |
| `has:no-binding`                 | tasks not implemented yet (no module, role or playbook); with one filter, Find says what it lists ("4 steps not implemented yet") |
| `has:binding`, `has:errors`      | steps bound to a module, role or playbook; steps with an error                                                                    |
| `tag:backup`, `target:core`      | steps with that tag; steps whose inventory target matches                                                                         |

Two values of one filter mean either (`type:task type:approval`). The box offers the filters while
it is empty and completes the one you type. In the flow panel, each **Readiness** count opens Find
with its filter (`status:draft`, `open:fail`).

## Nodes

| Type           | Use it for                                                      |
| -------------- | --------------------------------------------------------------- |
| task           | one unit of work: a module, a role or a playbook                |
| subflow        | a phase with its own inner steps (a level)                      |
| decision       | split hosts by a condition: `true` / `false`                    |
| approval       | a person decides: `approved` / `rejected`                       |
| parallel, join | branches that run side by side, and where they meet             |
| start, end     | where hosts enter and where they finish (`success` or `failed`) |

A node's **status** is shown by its stripe and icon: draft, specified (has inputs or outputs),
implemented (bound to code; a decision once it has its condition, an approval, parallel or join as
it is), tested (a passing real run, or set by hand with a reason). In a format 2 flow the status
follows what the node has: binding a step makes it implemented, removing its inputs and outputs
makes it draft again, and a subflow is as far as its least finished step. The one thing set by
hand is **Mark Tested…** (the Lifecycle in its Details, or its menu): say why, and the reason is
kept on the node with your Git user name and the day, until its design changes; **Clear Tested**
takes it back. In a format 1 flow the Lifecycle and Status ▸ in the menu set any status by hand.

## Add, wire, move, delete

- **Add:**
  - click or drag a type from the palette; a click with one step selected adds the new one after
    it, wired, and on a flow with no steps yet it goes between Start and Done;
  - click the **+** under a step whose path stops there: the next step, wired. The **+** shows
    wherever a main output (`ok_hosts`, a decision's branch) is still open; the port beside it
    keeps its own menu;
  - point at a wire, or select it, and click the **+** beside its label: a step on that wire;
  - drag from a port and release on empty canvas (Quick add);
  - double-click empty canvas, or right-click it → **Add Node Here…**;
  - or a port's **Insert Node on This Wire**, or drop a palette type onto a wire (it lights while
    you drag over it). A step put on a wire going down goes between its two steps; when they are
    too close, the step after it and everything below move down to make room, in the same undo
    step.
  - **Selected step, its wires:** with a step selected, its ports name themselves beside it, and
    the labels of the wires it sends there step back so the two do not overlap.
  - **Find what the step runs while you name it.** As you type in Quick Add's **Title**, a list
    under the field shows what the text matches: a step type by the start of its name (`dec` →
    Decision), modules from the catalog, roles. While the field is empty it lists what this flow
    already runs. Modules and roles are listed by how well their name matches: the name typed in
    full first (`push_baseline`), then names that start with it, then names with every word typed
    in any order, then those whose description has them. When modules or roles are listed, the first one (or the one named exactly as
    typed) is highlighted and Enter picks it: the step is bound to it, and a title typed as a name
    stays (a search gives way to a title made from the module's name). ↓ and ↑ move; ↑ from the
    first row leaves the list, and Enter then adds the step as typed, without a binding. With
    nothing listed, Enter adds the step at once. Enter again adds a bound step. Change the title
    after a pick and the list searches again, with **Keep …** (what the step runs now) first.
    Escape closes the list and keeps what you typed (↓ opens it again); Escape with no list
    closes the dialog.
  - **Wire failed_hosts to Rollback** is ticked when the step is added after or between steps
    on a level with a Rollback; a step added on its own (palette, nothing selected) is not wired
    unless you tick it.

    ![Quick Add lists the modules that match](../images/quick-add-find-light.png)

  ![Quick add](../images/quick-add-light.png)
- **Wire:** drag from an output port to another node. One wire per output port; a node takes any
  number of wires in.
  - **Move a wire's end:** drag the wire by either end, close to the port, onto another node or
    port. The far end goes to that node's `in`; the near end to an open output (dropped on a node:
    its first open main output). Released on empty canvas, the wire is disconnected.
  - **Put a step into a wire:** drag a step that stands free of any path over a wire; the wire
    lights, and on release the step sits on it. A step already wired just moves.
- **Move:** drag; arrow keys nudge the focused node. Positions go to the flow's `layout:` block.
  **Tidy Up** lays out the whole level: the button among the zoom controls (bottom right), the "…"
  menu, or Shift+Alt+F; the view then shows the whole level. A step's notes keep their place
  beside it and get room of their own, so Tidy Up never puts a note on another step. Nodes without a position (a new flow, or steps an AI agent added) are placed
  next to their neighbours until you move them.
  - While you drag a step, a dashed guide line shows when it shares an edge or a centre with
    another step; release near the line and it snaps there. "even gaps" shows when it sits halfway
    between its neighbours.
  - **Line up several:** select them, then **Align Centers** (Shift+Alt+A) or **Distribute
    Vertically** (Shift+Alt+D, three or more) in the side panel, or **Arrange ▸** in their
    right-click menu for the other edges and for spacing across. One Ctrl+Z puts them back.
  - **Reset Position** hands a step you placed back to automatic placement.
- **Delete:** Delete or Backspace. A whole selection is one undo step. The path closes behind a
  deleted step: the wire that came into it goes on to where the step went on, and a message says
  so. This happens only when there is one answer: a decision with both branches wired, or a step
  that ended the path, leaves a gap. Inside a subflow the entry moves to the next step, and a step
  that left the subflow hands its exit to the one before it. **Shift+Delete** leaves the gap.
- **Disable a step:** select it and press **D**, or **Disable** in its menu (a selection works
  too). The step stays, drawn dashed and dimmed, and does nothing: the hosts that reach it pass
  straight to the next step, and no code is generated for it. **D** again, or **Enable**, switches
  it back on. Everything inside a disabled subflow is disabled with it.
  - The hosts pass through only when the step goes on to one next step. A decision with both
    branches wired, or a step whose output is open, stops them, and a warning says so.
    Out of a subflow they pass too, when the disabled step was its entry and led straight out.
  - A step that reads an output of a disabled step gets a warning: that value is not made.
  - Find lists the disabled steps with `has:disabled`. Start and end nodes cannot be disabled.
- **Detach from Path** (a step's or a selection's menu) takes steps out of their path and keeps
  them: the path closes behind them the same way, and steps detached together keep the wires
  between them.
- **Select several:** Ctrl+click, or Shift+drag a box. **Select Upstream** and **Select
  Downstream** in a step's menu take every step the hosts came through to reach it, or can go on
  to from it, on this level.
- **Rename:** F2, or double-click a step's title, and type on the canvas. Enter or a click
  elsewhere saves; Esc gives up.
- **Problems on the canvas:** a step with errors or warnings shows their count in its corner, red
  for an error, amber for warnings only; point at it to read them. Click it for the Details tab of
  the first one. A subflow also counts the problems of the steps inside it; when they are all
  inside, the click opens the subflow. Open fail ports keep their own mark and are not counted.
- **Undo and redo** say what they did in a message ("Undid: removed Validate, added 1 wire").

Every action is one small text edit: Ctrl+Z undoes it, and comments and formatting elsewhere in the
file never change.

## The right-click menu

Right-click a node, a selection, a wire, a port or the empty canvas.

![The node menu](../images/context-menu-light.png)

- **Node:** Open Subflow, Details…, Binding…, Rename, Status ▸, one submenu per open
  fail port, Add Next Node…, Disable or Enable, Detach from Path, Dissolve Subflow (a subflow), Reset Position (a step you placed), Select Upstream, Select Downstream, Cut, Copy, Duplicate, Open in Text Editor, Peek Code, Delete.
- **Selection:** Cut, Copy, Duplicate, Extract into Subflow…, Disable or Enable, Detach from Path, Arrange ▸ (align, distribute, Reset
  Position), Delete.
- **Note, section or text:** Edit Text, Color ▸, Attach to Node… or Detach from Node, Cut, Copy,
  Duplicate, Delete ([Notes, sections and text](annotations.md)).
- **Wire:** Insert Node on This Wire, Rewire to Another Node…, Disconnect.
- **Empty canvas:** Paste Here, Add Node Here…, Insert Shared Subflow…, Add Note Here, Add Section
  Here, Add Text Here, Select All, Tidy Up, Fit View, Up to Parent.

Shift+F10 or the Menu key opens it for the selection. Run mode only reads.

## Keyboard shortcuts

Press `?` for the sheet. Ctrl means ⌘ on macOS.

![The keyboard shortcuts sheet](../images/cheat-sheet-light.png)

| Keys                     | Action                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| Ctrl+C / Ctrl+X / Ctrl+V | Copy, cut, paste nodes                                                                         |
| Ctrl+D                   | Duplicate the selection                                                                        |
| Delete / Backspace       | Delete the selection; the path closes behind it                                                |
| Shift+Delete             | Delete the selection and leave the gap                                                         |
| F2                       | Rename the step on the canvas, or edit a note                                                  |
| Ctrl+↓ / Ctrl+↑          | Follow a wire: select the next step, or the one before                                         |
| Shift+2                  | Zoom to the selection                                                                          |
| N                        | Add a node: after the selected one, else at the pointer (on its wire when it already leads on) |
| D                        | Disable the selected steps (their hosts pass through), or enable them again                    |
| Shift+N                  | Add a note: on the selected node, else at the pointer                                          |
| Ctrl+Z / Ctrl+Y          | Undo / Redo                                                                                    |
| Enter                    | Open the selected subflow, or go to the node's Details                                         |
| Alt+↑                    | Back to the parent level                                                                       |
| Alt+1 / Alt+2 / Alt+3    | Design / Code / Run mode                                                                       |
| Alt+L                    | Choose a lens                                                                                  |
| Ctrl+A                   | Select every node of the level                                                                 |
| Shift+Alt+A              | Line the selected steps up on the flow line (Align Centers)                                    |
| Shift+Alt+D              | Space three or more selected steps evenly, top to bottom                                       |
| Ctrl+F                   | Find a node on any level                                                                       |
| Shift+1                  | Fit the whole level in view                                                                    |
| Arrow keys               | Nudge the focused node                                                                         |
| Esc                      | Close the menu or dialog; else clear the selection                                             |
| Shift+F10                | Context menu for the selection                                                                 |
| Ctrl+F5 / Shift+F5       | Run as Skeleton / Stop Run                                                                     |
| Ctrl+Shift+B             | Generate Code                                                                                  |
| Shift+Alt+F              | Tidy Up                                                                                        |
| F7                       | Check Flow                                                                                     |

While the designer has the focus, Alt+1 to Alt+3 switch its modes instead of VS Code's editor tabs.
In a field that takes Jinja, Ctrl+Space opens the completion list and Shift+1 types `!`
([Jinja in fields](binding-and-catalog.md#jinja-in-fields)).

### With the keyboard only

- **Tab** walks the nodes of the level; the focused node is selected with Enter or Space. Wires are
  not on the way: **Shift+Tab** from a selected node reaches its wires, each read out by the steps
  and ports it joins.
- On the selected node, **Tab** goes on to its ports. **Enter** opens a port's menu, as a click
  does; the arrow keys and Enter choose in it.
- **Connect to Another Node…** and the other "pick a node" actions: **Tab** or the arrow keys show
  a node (dashed outline; the bar above the canvas names it), **Enter** wires it, **Esc** cancels.
- **Enter** on a selected node moves into its Details; the arrow keys switch the Details tabs and
  Tab goes on to the fields.
- Dialogs take the focus, keep Tab inside, and give the focus back where it was when they close.

The last four are VS Code keybindings, active while the designer has focus: change them in VS
Code's Keyboard Shortcuts ([commands](../reference/commands.md#keyboard)).

## Nodes and wires

- **Status:** a stripe on the node's left and an icon before its title: an empty circle for draft, a
  filled one for specified, a check for implemented, a seal for tested. A step bound to a module
  that still lacks a required parameter shows an amber warning instead of the check (its
  **Lifecycle** names the parameter): it would not run until the parameter is set. So does a
  step that would fail on every host: a network module (`cli_command`, `ios_config`) on hosts the
  repository's inventory connects to with `ansible_connection: local`, or an `assert` on a name
  nothing sets.
- **Under the title:** the module or role the node runs, or its kind while nothing is bound; a
  decision shows its condition.
- **Shapes:** subflows have a double border; decisions and approvals a coloured header; parallel
  and join are bars the branches leave from and meet at.
- **Wire labels:** a wire that leaves by a failure, a branch, a decision's answer, a timeout,
  `always` or `unchanged` is labelled with its port; the normal path is not. Hover or select a wire
  to see its port. Wires with the same label that run into one node on one line show it once, where
  they have joined.
- **Wires round nodes:** a wire runs in steps from port to port. Where that would cross a node (a
  wire that skips a step, or one back up the flow), it goes round the nodes in its way instead,
  also while you drag one, and in exports. Wires into one port share their last stretch.

## Zoom

A level opens readable. When it fits at a zoom where titles are at least 11 px, you see all of it
(at 100% at most); otherwise it fits its width, starting at the top, and the minimap at the bottom
left shows where you are (or the top left, where the bottom left would cover a step; it stays
where it is while that corner is clear). Where both corners would cover a step, the zoom controls
have **Show Mini Map**; that choice is kept when the flow opens again. **Fit View** (right-click the canvas, or the zoom controls) shows the
whole level as large as the canvas allows, keeping the zoom controls' corner clear when the level
would reach it; a level that fills the width starts at the top; until you pan or zoom, the view fits again when the canvas
changes size (the side panel). After you pan or zoom, a selected step that was in view stays
clear of the zoom controls when the canvas narrows. Closing a message above the canvas leaves the steps where they are,
and so does a switch between Design, Code and Run. The line that says what a mode or a lens shows lies over
the top of the canvas; move the canvas to see what is under it. In a web page (Ansible Flow Server)
each page opens with the whole level in view, notes included, down to 30% (a larger level opens
readable, as above); a narrow page opens with the side panel folded until you select a step. A
page that only shows the flow lets the mouse wheel scroll the page until you click the empty
canvas (a click on a step leaves the wheel to the page); Ctrl+wheel zooms at any time. Zoomed far out, nodes show titles only; from 1.4×, summary rows. Select a node for its
Details on the right. Pause on a subflow or a bound node for a preview of what is inside; it
opens beside the node where it covers no other step, if there is such a place.

New nodes without a position, and **Tidy Up**, follow the setting `afd.canvas.direction`: top to
bottom (`TB`, the default) or left to right (`LR`). It is yours, not the flow's.

Wires are drawn stepped (right angles with small round corners) or curved: the wire button among
the zoom controls switches them, and keeps the choice as the setting `afd.canvas.wireStyle` (every
open designer follows). Curved wires go from port to port in one curve where that clears every
node, and round a node in the way with wide round bends. Exports (SVG, draw.io) keep stepped
wires.

Two wires that would run along the same line, an `ok_hosts` wire beside a dashed `failed_hosts`
one, say, are drawn side by side a few pixels apart, each keeping its own turns, so you can follow
each one; the exports draw them the same way. Wires into the same port still join for their last
stretch. A wire's label moves along its own wire to a spot where no other wire runs through it.

## Text and the designer

**Open in Text Editor** opens the YAML next to the canvas. Both edit the same document, so save, dirty
state, undo, Git diff and hot exit are VS Code's own. `flow.version` goes up once per commit when
the design changes (not for layout moves).

While the text has YAML errors, the designer shows the last valid version **read-only**, with a
banner naming the error and **Open in Text Editor**. Fix the text and the designer edits again.

See also: [ports and failure patterns](ports-and-failure-patterns.md), [subflows](subflows.md),
[copy and paste](copy-paste.md).
