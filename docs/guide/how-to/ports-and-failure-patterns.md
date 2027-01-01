# Ports and failure patterns

Hosts leave a node through its **ports**: the ones that succeeded through `ok_hosts`, the ones that
failed through `failed_hosts`, and so on. Each port is wired to the next node, or left open. Every
**fail port** needs a handler, or a reason to leave it open (**Accept with Reason…**).

## Ports per node type

| Type          | Ports                            | Optional (enable when needed)                   |
| ------------- | -------------------------------- | ----------------------------------------------- |
| start         | `ok_hosts`                       |                                                 |
| end           | `in`                             |                                                 |
| task, subflow | `in`, `ok_hosts`, `failed_hosts` | `unreachable`, `unchanged`, `always`, `timeout` |
| decision      | `in`, `true`, `false`            |                                                 |
| approval      | `in`, `approved`, `rejected`     | `timeout`                                       |
| parallel      | `in`, `branch_1..n`              |                                                 |
| join          | `in`, `ok_hosts`                 | `failed_hosts`                                  |

**Fail ports** are `failed_hosts`, `unreachable`, `timeout` and `rejected`.

Flows from before 0.33 may have an `undo` or `cancelled` port. Neither was ever built: undo steps
are wired by the Rollback pattern, and a cancelled job routes no host. Such a port still shows,
with a warning (`legacy-port`); **Upgrade Flow Format** removes it and its wires, and keeps the
node's `undo` binding.

## What a port looks like

- At rest, a node shows its wired ports, its **open fail ports** (amber) and ports left open on
  purpose (gray).
- Hover or select a node to see every port its type has, with names.
- The banner at the top counts open fail ports and asks about one: _What should happen when
  "Check NTP" fails?_ Its buttons are the first patterns for that port and **Accept with Reason…**;
  **Other Choices** opens the port's menu, and **Next** goes to the next open port.

![The banner](../images/open-ports-banner-light.png)

## The port menu

Click a port.

![The port menu](../images/port-menu-light.png)

- **An open fail port** offers suggestions for its kind. `failed_hosts`: Rollback, Notify On-Call
  and Stop, Exclude and Report, Retry, Stop Flow, Connect to Another Node…, Accept with Reason….
  `unreachable` never offers Rollback: an unreachable host cannot be rolled back.
- **A wired port** offers Insert Node on This Wire, Rewire to Another Node… and Disconnect.
- **An optional port** that is off shows, dotted, when you hover or select the node. Its menu
  starts with **Enable Port**; dragging a wire from it enables it too. The **Behavior** tab of the
  Details lists the node's ports with the same menu (the optional ones it has not enabled under
  **More ports**).

## Failure patterns

A pattern adds a handler node and the wires around it, in one undo step (Retry adds no node):

| Pattern                       | Adds                                                     | Ends at         |
| ----------------------------- | -------------------------------------------------------- | --------------- |
| Rollback from Backup          | a Rollback subflow of undo steps (one per level, reused) | `failed`        |
| Notify On-Call and Stop       | a notify handler                                         | `stopped`       |
| Exclude and Report            | an exclude handler                                       | `excluded`      |
| Retry (module steps)          | retries 3, delay 10 s on the step itself                 | (the same port) |
| Stop Flow                     | nothing but the wire                                     | `stopped`       |
| Escalate Approval (approvals) | a second approval                                        | `stopped`       |

You can also drag a pattern from the palette onto an open fail port or a node.

**Rollback** builds a subflow with one undo step per step the hosts completed on this level,
newest first: the failing step itself, then the ones before it. A step with an `undo` binding in
the file gets an undo step bound to it; the others get steps to build (delete those with nothing to
undo). An undo step takes over **Become** and its user from the step it reverses, and its **Inventory
target**: what a step changed on a device of its own is undone there. Problems names an undo step of
an older Rollback that lacks the target. The next failure port on the level reuses the same Rollback.

### Say what undoes a step

A step's **Behavior** tab has the fold **Undo: what reverses this step**. **Set Undo…** opens the
same picker as the Binding tab: choose a module, role, playbook or script and set its parameters,
then **Save Undo**. **Change…** and **Remove** are there once one is set, and Ctrl+Z takes any of
it back.

