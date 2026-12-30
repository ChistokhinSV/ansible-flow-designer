# Debug a flow

A debug run is a [step-by-step run](step-by-step.md) that also lets you look inside: at each pause
you see the variables of every host, evaluate Jinja expressions, and the run can pause where a
condition holds or where a host fails a step, then run that step again. In VS Code it is VS Code's
own debugger: Call Stack, Variables, Watch, the Debug Console and Breakpoints.

It needs ansible-core 2.19 or later in the run environment. It runs where your other runs run:
local, a container, WSL or an SSH host ([runs and environments](runs-and-environments.md)), not in
AWX. On an older ansible-core the run still pauses, and the Debug Console says why no variables are
shown.

## Start one

- **Run ▾ › Debug…** in the designer's top bar, or **Ansible Flow: Debug Flow…** in the Command
  Palette. The launch dialog opens; its button reads **Debug**. Tick **Pause before the first
  step** (beside the button) to stop at once; otherwise the run goes on to the first pause point
  or failure. **Change** beside the environment or the inventory brings the Debug dialog back with
  what you typed (secret inputs are typed again).
- Or press F5 with a flow open and no `launch.json`, or add a launch configuration of type
  `ansible-flow` (Run and Debug view › create a launch.json › Ansible Flow):

```json
{
  "type": "ansible-flow",
  "request": "launch",
  "name": "Debug flow",
  "flow": "${file}",
  "mode": "check",
  "stopOnEntry": false,
  "inputs": { "devices": ["edge-rtr-01", "edge-rtr-02"] }
}
```

| Attribute     | Meaning                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `flow`        | the `.flow.yaml` to debug                                                                                    |
| `mode`        | `check` (check mode, the default) or `real` (asks first, naming the hosts, as Run for Real)                  |
| `stopOnEntry` | pause before the first step                                                                                  |
| `inputs`      | flow input values; the ones left out are asked for. Never put a secret here                                  |
| `target`      | `local` (the default) or `server`: see [on Ansible Flow Server](#on-ansible-flow-server)                     |
| `operation`   | with `target` `server`: the server operation's name, when several run the flow (`config` before, still read) |

A debug run in check mode is like any check mode run: bound steps report what they would change,
and a step set to run even in a check (`check_mode: false`) changes the hosts. The launch dialog
lists those steps, the tasks of the roles, playbooks and task files they use included, and the steps
it cannot know that of.

## On Ansible Flow Server

A flow that only works in the server's network (its inventory, its credentials, hosts your machine
cannot reach) is debugged there, from VS Code. Set the server up first:
[Run on Ansible Flow Server](server.md).

- **Run ▾ › Debug on Server** in the designer's top bar, **Ansible Flow: Debug on Server** in the
  Command Palette, or a launch configuration with `"target": "server"`.
- The run goes on the server, with the flow's operation; the session is VS Code's
  debugger as for a local run: pause points, Step, Continue, Retry, Variables, Watch, the Debug
  Console and the canvas all work the same.
- **In check mode your work is sent** when it differs from the server's commit (HEAD not pushed,
  or uncommitted changes), as **Check My Work on Server** does, so you debug what you see. A real
  run (`"mode": "real"`) runs the server's commit, asks first, and is refused while your work
  differs: push it.
- **With no pause point the run pauses before every step,** the first one included: a run on the
  server pauses at pause points or at every step.
- The server decides who may: starting a debug run needs edit access to the flow (or run access
  where the workspace lets operators debug), and only who started it drives and inspects it. Its
  secrets stay masked, as on the server's pages.

**Stop** stops the run on the server. To leave it going, attach instead:

```json
{
  "type": "ansible-flow",
  "request": "attach",
  "name": "Attach to server run",
  "flow": "${file}"
}
```

| Attribute | Meaning                                                                                  |
| --------- | ---------------------------------------------------------------------------------------- |
| `flow`    | the `.flow.yaml` whose debug run to attach to                                            |
| `run`     | the run's id on the server; left out, the flow's last debug run started from this folder |

While attached:

- An attached session takes VS Code's pause points to the run. **Disconnect** leaves the run going
  on the server; **Stop** ends it.
- **After a window reload** VS Code attaches again by itself to a debug run it was following, if
  the run still goes. A pause waits as long as the server allows (an hour unless set otherwise),
  then the run stops.

## At a pause

Every pause holds all hosts, wherever it comes from.

- **Call Stack** has one thread per host, the host name first: `edge-rtr-07 · failed`,
  `edge-rtr-01 · waiting`, `core-01 · matched`. The pause stops on the first failed or matching
  host. Its frames are the step and the subflows around it, each on its `key:` line in the
  `.flow.yaml`; picking a frame shows that step on the canvas.
