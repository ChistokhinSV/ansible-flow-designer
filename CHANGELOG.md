# Changelog

All notable changes to Ansible Flow Designer.

## 2.0.1 — Steps that stay in place between modes, and fixes for Stop Run, renames, masking and SSH hosts

### Changed

- The steps stay where they are on the screen when you switch between **Design**, **Code** and **Run**; they moved 92 px to the side and 17 px down. The line that says what a mode or a lens shows lies over the top of the canvas and takes no room from it.
- Wires with the same name that run into one end on one line say it once, where they join: the Hello sample shows `failed_hosts` once, not three times. Point at a wire or select it to see its own name; `rejected`, `timeout` and a run's host counts stay on their wires. Exports name every wire.

### Fixed

- On a server, the **Run** tab of a flow you are editing no longer says that only a saved flow can run: a check run uses the draft as it is now, and **Check run** starts one there. A real run still needs the saved flow. This needs a server that offers it.
- What a check run may do names each step once. A script or command set to run for real in a check was listed both as changing devices and as "cannot be known"; now only as changing devices.
- The Code view names a scenario shown on the canvas as a scenario and says whether it passed. It called a failed one the last skeleton run, with 0 failed.
- A run's output no longer shows a line in two halves or a broken character where the program wrote it in pieces, and a secret written in pieces is masked as well. A line of more than 4 million characters is left out, and the output says so.
- One error while drawing no longer leaves an empty page. A message says what failed, shows the text typed in fields and not saved, and **Draw Again** opens the flow with that text in its fields. An error in the side panel leaves the canvas working.
- **Run on Server** and **Debug on Server** also notice uncommitted changes outside the flow's folder that the run uses: roles, playbooks, scripts, the inventory, `ansible.cfg` and collections. An edited role gave no warning, and a check-mode debug run used the committed one.
- **Stop Run** also ends a run that went on after its window was closed or reloaded or the extension host crashed; before, it did nothing. It says "Stopped by the user" only when the run has ended, and otherwise that the run may still go on, where, and what to do. When the designer itself no longer answers, **Stop** says so.
- On an SSH host, two folders with the same file names that changed places in the copy there are noticed, and the copy is made anew. The first run on each host after this update copies the folder once in full.
- A run on an SSH host whose login prints a lot of text is no longer taken as lost when it has ended.
- A renamed handler step is still notified: the steps that name it follow, and a step pasted together with its handler notifies the pasted one. Before, the renamed handler never ran.
- A renamed flow input is followed by every step that reads it. A renamed step input is followed in an assert's `that`, a debug's `var`, the step's undo and an approval's or end's text. Where an expression may mean something else by that name, it stays and a message names the step.

## 2.0.0 — Script steps, roles edited as flows, checks that verify a change or a recovery, and runs on a 2.0 server