- Nothing runs an undo by itself. It is what Rollback builds that step's "Undo …" step from when
  you add the pattern, so set the undos first and add Rollback after.
- A step with an undo has a ↶ mark on the canvas; its hover card says what the undo is.
- On a level that has a Rollback, the flow check adds a note to each bound step it reverses that
  does not say what undoes it. Leave the note on a step that changes nothing (a check, a backup).
- The AI tools set one with `undo` on `add_node` and `update_node`, or `bind` with `as: undo`.

**End nodes:** a pattern reuses an end node of this level only when it has the pattern's key
(`stopped`, `failed`, `excluded`, `done`). Otherwise it adds a new one. So a rejected approval
does not land in "Rolled back" just because both end with outcome failed. To merge two ends,
rewire one port to the other end.

### Say what the hosts came to, and check a rollback

A run counts its hosts once each by the end they reached: "5 hosts: 2 upgraded · 2 skipped · 1
rolled back". Two settings make that count say what you mean.

- **Result label** (an end of the flow, Details › Step): a few words for what a host that ends
  there came to, such as `upgraded` or `skipped`. It shows under the end on the canvas. Without
  one the count shows the end's title. An end inside a subflow is an exit and has no label.
- **Verifies the recovery** (a task or a subflow, Details › Behavior): mark the step that checks a
  host after a rollback, such as a version check or a service test. A ping is enough for "recovery
  verified", where the point is that the host answers again; its effect then reads unknown, because
  nothing looked at what is on it. Wire the step after the rollback: inside the rollback's subflow it
  runs before the rollback is over and verifies nothing (Problems says so).

A rollback step that did not fail says only that it ran. So a host a rollback ran for reads:

| The run shows                            | When                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------- |
| rollback ran · recovery **verified**     | a step marked Verifies the recovery ran on it after its last rollback had ended, and passed |
| rollback ran · recovery **failed**       | the rollback failed for it, or it failed the step that verifies                             |
| rollback ran · recovery **not verified** | anything else: no such step, or one that did not run on this host or proves nothing         |
- A rollback that was skipped for a host did not run for it, and no rollback is said. One that was
  cut off (the run was stopped or lost inside it) did run, and nothing has verified it.
- When several rollbacks run for a host, only a check after the last one verifies: a later
  rollback may undo what an earlier check saw. A rollback skipped for the host does not count.
- Such a host is counted once, as **rolled back**, also when it goes on to a failed end. One whose
  recovery failed is counted as **recovery failed** instead.
- A verifying step proves something only for a host one of its own tasks ran on. It verifies nothing
  when it was skipped there (also when every task of a role was), is bound to nothing, ran once for
  another host (`run_once`) or ran on its own target, or when its playbook has no play for the host.
- A task of it that failed verifies nothing either, also when the failure was ignored
  (`ignore_errors`) or rescued inside a role or a subflow.
- A verifying step that changed the device itself verifies nothing, unless a later task of the same
  step looked at the device and changed nothing. This holds for a role, a playbook (also its
  handlers) and a subflow too. A verifying subflow, role or playbook should end with its check.
- A command, shell or script task cannot say whether it changed anything. When it is all the
  verifying step did on the device, it counts as the check. Beside other tasks, end with one that only
  reads, or give each command `changed_when: false`.
- A flow with a rollback and no verifying step gets the note `rollback-not-verified`. Accept it
  when nothing can be checked.
- The AI tools set both with `result` and `verifies_recovery` on `add_node` and `update_node`.

#### Verify a change

Mark a step that checks a device after a change, such as reading back the NTP servers just set,
with **Verifies the change** in its Details (`verifies_change` in the file). After a run, Ansible
Flow Server says what is known of each device's effect, apart from the changes Ansible reported:

| The run shows          | When                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| effect **verified**    | a step marked Verifies the change ran on it and passed after the last step that may have changed it (or its recovery was verified, and nothing changed it after that) |
| **no effect expected** | nothing that may change it ran or started: in a check, a module or role step only reports what it would change; in a real run, every task reported no change          |
| effect **unknown**     | anything else                                                                                                                                                         |

