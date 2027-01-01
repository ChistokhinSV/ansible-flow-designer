# Commands

All commands are in the Command Palette (Ctrl+Shift+P) under **Ansible Flow:**. Commands that act
on a flow use the one open in the designer. Some show there only when they can act: the designer's
commands with a flow open, Stop Run while a run goes, Launch in AWX, Set Up AWX Template and Clear
AWX Token once `afd.awx.url` is set, Remove AI Assistant Setup… once there is a setup. The words follow the [glossary](glossary.md). Back to
the [guide](../README.md).

## Getting started

| Command                                                 | Does                                                                                                                                                                                                     |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `afd.help.getStarted` · Get Started                     | opens the "Design your first Ansible flow" walkthrough                                                                                                                                                   |
| `afd.help.openGuide` · Open User Guide                  | opens this guide in the Markdown preview                                                                                                                                                                 |
| `afd.help.openSample` · Open Sample Flow…               | copies a sample flow into the workspace and opens it, or sample playbooks to import into an empty folder (Tutorial 5)                                                                                    |
| `afd.help.feedback` · Send Feedback…                    | opens a short feedback form in the browser (also in the designer's **…** menu); the extension sends nothing itself                                                                                       |
| `afd.help.reportIssue` · Report a Problem…              | opens GitHub's new-issue page: a bug report or an idea                                                                                                                                                   |
| `afd.flows.refresh` · Refresh                           | reads the flows of the **Ansible Flows** view (Activity Bar) again; on the view's title bar                                                                                                              |
| `afd.flows.run` · Run as Skeleton                       | on a flow in the **Ansible Flows** view: opens it and its launch dialog                                                                                                                                  |
| `afd.flows.peekCode` · Peek Code                        | on a flow in the **Ansible Flows** view: opens its generated root playbook                                                                                                                               |
| `afd.inventory.refresh` · Refresh Inventory             | reads the **Inventory** view again (groups and hosts the runs use); on the view's title bar                                                                                                              |
| `afd.inventory.switch` · Switch Inventory…              | lists the inventories found in the repository, the default of `ansible.cfg` and Browse…; the pick is the workspace's `afd.run.inventory`. On the **Inventory** view's title bar and in the launch dialog |
| `afd.inventory.open` · Open in Editor                   | opens a host, a group or a source file of the **Inventory** view at the line it is written on; on the item, not in the Command Palette                                                                   |
| `afd.inventory.new` · New Inventory…                    | creates a YAML inventory with no hosts yet, makes it the workspace's `afd.run.inventory` and opens it; in the **Inventory** view's `…` menu                                                              |
| `afd.inventory.addHost` · Add Host…                     | adds a host to a group of the inventory's YAML or INI file; on a group in the **Inventory** view and in its `…` menu                                                                                     |
| `afd.inventory.addGroup` · Add Group…                   | adds a group at the top level of the inventory; on the **Inventory** view's title bar                                                                                                                    |
| `afd.inventory.addChildGroup` · Add Child Group…        | adds a group under the group it is used on; on the item, not in the Command Palette                                                                                                                      |
| `afd.inventory.setAddress` · Set Address…               | sets, changes or clears a host's address (`ansible_host`); on the item, not in the Command Palette                                                                                                       |
| `afd.inventory.rename` · Rename…                        | renames a host or a group wherever it is written, with its variables file; on the item, not in the Command Palette                                                                                       |
| `afd.inventory.remove` · Delete…                        | removes a host from the group it is under, deletes a group (groups in it move up) or a variable; it names the hosts that leave the inventory; on the item, not in the Command Palette                    |
| `afd.inventory.moveHost` · Move to Group…               | moves a host to another group, with the variables written on it; or a group, with everything in it, under another group or to the top level; on the item, not in the Command Palette                     |
| `afd.inventory.addVar` · Add Variable…                  | adds a variable to a host or a group: in `host_vars/`/`group_vars/` when the repository has that folder, else in the inventory file; on the item, not in the Command Palette                             |
| `afd.inventory.editVar` · Edit Value…                   | changes a variable's value where it is written; on the item, not in the Command Palette                                                                                                                  |
| `afd.inventory.runOn` · Run Flow on This Group…         | the launch dialog of the flow in the designer, with that group or host as its targets                                                                                                                    |
| `afd.flow.new` · New Flow…                              | creates `flows/<key>/<key>.flow.yaml` with a start and a done node; with several places (workspace folders, repositories inside a folder that is not one) it asks where                                  |
| `afd.flows.newFlowHere` · New Flow Here…                | on a folder of the Flows pane (right-click, or its + button): the new flow goes into that folder's `flows/`, or beside the other flows when the folder is one of them                                    |
| `afd.import.playbooks` · Import Ansible Playbooks…      | turns a playbook, or the playbooks of a folder, into new flows, one step per task (also on the Explorer's right-click)                                                                                   |
| `afd.import.awx` · Import AWX Workflow or Job Template… | turns an AWX workflow or job template (from AWX or an export file) into a new flow; playbooks in the repository become steps                                                                             |
| `afd.import.reimport` · Re-import from Source           | merges the playbook's later changes into a flow imported from it, keeping yours; previewed, then one edit                                                                                                |

## Designing

| Command                                                      | Does                                                                                                                                                             |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `afd.flow.check` · Check Flow                                | checks the design (problems in the Problems panel) and, when it has no errors, the generated code in your Ansible environment                                    |
| `afd.canvas.tidyUp` · Tidy Up                                | lays out the open level again                                                                                                                                    |
| `afd.flow.openInTextEditor` · Open in Text Editor            | the flow's YAML in the text editor                                                                                                                               |
| `afd.edit.copy` · Copy Nodes                                 | copies the selected nodes as YAML                                                                                                                                |
| `afd.edit.paste` · Paste Nodes                               | pastes nodes on the open level                                                                                                                                   |
| `afd.flow.completeIds` · Complete IDs                        | adds the IDs a hand-written flow lacks, in one edit                                                                                                              |
| `afd.flow.upgradeFormat` · Upgrade Flow Format               | moves a format 1 flow to format 2, in one edit (one undo step); nothing in the design changes                                                                    |
| `afd.flow.insertShared` · Insert Shared Subflow…             | copies a subflow of another flow in the workspace here, pinned to that flow's version (format 2; also in the canvas menu)                                        |
| `afd.flow.updateShared` · Update Shared Subflow              | copies a shared subflow again from the newer version of its source (a quick fix on its problem)                                                                  |
| `afd.flow.unlinkShared` · Unlink Shared Subflow              | makes a shared subflow this flow's own, to edit here (a quick fix on its problem)                                                                                |
| `afd.flow.expandRole` · Expand Role or Playbook into Subflow | turns a step bound to a role or a playbook into a subflow of its work, or reads an expanded one again (canvas menu; the quick fix on a changed role or playbook) |
| `afd.role.openAsFlow` · Edit Role as Flow                    | opens a role of the repository as a flow; Save writes the change into the role's files (Explorer menu on a role folder, canvas menu on a role step)              |

## Export

| Command                                          | Does                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------ |
| `afd.export.drawio` · Export as draw.io Diagram… | every level as a page of a `.drawio` file, with the node details as data |
| `afd.export.image` · Export as Image (SVG, PNG)… | the top level or every level as `.drawio.svg` or `.drawio.png` images    |

Both are also in the Explorer's right-click menu on a `*.flow.yaml` and in the designer's "…" menu
([export](../how-to/export.md)).

## Code and runs

| Command                                                           | Does                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `afd.code.generate` · Generate Code                               | writes `generated/` now                                                                                                                                                                                                                    |
| `afd.environment.switch` · Switch Ansible Environment…            | goes between the environments already set up (a container image, a WSL distribution, an SSH host) in one click, or opens the setup for another. On the **Inventory** view's title bar and in the launch dialog                             |
| `afd.environment.copyFile` · Copy a File to the SSH Host…         | copies one file of this machine to the SSH host, readable by the account alone: a vault password file, a key an inventory script needs (`afd.environment.kind: ssh`)                                                                       |
| `afd.environment.setup` · Set Up Ansible Environment…             | finds Docker, Podman or WSL and sets where runs, the probe and the catalog run (offered on the error when there is nowhere to run)                                                                                                         |
| `afd.run.skeleton` · Run as Skeleton (Check Mode)                 | generates the code and runs it in check mode                                                                                                                                                                                               |
| `afd.run.real` · Run for Real…                                    | runs it for real, after a confirmation                                                                                                                                                                                                     |
| `afd.run.launch` · Open Launch Dialog                             | the designer's Run and Ctrl+F5: one dialog with the flow's inputs and what the run touches, then Run (not in the Command Palette)                                                                                                          |
| `afd.run.stepByStep` · Run Step by Step…                          | the launch dialog with **Step by step** ticked: the run pauses before each step ([Run step by step](../how-to/step-by-step.md)); not for AWX                                                                                               |
| `afd.run.step` · Step: Run the Next Step                          | F10 while a step-by-step run waits: runs that step, then pauses before the next                                                                                                                                                            |
| `afd.run.continue` · Continue to the Next Pause Point             | F5 while a step-by-step run waits: runs on to the next pause point, or to the end                                                                                                                                                          |
| `afd.run.pause` · Pause Before the Next Step                      | F6 while a step-by-step run goes: pauses before its next step                                                                                                                                                                              |
| `afd.run.togglePausePoint` · Toggle Pause Point                   | **Add Pause Point** / **Remove Pause Point** in a step's menu: Continue pauses there (not in the Command Palette)                                                                                                                          |
| `afd.run.debug` · Debug Flow…                                     | the launch dialog for a debug run (its button reads **Debug**), then VS Code's debugger: a thread per host, variables, evaluate, pause on failure ([Debug a flow](../how-to/debug-a-flow.md)); with no designer open, the debugger at once |
| `afd.debug.retry` · Retry Failed Step                             | at a debug run's failure pause: runs the step again on the failed hosts (changes are not undone); the **Retry** button of the step bar                                                                                                     |
| `afd.run.setPausePoint` · Edit Pause Point                        | **Edit Pause Point…** in a step's menu: always, when a condition holds, after N arrivals, or log only (not in the Command Palette)                                                                                                         |
| `afd.run.setFailureFilters` · Set Failure Pauses                  | the failure checkboxes of **Edit Pause Point…**: pause where a host fails, or is unreachable (not in the Command Palette)                                                                                                                  |
| `afd.run.stop` · Stop Run                                         | stops the run going: ends the local run, or cancels the job or workflow in AWX (also the **Stop** button in the top bar while a run goes)                                                                                                  |
| `afd.run.scenarios` · Run Scenarios                               | runs the scenario tests next to the flow (`<key>.scenarios.yaml`): every step as its stub on local hosts, then where each host ended (also **Run ▾ › Run Scenarios**, the Scenarios tab's Verify in Ansible and the Testing view)          |
| `afd.run.copyScenarioRunner` · Copy Scenario Runner to Repository | copies the command-line scenario runner to `.afd/afd-scenarios.js`, for CI                                                                                                                                                                 |
| `afd.flow.setupMerging` · Set Up Flow Merging in Repository       | copies the git merge driver to `.afd/afd-merge.js`, adds the flow lines to `.gitattributes` and sets this clone's git to merge flows by their steps; run again, it renews an earlier driver ([Merging flows](../how-to/merging-flows.md))  |
| `afd.run.showAudit` · Show Run Audit Log                          | the local log of every launch (no input values)                                                                                                                                                                                            |
| `afd.catalog.rebuild` · Rebuild Module Catalog                    | reads the environment's collection docs again                                                                                                                                                                                              |

## AWX

| Command                                       | Does                                                                    |
| --------------------------------------------- | ----------------------------------------------------------------------- |
| `afd.awx.setToken` · Set AWX Token            | stores a personal access token in SecretStorage                         |
| `afd.awx.clearToken` · Clear AWX Token        | removes it                                                              |
| `afd.awx.setupTemplate` · Set Up AWX Template | creates or updates the job template (or approval workflow) for the flow |
| `afd.awx.launch` · Launch in AWX              | launches it and follows the job on the canvas                           |

## History

See [History](../how-to/history.md).

| Command                                              | Does                                                                                                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `afd.flow.history` · History…                        | the commits that changed a flow or its scenarios: pick one to see the flow as it left it (the designer's **…** menu, right-click in the Flows pane) |
| `afd.history.filter` · Filter…                       | the **History** view shows only commits whose message, author, hash or file paths have all the words                                                |
| `afd.history.clearFilter` · Clear Filter             | shows every commit again                                                                                                                            |
| `afd.history.refresh` · Refresh                      | reads the history again (it follows commits, pulls and checkouts by itself)                                                                         |
| `afd.history.more` · Show More                       | the next 100 commits (the last item of the view)                                                                                                    |
| `afd.history.openFile` · Open as This Commit Left It | a flow in the designer, read-only, in the Changes lens; any other file as a diff (a click on a file of a commit)                                    |
| `afd.history.copyHash` · Copy Commit Hash            | right-click on a commit                                                                                                                             |

## Ansible Flow Server

| Command                                                          | Does                                                                                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `afd.runner.connect` · Connect to Ansible Flow Server…           | asks for the address, an access token and the folder's project, and keeps them for the folder                                         |
| `afd.runner.server` · Ansible Flow Server…                       | the server button of the Flows pane: Open in Browser, Change Project, a different server, Disconnect                                  |
| `afd.runner.changeProject` · Change Server Project…              | picks another project of the server for the folder                                                                                    |
| `afd.runner.getFlows` · Get the Project's Flows                  | makes the folder a git copy of its server project, with the project's flows in it                                                     |
| `afd.runner.setUpGit` · Set Up Git for the Server…               | git in the folder trusts the server's certificate (for its address only) and, if you agree, signs in with your token                  |
| `afd.flows.openNested` · Open Repositories as Workspace Folders… | the repositories of flows inside a folder that is not one become the workspace's folders, each with its server, pull and push         |
| `afd.git.commitPush` · Commit & Push…                            | commits the folder's changes with a message and pushes the branch (the server's token for its git address)                            |
| `afd.git.pull` · Pull                                            | pulls the branch, the folder's own commits on top (rebase), changes not committed kept                                                |
| `afd.flows.commitPush` · Commit & Push This Flow…                | the same for one flow, its generated playbook and scenarios (right-click in the Flows pane)                                           |
| `afd.flows.commitPushFolder` · Commit & Push This Folder…        | on a folder of the Flows pane: what changed in that folder, committed in its repository and pushed (the repository's top: everything) |
| `afd.flows.pullFolder` · Pull                                    | on a folder of the Flows pane: pulls the repository that holds it                                                                     |
| `afd.flows.duplicate` · Duplicate Flow…                          | a copy beside it with its own id and key (right-click)                                                                                |
| `afd.flows.delete` · Delete Flow                                 | the flow, its generated playbook and scenarios to the trash (right-click)                                                             |
| `afd.runner.disconnect` · Disconnect from Ansible Flow Server    | forgets the token and the folder's server settings                                                                                    |
| `afd.runner.setToken` · Set Server Token                         | stores a personal access token for `afd.runner.url` in SecretStorage                                                                  |
| `afd.runner.clearToken` · Clear Server Token                     | removes it                                                                                                                            |
| `afd.runner.launch` · Run on Server                              | runs the flow's operation on the server, at the server's commit, and follows it on the canvas                                         |
| `afd.runner.debug` · Debug on Server                             | runs it there as a debug run in check mode (your work is sent when it differs) and opens it in VS Code's debugger                     |

## AI assistants

| Command                                             | Does                                                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `afd.ai.setup` · Set Up AI Assistants…              | copies the skill and registers the flow tools for the agents you pick                                           |
| `afd.ai.remove` · Remove AI Assistant Setup…        | removes what setup wrote                                                                                        |
| `afd.ai.diagnose` · Show AI Integration Diagnostics | what this editor and its agent offer: APIs, how the MCP server starts, each agent's MCP files and skill folders |

## Keyboard

While the flow designer has focus (Keyboard Shortcuts in VS Code can change them):

| Keys (macOS)       | Command         |
| ------------------ | --------------- |
| Ctrl+F5            | Run as Skeleton |
| Shift+F5           | Stop Run        |
| Ctrl+Shift+B (⇧⌘B) | Generate Code   |
| Shift+Alt+F (⇧⌥F)  | Tidy Up         |
| F7                 | Check Flow      |

The designer's own keys (copy, paste, rename, moving around) are in its **?** sheet.

## Ids before 0.25

The ids before 0.25 ran their command as hidden aliases through 0.27 and are gone since 0.28. A
keybinding or a link that still uses one needs the new id from the table above: `afd.newFlow`, `afd.validate` and `afd.syntaxCheck` (both now
Check Flow), `afd.completeIds`, `afd.openAsText`, `afd.generate`, `afd.tidyUp`, `afd.copyNodes`,
`afd.pasteNodes`, `afd.runSkeleton`, `afd.runReal`, `afd.stopRun`, `afd.showAudit`,
`afd.importPlaybooks`, `afd.importAwxWorkflow`, `afd.exportDrawio`, `afd.exportImage`,
`afd.setupAi`, `afd.removeAi`, `afd.openGuide`, `afd.openWalkthrough`, `afd.openSample`.