**Update the extension and Ansible Flow Server together.** This version needs a 2.0 server; the 1.3 extension
cannot run flows on one. The server's guide has a page
[Upgrading from 1.3](https://github.com/ChistokhinSV/ansible-flow-server/blob/main/docs/guide/upgrading.md).

### Added

- **Expand into Subflow for playbook steps:** a step that runs a playbook becomes a subflow with a step per task. Hosts that fail then take the failed path to your recovery, and the run goes on for other hosts. As one step, Ansible ends the whole run when all hosts of the playbook fail, and hosts of other branches lose their rollback. Where steps would do something else than the playbook, it is refused with the reason. See [A playbook step](docs/guide/how-to/roles.md#a-playbook-step).
- **A question before a run that can be cut short:** a real run of a flow with a playbook step, or with a role in batches, lists the steps where Ansible can end the run with work left undone. In the launch dialog you tick **Run it anyway** to go on. A check run only says it.
- **Paste Ansible tasks:** copy tasks, a block or a whole play from a playbook and press Ctrl+V on the canvas. Each task becomes a step bound to its module, with its parameters and keywords, wired in order; a play becomes one subflow. A message says what needs a look: relative paths, variables nothing sets, handlers that were not copied. Vaulted values are not copied. See [Paste Ansible tasks](docs/guide/how-to/copy-paste.md#paste-ansible-tasks).
- A run names the machines a task was delegated to that are not among its hosts, for AI assistants and for programs that use the packages.
- **Verifies the change** in a step's Details marks a step that checks a device after a change. Ansible Flow Server then says "effect verified" for a device that passed it after every step that may have changed it; a real change nothing checked reads "effect unknown". The AI tools set it with `verifies_change`. See [Verify a change](docs/guide/how-to/ports-and-failure-patterns.md#verify-a-change).
- The launch dialog and Check Flow say what a run of the flow may do, in the words Ansible Flow Server uses: what bound steps report they would change, which steps change devices even in a check, which steps nobody can tell the effect of from the flow (playbooks, scripts, shell and command tasks), and that a check passes approvals by itself. The AI tools' run check says the same.
- An approval of a run on Ansible Flow Server says, while it waits, how the run compares with the earlier check of the same operation ("Compared with check 12: inputs and devices differ"), naming what differs and never a value. Approve and Reject are of that comparison: if it changed in the meantime, the server refuses the decision and asks to look again.
- **Edit Role as Flow:** open a role of the repository as a flow, from its folder in the Explorer, a step bound to it or the Command Palette. Its tasks are steps in order, its handlers follow, blocks and included task files are subflows and its defaults are inputs. Save writes only what changed into the role's own files, keeping comments, key order and the keys the designer does not show; what a role cannot hold, such as a decision or a failure wire to another step, is refused with the reason. See [Roles in a flow](docs/guide/how-to/roles.md#edit-role-as-flow).
- **Device report** sample: a flow with two script steps from the repository, one that asks for the site's maintenance window once for all devices and one that reads each device's model and firmware, with its scripts, scenarios and fictional devices. Ansible Flow Server offers it as a sample project that runs at once.
- The **Firewall firmware upgrade** sample's **Change approval** says what it asks: a message, a summary the run fills in with each firewall's version now and its backup, and a 4h timeout that counts as not approved.
- **Message** of an approval works like **Summary**: Markdown with `{{ }}` values the run renders when hosts reach the approval, shown as HTML in the step's Run tab. Both fields colour `{{ }}`, offer the step's variables as you type and say where a value comes from on hover.
- Fields of several lines in a step's Details have an expand button that opens them in a larger editor: `Ctrl+Enter` keeps the text, `Escape` drops it.

- The Run panel shows the HTML of a run's summaries (it showed the tags as text). The setting **Run: Summary HTML** set to `trusted` also keeps styles and pictures, for flows from your own sources; `safe`, the default, keeps text marks, lists, tables and links.
- **An end that stops the run:** an end's **Outcome** has a third choice, **failed, and stops the run**. When a host reaches such an end, steps that have not started are not started for any host, later batches of a rolling subflow never start, an approval after it asks nobody, and the run ends failed. The end shows "stops all" on the canvas; a finished run names the end and says which step each remaining host stopped before. A scenario test expects such a host as `(stopped)`. The default is unchanged: a failed host goes down its fail port and the others go on.
- **Result label** on the ends of a flow: a few words for what a host that ends there came to ("upgraded", "skipped"). A finished run counts each host once by the end it reached, in those words: "5 hosts: 2 upgraded · 2 skipped · 1 rolled back". The Run panel shows it under **Where hosts ended**, and the AI tools' run status says the same.
- **Verifies the recovery** on a step: mark the step that checks a host after a rollback. A host a rollback ran for then reads "rollback ran · recovery verified", "recovery failed" or "recovery not verified"; a rollback that merely did not fail is no longer taken as proof. A flow with a rollback and no such step gets a note. See [Ports and failure patterns](docs/guide/how-to/ports-and-failure-patterns.md#say-what-the-hosts-came-to-and-check-a-rollback).
- **Binding › Script:** the tab reads the script and lists the fields it takes: the arguments a Python script declares with `argparse` (name, type, default, help text, choices) and the keys it reads from `AFD_INPUT`, also with `jq` in a shell script. **Add** makes a field an input of the step and, for an argument, writes it into **args**. The tab also says where the script runs and how often, and for a script that runs once for all devices offers the list of those devices as an input. See [Run a script from the repository](docs/guide/how-to/script-steps.md#fields-found-in-the-script).
- **Binding › Role:** a role without an argument spec offers the variables of its `defaults/main.yml` as optional parameters, each with the type of its value, its default and the comment above it as its description; the variables its `vars` set are named as not to be passed.
- **Summary** on approval steps and on the ends of a flow: a Markdown template the run renders once with the values of the hosts that got there, so an approver reads what the flow found ("3 hosts will reboot: fw-01, …") and a finished run says what it did. Set it in the step's Details; the Run panel shows it. See [Approvals](docs/guide/how-to/approvals.md#a-summary-computed-by-the-run).
- **Binding › Role** lists the roles of collections by full name (`acme.network.lab`) with their collection, version and argument specs: those the environment sees and those of a `collections/` folder in the repository. A full name that is not listed can be typed and used with `Enter`.
- **Flow setting for unwired fail ports:** a flow can take Ansible's own behaviour as meant (the failed host stops and fails the run), so a step's unwired fail port is not reported. Flows imported from a playbook start this way; other flows keep asking for a wire or a decision.
- **Ask at launch…** beside each module parameter: makes the parameter a question the run asks. It proposes a flow input with the parameter's name, the type and description from the module's docs and the current value as its default, then adds the flow input, the step input and the template in one go. A flow input of that name is reused.
- **External variables** in the flow's description: the variables set outside the flow (inventory, extra vars), each with where it comes from, to add, change and remove.
- A registered result typed by hand (`{{ ver.stdout }}`) now has the fix **Wire it** on its unknown-variable problem, in the step's Details and as the text editor's quick fix: the result becomes an output of the step that registers it and an input of the step that reads it, as choosing it in the **@** list does. Before, the fix marked the name as set outside the flow.
- **Check runs say what they cannot promise:** the launch dialog of a check run lists the steps that change hosts anyway: steps set to run even in a check, and role or playbook steps with such a task inside. Role and playbook steps whose tasks are not in the repository are listed as not read.
- **Run in Batches** in the selection panel: the selected steps move into a new subflow that sends a few hosts at a time through all of them. When a selected step cannot be batched (an approval, a nested subflow, a playbook binding, its own inventory target), the panel names it and says why. Agents pass `rolling` to `extract_subflow`.
- **The server's environments in VS Code:** connected to Ansible Flow Server, **Switch Ansible Environment…** lists the execution environments of the project's workspace. **Modules only** makes module pickers, forms and checks use that environment's collections, read from the server without pulling its image, so a module that only the server's environment has is no longer reported as unknown. **Run locally in its image** also sets the image for local runs, offered when this machine can pull it; when it cannot, the list says why.
- **Debug on Server:** a flow can be debugged in a run on Ansible Flow Server from VS Code: **Run ▾ › Debug on Server**, the command of that name, or a launch configuration with `"target": "server"`. The run goes in the server's network with the flow's launch configuration, and VS Code's debugger works as for a local run: pause points, Step, Continue, Retry, Variables, Watch and the Debug Console. In check mode your work is sent when it differs from the server's commit. An `attach` configuration joins a debug run that is going; **Disconnect** leaves it going, and after a window reload VS Code attaches again by itself.
- **Save to Library…** in VS Code: with a server set up, a subflow's menu and Details save it to a library project of the server as one commit by you. When the library lacks a role or a file the steps run, they can be sent from the folder in the same commit; then the subflow here can become the library's copy. Needs a server that takes it; an older one says so.
- **Check My Work on Server** in the launch dialog of a check run: sends the working copy with the inputs typed there and runs it on the server, in the chosen server environment and this folder's inventory. Needs a server that takes them; an older one uses the launch configuration's and says so.
- **Keep, with Reason…** on a generated file edited by hand (Code mode, Design vs code): the choice is recorded in the flow, the file stops warning, Generate Code skips it without asking, and a run goes ahead and says which kept files it used. An edit to the file or to its steps asks again; **Reopen** takes the choice back. Until now the only way to run was to overwrite the edit.
- **Loop variable and label:** a step with a loop has the fold **More: loop variable and label** under **Repeat for each**, for `loop_control`'s `loop_var` and `label`.
- **Condition on hover:** the "when", "loop" or "when + loop" line under a step's title says the condition and what the step repeats for when you hover it.
- **Undo of a step:** the Behavior tab has a fold **Undo: what reverses this step**, with the Binding tab's picker, so what reverses a step no longer has to be typed into the flow file. Rollback builds its "Undo …" steps from these; a step that has one carries a ↶ mark; and on a level with a Rollback the flow check notes each bound step it reverses that does not say what undoes it. The AI tools take `undo` on `add_node` and `update_node`, and `bind` with `as: undo`.
- For Ansible Flow Server and other hosts that run scenario tests: a key that tells whether a verdict still holds (it changes only when the flow's routing, the scenarios or the image change), each scenario's result as soon as it ends, with the host's masking applied, and runs from a plain copy of a commit without its Git history. See [Packages](docs/packages.md#scenario-tests).
- For Ansible Flow Server's pages: the flow's canvas can show its scenarios read-only, each with where its hosts must end and the server's latest check (passed or failed, at which commit and when, and stale when the flow or the scenario changed since); **Show on Canvas** shows one as a run, and **Verify in Ansible** asks the server to check one or all of them, offered only to people who may check them. Nothing there edits them, also while the flow is edited in the pages. VS Code does not change.
- **Script steps:** a step can run a shell or Python script from the repository, on each host or on the machine that runs Ansible. Choose **Script** in the **Binding** tab and type its path. The script gets the step's inputs as JSON in `AFD_INPUT`, prints a JSON object for the step's outputs, and an exit code other than 0 sends the host to `failed_hosts`. It runs through Ansible, so it behaves the same in VS Code, AWX and Ansible Flow Server; a check run skips it, and a step that reads its output there fails naming that output (the AI tools' run check warns first). A script skipped because its `creates` path exists keeps the host going; one that prints something other than a JSON object fails the host saying so. A path the flow cannot run is refused at the path field, and a missing script or playbook file is also reported by the AI tools' `flow_validate`. Needs flow format 2.
- An Inventory target can be marked **Target may be empty**: the step is passed over when none of its hosts is in the run, and the run says so.
- **Max fail per batch** on a rolling subflow. An imported play with `serial` and `max_fail_percentage` stops after the batch where the playbook stops.
- Problems warns when a step passes a secret input over an approval, and when a step after an approval reads values, facts, groups or hosts from before it that are gone by then, also in templates, roles, playbooks and task files. The import says it too.
- Problems warns where Ansible would end the whole run because a playbook step, or one batch of a role in batches, loses all its hosts.
- Problems warns when a step that works once can run on both sides of an approval, and when a failure limit, a timeout, retries or an Until does nothing where it is set.
- Problems warns when a flow writes a number such as 17.0 that a run would get as 17, and names a map whose number keys become text.
- Problems names conditions and regular expressions whose backslashes Ansible reads another way, and says what to write.
- Problems shows two flows of one folder with the same key, which write the same generated file, and a file path whose folder is missing.
- A scenario file with a field nothing reads gets a warning. Scenario tests check `max_fail_percentage` with `serial` in the simulation, and take the batches in the order of the hosts.
- The launch dialog says when spaces around a text are left out.
- An approval names the hosts that did not get to it, when the server tells them.
- For AI assistants: `flow_run_step` takes `pause`, the pause a command is meant for.
- **A run whose SSH connection breaks is followed to its end.** When the host does not answer, the run reads "connection lost, may still go on" and says where to look. The next run says first when an earlier one still goes on, and asks before it starts beside it.
- The list of runs can show which branch and commit a run ran, when the server says it.

### Changed

- The canvas and its side panel keep even distances: buttons, fields and their hints stand apart by the same steps in every panel, dialog and note, the button that puts an input into a field stands inside the field, icons stand on the line of their words, and a panel's side actions no longer look like its main one. What a lens shows is said over the canvas, not again in its panel, and each module Quick Add offers has its description whole under its name.
- While the Run panel shows a failed step's hosts, the warning and the buttons, the bar over the canvas says only why the run paused and the time left. The whole bar is back as soon as any of them is out of view.
- A check run says "It reports what would change, where a step supports it": not every module can tell in a check.
- AI assistants send at most 100 edits in one `flow_edit` call. A longer list is refused with what to do, instead of taking very long.
- A host whose name cannot be looked up may be any other device: its effect reads unknown when another host is changed after the check.
- A host stopped while a step ran on it reads "stopped in" that step, not "stopped before" it.
- The inventory tools for AI assistants, the debugger and run output also hide SNMP communities, passwords inside URLs and values of names such as `ansible_ssh_pass`, `psk` and `passphrase`.
- A flow made by a newer designer opens read-only, with a banner that says to update.
- A scenario with a mistake in it (no hosts, nothing expected, a step that does not exist, another flow's name) is not passed, and says what to correct. Scenarios have to be checked again once after this update.
- After a step ran over its timeout, the device reads "effect unknown", also when a later step checked it.
- New warnings: a command that goes on after its step's timeout, and a timeout or retries that do nothing on a playbook or role step.
- Web pages that embed the canvas are told which fields hold text not saved yet (message `unsavedText`).
- Importing a playbook makes a play variable a flow input only when nothing else in the playbook sets it. Otherwise the steps that read it have its value as a default, and the import notes say which and why.
- Running on Ansible Flow Server needs a 2.0 server: the extension speaks its 2.0 API and asks the server which APIs it speaks before it sends anything. Against an older server it says which version the server is and stops. A real run started from VS Code runs what its confirmation showed, or does not start; a launch sent again after a lost answer never starts a second run.
- **Where a run goes is said:** with Ansible Flow Server set up, the run menu reads **Run on Server (afs.example.com)**, and **Run** and **Run for Real…** name the local environment they run in (`WSL: Debian`). **Switch Ansible Environment…** shows its two choices under **Runs here** and **Modules and checks from Ansible Flow Server (runs stay here)**.
- **Operations, and Ansible Flow Server 2.0:** the server's launch configurations are now **operations**, and this version talks to Ansible Flow Server 2.0 or newer only. Against an older server, Run on Server, Debug on Server and Check My Work on Server say that the server is too old and stop. What was renamed:
  - "Launch configuration" reads "Operation" in the pick, the confirmations and the messages; **New launch configuration…** is **New operation…**.
  - **Save as Launch Configuration…** in the launch dialog is **Save as Operation…**.
  - In `launch.json`, `config` (the server's launch configuration by name) is `operation`; `config` is still read.
  - For hosts and scripts: the contract with the server (`@ansible-flow/assets`) is version 2: `/api/v1/projects/<id>/launch-configs` is `/api/v2/projects/<id>/operations`, `/api/v1/launch-configs/<id>/check` and `/launch` are `/api/v2/operations/<id>/check` and `/launch`, and the server's `meta.features` names `operations`.
- **Accept with Reason…** no longer needs a reason for an open port, a problem, a drift item or a lens finding: Accept records the decision, and a reason is kept when given. A flow can require reasons again in its settings. Mark Tested still asks why.
- For pages that embed the canvas: the host can say which menu items it carries out (Expand into Subflow, Insert Shared Subflow, Paste Here, Open in Text Editor and partial runs), and the menu leaves out the rest, so no item does nothing. The packages guide now lists what a host does for each. See [Packages](docs/packages.md#menu-items-the-host-carries-out). VS Code does not change.
- **Secret** box on an input: tick it for a secret under a harmless name (`device_pin`), untick it for a plain value whose name only looks secret (`api_token_ttl`). A secret input is typed hidden, never remembered and never shown; the launch dialog, the run's files, the AWX survey and the AI tools follow the box. With no choice made, the name decides, as before.
- **Run on Server** no longer stops at a flow with no operation on the server: it offers to make one in check mode, asking the inventory and credentials only when there is a choice. With several operations it asks which at each run, the one used last first, and **New operation…** makes another.
- **The canvas remembers more:** a flow opens again with the subflows you left expanded, and with the mini map shown where you asked for it.
- **Code mode says one thing:** the line over the canvas and the reasons on disabled actions read "The graph only reads here. Bindings and task settings can be changed."
- **Run panel:** the panel and its tab are both called Run.
- A generated playbook edited by hand shows where the flow is drawn. Code mode's Design vs code panel lists each such file first, with the steps whose code it holds, **Show Changes** (the file beside what Generate Code would write) and **Overwrite…** for that one file. Those steps say "edited by hand" on the canvas, **Generate Code** has a dot, and the flow panel names this flow's files with a link to them.
- A lens adds its chips to a node under what the mode says of the step. It used to replace that line, so Code mode lost each step's code state and Run mode its hosts while a lens was on.
- A flow opens in the mode (Design or Code) and with the lens it was left in.
- Alt+L opens the lens menu.
- The Code lens is part of **Code** mode, so nothing is named Code twice. In Code mode a node shows the version of what it runs and says where your environment cannot run it (not in environment, removed, deprecated); the lens's findings are under **Environment** in the Design vs code panel, with **Accept with Reason…** as before. Findings already accepted stay accepted.
- The Inventory lens is named **Hosts**. After a run its chips say the plan against what happened, such as "6 planned · 3 ran".
- **When and loop:** a step's `when`, `loop`, `changed_when`, `failed_when` and `ignore_errors` are fields in the **Behavior** tab, in a first fold of **How it runs**, instead of YAML in the last one. Nothing changes in the flow file or the generated code. A value a field cannot hold stays in the YAML box, now named **Other keywords**, and the field says so; a `with_list` loop offers **Change to loop**.
- More task keywords are fields in the **Behavior** tab: **Delegate to** and **Run once** in Targeting, **Become method** and **Hide output** (`no_log`) in Privilege, a new **Check and diff** fold (what the step does in a check run, and whether it shows what changed), and a new **Variables and environment** fold with rows of a name and a value. A `become_user` written as a keyword can be moved to its field. The flow file and the generated code do not change.
- In Code mode, **How it runs** in a step's **Behavior** tab can be changed, as its binding can: it changes what the step's task says, not the graph. Ports and failure handling still only read there.
- **Generate the code of your flows again.** The generated code of steps bound to roles, task files, playbooks, scripts on the controller and network `*_config` modules changed, and so did decisions with a backslash in the condition. Flows read as out of date until then, and run as they are.
- A decision with a backslash in its condition answers as the same text does in a `when:`. Look at what Problems names, and by hand at a pattern where `\\` before `s`, `d` or `w` meant a real backslash.
- A decision whose condition gives the text "false", "no", "off", "n", "f" or "0" (INI inventories, text inputs) stops that host with a message, where it went to true. Write `maintenance | bool`.
- Past the failure limit, every host takes the failure route when it leads to a step, so a rollback runs. Without such a route the run stops as before.
- A task file step no longer takes "unchanged" and does not trigger handlers: Ansible cannot say whether it changed something. Problems says so.
- A recovery wired to a playbook step's failed, unreachable, timeout or always port gets a warning: Ansible cannot send those hosts on. A scenario that expected it must expect the host to end at the step.
- A keyword written where it is not run, such as a `when` beside a step's parameters, is shown with its right place. It stops a run only when losing it would change the run.
- A flow whose disabled step cannot be taken out of the code is not generated, and Problems names the step.
- Playbooks and jobs imported before keep running as they were: import them again to get the fixes of the import.
- The import names what it cannot keep: a `serial` of several batches, templates a flow cannot hold, lookups with a relative path, keys written twice, keys Ansible does not know (their steps are switched off), handlers that do not run in the flow, a role listed twice, and plays on hosts of their own.
- Update Shared Subflow keeps this flow's settings, purpose, note, input sources and values, and the identity of steps that are in both versions, and says what it could not keep. Giving a shared subflow's inputs a source no longer marks it as changed.
- **Finish merge** asks first when the merged flow has a problem. A repository set up for flow merging with an earlier version is offered the new merge driver: until it is renewed and committed, merges there can lose comments and wires.
- Retry says that it runs the step as it was when the run started. **Mark tested** is not offered for a step no host ran.
- The AI tools refuse fields they do not know inside a step's binding and say where they belong, and refuse new flows in `.git`, in `generated` and with unusable names.
- A link that leads out of the folder stops a run on an SSH host or in a container only when the run needs it. Others are left out and named in the output.
- Conflict marks in a flow merged as text say `HEAD` and `incoming`. Run Set Up Flow Merging again if you copied the git settings by hand.

### Fixed

- **Binding › About:** each parameter is a title line with its description as a paragraph below. In a narrow panel the descriptions were squeezed to about one word per line.
- A real run that goes on after its VS Code window was closed or reloaded is in the flow's list of runs as running, and later with how it ended. Before, it was missing there, and on this machine, in a container or in WSL a second real run started beside it without a word: that one now asks first.
- The question before a run and the launch dialog also name the hosts that steps delegate to, and ask again when such a host's address or login changed meanwhile.
- **Commit & Push** and **Pull** stop and name a file VS Code could not save. Before, they went on without the edit and said it was done.
- **Commit & Push** of a branch the Git host refuses to change says what the host answered, not "Pull first". When a colleague pushed first, it says "Pull first" again.
- A run in a container whose image has a user of its own shows its result. Before, the run changed its hosts and then said that it did not finish.
- A run in a container whose image does not exist says so, not "Run 'docker run --help'".
- **Finish merge** names what one side changed and the flow does not have, and offers to put it in, where an older merge driver stopped at a flow one side had upgraded to the newer format. Before, finishing such a merge lost that side's work without a word.
- **Edit Role as Flow** reads a role's files as they are on disk, unless one has unsaved changes in an editor. Before, a save could write back an older text that VS Code still had of a file changed elsewhere.
- A run whose hosts, their addresses or logins, its inventory, environment or flow changed while its questions or the launch dialog were open asks again or does not start, and says so. Before, it could start on other hosts than the question named. That counts an address or login in an ssh config the options name (`-F`) and in a file a `lookup` reads, the options of the container, and the roles, playbooks and scripts the steps are bound to.
- The question before a run names the hosts a bound playbook runs on by itself (`hosts: prod`), with what looks like production among them. It said "No production-looking groups or hosts" of a run that changed some.
- Saving a role that is open as a flow is refused while one of its files has unsaved changes in an editor. Before, that could undo what a pull had changed in the file. When that change is reverted, the role saves again.
- **Security, 1.3 is affected:** in Restricted Mode the designer ran git for the history and for Pull, and settings of a repository you had not trusted could make git run a program. It runs no git there now: the history, Pull and Commit & Push are there once you trust the workspace.
- **Security, 1.3 is affected:** the access token of Ansible Flow Server goes to the server's own address only. When the server's git remote had a different push address, Commit & Push sent the token there too; an `http://` remote on the host of an `https://` server sent it unencrypted; and git took it along when the server sent it on to another address. If you had such a push address, remote or redirect, revoke the token (**My account › Access tokens** on the server), make a new one and connect again. A remote with another scheme or port than the address you connected to now uses git's own sign-in: correct it to the server's address.
- **Security:** secret inputs are hidden in base64 too, a secret with a slash is hidden in URLs, values a server hands to a run are hidden in its events, and a paused debug run no longer shows a secret read through a template.
- **Security:** the inputs of a script step on the controller are no longer visible in the controller's process list. Generate the code again for this.
- **Rollback:** an "Undo" step runs with the Become setting and user of the step it reverses. It ran without them, so an undo that needs root failed. Check the Rollbacks you already have: their steps are not changed.
- **Rollback:** an "Undo" step runs on the **Inventory target** of the step it reverses. It ran on the hosts that failed, so what the step had changed on another device stayed, and the failed device got a command meant for that one. Problems names such steps in the Rollbacks you already have.
- A box drawn with Shift around wired steps selects the steps. It ended with one of their wires selected, and Extract into Subflow was not offered.
- The summary of an end, and the summary and message of an approval, keep an input you picked when only `afd_each` reads it (`has.os_version`). Problems now names what such a text reads that is not an input, with **Add as input**; the run left out a summary like that without a word.
- A value a `set_fact` step sets inside an earlier subflow is offered in the **@** list and under **Add from…**.
- **Extract into Subflow** on steps with nothing wired after them, such as pasted tasks, lets the hosts leave by `ok_hosts`. They stayed in the subflow, and the step wired after it never ran.
- A wire let go anywhere on a step connects to it. It opened Add Node unless it met the small square.
- The card of a subflow says where a double-click opens it: beside the title, which a double-click renames.
- For AI assistants with several folders open: a new flow at a path that starts with a folder's name goes into that folder, not into a new one of the same name inside the first.
- Renaming or moving steps on the canvas while someone types in the text editor no longer damages the flow's YAML: the change is made in the text as it is then, or refused with the reason when the typing does not stop.
- Renaming a step no longer makes a step inside a subflow read another step's values: when the subflow has a step with the new key itself, the rename is refused and says where.
- **Binding** no longer warns "an input without a source" about an input that has a default (`false`, `0` and an empty text are defaults too), is optional or is set outside the flow. It and the flow check now go by the same rule: a default left without a value (`default:` or `null`) is no value, and both say so.
- **Binding › Script** says "once per batch" of a script with **Run once** whose devices go in batches.
- **Edit Role as Flow** no longer says it saved a change the role cannot hold. A step switched off, an undo, **Serial**, a cleared default and every other changed field without a place in a role are refused, with the step and the field. **Become user** is written: before, only `become: true` was, and the task would have run as root. Keys of a block or an include that the flow does not show (`when`, `become`, `tags`) are named when the role opens and are never written over.
- **Edit Role as Flow** opens a role with a vaulted keyword on a task, writes a timeout such as `15m` as the seconds Ansible takes, and saves a changed keyword or register name of a task written with `action:`.
- In a narrow window the toolbar's run buttons and a failure's buttons go to the next line instead of under each other, the first-flow checklist leaves the zoom buttons free and the card of an empty flow is not cut at the sides. In a narrow side panel a failure's four buttons stand two and two, a scenario's links stay together, the tabs of a step fit, and long file paths in a lens wrap. An open menu stays inside a window that gets smaller.
- A merge note shows both values whole, on as many lines as they take, and a long end title no longer runs out of its shape.
- In a web page whose theme gives no colour for a button under the mouse, rows, mode buttons and merge answers no longer turn to dark words on dark blue.
- An included task file runs with the `become` of its play, block or `apply` when the import or a paste keeps it as one step. It ran without it, and nothing said so. Import or paste it again for this.
- **No log** and **Ignore errors** on a step that includes a task file reach the tasks of the file. The output of those tasks was printed. Generate the flow again for this.
- Pasting Ansible tasks names passwords copied as plain text, refuses text that starts inside a task, and no longer asks to look at paths already written from the repository root.
- Pasting several steps, or adding a failure pattern that brings several wires, works in a flow whose last wire was deleted. It was refused with "overlapping edits".
- An imported task file whose include is tagged `never` no longer runs. The import and the flow check name steps with that tag: they are skipped, and nothing behind them runs.
- A device or the controller reached by a second name, or moved with `add_host`, no longer reads verified after a later change to it.
- A rollback that went well no longer reads "recovery failed" when its hosts leave the subflow as failed. Generate the flow again for this.
- The flow check and the check before a run name a mistyped built-in module, and refuse a module step that can never run, such as `include_role`.
- Editing a flow kept as JSON, or a one-line map or list, changes only what you edited.
- Several steps at the end of a file without a last newline can be deleted together.
- Files that start with a byte order mark open as flows, roles and inventories.
- INI inventory lines with quotes, backslashes or `#` are read as Ansible reads them.
- A task with `check_mode: "{{ ansible_check_mode }}"` is no longer said to change devices in a check.
- Very long digits typed over a number are kept.
- An import keeps Ansible's order of merged keys, and says which long numbers and dates it keeps as text.
- The folder an AI assistant's run keeps in the repository is removed after its server was killed.
- AI flow tools refuse a URL as a path instead of making an odd folder, and large batches of edits are faster.
- A very long value in an inventory no longer holds up the inventory tools for minutes.
- A field written into a step's `settings` that nothing reads is reported. An Ansible keyword there, such as `delegate_to`, is an error that says where it belongs: the step ran on the devices instead of the controller, and no check said so. A name `settings` does not have is a warning.
- A step marked **Verifies the change** that only pings the device or waits no longer gives "effect verified": the effect reads unknown, because nothing looked at what changed. After a rollback a ping still gives "recovery verified".
- With `afd.problems.scope` set to `open`, the problems of a closed flow no longer stay in the Problems panel.
- Text typed for an input at launch is never evaluated as a template: `{{ }}` and lookups reach the steps as text. A default written in the flow still is a template.
- Script steps: values that begin with a dash, optional positional arguments, `--color/--no-color` options and Python scripts without a `#!` line work.
- Script steps: messages a script writes to standard error no longer break its outputs over SSH, and a script with outputs or a timeout also ends on the device when its step times out.
- Inventory: a value typed as text stays that text (23:00, 0644, no, 1.10), in YAML and INI files.
- Launch: a text nobody edited runs exactly as written, with its leading spaces and last line end.
- Changing one parameter of a step leaves the others as they are written, with their comments.
- A warning when an input or output has the name of an Ansible function, such as q or lookup.
- Undo in a flow kept as JSON gives the file back as it was.
- Scenarios: a failure forced on one host of a step that runs once is every host's, as in a real run.
- A check run says "not known" for the repository's own modules and action plugins that do not look at check mode, also in collections and roles.
- Reading a YAML inventory of 1,000 hosts takes about a second instead of over a minute.
- Two AI assistants that change one flow, its scenarios or the inventory at the same moment no longer lose an edit: one is refused and told to read it again.
- A host that failed in one parallel branch is no longer counted as Done because another branch reached that end; a host stopped halfway is counted as stopped.
- Text typed in a field is no longer lost when the save is refused or not answered, or when someone else changes the same field: it stays, with why it is not saved and what you can do.
- A web page asks before it is reloaded or closed over text that is not saved.
- The first variable added to a variables file that holds only comments keeps those comments.
- A device on which one item of a loop failed, or which another device changed through its address, no longer reads "effect verified" or "no effect expected".
- "Effect verified" and "recovered" are no longer said when the checking step changed the device itself and did not look again afterwards, or looked only at another machine (also over `connection: local`), or only pinged or waited. A report written on the controller, by the check or after it, a fetched file and a task that only shows what it would change do not count as a change.
- A change delegated to another device of the run leaves that device's effect unknown with Ansible 2.19 and 2.20 too.
- A version such as 1.10 typed over a number keeps its last zero, a value that is only `=` no longer makes Ansible refuse the inventory, and a `#` inside quotes in an INI inventory is not reported as an error.
- YAML merge keys (`<<: *anchor`) work again: the generated code, the inventory and roles hold the merged values as Ansible reads them.
- Scenarios with a long name can be verified with Ansible 2.21, and runs no longer fail to start there because of the length of a folder's path.
- When Ansible ends before the first step, the message gives Ansible's own reason.
- A start value nobody edited runs as it is written: a list of maps, an item with a comma, `null` or `1.5` no longer reaches the run as another value.
- A device reads "effect verified" or "recovery verified" only when a check ran on it and passed after its last change or rollback. A check that was skipped, ignored its failure, ran once for another device or ran before the change no longer counts, nor does one after a change left running in the background (`async` with `poll: 0`) that the run did not wait for.
- "No effect expected" is no longer said of a device whose connection was lost, whose step was cut off, or that was changed inside a rolling subflow, an included task file or a role that hides its changes.
- A rollback that was skipped for a device is no longer said to have run for it.
- A change followed by a check inside a rolling subflow now reads as verified.
- Values such as `0600`, `no`, `on` and `12:30:00` in flows, playbooks, roles and inventories mean what they mean to Ansible. A flow with such values written by hand without quotes generates different code: check it with Show Changes.
- Saving a role edited as a flow keeps every task you did not touch exactly as it was written.
- An imported playbook no longer lets its play variables win over `set_fact`, `include_vars` or role variables.
- `with_items` with lists inside its list keeps taking them apart after an import.
- Job templates imported from one AWX workflow keep their own values of a variable they share.
- An "all" join lets a host through when the branches it took have arrived. Before, two wires that exclude each other stopped every host there.
- Check Flow reports a join that no host can ever pass, and warns of a join that can hold hosts back.
- Importing an AWX workflow with "all" convergence no longer makes joins that never pass.
- Before a check run, steps that change hosts anyway are found inside included task files, roles used by roles and roles used by playbooks. Steps it is not known of are named with the reason.
- Run from Here, Run This Step and the skeleton run command ask first when a step changes hosts in a check run too, or when that is not known.
- In VS Code, a Script step's tab shows the script's text and the fields it reads again, and Jinja completion offers the filters, tests and lookups of the catalog's collections again. VS Code had refused both requests from the canvas, so the tab stayed empty and the list showed only Ansible's built-ins.
- A host that went through a second rollback after its recovery was checked read "recovery verified", though nothing checked it after that rollback. Now only a check after the last rollback that ran for the host verifies its recovery; without one it reads "recovery not verified".
- A step set to **Run once** that failed sent only the first host to its fail port: the other hosts left the run without reaching an end, and were not counted as failed. Now every host goes down the fail port, with the error the one run gave.
- Runs in a WSL distribution failed at the start with "Local RPC server did not start" with recent ansible-core in WSL 1: the run's temporary files now stay inside the distribution.
- The launch dialog's inventory groups wrap onto more lines instead of running off to the right, and an inventory with more than a dozen groups offers the rest under **N more** (they could not be picked there).
- Debugging: a list item asked for by an index sent as text (`"0"`, as some hosts and tool callers send it) is found, not answered with "no such variable"; a missing item is named as it is written (`cabling[3].tor`).
- An input's default that holds a template (`{{ groups['lab'] }}`, `registry.example.com/app:{{ version }}`) is rendered in the generated code; it reached the step as the template's text, so a role expanded into a subflow broke its templated defaults.
- A subflow's required input that nothing gives a value (no source, no default) is a warning that says how to feed it; its steps failed at run time on an undefined variable.
- **Expand into Subflow:** a value the step passed that is one of its own inputs (`'{{ token }}'`) stays wired to that input's source; it became a text default that was never rendered, or a required input with no source for a secret-looking name.
- **Expand into Subflow** reads a role's defaults and vars kept as a folder (`defaults/main/*.yml`).
- After **Expand into Subflow**, variables your inventory or group_vars set are said with their file, not listed as unknown variables.
- A step after an approval reads the outputs of steps before it when the run waits for a person (Ansible Flow Server, an AWX workflow): such a run carried only the hosts past the approval, and the step failed on an undefined variable. A flow output of a step before an approval has its value too, so its warning is gone.
- **Stop Run** ends every Ansible process of the run: the worker running a task (a long pause, say) no longer keeps running, and finishing its task on a host, after the run reads stopped.
- **Stop Run** leaves none of Ansible's temporary files behind on the machine that runs Ansible: they hold the arguments of the task that was running, a script step's inputs among them.
- A step stopped while it ran reads "stopped while running" on the canvas, not "not reached"; the run counts the hosts it ran on, and the list of runs says "stopped", not "did not finish".
- A scenario's result from Ansible no longer reads out of date after a change only to a step's binding (its module, script or arguments), which the scenario runs never use, also when the AI tools make the change.
- Every AI tool refuses an argument it does not take, by name, instead of dropping it: a mistyped `expected` no longer saves a scenario that expects every host at Done, and a mistyped `layout` no longer goes unnoticed.
- `flow_run_status` lists the steps in the order the run reached them; after a stop at a failure pause it still lists the step the host failed, and it names the step a run was stopped in.
- A script that prints two JSON objects fails its host with "The script must print one JSON object", as other text does, not with a parse error.
- `flow_run_check` no longer warns about steps that read the output of a script set to run in check mode (`check_mode: false`), and after a warning it no longer says "Nothing in the way".
- The VS Code debugger's **Variables** show a step input read from a script's output that the script did not print as the reason it is unset, not as a template.
- A missing script's fix in `flow_validate` gives a script path as its example.
- The Scenarios tab says "1 host", not "1 hosts".
- At a failure pause the step counts only the hosts that wait as waiting: three hosts with one failed read "1 host failed · paused · 2 waiting", not "3 waiting".
- The Scenarios chip says "1 of 2 failing", as the Scenarios tab does.
- After **Stop Run**, the Run tab of the step that was running lists its hosts as stopped there, instead of "This run did not reach this node".
- Stopped at a failure pause, a host held there reads "stopped at the pause", not "stopped here (failed, no route)" when its failure has a route.
- The run audit log records a stopped run as stopped, with who stopped it and the step it was in, instead of a clean finish.
- An AI assistant's scenario verify in Ansible shows in the Scenarios tab, when it is newer than the last one there.
- The AI inventory tool refuses changes sent without `action: "edit"`, and an op field it does not take (`vars`, `var`), by name; a change to a value already there says "no change" instead of "1 change".
- An AI tool that takes no arguments says so when given one, instead of "it takes .".
- Labels of fail wires that leave steps close together no longer sit on each other.
- **Edit Pause Point…** is offered only on a step that has a pause point.
- For Ansible Flow Server's pages: no Generate Code button, which did nothing there, and Code mode no longer says to Re-sync right under the note that the server does not compile code. A Scenarios chip on a row of its own is no longer cut short. VS Code does not change.
- For hosts that list how each host of a run ended: a stopped host says "stopped before" (or after, or at) its step, as the run's summary does.
- A run on several named devices, or with an exclusion such as `site,!fw-03`, could skip a device or run on the excluded one when a step was fed both by the start and by another step. An exclusion in one entry of a host list also holds when the list has other entries.
- A device whose name has a blank runs as that device; a group with a part of that name no longer runs instead.
- An input given as an empty text or an empty list reaches the run empty; the inventory's value no longer takes its place.
- A playbook that asks a question at its start (`vars_prompt`) is refused when nothing answers it, instead of running with the word None.
- A run whose inventory Ansible cannot read to its end does not start, and says which file and why. A run for a host the inventory does not have is not shown as passed, and names the host. **Run for Real** waits until the hosts of what you typed are read.
- Steps after an approval on one branch of a parallel wait for the decision and run once for each host, in AWX and in runs with approvals. They could run before it, twice, or never.
- A handler step after an approval runs when the step it listens to changed something before the approval.
- Versions such as 17.0, long IDs, dates, maps with number keys and empty outputs keep their exact value over an approval and from the launch dialog.
- A value that holds a secret is no longer replaced by `********` for the steps after an approval: if such a step reads it, the run stops before the approval and names the step, the output and the flow's secret inputs. Hosts and groups keep their names when a secret has the same text.
- When a role or task file includes a file or role that is missing, its hosts take the failed port, so a rollback runs and the run fails.
- A role's handlers run inside its step: a handler that fails sends the host to the failed port. When a role step loses all its hosts, hosts on other branches still get their later steps, and hosts that wait at an approval go on.
- **Max failures** counts a device that is lost inside a role or a task file, so the others roll back or stop as set.
- The always steps run for a host its role ended in a subflow with parallel branches.
- A step with an Inventory target no longer fails when a limit left out some of the target's hosts, or when one of the groups has no hosts.
- A disabled step ran when it shared YAML anchors with another step. A subflow that starts with a disabled step no longer stops the whole playbook from running.
- Steps that run once or in batches take the hosts in inventory order, not in the order the step before finished. Two steps with similar names (`x` and `x-target`) no longer mix up their hosts.
- Defaults of subflow inputs with backslashes, quotes or line breaks reach the devices as written. A default written `{{- x }}` no longer becomes minus x, and braces inside quoted text are allowed in a condition.
- `ios_config`, `nxos_config`, `eos_config`, `junos_config`, other network `*_config` modules and `net_put` find a relative `src` from the repository root, also with a variable after its folder (`configs/{{ inventory_hostname }}.cfg`).
- A script step on the controller no longer fails with "Broken pipe" when its script ends without reading its input.
- **Stop** also holds while a run is still being prepared: it does not start afterwards.
- Step, Continue and Retry answer the pause you saw. If the run waits at another by then, nothing is sent and a message says where.
- A double tap on **Approve…** or **Reject…** in the run panel no longer decides; the question names the run. An approval card no longer says a decision was sent when it was refused, or for another run.
- When the answer to a launch is lost, the designer no longer says that nothing started: it asks the server again without starting a second run, and shows the AWX job that may be yours.
- An unfinished AWX run is followed and stopped only on the AWX it was launched on.
- Two folders with the same name, or two people on one account, no longer share a copy on an SSH host.
- Runs with many hosts no longer slow the designer down while they go.
- Devices Ansible gave up on because of another device, and hosts a rolling subflow never reached, read stopped, not gone well.
- A failure a playbook rescues or clears itself no longer fails the device. A device that reboots and answers again is no longer unreachable; one that never answers is.
- A step with its own target names the device it failed on. A step that fails in a loop says which items failed and why. A host that a role ends itself (`end_host`, `end_play`) is reported by name.
- A check run no longer says "not changed" for commands and modules it skipped. Changes made by a playbook step are counted in its result.
- A host whose rollback or recovery check failed is counted as "recovery failed", not as "rolled back". A check inside the rollback no longer hides the note that nothing verifies the recovery.
- A run stopped by a fail limit no longer says that the hosts still in the step recovered. A run that Ansible stopped before the first step says so, and why.
- Two fields of a step changed one right after the other are both kept. The second could undo the first, so a task meant for one host ran on all.
- A text a field cannot take, such as a condition with braces, stays in the field with the reason. A title or note being typed on the canvas is not lost when it scrolls or zooms out of view.
- Dissolve Subflow keeps the values of its inputs, its Inventory target and become, and leaves the steps of a disabled subflow disabled. Steps pasted out of a subflow keep the Inventory target and become they had from it.
- Extract to Subflow and Dissolve keep the comments of the steps they move, and work on a step that ends with a comment. Extract no longer sends hosts of a step with an open failure port to another step's failure handler.
- Undo works again after grouping steps twice, and Redo puts steps back where they were.
- Update Expanded Role keeps where its inputs come from.
- Deleting the step behind all outputs of a subflow no longer leaves a flow that is not valid. A flow output can be added whether or not the flow has inputs. A dict input takes `{key: value}`.
- An edit stopped by a YAML anchor names the step and the line.
- Automatic layout of a flow with hundreds of steps takes about a second.
- Inputs that a role or template may read are not called unread. The notes after pasting or importing can be read whole, one per line.
- **File: Revert File** is no longer reported as a change made outside the designer.
- A slow regular expression in an AI assistant's replace no longer stops the tool server.
- Merging two versions of a flow keeps the comments, formatting and wires of both sides, also when one side grouped steps into a subflow or dissolved one. A wire or comment that has no place is asked about or named, never dropped.
- Merging two branches that had been merged into each other could drop one side's answer to an earlier conflict without a word. It is a conflict again. Open the repository once in the designer, or run Set Up Flow Merging, to renew a clone.
- Choosing Mine or Theirs keeps what you edited by hand meanwhile, or names it and asks first. Finish merge right after it no longer stages the other side, and a merge is not finished while the flow's YAML does not read.
- Two people who update the same shared subflow to the same version get one copy after a merge; two different versions are one conflict.
- After a merge, a step tested on one side and changed on the other is implemented again, and a merge that leaves a step reading a renamed value waits for you.
- Flow merging without Node.js merges the text with conflict markers instead of keeping only your version, and setup says when Node.js is missing. Set Up Flow Merging works when only a folder inside the repository is open, and does not replace a later driver with an older one.
- The Merge note goes when the merge is aborted or finished in git. A file with git conflict markers says so, with the line.
- Pull and Update say when your uncommitted changes conflict with the new commits, and Commit & Push does not send conflict marks.
- An imported play on hosts of its own treats each host as the playbook does: decisions, rescue, registered values, handlers and failures are per host, a host that failed in an earlier play is left out, and a play whose hosts are not in the run no longer fails the others.
- Import, paste and opening a role keep the text of shell, command, script and raw tasks as Ansible reads it: lines, comments, quotes and assignments. Text marked `!unsafe` stays text.
- Handlers another handler notifies run, and a handler flushed in a rescue still runs for the hosts that went well.
- Imported steps add up the environment and module defaults of the play, the blocks and the task, and keep the `timeout` of plays, blocks and roles. A role's condition is kept beside the file's own.
- Nested blocks without a name, or with the same name, no longer share their failure mark, and failed hosts in them still run the outer `always` steps. An `any_errors_fatal` window rolls back all hosts.
- File loops (`with_fileglob`, `with_first_found`), `include_vars` folders and lists of vars files find their files after an import. A pasted decision gets the play variables it reads.
- A pause with a time stays a pause, a role with dependencies stays whole, and `end_play` ends the play for all its hosts.
- AWX import: jobs that AWX runs as a check, with tags or from a later task come in switched off, with the reason. Variables, survey answers and limits are kept.
- Re-import from Source lists the differences it does not merge instead of saying "Up to date".
- A folder inventory reads its `.ini` files, as Ansible does, and follows the skip settings of `ansible.cfg`. Names written twice, host ranges, and hosts written with a port or in quotes are read as Ansible reads them.
- Variables files of names with dots (`host_vars/fw-01.example.com`) and in deeper folders are read and changed in place. A variables file Ansible does not use is named.
- Editing or deleting a variable written in several files changes the one you picked, and the value shown as used is the one Ansible uses.
- A range Ansible refuses, and a host or group name YAML reads as a number, a date or yes/no, is listed as an inventory problem. A file Ansible cannot read comes with the way out.
- Deleting a group keeps the groups in it and the comment of the next one, and a host that leaves a group keeps its address and other values. Setting a value beside a comment keeps both. Large inventories open faster.
- In a rebase, a Pull, or when changes come back from a stash, the Merge note called the other person's version "Mine". Mine is now always what you wrote. Where git cannot tell, both versions are named by commit, author and subject, and nothing is chosen for you.
- Finish merge waits until every place has a choice. Commit & Push, Pull, Update and dev runs refuse while a flow waits for a choice or git is in the middle of a merge or a rebase, and say what to do and which stash entry has your changes.
- The Inventory view and the Merge note come as soon as you trust the workspace, also for a flow that is open already.
- Linked folders, submodules and repositories inside the folder reach the SSH host, and so do file names with a leading dash, a tab or a line break. A copy that was changed, restored or deleted on the host is made new. A full disk on the host is named.
- **Stop** no longer lets a shell step on an SSH host go on to its next command. A run without Ansible's last event is no longer shown as passed.
- A step's path that begins with `../` and has a template works again, and Problems says when such a path leads nowhere.
- A script step gets its `environment` keyword as a template or a list too.
- Re-import from Source also lists step values that differ and steps the source no longer has.
- AWX import: a job gets the limit, tags, job type and variables of its node or workflow only when its template asks for them at launch, as in AWX.
- Moving a group in the inventory keeps the values its hosts have in a run, and a group cannot be put inside itself through another file. Renaming or deleting a group changes every inventory file that names it.
- A host or group that moves takes its comments along, or a message says which stayed.
- A flow template, a note or another file beside the inventory no longer stops a run as an inventory that cannot be read.
- A run that could not be started says why.
- **Security:** Evaluate, Watch, conditions of pause points and log messages of a debug run no longer read the environment or the files of the machine that runs Ansible. `'$NAME' | expandvars` with another filter behind it could show a credential of the run in plain text. The filters `expandvars`, `expanduser`, `fileglob` and `realpath` and the tests `file`, `directory`, `link`, `exists`, `same_file`, `mount` and `vaulted_file` are refused with the reason, also in a variable that uses one, and so is any other filter that reads a variable of the environment. The run itself uses them as before.
- **SSH host:** a run on an account whose shell prints a line at login (a greeting in `.bashrc`) ended only by Stop when a host failed or the connection broke. What a login shell prints no longer matters: not for how a run ended, nor for its events, the debugger's answers, the copy of the files, the module catalog and the check of the host.
- **SSH host:** a folder somebody moved or renamed in the copy on the host was not noticed, and runs went on without it and said "passed". Such a copy is made new now, like one with a changed or deleted file.
- **Merging flows:** where one side had upgraded the flow's format, the merge asked about the format only and lost every other change of the side not picked. The other side is now upgraded in the merge, and both sides' changes are merged step by step.
- **Runs:** after `ansible.cfg` changed (another branch, an edit), the run dialogs could name the hosts of the old one while the run changed those of the new one, and the run got the old paths of roles, plugins and collections. Hosts, paths and lenses now always follow the `ansible.cfg` a run started at that moment reads, in every environment.
- **Access lens:** a file added to or removed from `group_vars/` or `host_vars/` is seen without reloading the window.

## 1.3.1 — Unreachable hosts named so, refused launches not listed as runs, New Flow in its folder

### Fixed

- A debug run stopped where a host could not be reached says the host was unreachable at that step, not that it failed it: in the Run panel's **Debug** and **Hosts** sections, and in the run's output, whose pause line no longer shows an empty step name.
- A Debug run or **Launch in AWX** that is refused (the flow is debugged elsewhere, it has no AWX job template) no longer shows in Run mode as a local skeleton or real run: it reads **Debug run (not started)** or **AWX launch (not started)**, with the reason.
- **New Flow…** writes the flow into the opened folder's `flows/`, no longer into the folder above it, outside the workspace, when a flow file sits at the top of the opened folder or repository (seen in a repository inside another repository).

## 1.3.0 — Agents run and debug flows in check mode, and AWX on Ansible Automation Platform

### Added

- **Agents run and debug a flow in check mode:** five new AI tools let Copilot, Claude Code and the other agents check what a run would do, run the flow in check mode on your machine, pause where a host fails or before chosen steps, read a host's variables and evaluate expressions at a pause, and send Step, Continue, Retry or Stop. In VS Code a debug run an agent starts is a debug session you see and can drive. Real runs stay with you: steps with `check_mode: false`, production-looking hosts (unless `afd.ai.allowProductionHosts` is on) and flows that need a secret are refused; the vault password comes only from a file named in `afd.ai.vaultPasswordFile`. A run stops after 15 minutes (`afd.ai.runTimeout`), and VS Code and an agent never debug the same flow at once.
- For pages that embed the designer: an inventory as data (its sources and which can be changed, groups as a tree, hosts, variables with where each is written, read-only places with the reason, problems), and a batch of inventory changes planned on the files with the inventory tool's rules, so a page can show and change an inventory as the tool does. Vaulted values and values whose name looks like a secret are masked the same way.
- **Import AWX Workflow or Job Template** works with Ansible Automation Platform 2.5 and later: with `afd.awx.url` set to the platform's address, it finds the controller's API under `/api/controller/v2/`.
- For pages that embed the designer: the job and workflow templates of AWX or Ansible Automation Platform a page at a time (search, survey, schedule and step counts), each template's schedules as a cron line in its time zone or one run (a rule cron cannot say exactly, such as every second week or the second Tuesday, is reported, never guessed), and what a template runs with (inventory and credentials by name, limit, extra variables without the secret-looking ones, the execution environment's image), from AWX and from an export file alike.
- For pages that embed the designer: how each host of a run ended, in one word (changed, not changed, failed, unreachable, stopped, not reached), with the step where it went wrong, its first error (secrets masked, cut at 300 characters) and whether a rollback put it back as it was. Runs now record which hosts each step changed.
- For Ansible Flow Server's pages: a subflow's menu and its Details can offer **Save to Library…**, which asks the page to save the subflow as a flow of a library project; the subflow here can then become the library's copy, keeping its key, wires, steps and pause points (Ctrl+Z takes it back). It is disabled on a library copy and on a subflow with an error. VS Code does not show it.
- An AWX job or workflow still going when VS Code reloads (one waiting at an approval, say) is followed again when its flow opens in the designer, until it ends, and is then kept like any other run. When AWX cannot be reached, Run mode says so, with **Open in AWX**, and opening the flow again tries once more.

### Changed

- A run finds the collections in the repository's top `collections/` folder, after the paths `collections_path` in `ansible.cfg` gives, as it finds roles in `roles/`.
- The inventory tool's details of a host also list the variables written on its range's line, marked as such.

### Fixed

- In the Run and Debug dialogs, the **Vault password** field goes away when you change the targets to hosts with no vaulted values; Run is no longer refused for a vault password those hosts do not need.
- **Pause when a host is unreachable**, ticked in **Edit Pause Point…** before any debug session, is kept: the next debug session pauses where a host cannot be reached.
- Changing one failure checkbox in VS Code's Breakpoints view (**Host failed** or **Host unreachable**) changes only that one: the other keeps what **Edit Pause Point…** has, even while the Breakpoints view shows it as it was. Unticking and ticking **Host failed** there no longer turns off the pause where a host is unreachable.
- **Stop It** on a refused debug run frees the flow once the other run has stopped, also when that run's browser tab was closed; the stopped run is kept under **Run shown**.
- **Edit Pause Point…** no longer closes on a condition that cannot be a Jinja expression (`inventory_hostname ==`, an unclosed quote or bracket, two operators in a row, a lone `!`): it stays open and says what is wrong.
- The **Launch in AWX** confirmation no longer promises that AWX runs your commit when it is pushed: AWX's project may use another remote.
- An AWX job or workflow cancelled in AWX reads "Stopped" in the top bar, no longer "Run interrupted".
- The Run and Debug dialogs and the **Check on Server** confirmation no longer say check mode changes nothing: bound steps report what they would change, and steps set to run even in a check (`check_mode: false`) change hosts.
- The Run dialog's inventory line keeps naming the inventory as `ansible.cfg` does after **Change** and Escape, instead of an absolute path.
- **Switch Inventory** reads "The default of ansible.cfg".
- The inventory tool's details of a host or group name its variables files encrypted with ansible-vault.
- The inventory tool no longer shows agents a secret kept inside another value, such as `creds:` with a `password:` under it, a list of entries with a `token:`, a key under a secret name, or a vaulted value deep inside: the whole value reads "(hidden: a value in it looks like a secret)". Pages that embed the designer get it masked the same way.
- The value of a vaulted variable, or of a variable whose name looks like a secret (`db_password`, `api_token`), no longer shows in plain text when a task prints it or fails with it: failure messages, task output, the terminal, pause reasons, the kept runs, the canvas and what the AI tools answer now read `********` in its place, as the debugger's Variables already did.
- In a web page (Ansible Flow Server), the Debug dialog names F5 for Continue, the key of the page's debug toolbar, no longer F8.
- A step paused because its only host failed reads "1 host failed · paused", no longer "1 host failed · paused · 1 waiting"; the waiting count shows when more hosts wait than failed.
- When Retry is not offered at a failure pause, the run's terminal line offers "Continue or Stop", no longer "Retry, Continue or Stop".
- In a web page where the side panel is folded to leave the canvas room, right-clicking a step for its menu no longer opens the panel and shrinks the canvas.
- A debug run paused by **Step** before a step whose only point is **Log only, never pause** no longer says "at a pause point", and the Run panel's line on what Continue does no longer counts log points as pause points: they never pause.
- On the canvas, a step stopped after hosts could not be reached reads "4 hosts unreachable · stopped" (or "1 host failed, 2 unreachable · stopped"), no longer "4 hosts failed · stopped"; a running step counts unreachable hosts apart from failed ones too.
- The Run and Debug dialogs name the inventory the folder's `ansible.cfg` names ("Inventory: inventory.ini (from ansible.cfg)"), no longer Ansible's default `/etc/ansible/hosts`, which the run did not read.
- **Run shown** in Run mode lists a debug run as a debug run, not as a skeleton run, and with no run shown yet it reads "Pick a run to show" instead of "The run shown is not among the kept runs".
- An AWX job or workflow that ended is kept like a local run: after a reload, **Run shown** in Run mode lists it ("AWX job #161", "AWX workflow #162") and shows its view again, with the job, commit and **Open in AWX**. Before, Run mode said "No run of this flow yet".
- The notification at the end of an AWX workflow says "AWX workflow #162", no longer "AWX job #162".
- A parameter's **@** list opens under the field and moves the parameter's help line down, instead of covering it.
- After you pan or zoom the canvas, a selected step no longer ends up under the zoom controls when the canvas narrows (the side panel opening, the window getting smaller).
- A debug run stopped before its first step counts its hosts in the Run panel and in **Run shown** ("4 hosts"), no longer "0 hosts".
- A vaulted variable of a host the run does not target no longer makes every run need the vault password: the Run and Debug dialogs ask for it, and the agents' run tools want `afd.ai.vaultPasswordFile`, only when the targeted hosts' variables hold vault data.
- An agent's **Stop** at a pause waits for the run to end and answers with how it ended, no longer at once with the pause it ended; a run still ending reads "stopping", and Step or Continue are refused meanwhile. A failure that was not rescued is listed once in the first errors, no longer twice.
- The canvas's right-click menu fits a short window and scrolls, so **Delete**, **Run This Step** and the pause point items at its end can be reached with the bottom panel open.
- A host that could not be reached reads "1 unreachable" in the Run mode chip, the Run panel's status and **Run shown**, and "1 of 3 hosts unreachable" under **Failed steps**, as its step does, no longer "1 failed".
- Run mode after a reload, with a kept run listed under **Run shown**, says no run is shown and to pick one, no longer "No run of this flow yet".
- **Shared Subflow…** in the palette says on the canvas when no other flow has a subflow to share, instead of nothing.
- The **Inventory** view shows the variables a range line gives its hosts (`leaf-[01:03] site=lab-a`), and its title names the inventory as the run dialogs do ("inv/hosts.ini (from ansible.cfg)"), no longer by its full path.
- A debug run's Run panel says "Ran as a debug run: paused 2 times" (or "it did not pause"), no longer "Ran step by step: paused 0 times".
- The agents' run tools: a refused real run names the argument that asked for it (`check`), the check of part of a flow says what will run ("Runs "Say hello" alone; 2 steps before it do not run"), and the inventory tool names its variables folders plainly ("Variables folders: host_vars (no group_vars folder).").
- The run result chip in the top bar keeps its text readable when hovered.
- **Stop Run** (the top bar, the Command Palette) cancels an AWX job or workflow that is followed again after a reload, as it does one launched in this window. Before, it did nothing and the job kept running in AWX.
- When a flow is already debugged elsewhere, the refusal offers **Stop It**, which stops that run and frees the flow. In VS Code in a browser a closed tab keeps its paused run for a while, and Debug in the reopened tab was refused for up to an hour. The refusal names the run "a debug run in VS Code".
- The agents' run tools and inventory tool refuse an argument they do not know and name it (`conditon`, `wat_s`, `stop_on_entr`, `vars` on `add_host`, `name` instead of `key`), instead of dropping it and doing something else.
- At a pause, an agent's step list includes the step that ran just before the pause.
- The agents' check of a run lists a debug run in VS Code that holds the flow, instead of saying nothing is in the way.
- A run an agent stopped reads "stopped", no longer "ended with an error".
- The **Launch in AWX** confirmation asks you to push only when your commit is not pushed; a pushed commit reads "Commit: <sha>. Pushed to its upstream: AWX runs what its project's remote has."
- In a web page, the Debug dialog's **Pause before the first step** stays ticked when the flow has no pause points and says why, as the server's Launch page does: such a run pauses before the first step anyway.
- Escape in the **Add Node** title closes the list of suggestions first, keeping what you typed; a second Escape closes the dialog.
- At a failure pause the pause badge sits beside a step's problem mark instead of on top of it.
- The Run and Debug dialogs name the inventory once, no longer a second time as a full path.
- A refused Retry ends with a full stop, and **Shared Subflow…** mentions the server's library only when a server is set up.

## 1.2.0 — Debug a flow in VS Code, and the canvas inside a server's debugger

### Added

- **Debug a flow:** **Run ▾ › Debug…** (or a launch configuration of type `ansible-flow`, or F5 on a flow) runs the flow in VS Code's debugger. At each pause Call Stack has a thread per host, host name first; Variables shows the step's inputs, the host's variables, the flow data and the facts of the host picked, with secrets masked and the reason said; the Debug Console and Watch evaluate Jinja for that host (lookups are refused). Picking a frame shows its step on the canvas. Needs ansible-core 2.19 or later; local, container, WSL and SSH runs.
- **Pause where a host fails:** a debug run pauses where a host fails a step (the **Host failed** filter, on by default) or, if asked, where a host is unreachable. The canvas shows "Paused after Apply config: 1 of 4 hosts failed (attempt 1)" with each host's task and message, and **Retry**, **Continue** and **Stop**. Retry runs the step again on the failed hosts and says that changes on hosts are not undone; where it is not offered, the bar says why.
- **Edit Pause Point…** in a step's menu: always pause, pause when a condition holds (all hosts wait when any host matches), only after the step is reached N times, or log only (a message per host, in the Debug Console and the Run panel). Such points have a dot of their own. Pause points are also VS Code breakpoints, named `<flow>:<step>`, both ways; a breakpoint on a step's `key:` line in the flow file works too.
- For pages that hold the canvas with a debug toolbar of their own (Ansible Flow Server's debugger): the canvas leaves the Step, Continue, Retry and Stop buttons to the page, and the pause reason and waiting hosts too (no failure bar, no pause line in the bar, no step section in the Run panel while the run goes, and a pause opens nothing by itself), keeping its step badges; it tells the page which step is selected, shows a step the page asks for (opening its subflow), and marks the steps a host picked on the page went through and the one it is paused at.
- A page with a debug toolbar of its own can open the canvas's **Edit Pause Point…** dialog for a step, so its own list of pause points can offer Edit beside each one. Ansible Flow Server's pages can use it.
- A web page that shows the canvas can give it the page's own colours (light and dark themes; high contrast keeps its own), so the canvas looks part of the page instead of like VS Code. Ansible Flow Server's pages use it.
- On Ansible Flow Server's pages, an approval whose **Approvers** is empty says who will be asked ("Asks: change-board, Sam Reyes"), under the field and as its tooltip.

### Changed

- Quick Add lists a module or role by how well its name matches what is typed: a role typed in full (`push_baseline`) comes first, words match in any order (`baseline push`), and modules the catalog finds only by a part of a word come last.
- **Insert Shared Subflow…** is in the palette too, under **More node types** (it was only in the empty canvas's menu).
- In a web page, **Peek Code** is not offered: only VS Code can open the generated play beside the canvas, and in a page it did nothing.
- Read-only, a subflow's **Binding** tab says it is a subflow, with **Open Subflow**, instead of "Not bound to a module, role or playbook yet".
- The palette starts folded to its icons in a designer narrower than 1200 px (a server page at 1024 px), and folds when the window gets that narrow; it unfolds as before.
- With a step selected, the labels of its wires step back: the step names its ports beside them, and the wire labels lay over those names.
- Read-only, a step's **Data** rows show the type and **Required** or **Optional** as words, not as a select and a checkbox that did nothing; **Comes from** starts with where the value comes from, not with the step itself.
- **More actions** on a step names each item as it shows it (**Copy node**, **Widen the panel**), with the shortcut after it.
- The Run dialog's host list shows an example while empty, not the help line under it a second time.
- The merge of a flow names a conflicting field as the Properties panel does (**What it does**, **Binding**), not by its name in the file (`intent`, `impl`).

### Fixed

- In a web page, the first right-click on a step opens its menu (with **Add Pause Point**). It only selected the step and opened the side panel, and the menu came on the second right-click.
- A module's parameter table in **Binding › About** stays inside the side panel: a long name in a description wraps. It ran past the panel's edge.
- The **Step**, **Binding**, **Data** and **Behavior** tabs stay at the top of the side panel while a long tab (a module's docs) scrolls.
- The hover card of a step fits a canvas narrower than the card. It covered the side panel.
- In a run's side panel, a host that left a step through a fail port reads **failed** (or **unreachable**) when the run has no failure message for it. It read "ok".
- On a page with a debug toolbar of its own, the canvas names that toolbar's keys (F5 to continue, Shift+F5 to stop), not F8.
- In a web page, a canvas that the page makes narrower later (a debugger opening beside it) folds the run's side panel, as it does when it opens narrow. The panel had taken half the canvas's room.
- A step added between the last step and **Done** (or on any wire going down) is placed between them, and **Done** and the steps below move down to make room. It was put under **Done**, with its wires looping round it, and kept there when saved.
- A wire label no longer sits on the edge of a step, cut by it ("iled_hosts").
- A step bound to a network module (`cli_command`, `ios_config` and the like) on hosts the repository's inventory connects to with `ansible_connection: local` shows a warning, and reads specified, not implemented: the run would fail on every host with "Connection type local is not valid for this module".
- An assert on a name nothing sets (`that: ntp_status is defined`) is a warning, and the step reads specified: in an assert, `is defined` is the test, so it fails on every host. Elsewhere `is defined` still counts as a guard.
- **Find** `has:problems` lists steps with an error or a warning, not those with information only.
- The **@** list (Insert an input) names the **Data** tab, and says why it is empty when the step has no inputs and nothing before it gives a result.
- **More actions** closes with Escape while the focus is still on its button.
- The minimap stays in its corner while that corner is clear, instead of jumping between the corners as the view moves.
- In Run mode, a step without code says **TODO** on a run that ended or stopped before it too, as it does on a paused run.
- **Change** beside the inventory or the environment in the Debug dialog brings the Debug dialog back, with the inputs as typed and the tick as it was; it came back as the Run as Skeleton dialog with the inputs cleared.
- A debug run started from the Debug dialog with **Pause before the first step** not ticked runs on to the first pause point or failure; it always paused before the first step.
- **Pause before the first step** stays in view beside **Debug**; with the vault password field shown it sat under the dialog's buttons.
- The Run dialog names input types as the side panel does (text, host list, yes/no), not by their names in the file.
- One Undo takes back a change made in the designer, version bump included, and Redo works after it. The bump was made on save as a step of its own, so the first Undo took back only the bump and, with auto save, the next save bumped again and lost Redo.
- A flow that Git does not hold yet (new, or a copy) keeps its version until it is committed; every save of it moved the version up.
- A flow copied as a file (in the Explorer) shows a warning in Problems that it has the same ID as the original, and the key too if so, with the quick fix **Give This Flow New IDs**. Pause points, remembered inputs and run history follow a flow's ID, so the copy and the original shared them.
- At a pause where hosts failed a step, the top bar says so ("3 hosts failed Pre-checks (attempt 2)"), as the failure bar does; it said "Paused before Pre-checks".
- A run stopped at a failure pause shows the step as failed by its hosts ("3 hosts failed · stopped") and each host as having failed it; it read "stopped before".
- Host names in a step's Run tab stay on one line; "edge-rtr-01" broke at each dash.
- A wire's label is drawn over all the wires, so another wire running through it no longer strikes it through.
- While a run is paused, the Run panel's **Hosts** counts and names the hosts waiting; before the first step had ended it said "0 hosts".
- The pause point dot on a step takes clicks in a larger circle round it, so it is easy to hit.
- The debugger's Debug Console and Watch no longer give out a masked value through a filter: an expression that reads a masked value (vaulted, a credential's, a secret provider's, under a secret-looking name, or a no_log result) is masked whole, whatever it does with it (`reverse`, `list`, slices, `length`, `hash`, `==`), also through `hostvars[...]` and `vars[...]`. A pause point's condition that reads one is not checked, and a log message shows `********` for each part that reads one. Names starting with `_` are refused.
- A secret provider's or a credential's value under a secret-looking name (`ansible_password`) reads "masked: external secret" or "masked: credential", not "secret-looking name".
- After a `no_log` step, a host's name and values that hold it are no longer masked as "secret-looking name" for the rest of the debug run.
- A log-only pause point set on the canvas no longer pauses a debug run in VS Code: it writes its message per host, also into the run's output.
- After a Retry that fails again, every host still waits at the failure pause (in Call Stack, and "1 of 4 hosts failed (attempt 2)"), not only the retried one.
- Stop at a failure pause says "Stopped after" the step: its failed hosts stay failed there, and the others stopped after it, not before it.
- **Step Into** in a debug session steps as **Step Over** does, instead of a refusal; a pause after a hit count says "reached N times"; a value cut at 64 KB says so at the start of its line; an empty **Facts** says why; `[1 item]`, `{1 key}`.
- At a debug pause, **Step inputs** lists the step's own inputs, also those the flow data gives (`devices`), and no longer an internal value of the generator (`afd_repo_root`).
- Evaluate says what is wrong in plain words: "lookups are not allowed in Evaluate", "A bracket (() is not closed", "A quote (') is not closed", instead of Jinja's parser messages.
- Only the copy of a flow is flagged "a copy?" and offered **Give This Flow New IDs**: the file Git does not track yet, else the newer one. The original was flagged too, and the quick fix there would have given the committed flow new IDs.
- **Give This Flow New IDs** is no longer reported as a change made outside the designer ("The flow's key changed outside the designer").
- A new scenario has no Ansible result; one with the name of a deleted scenario showed that scenario's "Ansible: passed … · out of date". A renamed scenario keeps its own.
- The import notice counts every node Readiness counts, decisions too ("28 nodes (20 steps, 7 subflows, 1 decision)"); it said 27.
- A flow opened by an import while a tab of the same path was left from an earlier session (its file gone then) opens, instead of "The editor could not be opened because the file was not found" until the window was reloaded.
- The port names on an open subflow's boundary sit beside its dashed line, no longer struck through by it; and a step's failure port names (`failed_hosts`, `unreachable`) have room before a node laid out beside it, such as a Stopped end.
- The Undo and Redo notices name a step's fields as the side panel does ("changed Write marker file (Binding)", not "(impl)").
- At a failure pause where a host is unreachable, the step reads "1 host unreachable · paused", not "1 host failed".
- Stop at a failure pause of a debug run: the Run panel says "Stopped after" the step, each host "stopped after" it or "failed it, then stopped"; it said "stopped before".
- A debug run is named as one in the Run panel ("Local debug run (check mode)", "Debug run #2 (check mode) on Ansible Flow Server", status "paused, debugging"), not a skeleton run paused step by step; the line on what Continue does shows only while the run goes on, and at the only pause point says Continue runs to the end.
- The run in progress reads "This run, in progress" under **Run shown**, not "The run shown is not among the kept runs".
- The first Debug or Run dialog of a flow shows the **Vault password** field once the hosts typed reach vaulted values; it showed none, and the run then asked in an input box.
- A designer opened at a debug pause (from a launch.json session) opens in Run mode with the ring on the paused step, not in Design mode.
- With no inventory set, the Run dialog says "Ansible's default (/etc/ansible/hosts, unless an ansible.cfg names one)", not "the default of ansible.cfg".
- A failed host's task and message in a step's Run tab take a line of their own under the host, across the panel, instead of wrapping every ten characters in the Result column; where Retry is not offered the reason is no longer said twice.
- An approval step's **Approvers** help no longer says "whoever the runner lets approve" where the server names who an empty field asks; that line reads "Empty, so it asks: …", and the example names in the fields start with "e.g." so they do not read as values.
- Stop at a failure pause leaves the failed hosts failed at that step: they are no longer shown going on by the step's fail port (to a failed end), also after a Retry that failed again.
- A failure pause where Retry is not offered (a missing role, an include error) names each host's task and message, and says once, in plain words, why there is no Retry.
- The debugger's failure text reads "non-zero return code; rc=1", without ".;".
- Debug and step-by-step runs no longer print ansible-core's deprecation warnings about third-party strategy plugins and the templar's `environment` attribute.
- **Edit Pause Point…** shows **Pause when a host is unreachable** as the Breakpoints view's **Host unreachable** filter has it, once a debug session has started.
- **Step Out** says in the Debug Console that it is not there yet, and the run stays paused; it was a pop-up.
- In Call Stack, the frame of an unreachable host says "(unreachable)", not "(failed)".
- At a debug pause, **Host variables** no longer lists the values the generated code keeps for itself (`afd_failed_task`, `afd_inputs` and the like).
- In the Debug Console, an expression that is not finished ("A quote (') is not closed") is an error, not "Refused".
- `vars['db' ~ '_password']` is masked with that variable's own reason (`masked: vault` for a vaulted one), not "secret-looking name".
- A finished step's badge counts a host that could not be reached as unreachable ("3 hosts · 1 unreachable"), not as failed.

## 1.1.0 — Run step by step, with pause points

### Added

- **Run step by step:** **Run ▾ › Run Step by Step…** (or the **Step by step** tick in the Run dialog, for a check or a real run) runs the flow pausing before each step, in the local environment, a container, WSL or an SSH host. The canvas rings the step the run waits before, with a badge for the hosts waiting there, and the steps before show what they did. **Step** (F10) runs that step and pauses before the next, **Continue** (F5) runs on to the next pause point or the end, **Pause** (F6) pauses before the next step, **Stop** (Shift+F5) ends the run there: it ends as stopped, not failed, and the Run panel lists each host as stopped before that step. A pause nobody answers stops the run by itself after an hour, also with VS Code closed; the new setting `afd.run.stepTimeout` changes how long. Not for AWX.
- **Pause points:** **Add Pause Point** in a step's menu marks it with a dot; Continue pauses there. Pause points are kept for the workspace, not in the flow file.
- In Run mode, a dot at a step's corner (shown on hover) adds or takes away its pause point.
- On Ansible Flow Server's pages, the read-only canvas drives a step-by-step run too: Step, Continue, Pause and Stop in the top bar and the Run panel, **Add Pause Point** on a step's menu, and the keys **F10** (Step) and **F8** (Continue or Pause), since F5 reloads a web page.
- After Step or Continue the Run panel says which step runs ("Running Ping…"); a pause inside a subflow is named by its path ("Pre-checks › Read device status"); the paused step's Run tab lists the hosts waiting there.

### Fixed

- A step's time in a step-by-step run no longer counts the pause: it reads "ran 1 s, waited 31 s". A time near a whole minute no longer reads "6 min 60 s".
- "Stops by itself in 61 s" with a 60 s timeout.
- The terminal says a pause once in plain words ("Paused before Ping: 1 host waits for Step, Continue or Stop"), before the person answers.
- A subflow stopped at a step inside it reads stopped, not "not reached".
- A run whose host failed at a step with an open fail port no longer reads as passed when Ansible leaves that host out of the outcome play and ends with exit 0 (a role or an included task file that cannot be found): the host counts as failed, with where it stopped.
- The Run panel lists the steps of a run a rejection ended under "Not approved" ("1 of 1 host rejected"), not under "Failed steps".
- In Run mode, steps no longer show their status mark (a green check on a step waiting for approval read like a result); a step without code says **TODO** instead.
- A role in the `roles/` folder at the top of the repository is found by runs without an `ansible.cfg` naming it: an imported playbook's role there no longer fails with "the role was not found". Runs search it after the roles path the config gives.

### Changed

- Importing a playbook whose role is in another `roles/` folder says the two ways on: move it to `roles/` at the top of the project, or add its folder to `roles_path` in `ansible.cfg`.

## 1.0.3 — Undo no longer stops the canvas from moving steps

### Fixed

- Undo of a flow's first move or Tidy Up no longer leaves an empty `layout: {}` behind, and moving several steps into an empty layout works: in Ansible Flow Server's pages, every move after such an Undo was refused with "overlapping edits".

## 1.0.2 — Where a value comes from, wires side by side, and a canvas that tells what ran

### Added

- **The value a host had in a run:** a run records the value each step's inputs had for each host. In Run mode, **Details › Data** shows **In this run** under each input (the values with their hosts, or the value of the host picked in **For host**), and says when it differs from what the flow or the repository predicted. A variable's tooltip adds the run's value for the host picked, and the step's **Run** tab lists a host's input values from its row. Secrets are never recorded (`no_log` steps, vaulted values, secret-looking names and keys, the run's secret inputs): they show as not recorded. Long values are cut, and a run records 256 KB of values at most. The new setting `afd.run.recordInputs` (on by default) turns it off. Generated code has one more task per step with inputs, `[<key>] record inputs`, which never fails a run.
- **Where a value comes from, in the repository:** a variable's tooltip and an input's **Comes from** also list every place in the repository that sets the name: the inventory file, `group_vars/` and `host_vars/` beside the inventory and at the repository root, the `defaults`, `vars` and `argument_specs` of a role the step runs, and the `vars_files` and `include_vars` of a playbook or task file a step runs. Each shows its file and line (a click opens it in VS Code), its value (a template as written) and its precedence in words (role default, group_vars, host_vars, play var, role var, include_vars, ...). Pick a host in **Details › Data**, or select one in the Inventory view, and the one that wins for that host is marked; without a host it is marked only when it is the same for every host. A note says when an input, a role var or a role param wins over the repository's value, and a new finding (`input-hides-inventory`) points at an input whose default hides what the inventory sets. Vaulted and secret-looking values are never shown. `flow_describe` with `nodes` lists them too.
- **Where a value comes from:** hovering a variable in a step's parameters shows its chain, hop by hop: the step's input, a subflow's input, an output lifted from a step inside a subflow, a module's registered result with the field's description, a `set_fact` (its literal value, or its template and what that reads), a flow input with its default, a variable set outside the flow, or one of Ansible's own. **Details › Data** shows the same under an input as **Comes from**, the Data lens in its wires' tooltips, and `flow_describe` for the nodes asked about. A click on a hop selects that step. Secret values are never shown, and what only the run decides says so.
- The **Run** dialog lists the flow's errors, a few and then how many more, each a link that closes the dialog and shows the step.
- **Add as input** also fixes a step reading a fact that a step inside an earlier subflow sets: the step inside outputs it, each subflow on the way lifts it, and the reader takes it as an input. In the text editor the same fix is the warning's quick fix **Add … as an Input**, for every unknown variable it can fix (before, only for a `set_fact` just before).

### Changed

- On a page that only shows a flow (Ansible Flow Server's flow and run pages), **Details › Data** offers **For host** with the repository's hosts before any run has values, and a definition's file and line in **Where a value comes from** can be opened, where the page supports it.
- In VS Code, a step that reads a name the repository sets (group_vars, host_vars, the inventory, its role, a vars file) is no longer warned about as an unknown variable: the problem becomes information that says where the repository sets it, with **Add as input** still offered.
- Wires that would run along the same line, such as an `ok_hosts` wire beside a dashed `failed_hosts` wire, are drawn side by side a few pixels apart, each keeping its own turns, on the canvas (stepped and curved) and in the SVG and draw.io exports. Wires into the same port still join for their last stretch. A wire's label moves along its wire to a spot clear of other wires.
- The layout check (`flow_describe` with layout) also reports two wires on top of each other and a wire label on another wire, with a hint to fix them.
- A host that an approval's decision sends to a failed end says so in the run's output ("Rejected at … Ended at …", or "No decision in time at …"), instead of only naming the end.
- The folded side panel reads **Side panel** beside its icon.
- On a page where the step cannot be changed (a viewer, Run mode), its Title and **What it does** read as text, not as boxes to type in.
- The sample Firewall firmware upgrade's launch configuration is **Firewalls on localhost** (was Skeleton on localhost): it starts real runs too.
- In the **Run** dialog a true/false input is picked from **true**, **false** or **(not set)**, and, in Ansible Flow Server, each input says under it which steps read it, its default and what it wins over, as the launch form does.
- A task its `failed_when` condition failed says in the run why: "Its failed_when condition was true: <condition>", instead of Ansible's "Unknown error" or its generic message. A task with a message of its own keeps it.
- On Ansible Flow Server's pages, a run whose failing hosts were all sent to a failed end by an approval's rejection (or by nobody deciding in time) reads **rejected** (or **not decided in time**) in the Run panel's status and in the top bar, and its host lines leave step keys out and say "(outcome: rejected)".
- An approval's **Run** tab says why you do not decide it, when the server says (for example because you launched the run), before who decides it.

### Fixed

- A step's **Run** tab says "This run did not reach this node" for the run shown: it said "The last run" while an older run was open.
- **Tidy Up** leaves room for the notes tied to each step: a note no longer lands on another step (it could cover Start and the next step's title).
- **Fit View** shows the level as large as the canvas allows: on a narrow page a wide flow no longer comes out tiny below an empty band. A page opens the same way.
- A role's **Binding** no longer says "No argument_specs" while the role is not read yet, and **About** says when the role is not among the repository's roles instead of "Reading…" for ever.
- A step's header shows the same status as **Lifecycle** (specified while a required parameter is missing), and a step with errors has no green check.
- **Binding** says what check mode means in the host's words ("check run" in Ansible Flow Server).
- A note's dashed tie keeps off the ports shown on hover (unreachable, timeout) and their labels where the step's border allows.
- Labels of wires into one port no longer stack on their shared line: each moves along its own wire.
- A narrow tool bar wraps the key, version and **Add Scenarios** under the flow name instead of running them over the mode switch and cutting the name to nothing.
- A new note from the palette keeps its text field focused while the canvas catches up, so typing goes into the note.
- Notes under a run or a lens keep their text readable: the card fades, its words do not.
- The time of an approval's decision on its **Run** tab names its time zone.
- Where a step cannot be changed (a viewer, Run mode, a flow at a past commit), the rows of **Details › Data** open again to show **Comes from**, **Defined in the repository** and **In this run**, and are no longer dimmed. **Details** shows no controls that would only be refused there: no **Add input** or **Add output**, no Remove, **@**, **Add** or **Change role** in **Binding**, and an unbound step says it is not bound yet.
- A viewer is no longer offered **Mark … Tested** after a run, and a flow at a past commit no longer shows the **Start with a Step** card or takes **N**, Delete and the other editing keys.
- In a narrow side panel (Ansible Flow Server's run page), an input's row wraps instead of cutting its name, type and source to a few letters (where it comes from gets a line of its own), the **Details** tabs stay on one row, and the panel is up to 360 px wide where there is no palette. **For host** sits in the panel's padding, as the rows do.
- Values in **Where a value comes from** and **In this run** read `[edge]` and `{user: bob}`, without spaces inside the brackets.
- In Run mode, **For host** lists only the run's hosts (those that did not reach the step apart), not every host of the inventory. A host picked that did not reach the step says so, instead of "not recorded for this host".
- In Run mode, a variable's tooltip shows **In this run** without a host picked too: the values every host had, as **Details › Data** shows them. `inventory_hostname` shows each host's own name, and a flow input a step reads directly shows the value the run was given, where the host says it (Ansible Flow Server).
- A `{{ name }}` typed into a parameter becomes a chip once the field is left, so its tooltip says where the value comes from.
- A flow input a step reads directly is no longer said to be set by the repository in the binding's checklist: it comes from the flow inputs, and wins over what the repository sets. When the flow's value wins, **Defined in the repository** no longer stars one of the repository's as "highest here", and no longer asks to pick a host; a definition's kind is no longer said twice ("host_vars host_vars of …").
- The repository's variables include those written on a host range line of the inventory (`sw-edge-0[1:4] ansible_connection=local`) for each host of the range.
- Under each flow input, the launch form names every step that reads it, not three "and 1 more". A required input that no step reads says that a run must give it all the same.
- The Edge baseline sample's Push baseline writes the site into the AAA file (`site_name`, from the flow input `site`), and the sample's playbooks set `site` in `group_vars/edge.yml`, so **Where a value comes from** shows a repository definition that the flow input wins over.
- In the **Run** dialog a host list may be a JSON list (`["sw-edge-01", "sw-edge-02"]`); one that is not valid JSON is refused at its field instead of being run as a host name.
- A flow as a commit left it (History): the Changes lens says what it compares with (the version before the commit) instead of offering HEAD, a branch or a commit; the line over the canvas counts the notes, sections and text that changed instead of saying nothing changed beside a list of added notes; the Changes list names a step's place once; a wire between two added steps carries no "added" label (on a flow the commit added, every wire had one, over the port names). On a page that shows the commit itself (Ansible Flow Server), the canvas no longer repeats it in a banner of its own.
- A step's binding open in **Details** no longer writes its old parameters back over a change made to the step elsewhere (by someone else editing the same flow in Ansible Flow Server's pages, or in the file): what you did not change follows the step.
- In Run mode, the last step inside a subflow (a step whose port leaves the subflow) read "not reached" though its hosts ran it; its **Run** tab and **Last run** list them now. The run's routes name the steps on the way out of a subflow.
- While a run waits for approval, the Run panel's status says "waiting for approval", not "running", and steps the run has not got to read "not reached yet", not "waiting".
- The Run panel calls its run list **Run shown** (it lists the newest run too) and names the run's hosts after their count.
- A variable's tooltip near the right edge of the window (Details beside the canvas in Ansible Flow Server's pages) moves left to fit instead of shrinking to a narrow column.
- The Binding checklist says when the repository sets a name the step reads, instead of marking it missing.
- A note's dashed tie to its step reaches the step clear of its ports and the wires leaving them, on the canvas and in SVG exports; before, a note below a step met its ok port, and one beside it crossed the fail ports.
- A flow opened at a commit (History) shows no node palette: nothing can be added there, and a narrow window keeps the room for the canvas.
- The hover preview opens where it covers no other step when there is room for that.
- A long flow name is cut short in the top bar instead of pushing the mode and **Lens** to a second row.
- Closing a message above the canvas (an imported or sample flow's) no longer moves the steps on it.
- In Ansible Flow Server's pages, the **Keyboard Shortcuts** sheet says Undo takes back your own last edit, and lists both Redo keys (Ctrl+Y and Ctrl+Shift+Z).

## 1.0.1 — Flows in folders of repositories, History, and the canvas in the server's words

### Added

- A folder in the **Flows** pane has **New Flow Here…** (also its **+** button), **Commit & Push This Folder…** and **Pull**, in the repository that holds it. **New Flow** asks where the flow goes when there are several places, such as repositories inside the open folder; before, it always used the open folder's `flows/`.
- The sample projects name a launch configuration each (in `@ansible-flow/assets`), so a server project started from a sample runs at once.
- A folder opened above its repositories (two clones in a downloads folder) is noticed: the **Flows** pane names the repositories of flows in it, and **Open Repositories as Workspace Folders…** opens them, each with its server, pull and push.
- In a folder opened above its repositories, **Commit & Push**, **Pull** and **Set Up Git for the Server** work in the repository that holds the flow (from the pane's title they ask which), with that repository's own server; **History** lists each repository. Before, they said the folder is not a git repository.
- After **Connect**, **Get the Project's Flows** and the new folder of **Change Project**, git is checked against the server's certificate; when it refuses it, **Set Up Git for the Server** is offered at once, so Source Control can push too.
- **History**: the folder's commits in the **Ansible Flows** sidebar (who, when, the message, the files), with a filter; **…** › **History…** lists the commits of one flow. A flow opens as a commit left it, read-only, with what that commit changed in the **Changes** lens.

### Changed

- On a page of Ansible Flow Server, the Run tab of a flow that has no run yet says so, and only who may run it is told how, instead of being told to open one of its runs.
- An approval's **Approve…** and **Reject…** in the Run tab ask once more, keep your comment in sight and name the step the hosts go to; **Reject** needs a comment. Where the server says so, the tab names who may decide and lists the hosts waiting there.
- A decided approval's Run tab says the decision (rejected, timed out) for its hosts, not that they failed.
- Generated segment playbooks name the approval's task "wait for a decision" (not "in AWX"), and the check that ends a segment when nobody waits no longer reads "no host reached" while hosts wait.
- Sending a folder to a new server project asks its name first and makes the key from it (lower case, other characters as dashes), as the server's **Add project** does.
- The README and the extension's description introduce [Ansible Flow Server](https://github.com/ChistokhinSV/ansible-flow-server), which runs the same flows for a team.
- **Add Node** says "Adding…" while the new step is on its way, and is not sent twice.
- **Add Node**: when modules or roles are listed under the title, the first one is highlighted and Enter picks it, whatever the text; ↑ from the first row adds the step as typed. Changing the title after a pick lists matches again, with **Keep …** first, instead of keeping the old module silently.
- **Add Node** from the palette with nothing selected no longer ticks **Wire failed_hosts to Rollback**; the box names the new step's port.
- A step whose module lacks a required parameter, or whose role the project does not have (Ansible Flow Server says so), reads **specified** in Lifecycle, on the canvas and to screen readers, with what is missing, instead of implemented.
- While a dialog is open (**Run as Skeleton**, **Add Node** and the others), the page behind it is hidden from screen readers, so the dialog is what they read.
- An edit that waits more than 5 seconds is written to the **Ansible Flow** output with what it waits for, so a "Saving…" that stays can be traced.
- Embedded in a host that runs only saved flows (Ansible Flow Server's flow editor), the Run tab says runs use the saved flow, not AWX or the local environment.
- On a page of Ansible Flow Server the canvas tells a run in the server's words: **Run a Check** (not **Run as Skeleton**), "check run", "went well", "failed" and "stopped", no exit code, and the time of each earlier run with its time zone. VS Code keeps its own words.
- A stopped run's status in the Run tab is "stopped"; who stopped it, and where, is its **Why**.
- Host counts say "1 host" and "4 hosts" (the run status chip, the real-run question, the run notice), not "1 hosts" or "host(s)".
- A step's own Details list its problems without the step's name, shorter and with what to do. A name a step reads that is not one of its inputs has **Add as input**, which adds it from where the value is; when nothing in the flow sets it, the name is marked as set outside the flow, so the other steps that read it stop warning.
- In a step's Run tab, the second column is **Went to**, and a host with no wire on from the port it took reads "stopped here (no route)" (or "stopped here (failed, no route)").

### Fixed

- A step that reads a register no longer shows an error because a later step (or an earlier one) registers the same name, as a probe and a wait that reuse one register do in many playbooks. Only a step that registers it between the two still does.
- A canvas step reached with Tab shows a focus ring.
- The checkboxes of **Add Node** and the Flow panel's **Key** and **Owner** fields are named for screen readers.
- In a web page the canvas opens with the whole level in view down to 30% (notes on steps included), and a narrow designer opens with its side panel folded until a step is selected. A flow put in place of the one shown (a sample opened) is fitted again, and a new note is brought into view. The designer no longer scrolls as a whole when its folded palette is taller than the window.
- In a web page a click on a step no longer turns the mouse wheel into zoom: only a click on the empty canvas does, so a run's page scrolls after a step is selected.
- The open fail port question shows the step's name in full and wraps on a narrow canvas instead of ending in "…".
- In Run mode a step the run did not reach shows no status mark beside "not reached", and a wire no host took has no "0 hosts" label. Notes are dimmed only while a run is shown, and less than before.
- The zoom controls are shaded under the pointer like other icon buttons, not filled blue (on a phone a tapped one looked pressed). A failure pattern's name on two lines is left aligned in the palette.
- A run stopped on Ansible Flow Server marks the step it was stopped in (an approval it waited at too) as stopped, and the top bar says **Stopped** instead of "Run interrupted". The Run panel's list says how a server run that did not finish ended (stopped, failed, lost).
- In Run mode, a step where hosts failed no longer shows a green check as its status mark beside "1 failed".
- The canvas shows the whole level when it opens and after **Tidy Up**, and fits again when the canvas changes size (the side panel, a message above it) until you move the view; nodes no longer open under the zoom controls, and a new step is brought into view.
- In Ansible Flow Server's pages each page opens fitted: a zoom on one run's page no longer carries over to the next run or to the flow after Save. A page that only shows the flow lets the mouse wheel scroll the page until you click the canvas; Ctrl+wheel zooms.
- The open fail port question is one line; on a narrow canvas its quick answers fold into **Other Choices**. A narrow designer opens with the palette folded, the side panel takes at most 40% of the width, and a run shown by its page keeps the side panel folded until a step is selected.
- **Add Node**: typing a module's own name ("ping") highlights it and Enter picks it; picking a module keeps a title you typed, and a made-up title keeps a platform's capitals ("IOS config").
- A step bound to a module that lacks a required parameter shows a warning instead of the implemented check, and its **Lifecycle** names the parameter.
- A Note added on a step goes beside it, clear of its fail ports and their wires; the **+** of an open output sits past the port's label; a wire's label is no longer covered by another wire; the preview card opens past a step's port labels and stays inside the canvas.
- Wires are read out by the steps and ports they join, not by IDs, show a focus ring, and no longer come before the steps when tabbing.
- The Run panel names a run on Ansible Flow Server as one ("Skeleton run #5 on Ansible Flow Server"), not as a local run. A server run that is still going is listed under **Earlier runs** as running, not "did not finish".
- A step that ran for no host reads "not reached" on the canvas, not a green "0 hosts".
- On a run that waits for an approval on Ansible Flow Server or AWX, the approval shows how many hosts wait there, not "0 hosts".
- In a page that only shows a flow (Ansible Flow Server), **Open in Text Editor** works when the page supports it, and the Run panel no longer says "No run of this flow yet" beside the flow's runs, nor tells someone who may not run the flow to run it.
- In a page that only shows a flow, a step's **Lifecycle** shows where it stands, without the next step to take or **Mark Tested…**.
- **Connect to Server** from an open flow no longer fails with `spawn …rg.exe ENOENT` when the folder's git remote is not yet a server project.
- The **Edge baseline** sample runs: its steps use the roles the sample brings (Push baseline was an empty subflow bound to a role that did not exist). **Open Sample Flow…** now also copies the sample's roles, inventory and settings, never over files the folder already has.
- The server button in the **Flows** pane opens its menu again instead of "An unknown error occurred".
- In a folder that is the git copy of a server project, **Change Project** no longer leaves the Flows pane comparing with the other project and asking for a pull that changes nothing. The folder stays its project's; the project picked can be got into a new folder, opened in a new window.

## 1.0.0 — First stable release

The designer's first stable version, released with Ansible Flow Server 1.0: flows written by 1.x open and run in any 1.x designer and server.

### Changed

- **Release candidates:** from now on each version is tested by hand as a release candidate before it is released. A candidate's VSIX is on a GitHub pre-release, and its npm packages are on the `next` tag (`npm install @ansible-flow/core@next`); the Marketplace, Open VSX and npm's `latest` get only releases. See [RELEASING.md](RELEASING.md).

## 0.98.0 — The designer in a page

### Added

- **The designer in a web page** (`@ansible-flow/designer`): a page that shows the run itself, or knows the person may not launch or stop runs, says so with `embed` in `config`, and the canvas leaves out its run status, run buttons and run summary accordingly. See [Packages](docs/packages.md#a-viewer-show-and-run-change-nothing).

### Fixed

- **Read-only parameters:** where the Details cannot be changed (a run's view, a read-only flow), parameters that take inputs could still be typed into; they no longer take text.

## 0.97.2 — Full Docs on Galaxy

### Fixed

- **Full Docs** of a module outside ansible.builtin opens its page on Ansible Galaxy, which every published collection has; docs.ansible.com has only the collections of the Ansible package and showed "not found" for the others.

## 0.97.1 — Full Docs in a new tab

### Fixed

- **Full Docs** in a step's Binding opens in a new tab: on Ansible Flow Server's pages it opened inside the page and was blocked.

## 0.97.0 — Flow outputs

### Added

- **Flow outputs:** what a run gives back to whoever launched it (Ansible Flow Server, a flow that launched this one), per host. Add them under **Run outputs** in the Flow panel from a step's output, its result or a fact it sets; a run records them at its end, and its panel lists them under **Outputs**. They follow a renamed step or output; one taken before an approval is a warning, since a run carries only hosts past an approval. See [Data between steps](docs/guide/how-to/data-between-steps.md#what-a-run-gives-back-flow-outputs).

### Fixed

- **The side panel** starts at its top when another step is selected; it was left scrolled past the end of shorter Details and looked empty.

## 0.96.0 — Drop on a wire, the Data lens and subflows

### Fixed

- **Dropping a step on a wire** puts it there as the wire's + does: on a level laid out automatically, the steps after it make room.
- **An empty parameter field** gets the caret at its start, not after its placeholder.
- **The Data lens** shows a step that reads, with no input for it, a value an earlier subflow gives (a shared library subflow too) or a fact a step inside it sets, with a fix that adds the input where the subflow gives it.

## 0.95.0 — Git and the server's certificate

### Added

- **Set Up Git for the Server…:** git in the folder trusts the connected server's certificate (shown with its fingerprint first; for the server's address only), and can sign in with your token through git's credential helper, so Source Control and the terminal pull and push from a lab server with a self-signed certificate. Offered on a git error about an untrusted certificate. See [Ansible Flow Server](docs/guide/how-to/server.md#git-outside-the-designer-set-up-git-for-the-server).

### Fixed

- **Update and Show changes** on the canvas pull with the server's token and certificate setting, as Pull in the Flows pane does, instead of failing on a self-signed certificate.

## 0.94.0 — Commit, push and pull from the Flows pane

### Added

- **Commit, push and pull from the Flows pane:** Commit & Push… (a message, every change of the folder, the branch pushed) and Pull (the folder's own commits on top, changes not committed kept) in the pane's title; right-click a flow for Commit & Push This Flow… (with its generated playbook and scenarios), Duplicate Flow… (a copy with its own id and key) and Delete Flow (to the trash). To the connected Ansible Flow Server's git address, git gets the connection's token and certificate setting for that call only, so a lab server with a self-signed certificate works too. See [Commit, push and pull](docs/guide/how-to/server.md#commit-push-and-pull-from-the-flows-pane).

## 0.93.0 — Which flows are the server's

### Added

- **The Flows pane says which flows are the server's:** once connected to Ansible Flow Server, each flow is marked on server, changed here, newer on server or only here, and the project's flows this folder does not have are listed under **On the server, not here**; a note says when the server has commits to pull. Linking a folder that has flows of its own to an existing project warns that nothing is copied, and offers to make a new project from the folder instead. See [Which flows are the server's](docs/guide/how-to/server.md#which-flows-are-the-servers).

## 0.92.0 — Connecting brings the flows

### Added

- **Connecting to Ansible Flow Server brings the flows:** a folder without flows offers to get the flows of the project you pick (the folder becomes a git copy of the project); a connected folder without flows has **Get the Project's Flows** in the Flows pane. A folder with flows of its own can become a **new project on the server** instead (workspace, key and name, then the folder's history is sent; a folder that is not a git repository is made one first, asked). Once connected, the pane no longer offers Connect. See [Ansible Flow Server](docs/guide/how-to/server.md#connect).

## 0.91.0 — Connect to Ansible Flow Server, save launch configurations

### Added

- **Connect to Ansible Flow Server from the Flows pane:** a folder without flows offers it beside New Flow and Open Sample Flow, and the pane's title has a button for it. It asks for the address (checked first; a lab server with a self-signed certificate can turn verification off), an access token (checked, kept in SecretStorage) and the folder's project (found from the git remote when the folder came from the server, else picked from the server's workspaces). Once connected, the pane names the server and the project, and its server button opens Open in Browser, Change Project, Connect to a Different Server and Disconnect. See [Ansible Flow Server](docs/guide/how-to/server.md#connect).
- **Save as Launch Configuration** in the launch dialog, where the host offers it (Ansible Flow Server): the dialog's inputs, secret ones left out, kept as a new launch configuration on the server. The dialog stays open.

## 0.90.0 — A calmer Details pane

### Changed

- **A calmer Details pane:** a step has four tabs, Step, Binding, Data and Behavior (ports, failures and handlers, and how it runs); the header keeps the type and status, Peek Code and Help, with Open in Text Editor, Copy, Widen and Delete in a ⋯ menu; a step's problems are one line that opens to the list; labels are short with their explanation under the field; optional ports the step has not enabled are folded away.
- **Inputs as rows:** run inputs and a step's inputs and outputs are one row each (name, type, targets, where it comes from, required or its default); a row opens a small form with labelled fields (Name, Type, Required, Asked as, Default) and Remove, and **Add input** opens the same form with the name ready to type.
- **The binding saves as you go,** like every other field: a change is written a moment after the last one, as one undo step, and leaving the step saves it first. No more Save Binding and Discard.

### Fixed

- An optional parameter added on the Binding tab can be taken away again (×).

## 0.89.0 — Handlers, roles as subflows, the server's library

### Added

- **Shared subflows from the server's library:** with Ansible Flow Server set for the folder, Insert Shared Subflow… also lists the subflows of the server's library projects; a copy from the library is pinned to the library flow's version and commit, a newer version offers Update Shared Subflow, and a subflow the library no longer offers is a warning. See [Shared subflows](docs/guide/how-to/subflows.md#from-the-servers-library).
- **Handlers (notify and listen):** a step can be marked **Runs when notified** and other steps of its level notify it, by its key or a topic it listens to; it runs at its place, once, for the hosts a notifying step changed. Notify links show dashed on the canvas and a bell marks the handler. Imported playbook handlers become such steps. See [Handlers: notify and listen](docs/guide/how-to/handlers.md).
- **Expand a role into a subflow:** a step bound to a role becomes a subflow of the role's work in its place: a step per task file for a role split into files, else a copy of each task with the role's handlers as notify links and its defaults and vars as the subflow's inputs. **Collapse to Role Step** turns it back while it is unchanged, and a role that changed since offers **Update Expanded Role**. Agents use the `expand_role` and `collapse_role` ops. See [Roles in a flow](docs/guide/how-to/roles.md).

### Fixed

- An input of a subflow that nothing feeds now gives the steps that read it its default, unless the host's own variables set it.
- A template or file named in a role's task file is found in the role's `templates/` and `files/` folders on import.

## 0.88.0 — Curved wires, repository files in runs

### Added

- **Curved wires:** a button among the canvas's zoom controls switches wires between stepped (right angles, as before) and curved, and keeps the choice as the setting `afd.canvas.wireStyle`. See [Canvas basics](docs/guide/how-to/canvas-basics.md).
- **Tidy Up** has a button among the canvas's zoom controls too.
- **Runs find the repository's files:** a relative path in a step (a template's or a copy's source, a script, a vars file) is read from the repository root; your `library/` modules with their `module_utils/`, your `filter_plugins/`, `lookup_plugins/`, `test_plugins/` and `action_plugins/`, and `group_vars/` and `host_vars/` at the repository root are found by every run, though generated playbooks are in `flows/<key>/generated/`. A step whose file is not in the repository gets a warning. See [Files, templates and variables in the repository](docs/guide/how-to/repository-files.md).

## 0.87.0 — Server changes in VS Code, facts as data, sample projects

### Added

- **When someone changes the flow on the server:** a flow open in the designer, in a clone of an Ansible Flow Server project, follows the server's branch. A note over the canvas says who changed the flow there and how much, with **Show changes** (pull, then the Changes lens against the version you had), **Update** (pull) and **Dismiss**. The pull is fast-forward only and does nothing while the flow has changes you have not committed. See [Ansible Flow Server](docs/guide/how-to/server.md#when-someone-changes-the-flow-on-the-server).
- `@ansible-flow/assets` has the sample flows and sample projects (`samplesDir`, `samples/projects.json`): Hello, Edge baseline and Firewall upgrade laid out as projects, which Ansible Flow Server offers as a start for a new project.

### Fixed

- A fact set by an earlier `set_fact` step could not be found as a value: the **@** list did not offer it, the warning on the step reading it did not say where it comes from, and the Data lens showed nothing. Now the **@** list offers it ("fact set by Save var"), the warning names the step with a quick fix **Use … as an Input**, the Data lens draws the read as "(not declared)" with the same fix, and a step's Inputs have **Add from…** with everything that reaches the step. Each makes the fact an output of the step that sets it and an input of the step that reads it. See [Data between steps](docs/guide/how-to/data-between-steps.md).

## 0.86.0 — Flows merge in git by their steps

### Added

- **Flows merge in git by their steps:** **Set Up Flow Merging in Repository** installs a git merge driver (`.afd/afd-merge.js` and two lines in `.gitattributes`; other clones run one `git config` line). Changes the two sides made in different places come together on their own, even on neighbouring lines or when one side moved a step into a subflow, and the file keeps your comments. See [Merging flows in git](docs/guide/how-to/merging-flows.md).
  - A conflict (the same field changed twice, a step removed on one side and changed on the other, two wires on one output port) leaves a flow without `<<<<<<<` markers, with your version at each conflict.
  - Opening the flow shows a **Merge** note with **Mine** and **Theirs** for each conflict; the canvas follows each choice at once, and **Finish merge** marks the file as merged.
  - A file that is not a readable flow is merged as text, as git would.

### Fixed

- A fact, a role's or playbook's variable, or a parameter with no documented type typed as `[mc, python3]` was saved as the text `"[mc, python3]"`. It is now a list (and `{k: v}` a map), as YAML reads it; quote it, `"[mc, python3]"`, to keep it as text. A short list or map already in a flow shows on one line in the same way.

## 0.85.0 — Run on Ansible Flow Server, npm packages

### Added

- **Run on Server:** run a flow on [Ansible Flow Server](https://github.com/ChistokhinSV/ansible-flow-server) and follow it on the canvas. Set `afd.runner.url` and **Set Server Token**; the project is found from the repository's remote (or `afd.runner.project`), and the flow's launch configuration on the server is used. See [Ansible Flow Server](docs/guide/how-to/server.md).
  - The confirmation shows the commit the server runs and warns when your HEAD differs or you have uncommitted changes.
  - Check or real; Stop stops it on the server; approvals are decided from the canvas when the server allows you.
  - A server that speaks another API or does not read the flow's format is refused with the reason.
  - **Check My Work on Server** checks work you have not pushed yet, committed or not, as a dev run in check mode; your index and branches are not touched. See [Check your work before you push it](docs/guide/how-to/server.md#check-your-work-before-you-push-it).
- Approval nodes say who may decide them, who is told, and what they read: **Approvers**, **Notify** and **Message** in the node's Details, or `approval` in the flow file. Ansible Flow Server asks these people; in AWX the message becomes the approval's description. Changing who approves keeps the node tested. See [Approvals](docs/guide/how-to/approvals.md#who-decides).
- The collections a flow needs are worked out from its steps (every level, step and undo bindings), at least at the version a step chosen from the module catalog was made against; the project's `collections/requirements.yml` wins, and a step made against a version it does not allow is named. Agents see them in `flow_describe`; `@ansible-flow/core` has `flowCollections` and `mergeRequirements`. See [npm packages](docs/packages.md).
- `@ansible-flow/node` runs flows with approvals outside AWX: `runSegments` waits at each approval for a decision, and its step functions let a server wait between runs. See [npm packages](docs/packages.md#running-a-flow-with-approval-gates).
- Run mode shows approvals from any runner: waiting, then who decided, when, and their comment. Where the runner allows it, the node's Run tab has **Approve** and **Reject** with a comment.
- The extension's code is also published as npm packages, so other programs can read, check, generate and run flows the same way the extension does. See [npm packages for other hosts](docs/packages.md).
  - `@ansible-flow/core`: the flow model, commands, validation, code generation, run summaries and the designer's message protocol, for any JavaScript host.
  - `@ansible-flow/node`: layout, the probe client, the AWX client, the module catalog, SSH, and `runFlow`, the local run without VS Code.
  - `@ansible-flow/assets`: the Python probe, the run events callback and the JSON schemas.
  - `@ansible-flow/designer`: the designer for a web page. The page supplies a transport to its host and calls `mount()`; `viewer: true` shows and runs a flow without changing it.
- The packages carry the extension's version and are released with it. Before 1.0 any module may change; the guide lists the documented entry points.

### Changed

- A runner that waits for a person can send hosts that waited too long through the approval's `timeout` port. AWX workflows work as before: AWX cannot tell a timeout from a rejection.
- Local runs use `runFlow` from `@ansible-flow/node`. Run behaviour is unchanged.

### Fixed

- A run on `localhost` that is not in your inventory (Ansible's implicit localhost) counted no hosts: the run's host list and counts now include it.

## 0.84.0 — Inventory view: switches and editing

### Added

- **Switch Ansible Environment…** on the Inventory view's title: lists the environments your settings describe (a container image on this machine, each WSL distribution, the SSH host), marks the current one and offers **Set Up Another…**. A pick switches at once and keeps the other settings, so you can switch back. The view's title names the environment and the inventory. See [Switch between environments](docs/guide/how-to/runs-and-environments.md#switch-between-environments).
- **Switch Inventory…**: lists the inventories found in the repository (`hosts` or `inventory` at the root, `inventory/` and its files, each environment under `inventories/`), the `ansible.cfg` default, and **Browse…**. The pick sets the workspace's `afd.run.inventory`.
- The launch dialog shows "Runs in: … · Inventory: …", each with **Change**.
- Setting `afd.environment.sshImage`: the image used on an SSH host. When it is not set, `afd.environment.image` is still used there, so setups made with 0.83 keep working.
- The Inventory view and the inventory files stay linked. See [The Inventory view](docs/guide/how-to/runs-and-environments.md#the-inventory-view).
  - A click on a host, or **Open in Editor** on a host or a group, opens the line that defines it (YAML and INI). A host from a range (`sw[01:10]`) opens at the range.
  - The view lists the files the inventory is read from and their kind: YAML, INI, or dynamic (plugin or script, read-only).
  - Saving an inventory file, a file under `group_vars/` or `host_vars/`, or `ansible.cfg` refreshes the view.
  - **New Inventory…** creates an empty YAML inventory, makes it the workspace's inventory and opens it.
  - Lines Ansible cannot read in an inventory file (a host given its address as a value, a list where names belong, an INI word that is not `name=value`) are shown at the top of the view with the line and the correct form.
- Edit the inventory from the view:
  - Hosts and groups: **Add Host…** (with its address, `ansible_host`), **Add Group…** (title bar, top level), **Add Child Group…**, rename, **Move to Group…** for a host or a group (with its hosts, variables, child groups and comments), delete. **Set Address…** changes or clears a host's address.
  - Variables: a host or group lists its own variables and where each is defined (inventory file, `host_vars/`, `group_vars/`), with **Add Variable…**, **Edit Value…** and **Delete…**. Values are typed as YAML. A new variable goes to `host_vars/` or `group_vars/` when that folder exists, otherwise to the inventory file; you are asked when both hold variables.
  - Each change is a minimal edit of the YAML or INI file; comments, order and layout are kept. Moving a host moves its variables; renaming renames its variables file.
  - Not editable (opened as text): hosts from a range, dynamic sources, vault-encrypted values and files, YAML with anchors, the `all` and `ungrouped` groups, and files with unsaved changes.
- AI assistants: new `inventory` tool (Copilot `#inventory`, and the MCP server). See [AI assistants](docs/guide/how-to/ai-assistants.md#the-inventory).
  - `list`: the inventory's files, groups and hosts as written, and a host's or group's variables with where each is defined, plus the lines Ansible cannot read.
  - `edit`: ops applied all or nothing: `add_host`, `remove_host`, `rename_host`, `move_host`, `add_group`, `remove_group`, `rename_group`, `move_group`, `set_var`, `remove_var`, with the same rules as the Inventory view.
  - Vault-encrypted values, and values of variables whose names contain `password`, `passwd`, `secret`, `token` or `key`, are not shown.
  - Copilot asks before a change and lists each op without values. The MCP server reads and writes inside the repository only.

### Changed

- `afd.environment.image` applies to containers on this machine only.
- Environment and inventory switches write the workspace settings.
- Uninstall feedback: a notification at uninstall asks whether you want to say why; the form opens only from **Tell Us Why**. The browser no longer opens a page at the next restart. `afd.feedback.prompt` still turns both prompts off.

## 0.83.2

### Fixed

- `flow_scenarios` `verify` through the MCP server failed with "Set afd.environment.sshHost" in an SSH environment. The server now reads `afd.environment.sshHost` and `sshDir` from your user settings, and from the workspace's with `AFD_MCP_WORKSPACE_ENVIRONMENT=1`. See [Scenario tests](docs/guide/how-to/scenario-tests.md).

## 0.83.1

### Fixed

- **Set Up Ansible Environment…**: choosing an SSH host that has Ansible on its PATH no longer runs the image from your user settings on that host; the setup writes an empty image for the workspace. A host without Ansible is offered your image before the public one.
- Choosing Docker, Podman or a WSL distribution in a workspace that has an SSH host now writes the workspace settings. Before, the workspace settings hid the change and runs kept using the SSH host.
- The setup message shows the actual folder on the host (`~/.afd/<workspace>`).

## 0.83.0 — Remote Linux host over SSH

### Added

- SSH environment: `afd.environment.kind: ssh` with `afd.environment.sshHost` runs Ansible on a remote Linux host while the repository stays on your machine. **Set Up Ansible Environment…** offers it, lists the hosts of your SSH config and checks the host. See [A remote Linux host over SSH](docs/guide/how-to/runs-and-environments.md#a-remote-linux-host-over-ssh).
  - Before each run the repository is copied to the host as it is on disk (tracked files, and untracked files `.gitignore` does not exclude), so uncommitted work runs. After the first copy only changes are sent.
  - Runs with the host's `ansible-playbook`, or in an execution environment image with the host's Docker or Podman (`afd.environment.image`).
  - Supports skeleton and real runs with live results on the canvas, Stop Run, the launch dialog's host counts, lenses, the module catalog, partial runs and scenario verification.
  - Uses your SSH config, keys or agent; no password is asked for or stored. The vault password and secret inputs are sent on the connection's input, never as arguments.
  - Requires `ssh` and `tar` on this machine (included in Windows 10 1803 and later). One environment per workspace. The command-line scenario runner has no SSH option.
- **Copy a File to the SSH Host…**: copies one file (for example a vault password file) to the host, readable only by the account.

### Fixed

- Code mode again reports a role task file that only the role's `main` includes as "task not in design" when no step runs `main`. A file included by a step's own task file still counts as covered.

## 0.82.0 — Faster flow editing

### Added

- A **+** under a step whose main output is open opens Quick Add wired from that output. A hovered or selected wire shows a **+** that adds a step on it. See [Add, wire, move, delete](docs/guide/how-to/canvas-basics.md#add-wire-move-delete).
- Quick Add's Title field suggests matching step types, catalog modules and roles as you type, and the flow's modules while empty; a pick adds a step bound to it. Double-click on empty canvas opens Quick Add there.
- Drag either end of a wire to another node or port; release it on empty canvas to disconnect.
- Drag a step that stands free of any path onto a wire to insert it.
- Deleting a step reconnects its incoming wire to where the step led, when there is one answer, in the same undo step. Shift+Delete leaves the gap. **Detach from Path** takes steps out of their path and keeps them.
- Steps show the count of their errors and warnings; a click opens the first one in Details. A subflow counts the problems of its steps.
- F2, or a double-click on a title, renames a step in place.
- Ctrl+↓ and Ctrl+↑ follow a wire to the next or previous step; **Select Upstream** and **Select Downstream** select the whole path; Shift+2 zooms to the selection.
- Undo and redo show a message naming the change ("Undid: removed Validate, added 1 wire").
- A flow open as text has an Outline and breadcrumbs. Selecting a symbol or a problem in the text shows its node on the canvas.
- **Dissolve Subflow** moves a subflow's steps up to its level, where the subflow stood. See [Subflows](docs/guide/how-to/subflows.md).
- **Disable** (D) switches a step off and keeps it: hosts pass straight to the next step, no code is generated for it, and scenarios simulate the same. A decision with both branches wired cannot be disabled; a step reading a disabled step's output gets a warning. AI assistants use `update_node` with `disabled: true`; Find has `has:disabled`.
- Expand a subflow in place: an arrow on a subflow node shows its inner steps and wires on the current level, for reading only. `afd.canvas.expandSubflows` (on by default) removes the arrow.
- **Run from Here (Skeleton)** and **Run This Step (Skeleton)** on a top-level step run a trimmed copy of the flow; the flow's own code is not changed. A step reading a step left out runs as its stub, and the Run panel says which. See [Runs](docs/guide/how-to/runs-and-environments.md).
- The Run panel lists the local runs kept for the flow; pick one to show it on the canvas with each host's output. A run of an earlier flow version is marked.

## 0.81.0 — Jinja in fields

### Added

- Jinja colouring, in the theme's colours, in parameter values, list items, variables and facts, the Timing fields, Task keywords, and a decision's Condition and Until. See [Jinja in fields](docs/guide/how-to/binding-and-catalog.md#jinja-in-fields).
- Completion inside `{{ }}`, `{% %}` and bare tests: the step's and Ansible's variables (`inventory_hostname`, `hostvars`…), functions (`now()`, `lookup()`…), filters after `|`, tests after `is`, fields after `.` (a result's fields, string methods, `strftime` with ready formats), date codes inside `strftime('` and lookups inside `lookup('`. Filters, tests and lookups of the collections in the catalog are included. Ctrl+Space opens the list anywhere; Enter or Tab inserts, Ctrl+Z undoes.
- Inline help: the selected entry's signature and description, a live preview of date formats (`'%Y%m%d_%H%M%S'` → `20261112_101530`), argument hints inside a call, and hover help.
- Condition, Until, `assert` `that` and `debug` `var` complete as tests; `@` inserts a name without braces. Picking a variable that is not yet a step input adds it as one.
- `set_fact` lists its facts under **Facts**, one row each; lists and dicts are edited as YAML.

### Changed

- Smaller designer script.

### Fixed

- Typing `!` in a parameter field fitted the canvas (Shift+1), so `!=` could not be typed.
- The YAML box ended a string at `''` or `\"` and coloured the rest wrongly.
- `set_fact` with module docs loaded hid the facts, asked for `key_value` and reported each fact as an unknown parameter.

## 0.80.0 — Agents group long chains into subflows

### Added

- When a `flow_edit` batch grows a level past 8 steps (start and end not counted), the answer names the level and its steps in run order and suggests `extract_subflow`. Only edits that add steps to that level get the hint; it is not a problem and does not show on the canvas.

### Changed

- The skill, the MCP server's instructions and the Copilot instructions tell agents to put steps of one purpose (pre-checks, backup, change, verify, rollback) in a subflow instead of one long chain. The import guidance follows the same rule.

## 0.79.0 — Agents annotate flows

### Added

- `annotate` takes `around: [step keys]` and draws a section sized to hold those steps and their notes, as **Add Section Around** does.

### Changed

- Agent guidance says when to annotate: a note on a step for a reason you gave that the flow cannot show (a limit, why steps run in this order, a manual step, a runbook link), and a section around steps of one level that belong together but are not a subflow. On a format 1 flow, agents annotate only when asked. The [Notes, sections and text](docs/guide/how-to/annotations.md) page has a new AI assistants section.
- The README states that the feedback form page counts how often it is opened (page, version and editor; no cookie, no address; deleted after 400 days). The extension sends nothing itself.

## 0.78.0 — Checks and agent tools

### Added

- Warning `input-shadowed`: another step sets an input's name after its `from:` step, so the step reads that value instead.
- `accept` and `unaccept` take a list in `at`, with one reason.

### Changed

- Checks follow Ansible for variables set twice: a step that sets an input's own name (`set_fact` or `register`) counts as setting the input. A value created on one branch, with a default set on every path before it, no longer warns "may be undefined". Accepts made unnecessary by this show as stale.
- An open fail port on a step with `ignore_errors: true` or `failed_when: false` is info, not a warning.
- An imported playbook of several plays is named after the play with the most tasks.
- `flow_describe` with `layout: true` gives the layout check total near the top.

### Fixed

- The flow tools ignored `flow` as the name of the flow file (the name `source_outline` uses) and failed with two flows in the workspace. `flow` now works wherever `path` does.

## 0.77.0 — Feedback

### Added

- **Send Feedback…** (Command Palette and the designer's **…** menu) opens a short form in the browser. **Report a Problem…** opens a GitHub issue, with forms for a bug report or an idea.
- One notice after a week of use (three days with a flow in the designer, seven since the first) asks for a rating or a few words. **Not Now** asks once more later; **Don't Ask Again** ends it. It never shows together with another notice.
- After an uninstall, the next VS Code restart opens a short "why did you leave?" page once; not after **Don't Ask Again**, on a remote server or in CI.
- `afd.feedback.prompt` (default on) turns off the notice and the uninstall page. The README's "Feedback and privacy" section explains what happens to an answer. The extension sends no telemetry.

## 0.76.0 — Playbook import, checks and AI tools for large flows

### Added

- `flow.external_vars` lists variables set outside the flow at run time (AWX or Kestra extra vars, the inventory, a caller); steps read them without an input.
- Host facts `afd_failed_result`, `afd_failed_task` and `afd_failed_node` keep a failure, so a step on `failed_hosts` can report it. Imported rescue steps read them.
- `{{ afd_repo_root }}`, the repository root set by generated plays. A shared task file can write paths as `{{ afd_repo_root | default(playbook_dir) }}/…` to work from both the playbook and the flow; the import notes each file that needs this.
- Warning `binding-playbook-dir`: `playbook_dir` left in a binding.
- Named subflow exits (such as `dry_run_done`): each is a port on the subflow node, wired like `ok_hosts`. Extract into Subflow creates one when the selection leaves for two places. An end node inside a subflow ends the host's run.
- AI tools for large flows:
  - Every answer stays under 40,000 characters and comes in pages.
  - `flow_validate`: `summary: true`, filters by code, node and severity, the exact accept key after each warning, and whether `generated/` is current.
  - `flow_describe`: `nodes`, `detail: brief` and `only_problems`.
  - `source_outline`: ranges such as `#3,#9` or `#25-#37`, or `full: true`.
  - New ops: `rename` (several keys), `replace_text` (find and replace in bindings), `dissolve_subflow`, `regenerate` (rewrite `generated/` after an outside edit).
- **Show AI Integration Diagnostics** shows which server file each agent's registration starts, and whether it exists.

### Changed

- Import and the outline write every path next to the playbook, including script paths inside commands, from `{{ afd_repo_root }}`.
- An `include_tasks` in a loop, or of a file that includes itself, imports as one step bound to `include_tasks` with its vars, loop and when; its code keeps only the keywords Ansible allows on an include.
- Imported names are more readable: keys are cut at a word boundary, `{{ var }}` in a title reads `<var>`, the intent no longer repeats the title, and a one-task file becomes that step, titled by the include. Include vars stay only on the steps that read them.
- Flows imported earlier are offered updates for many steps on their next re-import.
- "May be undefined" accepts guards: a read behind an `is defined` test (in the step's `when` or a decision before it), or an input marked `optional: true`. The suggested fix no longer says "give it a default".
- A variable read only with `| default` or `is defined` is info, not a warning.
- `check:<code>` without a subject accepts every warning of that code on the step. An accept that matches no warning is refused; one that stops matching is flagged `stale-decision`.
- `flow_import` answers are much shorter (about 6,000 to 13,000 characters).
- Deleting a step removes subflow outputs that lifted it and clears `from:` of inputs that read it, with a note for each.
- Renaming an input also rewrites the step's keywords (`when`, `loop`) and a decision's condition.
- The import prompt and the skill suggest importing a playbook of more than about 40 tasks first and restructuring it.
- Auto layout uses the canvas's ports: decision labels no longer overlap, steps fed by `failed_hosts` stand right of the column they handle, and simple chains form one column.
- The AI layout check and `tidy_up` use `afd.canvas.direction`; the MCP server reads it from the workspace settings, then the user's.
- The MCP server's copy is replaced in one step at every start and includes the Ansible probe needed for scenario verification.
- The MCP server writes startup errors to its log and to `AFD_MCP_TRACE`.

### Fixed

- Generated playbooks run from `generated/`, so `{{ playbook_dir }}` pointed there and scripts next to the original playbook were not found.
- A rescue step reported "unknown error": Ansible's `ansible_failed_result` was gone by then.
- block/rescue/always imported the always steps twice, giving a fresh import errors and no generated code. Hosts that failed now run the always steps and then fail, as in Ansible.
- `meta: end_play` imported as a step that let hosts through; it is now an end node after a decision on its `when`.
- A node input's default now reaches the generated code.
- False unknown-variable warnings: `x is not skipped` reads only `x`; names a template sets itself (`{% set %}`, `{% for %}`) are not reads; a `set_fact` building its own value over a loop is fine; AWX `awx_*` and `tower_*` variables are known.
- An accept with a wrong key was saved and hid nothing.
- Agents set up before 0.69.1 could not start the flow tools (CONNECTION_CLOSED). At start the extension finds registrations of a server that no longer exists and offers to repair them.

## 0.75.0 — Agents in Cursor, Kiro, Antigravity IDE and Devin Desktop

### Added

- The built-in agents of Cursor, Kiro, Antigravity IDE and Devin Desktop (Windsurf) can design and change flows. These editors install the extension from [Open VSX](https://open-vsx.org/extension/chistokhinsv/ansible-flow-designer).
  - Cursor: the flow tools are registered through Cursor's extension API at each start, for the open folders. Nothing is written. The agent lists them as `extension-ansible-flow`.
  - Kiro, Antigravity IDE and Devin Desktop: the first time the designer shows a flow with a step, one notice offers to give the agent the flow tools and the `ansible-flow` skill, naming the files it writes. After **Set Up** they are kept up to date at each start. `afd.ai.hostIntegration` turns this off.
- **Set Up AI Assistants** supports Kiro, Antigravity IDE and Devin Desktop.
- **Show AI Integration Diagnostics**: reports how this editor and its agent can reach the flow tools (editor and runtime, how the MCP server would start, the agent APIs offered) and lists the MCP servers and skills each agent is configured with. Read-only; MCP entries are listed by name only.
- MCP server: `AFD_MCP_TRACE=<file>` logs starts, the client's name and roots, tool listings and calls (names only); `AFD_MCP_ROOTS` sets the folders to work in when the agent sends none.

### Changed

- Requires VS Code 1.94 or later (was 1.140). The module catalog needs 1.101 or later; in older editors it is turned off with a reason and binding checks have no catalog facts. Copilot's flow tools need 1.95 or later.
- Updating an MCP entry changes only its command, arguments and environment; other settings (such as Kiro's `autoApprove` and `disabled`) are kept. A skill copy written by a newer extension version is left alone.

### Fixed

- The MCP server searched the whole home folder when an editor started it without a folder (Cursor's global servers): `flow_list` took about 20 seconds and listed flows of other projects. It now answers "No folder to work in", and Cursor's entry from Set Up passes `${workspaceFolder}`.
- In editors that keep a file loaded after its designer closes, changes made while the flow was closed were marked as outside edits made just now, and old marks came back.

## 0.74.4 — Fixes and hardening

### Changed

- Faster editing of large flows: deleting 400 steps at once takes under a third of a second (was 14 seconds). Pasting many steps, Tidy Up, data-reference checks and exporting images of every level are faster too.
- Changing `afd.canvas.direction` redraws open designers at once.
- The version bump on save waits only briefly for Git, so a slow Git no longer makes VS Code drop it.
- Module catalog: a JSON file that is not a catalog dump is skipped; indexing stops after 5 minutes or when the window closes; a search uses its first 30 words.
- Copilot's scenario tool: **List** and **Check** no longer ask for confirmation; **Add**, **Update** and **Delete** say they change the scenarios file; **Verify** says it runs `ansible-playbook`.
- MCP errors show paths relative to the workspace, and the home folder as `~`.
- `afd-scenarios --junit` writes one XML document with a single `<testsuites>` root for several flows, without terminal colour codes.
- **Upgrade Flow Format** names the nodes that lose a manual tested mark.

### Security

- An `http://` AWX address is refused before the token is sent. Set `afd.awx.allowHttp` for a lab AWX without TLS; `localhost` needs no setting.
- `afd.awx.verifyTls` and `afd.awx.allowHttp` are read from user settings only. If you turned `verifyTls` off in a workspace, set it in your user settings. Turning it off shows a warning once per session.
- AWX requests have a time limit for the whole response, answers over 64 MB are not read, and paging that loops stops.
- The `afd-ee` image checks SSH host keys (set `host_key_checking = False` in your own `ansible.cfg` for a lab). Its base image and collections are pinned (ansible.netcommon 8.7.1, ansible.utils 6.1.1, cisco.ios 11.6.0). AWX runs are not affected.
- Designer messages are validated: **Open Code** opens files in the workspace folder (or a file the last code scan named), **Compare with** reads only listed versions, and the module docs lookup takes plugin names only.
- Scenarios run on this machine only: host and group names must be one inventory word, and scenario inputs cannot set `ansible_*` variables.
- Scenario run folders are private to you with `--python` and `--wsl`; with an image, others can read but not write them.

### Fixed

- Generate Code on save reports a failure in the status bar and the log; the result is shown after **Overwrite** too.
- Code mode runs a sync requested during another sync after it ends.
- Flow files opened from a Git diff or the Timeline no longer get a designer session, problems and layout.
- Resizing the side panel ends when the mouse button is released outside the designer.
- A step added and then removed by outside edits no longer counts as "1 step removed".
- draw.io and SVG exports leave out control characters XML does not allow; tabs and line breaks in labels are kept. Flow text with U+2028, U+2029, NEL or another control character is written quoted and escaped.
- A malformed scenarios file is reported as a problem instead of crashing. The command line ends with one line and exit code 2 for an unreadable flow file or a missing path. A flow file with too many YAML aliases is reported as unreadable.
- Input, output and register names Ansible cannot use (such as `retry-count`, or keywords like `in`, `not`, `true`, `class`) are problems on hand-written and AI-written flows too, and in the schema.
- Become user set without Become is generated into the play and applies when `ansible.cfg` or the inventory turns become on. Upgraded steps ran as root there. Become set to false turns both off.
- Removing several items from a flow-style `[a, b, c]` list in one edit failed with "overlapping edits".

## 0.74.3 — Fixes and hardening

### Changed

- Faster start: the workspace is scanned for flows once at start-up, skipping `node_modules` and `.git`; after a save only that flow is read again.

### Security

- Secret inputs and the vault password: their temporary files are removed however the run ends; their variables are unset once written, so `ansible-playbook` and what it starts never see them.
- Run events never contain secrets: the event callback removes the values as it writes, including parts of list or dict secrets and the vault password.
- A flow key that is not a lowercase slug, or an ID that is not a ULID, never names a file or folder; such a flow cannot write scenarios, run folders, run history or generated code until fixed (or Complete IDs is run).
- The module catalog leaves out a collection whose name or version would place its dump outside the cache.
- **Create Role** (Code mode) is offered only for a name that makes one folder under `roles/`.
- Import does not read `include_tasks`, `vars_files`, role names or AWX playbook paths that lead outside the workspace folder (through `..` or a link), and reads files up to 2 MB.
- The AI tools resolve links before writing a new file or an export, so a linked folder cannot lead outside the workspace; an export onto an existing link is refused.
- AWX in Restricted Mode: **Set Up AWX Template** and launching need a trusted workspace; importing still works. Set Up asks before attaching credentials the flow names and before changing a template of the same name that runs another playbook.

### Fixed

- A step title with `{{ }}` (such as "Install {{ item }}") stopped the run with "Error processing keyword 'name'". Titles, intents and reasons now show exactly as typed.
- Renaming a step inside a subflow, or its output, now updates the subflow output that lifts it.
- A new or renamed key that would make an existing `from:` read a different step is refused; a generated key gets a number.
- `max_fail_percentage` on a step inside a subflow counted hosts earlier steps had failed. The simulator counts the same way now.
- Decision conditions: `{{ x == 1 }}` works; `{{ x }} == 1` is a problem that explains the fix; spaces inside quoted strings are kept.
- A YAML alias inside what it names is refused instead of hanging the designer.
- Re-import keeps the order of several new consecutive tasks.
- `include_tasks` imports as Ansible runs it: its `when` becomes a decision before the file's subflow, its tags no longer reach the tasks inside, and its `apply:` does.
- Scenario simulation: a host pattern of only `!` or `&` terms starts from every host; a pattern naming `localhost` or `127.0.0.1` without an inventory entry asks for a check in Ansible.
- Code mode: a step bound to a collection role is no longer "role missing"; a role task file included by another covered file is no longer "task not in design".
- "Saving…" could stay forever: a failed designer action now returns its error, and an unanswered one ends after 2 minutes.
- Fast edits could be lost: designer commands run in order, and holding Delete or Ctrl+D acts once.
- After Revert or closing without saving, the Flows view and Problems no longer keep the unsaved text's problems.
- A move VS Code refused returns the node to its saved position.
- A designer behind another tab keeps its level, mode, lens, selection and unsaved binding.
- Stop Run in WSL ends the run's processes in the distribution. A scenario that times out on Linux or macOS ends `ansible-playbook` too.
- A vault password with backslashes works in WSL and in images whose shell is dash.
- Runs add the event callback to the `callbacks_enabled` and `callback_plugins` of your `ansible.cfg` instead of replacing them, so ARA, syslog or audit callbacks keep recording.

## 0.74.2 — Security fixes

### Security

- Scenario verification from the MCP server uses the environment of your user settings. Workspace `afd.environment.*` values are used only with `AFD_MCP_WORKSPACE_ENVIRONMENT=1`; `AFD_USER_SETTINGS` names the settings file. Scenario runs use an empty `ansible.cfg`. The `flow_scenarios` tool says that verify runs programs.
- **Remove AI Assistant Setup** and setup updates delete only files inside the skill folder; a linked folder or an unreadable manifest is left alone.
- A shared subflow's source must be a `.flow.yaml` in the same workspace folder, given by a relative path, at most 2 MB. Absolute and network paths are refused.
- Import refuses a playbook whose YAML aliases expand to more than 100,000 values.
- Generated code keeps values with U+0085, U+2028, U+2029 or control characters on their line or in quotes. A parameter named `$comment` or `$flow` is written as data.
- **Stop Run** removes the run's container. A timed-out scenario and a hung probe call remove theirs too.

## 0.74.1

### Added

- Published on Open VSX as `chistokhinsv.ansible-flow-designer`, for VSCodium, Cursor and other editors that use it. Each version also gets a GitHub release.
- The README shows recordings of the extension at work.

## 0.74.0 — Scenario tests in the Testing view

### Added

- The Testing view lists every flow with scenarios and runs them as **Check (simulated)**, the default, or **Verify in Ansible** (every step as its stub). A failing scenario points at the `expect` line of each host that ended elsewhere.
- The Hello and Edge baseline samples include scenarios; Open Sample Flow copies them.
- The first-flow walkthrough has a step "Test where hosts end".
- The scenario runner for CI runs in WSL with `--wsl` or `--wsl-distro NAME`.

### Changed

- The guide's Scenario tests page is rewritten around the canvas, the Testing view and the AI tools.
- The package is about 2 MB smaller.

## 0.73.0 — AI assistants and scenario tests

### Added

- Flow tool `flow_scenarios` for Copilot (`#flowScenarios`) and the MCP server: list and check a flow's scenarios in the simulation, add one by step key (expectations default to where the simulation sends each host), update one or take the new ends with `accept_ends`, delete one, and verify them in Ansible. A scenario that does not fit the flow is not written; its problems are returned instead.
- `flow_describe` reports the state of a flow's scenarios; `flow_validate` names a scenario the simulation fails.
- The `ansible-flow` skill has a scenarios reference and a worked example; the assistants' instructions say to check scenarios after a wiring change.
- The MCP server verifies scenarios in the environment your workspace's `.vscode/settings.json` sets (`afd.environment.*`, or the Red Hat Ansible extension's settings). Copilot runs Run Scenarios.

### Fixed

- The guide's scenario example forced the wrong step to fail; it now forces Push baseline.

## 0.72.0 — Scenarios on the canvas

### Added

- A **Scenarios** chip in the top bar shows their state ("Scenarios · 3 pass", "1 failing") or offers to add some, and opens the **Scenarios** tab in the side panel.
- **New Scenario**: a name and a number of hosts. It starts with every host where the flow sends it now, so it passes and guards that routing from then on.
- **Show on Canvas**, then right-click a step: "In <scenario>" offers Fail for…, Unreachable for…, Time Out for… or Unchanged for… with a host checklist; Take False for… on a decision; Approved, Rejected or Timed Out on an approval; Expect <host> Here on an end. The simulated run on the canvas updates as you choose.
- Each scenario row says what it plants ("Gate fails for h03"), where hosts now end, and the last Ansible run with its time, marked out of date when the flow or the scenario changed.
- **Accept New Ends**, **Verify in Ansible**, **Verify All**, **Undo**, and Rename, Duplicate and Delete on each row.

## 0.71.0 — Scenarios stay current

### Added

- Scenarios are checked and simulated shortly after you change a flow or its scenarios file, even when the file is not open. Problems shows a host the simulation sends elsewhere on its `expect` line, a failing scenario on the flow (`scenario-miss`), and a note on a scenario the simulator can only approximate.
- Run Scenarios results are stored per flow with their time. A result is out of date once the flow's routing or that scenario changes.

### Changed

- Renaming a step, an end or a subflow, or extracting steps into a subflow, updates the key paths in the scenarios file in the same edit, from the designer, Copilot's flow tools and the MCP server. The designer saves the scenarios file with the flow.

## 0.70.0 — Scenario simulator

### Added

- A scenario simulator works out where each host of a scenario goes without running Ansible, in milliseconds. It covers forced stub outcomes, `max_fail_percentage`, decisions, approvals, branches and joins, and `inventory_target`. It names what it does not model (a host pattern among the hosts, a regex or slice in an `inventory_target`, Jinja a stub run renders, `serial` with `max_fail_percentage`); run those scenarios in Ansible.
- Command line: `node afd-scenarios.js --simulate flows` needs no Ansible and skips scenarios the simulator cannot model (JUnit `<skipped/>`); `--check` checks the files only; `--help` lists the options; an unknown option is named; a folder without scenarios says so.
- Scenario file checks: a `force` that is not a list, an expectation on a wired port and an approval choice the approval has no port for are errors (`timeout` is allowed when the port exists). A host without an expectation is a warning; warnings no longer stop a run.

### Fixed

- A flow with two host-list inputs read its scenario hosts from the first one instead of the one marked as the targets.
- A scenario run stopped every host at a step that runs on its `inventory_target` when the step's output comes from its result.

## 0.69.1

### Changed

- New teal icon, Activity Bar glyph and Marketplace banner.
- The publisher is `chistokhinsv`; the extension ID is `chistokhinsv.ansible-flow-designer`. A VSIX installed under the old `afd-dev` ID is a different extension to VS Code: its stored AWX token and remembered flows do not carry over.
- The source is public at [github.com/ChistokhinSV/ansible-flow-designer](https://github.com/ChistokhinSV/ansible-flow-designer).
- A shorter README with the main features and screenshots; requirements, settings, the repository layout and building from source moved to `docs/details.md`.

## 0.69.0 — Timing values set at run time

### Added

- Retries, Delay and Timeout take an input: type `@` (or press the @ button) and pick a step or flow input that holds a number. Picking a flow input adds the step input in the same edit. The flow keeps `retries: "{{ drain_tries }}"`, rendered by Ansible before the task runs.
- **Ask at Run Time…** under each of the three fields creates an integer flow input (with the field's value as default), the step input that reads it and the field's template, in one edit. The value is set in the launch dialog or the AWX survey.
- The Timing sentence reads templated values with their defaults ("Tries up to drain_tries + 1 times (13 with its default 12)…"); an expression is "worked out at run time". It also says that a try running over its Timeout ends the step.
- Checks: `setting-unknown-var` (a template reads something that is not a step input) and `setting-input-type` (an input that holds no number). An approval's timeout must stay a duration (`timeout-unreadable`).
- Flow tools: `ask_at_run_time`; the schema accepts a template for `retries` and `delay`. Designers before 0.69 show a schema error on a flow that uses one.

### Changed

- Renaming an input renames it in Retries, Delay, Timeout and Until.
- Imported playbooks keep a templated `retries`, `delay` or `timeout`, and the imported step gets the inputs it reads.

### Fixed

- Until did not follow an input rename.

## 0.68.2

### Changed

- The Timing sentence counts the first try: Retries 12 is "Tries up to 13 times (once, then 12 retries)", and Until alone is 4 tries (Ansible's default of 3 retries). The Retries hint, a polling step's badge and the guide say the same.
- With a Timeout, the Timing sentence ends with the longest the step can take ("the step takes at most 8 min 30 s in all").
- Delay takes a duration like Timeout (`10s`, `1m`, `1m30s` or seconds); it is saved as seconds and shown as `10s`.
- A step's Run tab row for a failure the scenario planted adds where the host was expected when it missed.
- A step put on a wire by an outside change is listed as one change ("Added Check the health probes pass, in Drain the balancer, after Move the VIPs to the peer"). Wire lines name their steps by title.

## 0.68.1

### Changed

- A field of a result is one chip: `{{ read_version_result.stdout }}` shows as one chip, also when written by hand or by an AI assistant.
- The @ list offers a result's documented fields (stdout, stdout_lines, rc…) with the docs' first sentence, after you pick the result, type `.` after its chip, or type `@read_version_result.std`.
- The @ list fits a narrow panel: rows wrap, long names break, and the arrow keys keep the active row in view.

### Fixed

- The @ list offered only a step's whole result, and `.stdout` typed after its chip stayed text outside the braces.

## 0.68.0 — Data in and out

### Added

- Warning `input-unfed`: a step input with no `from:` and no default. The message says where the value is (the step that registers it, or the flow input of that name). The Data lens flags it too.
- The @ list offers an upstream step's result; picking it makes it an output of that step and an input of this one.
- Flow inputs have a **Default** in the flow panel. A new input starts as required; a default makes it optional.

### Changed

- Keeping a flagged become asks for a reason: the Access lens finding and the step's Privilege fold offer **Accept with Reason** first.

## 0.67.0 — Scenario results say why

### Changed

- A failure the scenario planted says so ("lab-fw-36: the scenario forces Check the HA pair is in sync to fail for it (force: failed), so it leaves by failed_hosts"); a step's Run tab says "Forced by the scenario (failed)". Other failures keep the run's own message.
- A miss says where and why ("lab-fw-36 ended at Stopped; the scenario expected Reported to SecOps, because the scenario forces …"), with the same words in the run panel, the notification, the log and JUnit.

## 0.66.0 — Outside changes in words

### Added

- Under the note about outside changes, a list says what each change was ("Added …", "Renamed … to …", "Copy the image: binding changed (msg)", "Wire removed: …"). A line shows its step; a changed step's tooltip and Details say it too.

### Changed

- An outside edit that only removes a wire or changes the flow's goal or inputs is marked as well.
- While a flow has outside-change marks, the Changes lens compares with the flow as you last had it open, not with HEAD. Compare with still offers HEAD and commits.

## 0.65.0 — Execution tab

### Added

- Folds say what they hold ("Timing: timeout, retries, until, delay · 2 set"). On a step bound to a module, Timing is open until you close it.
- A sentence under the Timing fields says what the generated task will do ("Tries up to 10 times, 15 s apart, until …; each try at most 15s").
- Until offers the result's fields from the module's returns and shows an example. Warning `until-whole-result`: a test that compares the whole result with a value.
- Timeout takes `30s`, `15m` or `1h30m`; an unreadable timeout is a warning (`timeout-unreadable`) instead of being dropped silently.
- Task keywords have their own fold, with buttons for when, loop, no_log, ignore_errors, delegate_to, run_once and changed_when.
- YAML fields colour keys, strings and comments, underline the line with a YAML error as you type, keep the indent on Enter, indent after `loop:`, and continue or end a list.

## 0.64.3

### Fixed

- The @ button inserts at the cursor, or in place of the selected text, instead of at the end of the value.
- The side panel's edge can be dragged along its whole length when the panel is scrolled.
- A module's Returns and badges wrap, so the panel no longer scrolls sideways.
- The tip on selecting several steps lines up with the text above it.

## 0.64.2

### Fixed

- Input descriptions typed in the flow panel, or set by an AI assistant, were not saved. Emptying the box removes the description.

## 0.64.1

No user-facing changes.

## 0.64.0

### Changed

- In Run mode, a step's Details start with **‹ Run Results**, back to the run's list.
- **Output** in a step's hosts table is an icon button.
- The step preview card waits while the pointer is on a port, so port labels stay readable.
- **Stop Flow** is one of the failure banner's buttons.
- A palette click adds the step after the selected step, wired (onto its wire when it has one), or onto Start → Done in an empty flow.
- A step's Details explain how to select several steps, on a level with three steps or more.
- A step's lens findings sit under the Details tabs, so the tabs do not move.

## 0.63.0 — Launch dialog and input descriptions

### Added

- A flow input can have a `description`, edited under each input in the flow panel. The launch dialog, run prompts and the AWX survey show it; Set Up AWX Template writes it to a survey it created.

### Changed

- Inventory group buttons show their host count ("lab · 4") and list the hosts in the tooltip.
- The dialog's buttons stay at its bottom; only the fields and facts scroll.
- A skeleton run starts with no hosts when the inventory has groups: pick a group or type host names. Without groups it still starts on `localhost`. The last values are remembered.

## 0.62.0 — Scenario results in words

### Changed

- The run panel names ends by their titles ("lab-rt-14 ended at Stopped; the scenario expected Reported to NetOps"), and an end node's table names where each host ended.
- The notification names the first miss.
- A planted failure reads "the scenario fails it in <step>" instead of the stub's TODO text; the step's Run tab says "the scenario fails it here".
- The log, the command line and JUnit give titles with the scenario-file keys in brackets.

### Fixed

- A host that dropped out of the run passed `expect: stopped` when the flow has an end keyed `stopped`.

## 0.61.0 — Workspace state

### Added

- The Problems panel lists every flow in the workspace, checked in the background after start-up; an open flow adds its binding checks. `afd.problems.scope: open` keeps the old behaviour.
- A generated playbook edited by hand is reported in Problems, with **Open the Flow** as a quick fix.
- The flow panel says what other flows need ("In this workspace: 1 flow with errors, 1 with code edited by hand: Flows View").
- Find says what a filter lists ("4 steps not implemented yet").

### Fixed

- The Flows view shows a root per folder in a multi-root workspace.

## 0.60.0 — Changes while a flow was closed

### Added

- When you open a flow again, the steps and wires changed since the designer last showed it are marked, whatever made the change (an agent, a text editor, a Git pull or checkout), and the note gives the time. The last-shown state is kept per workspace and forgotten after 90 days without opening the flow.

### Fixed

- A save's own edits (the version bump, a tested step going back to implemented) are no longer counted as outside edits.

## 0.59.3

### Fixed

- Lens rows for steps inside subflows always say where the step is, so rows no longer shift under the pointer after a click.
- Hovering a row for a step inside a subflow highlights that subflow.
- The launch dialog counts the hosts as soon as a host list reads, instead of waiting for every required input.

## 0.59.2

### Changed

- The flow panel's **Flows View** link moved next to the Readiness counts.

## 0.59.1

### Added

- Find filter `has:no-binding` lists the steps not implemented yet, on every level; `status:draft` also lists subflows that contain such a step.
- The flow panel links to the Flows view.

## 0.59.0 — Arrange steps

### Added

- **Align Centers** and **Distribute Vertically** (Shift+Alt+A, Shift+Alt+D) for selected steps; **Arrange ▸** in the selection's menu also aligns edges and spaces horizontally. Each is one undo step.
- Guide lines while dragging show shared edges and centres and snap the step to them; "even gaps" shows between neighbours.
- **Reset Position** returns a step or a selection to automatic placement.
- A palette step dropped on a wire goes into it.
- The flow panel explains how to select several steps.

## 0.58.0 — Lens findings in a step's Details

### Added

- With a lens on, a step's Details show its findings with the same fixes and **Accept with Reason…** as the lens tab. **Next Finding** goes to the next open one.
- A finding for a step on another level names its subflow or "on the top level".

### Changed

- After a fix, the lens tab moves to the next open finding, and it keeps its scroll position.

## 0.57.0 — Find filters and the Flows view

### Added

- Find filters `status:draft`, `type:approval`, `open:fail`, `has:errors`, `has:binding`, `tag:` and `target:` list matching steps on every level, alone or with words; two values of one filter mean either. The Find box offers and completes them.
- Readiness counts in the flow panel open Find with their filter.
- A task without a module, role or playbook says "Not implemented yet" on its card.
- The Flows view groups flows by folder and shows each flow's errors, warnings and code state (out of date, edited by hand, not generated), with **Run as Skeleton** and **Peek Code**. It honours `files.exclude`.

## 0.56.0 — Outside edits are marked

### Added

- When an agent, a command line, a Git checkout or another extension changes an open flow, a note says what changed, and the changed steps and wires get a dashed outline (thin on a subflow with a changed step inside). **Show** highlights them; **Clear** removes the marks. Your own edits are never marked. The legend explains the outline.

## 0.55.0 — Scenario results on the canvas

### Added

- After Run Scenarios, **Show on Canvas** opens the first failing scenario in Run mode, with hosts per port and per wire.
- The run panel lists the scenarios with pass or fail and each host that ended elsewhere; **Back to Last Run** restores the last run.
- In a scenario, an end node's Run tab lists the expected hosts and the hosts that came.

### Changed

- The scenario notification is one line: how many failed and the first one's name, with Show on Canvas and Show Log.

## 0.54.0 — Lenses and the Inventory view

### Added

- With a lens on, a line over the canvas names it and what it shows, or why nothing on the level has anything for it. The Inventory lens without flow targets offers **Set Targets…**.
- In Code and Run modes, a line over the canvas says what the mode shows and that the graph is read-only there.
- **Inventory** view in the Ansible Flows Activity Bar container: groups and hosts read in your Ansible environment, with host counts. **Run Flow on This Group…** opens the launch dialog with it as the targets.

## 0.53.0 — Launch dialog

### Added

- **Run as Skeleton** and **Run for Real…** in the designer (also Ctrl+F5) open one launch dialog with every flow input, its type and its last value or default.
- Lists are read as comma-separated values or JSON, dicts as `key: value` lines or JSON; the dialog shows how each reads and names text that does not read before anything runs.
- The inventory's groups are buttons under a host list; the dialog counts the matched hosts and lists those not in the inventory.
- A real run's confirmation is in the dialog. Just before the run, hosts are counted again; if the inventory answers differently, nothing runs and the dialog reopens.
- Secret inputs and the vault password are typed in the dialog, sent once and never kept.

## 0.52.0 — Live local runs on the canvas

### Added

- The canvas follows a local run: the running step has a pulsing outline and reads "running…", and steps show their hosts as they finish, about every half second. Reduced motion and Windows contrast themes are respected.
- Starting a run from the designer switches it to Run mode; the top bar names the running step.
- The terminal stays in the background while the designer is open, and comes forward when the run did not start, produced no events or failed before its first step. **Show Terminal** brings forward the run's terminal.
- After 20 s without events, a notification and the top bar say so, with Show Terminal (a slow step, or a prompt such as an SSH host key question).
- **Output** on a host in a step's Run tab shows what each task printed for it (msg, stdout, stderr, changed, return code); `no_log` tasks say their output is hidden.

### Security

- Secret input values are replaced in the run's events, live and kept.

## 0.51.0 — Binding tab

### Changed

- Once a step has a module, role or playbook, the Binding tab starts at **Configure**, with **Change module** and **About** folded below. **Change module** opens by itself when the bound module is missing, removed, moved or deprecated. **Expand** shows the three side by side.
- Configure groups the parameters as Required and Optional.
- **Add a parameter** searches by name, alias or description, with keyboard navigation.
- **Full Docs** is at the top of About.
- Hiding the side panel or opening the lens tab asks first when a binding change is not saved; turning a lens on keeps the Details open.
- The side panel's edge shows a grip.

## 0.50.1

### Fixed

- Ctrl+V into a module's parameter field dropped the pasted text. It now lands at the caret or over the selection, as one line.
- Guide pages opened with **Ansible Flow: Open User Guide** or a "?" link showed broken images in the Markdown preview.
- The extension's page in the Extensions view showed a broken image; the packaged README leaves out the screenshot and guide links and says where the guide opens.
- Run Scenarios wrote Ansible's colour codes into the Ansible Flow log as text. Terminals and the CI command line keep the colours.

## 0.50.0 — WSL as an Ansible environment

### Added

- On Windows, runs, the module catalog, Code mode and lenses can use Ansible inside a WSL distribution (WSL 1 or 2), without Docker or a Remote window. Set `afd.environment.kind` to `wsl` (and `afd.environment.wslDistro`, or leave it empty for WSL's default), or pick the distribution in **Set Up Ansible Environment…**. The repository stays on Windows; the vault password and secret inputs travel only in environment variables.
- The guide covers keeping SSH keys inside the distribution, naming the distribution when Docker Desktop is WSL's default, and antivirus HTTPS inspection breaking downloads in WSL 1.

### Changed

- Ansible installed with pipx in WSL works: the extension uses a login shell's PATH and the Python from the first line of `ansible-playbook`; `afd.environment.python` still overrides it. Commands reach the distribution unchanged (`wsl.exe -e`), so values with quotes or spaces arrive intact.

## 0.49.0 — Docs and samples for newcomers

### Added

- **Hello, Ansible** sample, first in Open Sample Flow…: three steps bound to builtin modules, every failure handled, no problems, runs on `localhost` as a skeleton.
- Guide page "How flows work": hosts travel along wires, a step is a play, how failures end, what a skeleton run is.
- The glossary covers the designer's terms, and the guide's index links it.

### Changed

- Tutorial 1 shows a playbook after two steps, the failure question and a skeleton run on `localhost` in about ten minutes; subflows moved to Tutorial 2.
- The README starts with a first flow in three steps; the full feature list moved to the guide (Reference › Features).

## 0.48.0 — Guided first flow

### Added

- A first-flow checklist over the canvas (flows with one to five steps): add a step, see the playbook, decide what happens on failure, run as a skeleton. Each item ticks as you do it; **Show Me** does it or opens where it is done. Hidden once, it stays hidden ("…" › Show First-Flow Checklist brings it back).
- **Ansible Flows** in the Activity Bar: the workspace's flows, New Flow and Refresh, with start actions when there is no folder or no flow.
- "?" links beside the Details tabs, the failure patterns and the Run, Design vs code and lens panels open the related guide page.
- Walkthrough progress and the checklist are kept between sessions.

### Changed

- The AI assistant setup notice appears the first time the designer shows a flow with a step, not at start-up; **Set Up…** previews what it writes.
- The walkthrough "Design your first Ansible flow" has six steps matching the checklist.
- Launch in AWX, Set Up AWX Template and Clear AWX Token appear in the Command Palette once an AWX address is set; Remove AI Assistant Setup… once there is a setup.

## 0.47.0 — Calmer first screen

### Changed

- The open-port banner asks what should happen when a step fails, with the first fixes as buttons, **Other Choices** and **Next**. The problem says the hosts would fail the run.
- Port tooltips, menus, the Ports tab, Quick Add and the Legend explain each port in plain words.
- The flow panel shows the name, goal and inputs; other fields are under **More details**. Readiness shows once there is a step.
- The palette shows Task, Subflow, Decision and Approval, with the other node types folded; failure patterns appear once a step can fail.
- The top bar: during a run, Run as Skeleton becomes Stop; the exports moved into "…"; the Lens dropdown appears once the flow has a step.
- Quick Add folds Extra ports, names what its button adds, and marks Intent optional.
- Execution tab groups are folds that say how much is set.
- A selected wire shows which hosts take it, with Insert, Rewire and Disconnect.
- Inputs describe `from` in words; "req" reads "required"; a node's ID is under More details.
- The minimap never covers a step: it moves to a free corner or is shown with a Mini Map button.

## 0.46.0 — First-hour dead ends

### Added

- **Set Up Ansible Environment…**: a run with no environment (native Windows without an image) offers the setup, which finds Docker or Podman and proposes the public Ansible dev tools image (`ghcr.io/ansible/community-ansible-dev-tools`), or reopens the folder in WSL, then offers the run again.
- A first skeleton run suggests `localhost` for the hosts.

### Changed

- Add Next Node (N) after a step whose `ok_hosts` already leads on inserts the new step on that wire.
- The Execution tab shows the settings the code uses for decisions, approvals, parallels, joins and subflows; a setting that does nothing there is shown with "Not used on a … node: clear it."
- Peek Code on an unsaved flow offers Generate Code; New Flow and Open Sample Flow without a folder offer Open Folder….
- Mode and lens tooltips say what each is for; smaller wording fixes.

### Fixed

- The Details stayed blank after adding a step with Quick Add until another node was clicked.
- Quick Add and the AI tools offered the unbuilt `undo` and `cancelled` ports.
- The missing-environment error was shown twice.

## 0.45.0 — Wires route around steps

### Changed

- A wire that would cross a step goes around it, on the canvas and in draw.io, SVG and PNG exports. Wires into one port share their last stretch, and labels sit where they cover no step.
- After Tidy Up (and `tidy_up`), no wire runs through a step.

## 0.44.0 — Layout check for AI assistants

### Added

- `flow_describe` with layout lists, per level, wires through steps, labels on steps or other labels, overlapping steps or notes, and crossing wires. Edits that place steps check the levels they laid out.
- An AI import checks the layout and moves steps until no wire runs through one.

### Changed

- `tidy_up` is described as placing steps, not wires.

## 0.43.0 — Easier sections

### Added

- Sections have a title bar with a grip; dragging it moves the steps inside.
- **Add Section** with steps selected (palette, or right-click › Add Section Around) draws the section around them.

### Changed

- A palette click places a new annotation in free space near the middle of the view.

### Fixed

- Resizing a note, section or text right after editing its text snapped it to the smallest size.

## 0.42.1

### Fixed

- The Details, Run and lens panels lost the lines between their sections in 0.41.0.

## 0.42.0 — Annotations in exports, reviews and code

### Added

- draw.io diagrams and images include notes (tied to their steps in draw.io), sections and text.
- The Changes lens outlines added or changed annotations and lists removed ones.
- A note on a step becomes `# Note:` comments above that step's play in the generated code; the flow's version does not change.

## 0.41.0 — Annotations on the canvas

### Added

- Notes, sections and text on the canvas (format 2), from the palette's Annotate group, the canvas menu, a node's menu (Add Note to This Node) or Shift+N. Double-click, Enter or F2 edits the Markdown in place; Ctrl+Enter saves, Esc cancels.
  - A note on a node is tied to it by a dashed line and moves with it; a section is dragged by its title and carries the steps inside it; text comes in three sizes.
  - Their panel sets text, colour, size and the node a note is on (Attach to Node…, Detach from Node).
  - Links open in the browser; Find searches their words; … › Hide Annotations hides them. They never change the flow's version.

## 0.40.0 — Annotations in the flow file

### Added

- Format 2 flows can hold notes (Markdown), notes on a node (moved, copied, extracted and deleted with it), sections (titled regions that carry their contents) and text, under `annotations:` on each level. They never run and do not change the version or tested steps. Multi-line text is written as a YAML block. Complete IDs completes hand-written annotations.
- AI tools: `annotate` and `update_annotation`; `delete` and `move` take annotations; `flow_describe` lists them by key (`note-1`, `fix-ntp/note-1`).

### Changed

- Info-level problem counts say `info` instead of `note(s)`.

## 0.39.1

### Fixed

- A shared subflow copied from a format 1 flow is copied as format 2, so legacy ports and field names no longer land in the copy with warnings that could not be cleared. The source file is not changed.

## 0.39.0 — Re-import from source

### Added

- **Re-import from Source**: a flow imported as is takes the playbook's later changes and keeps yours. Steps only the playbook changed take its version; steps both changed are conflicts that keep yours unless you pick the playbook's; new tasks become steps after their predecessor; a step whose task is gone stays, with warning `import-gone`. A preview lists the merge, applied as one edit. Imported steps record their task (`origin`); flows imported earlier need a new import first.

## 0.38.0 — Shared subflows

### Added

- **Insert Shared Subflow…** copies a subflow of another flow in the workspace, pinned to that flow's version (format 2). The copy is edited in its source; **Update Shared Subflow** brings a newer version (also as a quick fix). A copy changed locally is flagged; **Unlink Shared Subflow** makes it the flow's own.

### Changed

- The Changes lens reads branches through the Git extension's newer API.

## 0.37.0 — AWX surveys from flow inputs

### Added

- **Set Up AWX Template** writes the template's survey from the flow inputs: host lists as comma-separated text, text, whole numbers, secrets as passwords; booleans, lists and mappings stay extra variables. A survey changed in AWX is kept unless you choose **Replace Survey**.
- The generated start play takes the targets input as a list or as comma-separated text.

## 0.36.0 — Scenario tests

### Added

- `<flow key>.scenarios.yaml` next to a flow defines scenarios: inputs, outcomes to force on chosen hosts and steps, and where each host must end. **Run ▾ › Run Scenarios** runs them with every step as its stub on local hosts and reports which pass; the Problems panel checks the file against the flow.
- **Copy Scenario Runner to Repository** puts the CI command line into `.afd/afd-scenarios.js` (`--image`, `--junit`, exit code 1 on a failure).

## 0.35.0 — Compare with Git

### Added

- The Changes lens compares the flow with HEAD, a branch or a commit, node by node: chips on changed and added nodes, a change count on subflows, removed nodes shown as ghosts, and a list of every changed, added and removed node, wire and flow field. A selected node's Details show its field changes. **Compare with** picks the version.

## 0.34.1

### Fixed

- Complete IDs failed with "overlapping edits" on wires written as one flow mapping (`- {from: {…}, to: {…}}`); this affected the quick fix, the AI tools and paste. Edits to a flow mapping keep its spacing, and a value with a comma or bracket is quoted.

## 0.34.0 — Rolling subflows

### Added

- **Rolling batch** on a subflow (a number or a percentage like `25%`) runs its hosts through every step inside in batches, in one play with `serial`; hosts take the same ports as before. Steps that need plays of their own (nested subflow, approval, parallel, join, playbook binding, `inventory_target`, or their own serial or max_fail_percentage) are reported as `rolling-unsupported` and run play by play. The level shows a `rolling, N at a time` chip.

## 0.33.0 — Undo steps for rollback

### Changed

- The Rollback pattern builds a Rollback subflow with one undo step per completed step on the level, newest first, starting with the failing step; a step with an `undo` binding gets its undo step bound to it. Later failure ports reuse the same Rollback.

### Removed

- The `undo` and `cancelled` ports, which never routed hosts. A flow that has one shows warning `legacy-port`; Upgrade Flow Format removes them with their wires. A node's `undo` binding stays.

## 0.32.0 — Step outputs kept apart

### Changed

- Each step's outputs are copied right after the step into `afd_<key>__<output>`, and readers read that copy, so two steps setting `version` no longer overwrite each other. The flow file does not change.
- A register name another step also registers, or that a flow input names, is the error `register-collision` where it is read (was the warning `output-name-collision`).

## 0.31.0 — Privilege, AWX runtime and patterns

### Changed

- Become and become user set on a subflow apply to the steps inside (format 2); the nearest setting wins and a step can turn it off. **Become user** is a setting under Execution › Privilege instead of a task keyword. Upgrade Flow Format moves it and lists the subflows whose become now applies inside.
- AWX credentials and the execution environment belong to the flow (`flow.runtime`, format 2). Set Up AWX Template uses them or records what you pick; the AWX import writes them there; the upgrade moves the ones nodes named, which were never applied. The Access lens shows them.
- The Retry pattern sets Retries 3 and Delay 10 s on the module step itself instead of adding a placeholder step; hosts that still fail leave by the same port. Offered on `failed_hosts` and `timeout` of module steps only; renamed from Retry with Backoff.
- `handler` is renamed `purpose` (format 2), shown as **Purpose in failure handling**; the upgrade renames it. AI tools accept `handler` for one more release.
- Format 1 flows generate what they always did.

### Removed

- The serial chip on subflow levels.

## 0.30.0 — Accept warnings with a reason

### Added

- **Accept…** next to a warning in a node's Details, or **Accept with Reason…** in the Problems panel (format 2): the flow records why and the warning stops showing for that node and variable.
- AI tools: `accept` and `unaccept`; `leave_open` and `reopen` still work for one release.

### Changed

- Open ports, drift items, lens findings and warnings are all `kind: accepted` in format 2, keyed by what they accept (`port:`, `drift:`, `lens:`, `check:`). Upgrade Flow Format converts format 1 kinds.
- The import's `binding-unknown-var` for variables from `group_vars` can be accepted once.

## 0.29.0 — Status follows content

### Changed

- In format 2, a step's status follows its content: a binding makes it implemented, inputs or outputs make it specified; a decision is implemented by its condition; an approval, parallel or join as it is; a subflow is as far as its least finished step. The designer, the AI tools and MCP set the same statuses. Details › Lifecycle shows the status with **Mark Tested…** and **Clear Tested**.
- Tested keeps its evidence on the node: the run (id, flow version, commit), or the reason, author and time for Mark Tested…. A design change removes both.
- The runtime is derived from the flow in format 2: AWX when a template is named (a workflow when approvals split it, else a job). Set Up AWX Template writes only the template.
- Upgrade Flow Format aligns statuses, turns tested into records and drops `runtime.kind`; the banner lists these changes first.
- Format 1 flows work as before.

## 0.28.0 — Flow format 2

### Added

- Flow format 2: new flows, imports and samples use `schema_version: 2`. Format 1 flows stay readable and are not changed on open.
- **Upgrade Flow Format** (banner on a format 1 flow, Command Palette, or AI op `upgrade_format`) moves a flow to format 2 in one undoable edit, keeping comments and layout.
- An edit that needs format 2 says so and how to upgrade.

### Removed

- The command ids from before 0.25 (`afd.validate`, `afd.generate`, `afd.runSkeleton`, …). Keybindings or links that use them need the `afd.<area>.<verb>` ids.

## 0.27.3 — Navigation and onboarding

### Added

- **Find a node** (Ctrl+F, also in "…" and the canvas menu) searches every level by title, key or binding; results name their subflows; arrows and Enter open one.
- With nothing selected, Run mode's panel lists the steps where hosts failed, on every level.
- The palette folds to icons, with the legend under **? Legend**; the side panel folds to a strip. Both are remembered.
- An empty flow shows a card with **Add a Step**, **Import Ansible Playbooks…**, **Import AWX Workflow or Job Template…** and **Open Sample Flow…**.

### Changed

- Revealed nodes are centred, also on another level.

## 0.27.2 — Keyboard and accessibility

### Added

- Tab reaches the selected node's ports; Enter or Space opens a port's menu.
- While connecting, Tab or the arrow keys pick a target node and Enter wires it.
- Keys: N adds a node, Enter opens a node's Details (a subflow still opens), Ctrl+A selects the level, Shift+1 fits it, Alt+1/2/3 switch modes. The cheat sheet lists Redo.

### Changed

- Dialogs take and trap focus and return it on close; the arrow keys switch Details tabs.
- Screen readers announce a node's type, title, status and open fail ports; failure patterns state their requirements on screen.

## 0.27.1 — Designer messages

### Added

- Messages over the canvas (info, success, error), stacked, each with ×; errors close after 9 s, others after 4 s. Screen readers announce errors at once and others politely.
- **Saving…** shows while an edit waits for VS Code longer than 250 ms.
- A file with YAML errors shows a read-only banner naming the error, with **Open in Text Editor**.

### Changed

- Generate Code, Check Flow and Tidy Up report in the designer instead of a VS Code notification; from the Command Palette they still notify.

## 0.27.0 — One toolbar

### Changed

- The same toolbar in every mode: **Run as Skeleton** (with **Run for Real…** and **Launch in AWX** under its arrow), **Stop**, **Generate Code**, **Export** ▾ and "…". Unavailable actions are greyed out with the reason in the tooltip. **Re-sync from Git** is at the top of Code mode's panel.
- Code mode is read-only for the graph, like Run mode; bindings stay editable. The palette shows in Design mode only.
- A lens no longer replaces the panels: the palette stays, and the right panel gets a **Lens** tab.

## 0.26.1 — Details content

### Added

- **+** on a row of the module docs adds that parameter to the form.
- A node's problems are listed at the top of its Details, each opening its tab; fields show their problems underneath, and tabs with problems are marked.
- Marking a node tested by hand asks for a reason, recorded with your Git user name and removed when the node's design changes.

### Changed

- Execution is grouped into Targeting, Privilege, Timing and Tags.
- Task keywords stay visible when they cannot apply, disabled with the reason.

## 0.26.0 — One Details panel

### Changed

- A selected node's Details are docked on the right in every mode, with tabs General, Binding, Inputs and outputs, Ports and Execution (Code and Run modes add their own tab). The open tab stays when you select another node.
- Fields save as you go; a binding change is staged with **Discard** and **Save Binding**, and leaving it asks first.
- The panel can be resized and expanded; both are remembered.
- The card under a selected node is removed (its facts show in the node's rows from 1.4× zoom); the hover card only previews; generated code is in the Binding tab and **Peek Code**.

### Fixed

- A bound task without an explicit register name counted as changed before any edit.

## 0.25.1 — Readable canvas

### Added

- `afd.canvas.direction` (TB or LR): the direction of automatic layout and Tidy Up. A user setting, never written to the flow.
- A minimap while part of the level is out of view.

### Changed

- Levels open readable: whole when titles stay at least 11 px on screen (at most 100%), otherwise fitted to their width from the top.
- Larger text: node titles 14 px, the line under them 12 px.
- Wires on the normal path (`ok_hosts`, `approved`) have no label at rest; other wires keep theirs. Hover or select a wire to see its port.
- Status is shown with a stripe and an icon; the readiness list uses the same icons.
- The bound module or role (else the node kind) shows under the title; a decision shows its condition.
- Parallel and join are fork and merge bars; decisions and approvals have a coloured header.

## 0.25.0 — Consistent names

### Changed

- A [glossary](docs/guide/reference/glossary.md) fixes the terms used in the designer, the Command Palette and the guide:
  - Implementation mode is **Code mode**; its tab is **Binding**; the node page is **Details**.
  - **Accept with Reason…** replaces Leave open on purpose…, Mark expected and Ignore…; **Reopen** reverses it.
  - **Open in Text Editor** replaces Open as text, Show as text and Show in text; also **Tidy Up**, **Generate Code**, **Import AWX Workflow or Job Template…**.
  - Actions are in Title Case.
- **Check Flow** replaces Validate Design and Check Generated Code: it checks the design and, when the design has no errors, the generated code in your Ansible environment.
- Command ids are `afd.<area>.<verb>` (`afd.flow.check`, `afd.run.skeleton`, …). The old ids work until 0.27 but are hidden ([commands](docs/guide/reference/commands.md)).

### Added

- Designer keys: Ctrl+F5 Run as Skeleton, Shift+F5 Stop Run, Ctrl+Shift+B Generate Code, Shift+Alt+F Tidy Up, F7 Check Flow.

## 0.24.6

### Fixed

- Extract into Subflow could give two lifted outputs the same name; the second is now suffixed (`a_b_c_2`).

## 0.24.5 — Stop a run

### Added

- **Stop** in the top bar and **Ansible Flow: Stop Run**: a local run ends and shows as stopped; an AWX job or workflow is cancelled and followed until AWX reports it canceled.
- **Check Generated Code** shows a cancellable progress notification.

## 0.24.4

### Fixed

- Problems from an older validation could overwrite newer ones.

### Changed

- Typing in the text editor settles for 150 ms before the designer updates; the designer's own edits still show at once.

## 0.24.3

### Changed

- A command run without an open flow says "Open a flow first" with **New Flow…**.
- A missing AWX address, token or template comes with the button that fixes it; a cancelled prompt is not shown as an error.
- **Set Up AI Assistants** logs to the Ansible Flow output channel.
- Copilot's tools and the MCP server read the same kinds of import files, skip the same folders and refuse files over 2 MB. Copilot's tools refuse a link that leads out of the folder and, in a multi-root workspace, resolve module names from the playbooks' folder.
- Faster start after an AI setup.

## 0.24.2

### Added

- The designer does not animate with the system's reduce-motion setting.
- In Windows contrast themes, ports, status dots and legend swatches keep their colours, and focus uses the system highlight.

### Fixed

- The error message no longer overlaps the right panel when the panel is resized.

## 0.24.1

### Changed

- Leave Open on Purpose, Ignore This Drift and Mark as Expected share one reason dialog.
- The right panel's accessible name says "Selected nodes" and "Subflow boundary" for those panels.

## 0.24.0

### Changed

- Faster designer updates.

## 0.23.4

No user-facing changes.

## 0.23.3 — Ansible probe reliability

### Added

- **Ansible Flow** output channel: the probe's start, the ansible-core version, timeouts and, at Debug level, its stderr.

### Changed

- Probe calls queue in the extension, so a call's timeout starts when it is sent. A call that times out fails alone; the probe restarts for the calls behind it.
- Reading collection docs for the module catalog runs in a separate probe.
- ansible-core older than 2.19 is refused with a message naming the version found.
- Changing the environment settings makes the module catalog read the new environment on the next search.

### Fixed

- A lens or Re-sync call could time out while waiting behind a catalog dump and stop the probe, failing every other call.
- AWX: a GET on a connection closed while idle is retried once instead of failing with "read ECONNRESET".

## 0.23.2 — Consistent lifecycle and new warnings

### Added

- Warnings: `success-port-unwired` (a top-level success port that leads nowhere), `output-name-collision` (a `from:` reads a host variable another step or a flow input also sets) and `ref-may-be-undefined` (the step a `from:` reads does not run for every host that gets there; reads with `| default(…)` are fine).

### Changed

- Binding a step makes it implemented and unbinding it specified, from any source (properties page, AI assistant, import).
- Inside a subflow, level chips show become, serial, credential and execution environment set on the subflow as not applied; only the inventory target is inherited.

### Fixed

- A step an AI assistant bound stayed draft.

## 0.23.1 — Designer fixes

### Fixed

- Esc on the properties page with an unsaved binding asks: **Keep editing**, **Discard** or **Save binding**. Esc in a field reverts only that field.
- The inspector, flow panel and properties page are read-only while the file has YAML errors or missing IDs.
- Inside a subflow, the right panel with nothing selected describes that subflow. The breadcrumb starts at the flow.
- Steps inside subflows are named by title, not ID, in the connect bar and the Leave Open on Purpose dialog.
- Delete from the inspector works like delete on the canvas (boundary wires, one undo step).
- The top bar and the run panel agree on the run's result; a failure routed to a handler is not shown as ok; a run stopped after it started says "Run interrupted".
- Wording: internal codes removed from UI text; clearer Inventory target help; the copy tooltip shows macOS keys on a Mac; sample flows name a real AWX template.

## 0.23.0 — Run data and security

### Added

- `afd.runs.keep`: each flow keeps the event logs of its last 30 runs by default. The audit log rotates at 1 MB, keeping two older files.
- Restricted Mode support: in untrusted workspaces you can design, edit and generate flows; local runs and the Ansible probe need trust, and workspace `afd.environment.*` and `afd.awx.*` values are ignored until then.
- Following an AWX job or workflow shows a cancellable notification and stops after 12 hours at most; stopping leaves the job running and offers to cancel it in AWX or open it.

### Security

- Secret run inputs never touch the disk: they travel in an environment variable into a temporary file that lasts as long as the run. Other inputs are written for the run and deleted when it ends. `vars.json` files left by earlier versions are deleted at start-up.
- The AWX token is sent only to the configured AWX; links to other origins are followed on the configured AWX.

## 0.22.0 — Importing existing playbooks: guide and sample

### Added

- Tutorial 5: bring existing playbooks into flows (about 25 minutes).
- **Open Sample Flow…** offers _Playbooks to import: edge-baseline_, a small fictional repository to import. It copies only into an empty folder and offers **Import Ansible Playbooks…** right after.
- Walkthrough steps for importing playbooks, with and without an assistant.
- Guide: import sections in Tutorials 3 and 4, and an Imports section in troubleshooting.

### Fixed

- Secret-looking run inputs (such as `enable_secret`) are typed hidden and never remembered between runs.
- The import looks for a role in `roles/` next to the playbook before `roles_path`, as Ansible does.
- A step with task keywords no longer shows unsaved changes on its Implementation tab; its task preview shows the keywords.

## 0.21.0 — Import with an AI assistant

### Added

- **Import Ansible Playbooks…** and **Import from AWX…** ask **As is** or **With an AI assistant**. An assistant designs the flow by intent: subflows by purpose, steps named by what they achieve, the source's modules, parameters and keywords.
  - Copilot Chat opens in agent mode with the prompt filled in; for Claude Code, Codex and other assistants the prompt is copied to the clipboard.
  - From AWX, the extension writes `flows/<key>/source/awx-export.json` for the assistant, with secret values left out. The AWX token never leaves VS Code.
- AI tools (Copilot and the MCP server):
  - `source_outline` reads a playbook, folder, role or AWX export: plays, tasks, blocks, includes, roles, handlers and variables. Each task carries the exact binding an import writes (`impl`), ready for `add_node`. Secrets show by name only; long outlines come in pages; `focus` shows one task in full.
  - `flow_import` runs the as-is import.
  - Both read only YAML, JSON and `ansible.cfg` inside the workspace, up to 2 MB per file.
- The skill has an import section and a worked example; the assistants' instructions send import requests to `source_outline`.

## 0.20.0 — Import Ansible playbooks

### Added

- **Ansible Flow: Import Ansible Playbooks…**, or right-click a playbook or folder in the Explorer.
  - A playbook becomes a flow at `flows/<key>/<key>.flow.yaml`, one step per task. A folder lists its playbooks with the top-level ones selected; each becomes a flow.
  - Several plays and `import_playbook` become subflows; facts are gathered where the play gathered them.
  - Blocks with rescue and always become subflows; roles become role steps (a role whose `main.yml` only includes task files becomes a subflow); `include_tasks` files become subflows; handlers become steps that run when a notifying step changed something.
  - Registered variables, `set_fact`, `vars_files` and role variables become outputs, and readers get inputs. Play vars and prompts become flow inputs; vault values and prompted secrets are imported by name only.
  - Template and copy sources are rewritten so the generated playbooks find them.
  - Unhandled failures stay open on the banner; **Show notes** lists what has no one-to-one form.
- **Import from AWX** (was Import AWX Workflow…) also lists job templates: the limit is where the flow runs, the survey and extra vars are inputs, the credential and EE are settings. A job template whose playbook is in the repository becomes a subflow of that playbook's steps; otherwise it stays one draft playbook step.
- Task keywords on a binding (`impl.keywords`): `when`, `loop`, `ignore_errors`, `changed_when`, `failed_when`, `delegate_to`, `run_once`, `no_log`, `become_user`, `environment` and more. Edited on the Execution tab as YAML and written on the generated task; variables in them are checked. Keywords the flow models itself (register, tags, become, timeout, retries, until, notify, block) are refused with where they belong. Node cards show "when" and "loop".

## 0.19.0 — draw.io and image export

### Added

- **Export as draw.io Diagram…** (designer "…" menu, Command Palette, or right-click a `*.flow.yaml`): one page per level, subflow nodes linked to their pages, the canvas look (light theme), ports that keep wires attached when nodes move, and each node's details as draw.io shape data and a hover summary. The page background holds the flow's name, version, goal, inputs and problem counts.
- **Export as Image…** for the open level, or **Ansible Flow: Export as Image (SVG, PNG)…** for the top level or every level. SVG, or PNG at twice the size, always in the light theme. Files are `.drawio.svg` / `.drawio.png`, so draw.io opens them as editable diagrams.
- AI tool `flow_export` writes a draw.io file or SVG images next to the flow, or to `out` inside the workspace. The skill and instructions send requests for a picture of a flow there.

## 0.18.0 — AI agents place nodes

### Added

- `add_node`, `apply_pattern` and `extract_subflow` take a `position`: `{x, y}`, or `below` / `above` / `right_of` / `left_of` a node with an optional `gap`. A relative position moves aside until the spot is free.
- Ops `move` (place or move nodes, each optionally relative to the previous) and `unplace` (return nodes or a level to automatic placement).
- The first position stored on an auto-laid-out level also stores the other nodes where the canvas shows them, so nothing jumps. An overlapping position is applied and reported.
- Place-taking ops, `move`, `unplace` and `tidy_up` explain the coordinate system and node sizes; `flow_describe` with `layout: true` lists each node `at x,y` (stored) or `auto x,y`.
- Agent instructions say to leave positions out unless asked; the user guide's AI page explains what to ask for.

## 0.17.1

### Fixed

- Agent-built flows stood in one column with siblings on top of each other. New flows (New Flow, `flow_new`, Create a flow here) store no positions; levels whose only positions come from the old template are laid out automatically; unplaced nodes on a partly placed level go next to their placed neighbours without overlapping.

## 0.17.0 — User documentation

### Added

- Walkthroughs on the Welcome page: _Design your first Ansible flow_, _Build flows with an AI assistant_ and _Run your flows in AWX_. Steps check themselves off; **Ansible Flow: Get Started** opens them again.
- The user guide ships with the extension and opens in the Markdown preview with **Ansible Flow: Open User Guide** or _User guide_ in the designer's "…" menu: four tutorials, eighteen how-to pages, reference (commands, settings, problem codes, flow format) and troubleshooting.
- **Ansible Flow: Open Sample Flow…** copies `firewall-upgrade` (subflows, data across levels, polling, an approval, rollback) or `edge-baseline` into `flows/<key>/` and opens it.
- New extension icon.

### Fixed

- Clicking a wired port or an `in` port did nothing, so their menus (Insert node on this wire, Rewire, Disconnect) could not be opened by click.

## 0.16.0 — Data across subflows, polling

### Added

- Inside a subflow, `from: <subflow>.<input>` reads the subflow's input.
- A subflow output without `from` lifts the inner output of the same name; warning `subflow-output-unset` when nothing inside sets it.
- `set_io` and the @ picker lift a step inside another subflow (`precheck/normalize-facts.fos_platform`) to that subflow's outputs in the same edit.
- Polling settings `until` and `delay`, with fields on the Properties page.
- Checks of bare expressions: `assert` `that`, `debug` `var`, decision conditions (`condition-unknown-var`) and `until`.
- `afd_approvals` sets an approval's outcome in local runs.
- `apply_pattern` takes an `end`; the answer names the end used.

### Changed

- Renaming a subflow input rewrites the inner reads; renaming an output no longer touches them.
- Unknown-name warnings say where the value could come from.
- `stop`, `notify-stop`, `escalate` and `rollback` reuse an end node only by key (`stopped`, `failed`).
- The problem count in `flow_edit` answers counts every finding and splits it by severity.

### Fixed

- A subflow output with nothing inside setting it read an unset variable at run time.
- Data lens: outputs a subflow lifts were reported as unread; readers are counted per node.
- Removed an outdated message about AWX approval nodes.

## 0.15.1 — AI assistant fixes

### Added

- After VS Code starts, agents found without the setup get one notice with **Set Up**, **Choose…**, **Not Now** or **Don't Ask Again**.
- Setup supports OpenCode, ZCode, GitHub Copilot CLI and Cursor, besides Claude Code, Codex and Gemini CLI. Agents that read another agent's skill folder share its copy.
- **Other agent…** opens a guide with this machine's MCP config and copies the skill to a chosen folder.

### Changed

- `add_node` with `after` on a wired port inserts the new node on that wire, so `after: "start.ok_hosts"` adds the first step of a new flow.
- `flow_new` keys the flow by its file name and says how to add the first step.
- The skill, MCP instructions and `flow_new` say to build Ansible flows with the tools, not as PlantUML, Mermaid or draw.io pictures.
- Faster activation: the flow schema compiles on first use.

### Fixed

- `on_wire` inside a subflow adds the node there.
- `null` for an optional op field counts as not given.
- `maintenance_window` says it takes a duration (`4h`).
- An edit against an old revision shows the current flow again.
- A config file that does not parse is left alone by the setup.

## 0.15.0 — AI assistants edit flows

### Added

- Copilot gets the `ansible-flow` skill, instructions for `*.flow.yaml` and seven tools (`#flowDescribe`, `#flowEdit`, …) without setup. An edit asks first and is one undo step.
- **Ansible Flow: Set Up AI Assistants…** gives Claude Code, Codex CLI and Gemini CLI the same skill and tools through a bundled MCP server: pick the agents and the skill's place (this repository or just you), preview every change. Config files are backed up once; **Remove AI Assistant Setup…** removes only what setup wrote.
- The tools describe a flow by key (`precheck.ok_hosts -> check-ntp`, `fix-ntp/push-config`) and edit it with all-or-nothing batches of ops: add, connect, rewire, patterns, ports, inputs and outputs, bindings, subflows. Errors name the op and the fix; answers list problems added or solved; `tested` is refused.
- A terminal agent's edit acts like a save: the version bumps once per commit and `generated/` is refreshed without overwriting hand edits.
- Hand-written flows may leave out `id:` lines and name nodes by key. The designer shows a _Written by hand_ banner and lists each gap; **Complete IDs** adds the IDs in one edit that keeps the rest of the text. Paste completes hand-written snippets.
- Every problem code has a one-line meaning and fix.

### Changed

- Schema: every property has a description; `id` is optional; references may be keys.

## 0.14.1

### Changed

- _Show in text_ selects the whole node in the text editor, including its contents.
- Faster start: the auto-layout library loads at the first auto-layout instead of at activation; the extension bundle shrank from 1.9 MB to 460 KB.

## 0.14.0 — Canvas menu and shortcuts

### Added

- Right-click menu on the canvas for nodes, groups, wires, subflow entry and exit wires, ports and empty canvas, with icons, shortcut hints, disabled items with reasons, and one submenu per open fail port. Run mode is read-only.
- Keyboard shortcuts with a `?` sheet: Delete/Backspace deletes a selection in one undo step; Ctrl+X cuts; Ctrl+D duplicates; F2 renames; Alt+↑ goes up a level; Shift+F10 or the Menu key opens the menu.

### Changed

- The six lens buttons are one _Lens_ dropdown; _Run for real…_ is under _Run as skeleton_; _Tidy up_, _Show as text_, _Validate design_ and _Keyboard shortcuts_ are in a "…" menu.
- Escape closes only the innermost menu or dialog, else clears the selection.
- Keys the designer handles no longer reach VS Code's keybindings; Ctrl+C/X/V/Z/Y always do.

### Fixed

- Arrow-key nudges were not saved.
- Dialogs and the toast opened behind the Properties page; a dialog's Escape also closed the page.
- Delete on a focused menu item deleted the selection.
- The palette and node dragging were active in Run mode.
- The summary card opened while a menu was open.

## 0.13.2

### Fixed

- Paste and Extract into subflow rearranged auto-laid-out flows; they now store the shown positions of the other nodes in the same undo step.

## 0.13.1

### Fixed

- A right-click selects the node under it (unless it is part of the selection), so _Copy_ copies the right nodes.
- _Paste_ from the context menu lands where the menu opened; from the Edit menu or palette, at the last click, else the middle of the view.
- Text selected on the canvas no longer stops Copy from taking the nodes.

## 0.13.0 — Copy and paste nodes

### Added

- Ctrl+C (Cmd+C), _Copy_, or **Ansible Flow: Copy Nodes** copies the selected nodes of one level as plain flow-file YAML, with inner levels, wires between them, layout and open-on-purpose decisions.
- Ctrl+V or **Ansible Flow: Paste Nodes** pastes on the open level at the pointer, in one undo step; the pasted nodes are selected. New IDs are assigned; taken keys get `-2`, `-3`, … and `from:` references between pasted nodes follow. `tested` becomes `implemented`; wires to nodes not copied are dropped.
- Hand-written snippets paste too (one node, a list, or a `nodes:` mapping). Other text is refused with a reason.

## 0.12.1

### Changed

- An empty `*.flow.yaml` opens with _Create a flow here_, which fills in the New Flow template named after the file and keeps existing comments. An empty file is no longer a problem.
- A `*.flow.yaml` that does not parse shows the error and _Open as text_; it never offers to overwrite the content.

## 0.12.0 — Extract into subflow

### Added

- Select several connected nodes (Ctrl/Cmd+click, Shift+drag) and **Extract into subflow** moves them into a new subflow in one edit, on any level. IDs, inner wires and positions are kept; wires in and out become the subflow's entry and exits; outputs read outside are lifted to subflow outputs and references rewritten. Two ways in, or two places on one exit port, are refused. The subflow's status follows its least advanced step.

## 0.11.0 — AWX approvals

### Added

- A flow with top-level approvals runs in AWX as a workflow of segment playbooks with real approval nodes. `generated/<key>.seg_<segment>.yml` is written next to the single playbook, which local and skeleton runs keep using (auto-approved).
- **Set Up AWX Template** creates the segment job templates and the workflow `AFD · <key>` with approval nodes and their timeouts.
- **Launch in AWX** follows the workflow job and its segment jobs; approval nodes show waiting, approved, denied or timed out and open the approval in AWX.
- Check `awx-segments`: an approval inside a subflow, or two that can wait at once.

## 0.10.0 — Inventory target

### Added

- `settings.inventory_target` is applied in generated code: a task runs its binding once on the target instead of the arriving hosts, and subflow steps inherit it. Arriving hosts leave together by `ok_hosts`, or by `failed_hosts`/`timeout` when the target fails beyond `max_fail_percentage` or matches no host.
- Checks: `inventory-target-ignored` on decisions, approvals, parallels and joins; `codegen-target-ports` for ports arriving hosts can never take.
- Real-run and AWX confirmations name every target with its host count; the audit log records them.

### Removed

- The Inventory lens finding that `inventory_target` is not applied.

## 0.9.0 — Import AWX workflows

### Added

- **Import AWX Workflow…**: a workflow job template from the AWX API or an `awx export` file becomes a new flow, laid out at every level. AWX is only read.
  - Job template nodes become tasks bound to the playbook (implemented when it is in the repository, otherwise draft), with their limit, tags, extra data, credential, EE, become and timeout.
  - Nested workflows become subflows; approvals keep their timeout; syncs and system jobs become draft tasks.
  - `success`, `failure` and `always` map to ports; fan-out, several roots and convergence "all" map to parallel and join nodes. Unhandled failures stay open.
  - Survey and extra vars become flow inputs; secret values are imported by name only.
- Schema: `flow.imported_from`.

## 0.8.0 — Lenses

### Added

- Lens toggle in the top bar (None, Inventory, Data, Code, Access, Timing), independent of mode. Each lens fills node chips, adds a panel whose rows highlight their nodes, and lists findings with one-edit fixes.
  - Inventory: hosts matched by the targets, hosts outside them, access variables with their origin, vaulted variable names (never decrypted). Findings: broad targets on failure paths, groups that are not flow inputs, patterns without hosts, production groups.
  - Data: inputs and outputs, data wires from `from:` references, unresolved inputs, unused outputs.
  - Code: binding, collection version, execution environment. Findings: not in the EE, removed, deprecated, versions against `collections/requirements.yml`.
  - Access: credential, inventory user, become, vault references.
  - Timing: serial, timeout, average and p95 of the last 20 real runs. Findings: the slowest path against `flow.maintenance_window`, p95 near a timeout.
- _Mark expected_ and _Reopen_ for findings, with a reason and the Git author.
- Semantic zoom: titles only when zoomed out, two chips at default zoom, summary rows from 1.4×.
- Schema: `flow.maintenance_window`.

## 0.7.1

### Changed

- A `tested` node whose design changes goes back to implemented, and a message names it. _Mark N nodes tested_ leaves out nodes changed since the run started.

## 0.7.0 — AWX

### Added

- Settings `afd.awx.url` and `afd.awx.verifyTls`; commands _Set AWX Token_ (verified, stored in SecretStorage only), _Clear AWX Token_, _Set Up AWX Template_ and _Launch in AWX_.
- _Set Up AWX Template_ picks the project, inventory, execution environment and credentials, checks the project has the generated playbook, creates or updates `AFD · <flow key>`, and records it in `flow.runtime`.
- _Launch in AWX_ confirms targets and commit, launches with the inputs as extra vars, follows the job on the canvas, records it in the audit log, and warns when AWX ran another commit.
- Run mode: nodes show hosts, failed hosts and time; wires show host counts; selecting a wire or node lists its hosts; the run panel shows the job, status, commit and _Open in AWX_. Read-only.
- Local and AWX runs share one run summary, with per-node timings and per-host problems.
- After a passing real run of the current version, _Mark N nodes tested_ sets the implemented nodes it ran to tested.

## 0.6.0 — Implementation mode

### Added

- Implementation mode: nodes show what they run and its state (drift, TODO stub, last run). The _Design vs code_ panel shows the sync source (branch, commit, uncommitted files, environment), matched nodes, drift items with actions, and the last run. A selected node lists its tasks with file and line links.
- _Re-sync from git_ compiles the generated playbook and bound roles in your Ansible environment to find the tasks each node runs; it re-syncs after each save while a scan is shown.
- Drift detection: contract mismatches (outputs, role arguments, module result keys), code without design (uncovered role task files, plays for deleted nodes), and design without code (unbound nodes, missing roles, playbooks or generated code).
- Drift actions: Update design, Open code, Add to subflow, Generate stub (role scaffold and binding), Write argument_specs, Bind…, Ignore… with a reason and Stop ignoring, Regenerate, Re-sync.
- Renaming a node output rewrites downstream `from:` references in the same edit.

## 0.5.0 — Bindings and the module catalog

### Added

- Node properties page with General, Implementation, Inputs and outputs, Ports and Execution:
  - **Find** modules in the environment's catalog, roles from `roles_path` and playbooks from the repository, with badges (in EE, check mode, diff, read-only, other platform, deprecated).
  - **Understand**: docs, parameters, returns that can become node outputs, examples, role argument specs, a playbook's plays.
  - **Configure**: a form from the argument spec; `{{ name }}` input chips, where `@` offers node inputs, flow inputs and upstream outputs and adds missing ones; the register name; a checklist and the generated task.
  - **Save binding** in one edit and one undo step. Roles without argument specs and playbooks take free-form variables.
- Module catalog built from your environment's collections and indexed locally; search matches names, abbreviations ("ip address" finds `ipaddr`) and descriptions, prefers collections in use and inventory platforms, ranks deprecated modules lower, and follows redirects. Command _Rebuild Module Catalog_.
- Code generation passes upstream outputs as play variables, reads registered module results, sets placeholder facts for unbound nodes with outputs, and runs playbook bindings on the arriving hosts.
- Checks: `binding-unknown-var`, and with the catalog `binding-not-in-ee`, `binding-removed`, `binding-redirect`, `binding-deprecated`, `binding-no-check-mode`, `binding-missing-param`, `binding-unknown-param`. `from:` may point into an output (`key.output.path`).
- Renaming a node input rewrites the binding's Jinja reads.

## 0.4.0 — Subflow levels

### Added

- Open a subflow by double-click, Enter, the inspector or the preview card; _Back_, a breadcrumb, inherited-context chips and a viewport per level. Revealing a problem opens the right level.
- Boundary frame showing the subflow's ports, with editable entry and exit wires and exit reasons.
- Checks: `boundary-no-entry`, `boundary-port-unfed`, `inner-exit-unmapped`.
- Preview card on subflows and bound nodes, with _Peek code_ and _Open subflow_.
- Auto-layout and _Tidy up_ on inner levels.

## 0.3.1

### Fixed

- With the Red Hat YAML extension, `*.flow.yaml` was validated against an unrelated SchemaStore schema, giving false "Property … is not allowed" errors. The extension now provides the flow schema for `*.flow.yaml`, with completion and validation in the text view.

## 0.3.0 — Code generation and local runs

### Added

- Code generation: one playbook per flow level in `generated/`, plays in graph order, routing of every port (including `unreachable`, `unchanged` and `timeout`), decisions, approvals (auto-approved locally), parallel and join, subflows and `max_fail_percentage`.
- Generate on save (`afd.codegen.onSave`): writes only changed files, never overwrites hand edits, removes stale level files. Command _Generate Playbook_.
- Ansible environments: a Docker or Podman execution environment image, or a local interpreter. Settings of this extension win over the Red Hat Ansible extension's. Native Windows needs a container.
- _Run as skeleton_ (check mode) and _Run for real…_: inputs remembered per flow, a real-run confirmation with inventory, host count and production-looking groups, the vault password asked per run and passed only in an environment variable, a local audit log, and results mapped back to the nodes.
- _Check Generated Code (Syntax)_ runs `--syntax-check` and reports errors in the Problems panel.
- Checks: `port-role-unroutable`, `timeout-without-setting`, `no-targets`.
- The inspector shows each node's generated play.

## 0.2.0 — Ports and failure patterns

### Added

- Ports appear on demand: at rest only wired, open-fail and open-on-purpose ports; hover, selection or an open menu shows all of them.
- Port menus: suggestions for open ports, Insert, Rewire and Disconnect for wired ones, and connecting to another node by clicking it.
- Failure patterns: Rollback from backup, Notify on-call and stop, Retry with backoff, Exclude and report, Stop flow, Connect/Skip to Done, Escalate approval, Send run report. One undo step each; drag from the palette onto a port or node.
- Open on purpose: a reason is required and the author is recorded; wiring the port removes it.
- Checks: `rollback-unreachable`, `duplicate-decision`, `decision-not-fail`.

### Fixed

- Selecting a node created by Quick add or a pattern while another node was selected made the canvas loop.

## 0.1.0 — First version

### Added

- Visual editor for `*.flow.yaml`. Every canvas action is a minimal text edit, so undo, dirty state and save work as in VS Code, and comments and formatting are kept.
- Flow model, port catalog and validation, with open fail ports reported in the Problems panel.
- Design canvas: node types and statuses, ports, wires, palette, Quick add, inspector, flow description and the open-port banner.
- Automatic layout for flows without positions, and _Tidy up_.
- `flow.version` bumped once per commit relative to Git HEAD.
- Light, dark and high-contrast themes.