The effect is unknown when a step reported a change, failed, was cut off or lost its connection to
the device (the change may have come first), and nothing verified it afterwards. "No change" from
these tasks proves nothing, also inside a role, an included task file or a rolling subflow:

- shell, command, raw and script tasks, playbook steps, and web requests that send something. A
  device command task (such as `ios_command`) counts as reading when all its commands start with
  `show` or `display`;
- a task with `changed_when`;
- in a check, a task inside a role that has `check_mode: false`.

A verifying step proves a change by the same rules as a recovery (above). When a run did not record
the order or the work of its steps, as an older run or one in AWX, less can be verified. AWX also does
not say that two names are one device, or over which connection a task ran: there, a change made
through the second name is not seen, and a look at a file counts as a look at the device.

A check that is a role, a playbook or a subflow may also write a report on another machine, such as
the controller (`delegate_to: localhost` or `connection: local`):

- files copied, written or fetched there are no change of the device, and looking at a file there is
  no look at the device. The check has to look at the device itself as well. A report step after the
  check leaves the device verified;
- a device is the same device by its address, by the name DNS or the controller's SSH configuration
  has for that address, or by a second name in the inventory with the same address. A change through
  one name counts for the other. A second IP address of a device, one the inventory does not give,
  counts as another machine;
- a host whose name the controller cannot look up, such as one only a jump host knows, may be any
  other host. When it changes after another host was checked, that host reads unknown, and so does it
  the other way round. Hosts changed together and then checked together stay verified. An IP address
  (`ansible_host`) for each host settles it;
- over a network connection (`network_cli`, `netconf`, `httpapi`), a task that works with files does
  so on the controller, and so looks at nothing on the device;
- the controller is a device of the run when the inventory connects to it with
  `ansible_connection=local`, also when a task reaches it over SSH by its own name or address.
  Devices managed over an API are often all given that way: a file
  written on the controller then counts as a change of each of them;
- a machine the inventory does not have, such as a backup server, is told apart from the devices by
  its IP address. Where a name of either has no address on the controller, every device may be that
  machine and reads unknown until a later check. Adding the server to the inventory settles it;
- a command run there may still reach the device, so it reads unknown. Give it `changed_when: false`
  when it changes nothing;
- `uri`, `wait_for` and the modules of a collection count as work on the device wherever they run;
- `ping`, `pause`, `wait_for_connection` and a `wait_for` with neither a port nor a path look at
  nothing. A check that does nothing else, whatever it is marked, leaves the effect unknown;
- a task with `check_mode: true` only shows what it would change: it counts as a look.

The AI tools set it with `verifies_change` on `add_node` and `update_node`.

### Stop the run for every host

By default a failure concerns the host that failed: it goes down its fail port, and the other
hosts go on. When one failure must halt the whole change (the first upgraded device does not come
back, a pre-check finds the wrong maintenance window), wire it to an end that stops the run.

1. Select the end and open **Details**.
2. Set **Outcome** to **failed, and stops the run**, and confirm with **Stop the Run Here**.

The end shows **stops all** on the canvas. When a host reaches it:

- steps that have not started are not started, for any host. A task that is already running
  finishes: Ansible does not interrupt it;
- in a subflow that runs in batches, the hosts of the batches still to come never start;
- an approval after it asks nobody, also when hosts already wait there;
- the run ends failed. The host that reached the end reads failed; each host that was still going
  reads **stopped before** its next step. Nothing is rolled back unless a step did it before the
  end: wire the rollback in front of the end when the hosts need one.

Hosts on a branch beside the failing step may already have passed their step when the stop comes:
the stop takes effect at the next step that starts.

- Only an end with outcome failed stops a run. On any other node the mark is reported
  (`stops-not-failed-end`) and does nothing.
- In the file it is `stops_run: true` on the end. The AI tools set it with `stops_run` on
  `add_node` and `update_node`.
- In a [scenario test](scenario-tests.md), a host the stop left behind is expected as `(stopped)`.

## Choose what an unwired fail port means

A flow says what its authors must do about failures, in the flow's description (click the flow's
name) under **More**:

- **Unwired fail ports › Must be wired or accepted** (the default): every fail port of a step is a
  question until it has a wire or is accepted.
- **Unwired fail ports › Stop the failed host (Ansible's default)**: a step's unwired fail port is
  not reported. The host that fails there stops and fails the run, as in a plain playbook. An
  approval's ports still need a wire or a decision. A flow imported from a playbook starts this way.
- **Accepting a problem or an open port requires a reason**: when ticked, every Accept needs a
  reason, and a decision without one is reported.

In the file these are `flow.policy.fail_ports` (`handle` or `stop`) and `flow.policy.reasons`
(`optional` or `required`). Assistants always give a reason when they accept something.

## Keep a fail port open

Some failures should just fail the run, for example a read-only check during a change window.
Choose **Accept with Reason…**. The reason is optional: **Accept** records the decision as it is,
and a reason you type is kept with it. The flow records it with your Git user name (shown here by
key; the file stores the node's ID):

```yaml
decisions:
  - kind: accepted
    node: check-ntp
    finding: port:failed_hosts
    reason: Read-only check; failing the run is enough
    by: Jane Example
```

(In a format 1 flow the same decision reads `kind: open_on_purpose` with `port: failed_hosts`.)

The warning goes away. The hosts still fail at the end of the run, with your reason in the
message. Wiring the port later removes the decision in the same edit.

## Success ports that lead nowhere

A success port (`ok_hosts`, `unchanged`, a decision branch) that is not wired strands its hosts:
they stop there without reaching an end node. The designer warns at every level:
`success-port-unwired` on the top level, `inner-exit-unmapped` inside a subflow (wire it on, or
make it an exit of the subflow).

## What happens at run time

Every task rescues its failures, so failed hosts take their port instead of stopping the play. A
final **outcome play** fails the hosts left on open ports or on failed end nodes. The job still
ends red, but every branch runs first.

A module step without the optional `unreachable` port treats unreachable hosts as Ansible does:
they fail the run (or the enclosing subflow's `unreachable` port, when it has one). The banner does
not count this, since nearly every step would be listed; enable `unreachable` on the steps where
you want to handle it.

Ansible ends a run when a play loses every host it has. A role or task file step keeps the run going
for the hosts of other branches: `localhost` is in its play and leaves before the work, so you see
it in the output and in `ansible_play_hosts_all`. With a `--limit` that leaves `localhost` out, with
batches, and for a playbook step this is not possible: the run fails there, the hosts it never got
to are shown as stopped, and Problems says so beforehand (`step-can-end-run`). In batches that is
when all hosts of one batch are lost, with `serial: 1` the first lost device: the batches before it
get no later step either.

A playbook step loses this limit when you expand it: right-click it and choose
[Expand into Subflow](roles.md#a-playbook-step). Where a limit is left, a real run asks first: the
launch dialog lists the steps that can cut the run short and wants a tick at **Run it anyway**. A
problem you accepted with a reason is not asked about.

**Max failures** (`max_fail_percentage`) says how many hosts may fail before the step has failed for
all. Past it, what comes next depends on the step's wires, or those of a subflow around it:

- A fail port or `always` leads to a step, such as a rollback: every host of the step takes
  `failed_hosts`, also the ones that did not fail, so all are rolled back. With `serial`, the batches
  not yet started do not do the work and take the same way.
- It leads to no step: the run stops there for every host.

The limit is a share of all hosts of the step. With `serial`, the failed hosts are counted after each
batch. **Max fail per batch** (`max_fail_per_batch`) makes it a share of each batch, counted for that
batch alone, as in a playbook: with two hosts at a time and a limit of 49, one failed host stops the
batches behind it.

A device that is lost counts as a failed one, in a module step and inside a role or a task file. A
playbook step counts nothing (set the limit in the playbook's own plays), nor does a subflow (set it
on the steps inside): Problems names a limit there (`fail-limit-not-counted`).

Where the way of the failed hosts comes back to the main way, the run goes on after it. Problems says
so (`fail-limit-goes-on`); end that way where too many failures must stop the run.

See also: [control flow](control-flow.md), [problem codes](../reference/problems.md).