- **Variables** shows, for the host of the frame you picked:
  - **Step inputs**: the step's inputs as the run has them, also those the flow data gives;
  - **Host variables**: inventory variables, set_fact values and registered results (not the
    values the generated code keeps for itself, such as `afd_failed_task`; Evaluate still reads
    them);
  - **Flow data**: the run's flow inputs;
  - **Facts**: read only when you open it.

  A template is shown as its text, not rendered. An input read from a script step's output
  shows the value the script printed, or, when it printed none, why it is unset ("collect.serial_number
  is unset: the script did not run (check runs skip scripts) or did not print it"). A long list or
  dict loads in pages. A value cut at
  64 KB says so first, with its whole size: `(cut at 64 KB: 70000 characters in all) "xxxx…"`.
- **Masked values** say why, never how long they are: `masked: vault`, `masked: no_log`,
  `masked: credential`, `masked: external secret`, `masked: secret-looking name`
  (an SNMP community too), `masked: password in a URL` (`https://user:password@host`, hidden whole).
  A value that is
  a known secret (a credential's, a secret provider's, a vaulted one) says so, also under a
  secret-looking name. A copy made by a filter (`b64encode`, `to_json`, `~`) is masked too.
- **Debug Console** and **Watch** evaluate a Jinja expression for that host, as you would write it
  in a decision (`{{ }}` around it is fine; a pause condition is read the same way). A lookup, `query`, the `vault` and `unvault` filters
  and names starting with `_` are refused, and so is what reads the environment or the files of the
  machine that runs Ansible, where credentials are: the filters `expandvars`, `expanduser`, `fileglob`
  and `realpath` and the tests `file`, `directory`, `link`, `exists`, `same_file`, `mount` and
  `vaulted_file`. A variable that uses one of these, or a lookup, is not evaluated either: the answer
  says which one it was, and the run itself has the value as always. The console says "Refused: …" (for a lookup, "lookups are not allowed in Evaluate"). An expression that is not finished is an error, and a bracket or quote left open is named: "Error: A bracket (() is not closed". An expression stops after
  2 s. Evaluate only reads: it sets nothing and runs no task.
- An expression that reads a masked value is masked whole, with that value's reason, whatever it
  does with it: `password | reverse | join`, `password[0:4]`, `password | length`,
  `password == 'guess'` and `password | hash('sha1')` all read `masked: …`. So does one that
  reads a dict or list with a masked part (`creds | dict2items`), while a plain part of it
  (`creds.user`) is shown. `hostvars[...]` and `vars[...]` count too: a name made of written
  parts (`vars['db' ~ '_password']`) is that variable, with its reason; with a host or a name
  chosen at run time (`hostvars[inventory_hostname].x`), the value is checked on every host.
  What a task made from a part of a secret and stored under another name (a fact with
  `password[0:4]` or its hash) is a value of its own, which the debugger cannot tell from others:
  give such a fact a secret-looking name.
- The Debug Console also shows the reason of each pause and the lines log points write.

**Continue** (F5), **Step Over** (F10, runs the step and pauses before the next) and **Stop**
(Shift+F5) work as in a step-by-step run. **Step Into** (F11) does what Step Over does: the run
pauses before the next step, also the first step inside a subflow. Step Out is not there yet; the
Debug Console says so, and the run stays paused.

## Pause points and breakpoints

A pause point on the canvas is a function breakpoint in VS Code's **Breakpoints** view, named
`<flow key>:<step key path>` (`edge-baseline:push-baseline/apply`), and the other way round: add,
change or remove one in either place. You can also set a breakpoint in the `.flow.yaml` text on a
step's `key:` line; a breakpoint on another line stays hollow and says why.

Right-click a step that has a pause point and choose **Edit Pause Point…** (or edit the breakpoint
in VS Code); a step without one offers **Add Pause Point** first:

- **Always pause**: as a plain pause point.
- **Pause when** a condition: a Jinja condition checked per host before the step. All hosts wait
  when any host matches, and the pause names the hosts that matched. A condition that cannot be a
  Jinja expression (an operator with nothing after it, an unclosed quote or bracket, two operators
  in a row, a lone `!`) is not saved: the dialog stays open and says why. A condition that fails
  says so in the Debug Console and does not pause. A condition that reads a masked value is not checked
  (its true or false would tell the value): the Debug Console says so for each host. In VS Code it
  is the breakpoint's condition.
- **Only after it is reached N times**: counts the hosts arriving at the step (those the
  condition matches, when there is one) and pauses where the count reaches N. In VS Code it is the
  hit count (`3` or `>=3`). Such a pause says "reached 3 times".
- **Log only, never pause**: writes a message per host (Jinja, secrets masked) to the Debug Console,
  the Run panel's **Log points** and the run's output (`Log point <step> · <host>: <message>`).
  Each `{{ }}` of the message that reads a masked value shows `********`, the rest as written. In
  VS Code it is a log point; set on the canvas, it shows in Breakpoints as a function breakpoint
  and keeps its message.
  A log point is not a pause point: when Step pauses before its step, the pause reads "Paused
  before Check the host · 2 hosts" (no "at a pause point"), and the Run panel's line on what
  Continue does ("1 pause point: Continue runs on to the next one.") does not count log points.

A point with a condition or a count has a dot with a bar; a log point a diamond. Hover over it to
read its settings. These settings work in debug runs; a step-by-step run pauses at the point
always, and passes a log-only point.

## When a host fails

A debug run pauses where a host fails a step (the **Host failed** filter in the Breakpoints view,
on by default) and, if you turn it on, where a host is unreachable (**Host unreachable**). The same
two checkboxes are in **Edit Pause Point…**: once a debug session has started, they show what the
Breakpoints view has. Ticked there, before or during a debug session, they hold even while the
Breakpoints view still shows them as they were. A change you make in the Breakpoints view wins,
but only for the checkbox you changed: unticking **Host failed** there leaves **Host unreachable**
as **Edit Pause Point…** has it.

The canvas shows a bar over the flow: "Paused after Apply config: 1 of 4 hosts failed
(attempt 1)" ("1 of 4 hosts unreachable" when they could not be reached; the run's output says
the same), each failed host with its task and message, and:

- **Retry** runs the step again on the failed hosts. The step runs again and changes it made on the
  hosts are not undone. It runs the step as it was when the run started: after you correct the flow,
  stop and start a new run. If it fails again, the run pauses again (attempt 2), still with every
  host waiting. In VS Code: the
  **Retry** button in the designer's step bar, or **Ansible Flow: Retry Failed Step**; the
  exception's text says so too.
- **Continue** sends the failed hosts where the flow says (the fail port's wire, or a failed end).
- **Stop** ends the run there, after the step: the failed hosts stay failed at it (they do not go
  on by the fail port), and the others are stopped after it. The Run panel's **Debug** section says "Stopped after <step>", each host
  "stopped after <step>", "failed <step>, then stopped" or, for a host that could not be reached,
  "was unreachable at <step>, then stopped".

While the Run panel shows the failed hosts, the warning and the buttons, the bar says only the
reason and the time left. When any of them goes out of view (you scroll or hide the panel, select a
step or change the mode), the whole bar is back at once.

In the Run panel a debug run reads **Local debug run (check mode)** and its status **paused,
debugging**; the run in progress is the **Run shown** until it ends and joins the kept runs,
listed there as a **debug run**. A
designer opened at a pause (from a launch.json debug session) opens in Run mode, with the ring on
the paused step. The Debug dialog shows the **Vault password** field as soon as the hosts typed
reach an inventory with vaulted values, also the first time it opens, and takes it away when
you change the targets to hosts with none.

Retry is not offered for a rolling subflow (it runs as one play) or a host that failed outside the
step's rescue (a missing role, an include error: Ansible takes the host out of the run). There the
bar still names each host's task and message, says once why there is no Retry, and **Continue** or
**Stop** remain; the run's terminal line then offers only Continue or Stop. Run the flow again from
that step as a new run instead.

The paused step reads "1 host failed · paused", and "1 host failed · paused · 2 waiting" when
other hosts wait there too (three hosts in all, one failed).

On Ansible Flow Server's pages the Debug dialog names the page's debug toolbar keys: **F10**
(Step), **F5** (Continue) and **Shift+F5** (Stop). Right-clicking a step for its menu there leaves
the side panel folded; click the step to open its details. With no pause points on the flow,
**Pause before the first step** stays ticked there and says why: such a run pauses before the
first step anyway, as the server's Launch page says.

## Good to know

- The pause points, their settings and the failure filters are kept for this workspace, not in the
  flow file.
- A debug run waits for an answer as long as a step-by-step run (`afd.run.stepTimeout`).
- One debugger per flow: while a run debugs the flow (another VS Code window, an agent), Debug is
  refused and says who has it ("a debug run in VS Code"). **Stop It** in the refusal asks that run
  to stop, at its pause, and frees the flow; then start yours again. The Run panel names the
  refused one **Debug run (not started)**, with the reason as its status; it is not kept. In VS Code in a browser a
  closed tab keeps its paused run for a while, and this is how you get the flow back: the run
  stopped this way is kept under **Run shown** like any other.
- A step-by-step or debug run uses a strategy plugin of its own. ansible-core 2.19 and later warn
  that strategy plugins outside `ansible.builtin` are deprecated; the run leaves out that one
  warning, and every other deprecation warning still shows.
- On Ansible Flow Server's pages the canvas has the same Edit Pause Point… and failure bar.
