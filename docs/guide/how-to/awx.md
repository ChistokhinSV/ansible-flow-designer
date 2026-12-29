# AWX

Run flows in AWX (or the automation controller of Ansible Automation Platform) and follow them on
the canvas. Step by step: [Tutorial 3](../tutorials/03-awx-end-to-end.md).

## Connect

- `afd.awx.url`: your AWX, e.g. `https://awx.example.net`. `afd.awx.verifyTls` (default on): turn
  it off only for a lab with a self-signed certificate.
- An `http://` address is refused, because the token would travel unencrypted. For a lab AWX
  without TLS, turn on `afd.awx.allowHttp`. Both `verifyTls` and `allowHttp` are read from your
  user settings only, so a repository's `.vscode/settings.json` cannot weaken them.
- **Ansible Flow: Set AWX Token**: a personal access token (Users → Tokens in AWX). It is checked
  against AWX and kept in VS Code's SecretStorage only. **Clear AWX Token** removes it.

## Set up the template

**Ansible Flow: Set Up AWX Template**, once per flow:
1. Pick the AWX project that holds this repository, an inventory, an execution environment
   (ansible-core 2.19+) and credentials. In a format 2 flow that already names its credentials and
   execution environment (`flow.runtime`), those are used and only the rest is asked.
2. The extension creates or updates the job template `AFD · <flow key>` for the generated
   playbook. A flow with top-level approvals gets a workflow of segment templates instead
   ([approvals](approvals.md)).
3. It writes the name to `flow.runtime`; a format 2 flow also keeps the credentials and the
   execution environment there, by name. One set per template: a format 2 flow has no credential
   or environment on a node (the upgrade moves them to the flow).
4. It writes the template's **survey** from the flow inputs, so whoever launches the flow in AWX is
   asked for them: host lists as comma-separated text, text, whole numbers, and secrets as
   passwords. Booleans, lists and mappings are not asked (a survey would hand them over as text);
   they stay extra variables. A survey someone changed in AWX is kept unless you choose
   **Replace Survey**; ours is updated as the inputs change.

AWX runs what its project checks out: commit and push the flow and `generated/` first. If AWX does
not find the playbooks, the setup stops and names them.

## Launch

**Launch in AWX** (under the arrow of **Run as Skeleton** in the top bar, or the Command Palette):
- asks for the flow inputs, then confirms the targets and the commit;
- warns when AWX would run another commit than your HEAD (uncommitted changes, or commits not
  pushed); a commit pushed to its upstream reads "Pushed to its upstream: AWX runs what its
  project's remote has." (AWX's project may use another remote);
- launches with the inputs as extra vars and follows the job's events until it ends;
- when AWX does not answer the launch, says that it is not known whether the job started, and names
  the jobs with the same inputs that AWX shows since. It never launches a second time by itself.

**Stop** in the top bar (or **Ansible Flow: Stop Run**) cancels the job or workflow in AWX; the
run panel follows it until AWX reports it canceled. The same goes for a run followed again after
a reload.

While it follows the job, a notification shows **Following AWX job …** with a **Cancel** button.
Cancelling, or 12 hours without the job ending, stops following only: the job keeps running in
AWX, and a message offers **Cancel It in AWX** or **Open in AWX**. AWX keeps a job's extra vars in
its record: the survey asks for secret-looking inputs as passwords, which AWX masks when someone
launches from AWX, but **Launch in AWX** passes the inputs as extra vars, so avoid secret inputs
there.

## Follow the run

**Run** mode shows the last run, AWX or local, read-only:
- nodes: "3 hosts · 1 failed · 2.1 s", coloured ok, warn (some hosts took a fail port), failed (a
  failure was not routed), or dimmed when not reached;
- wires: how many hosts took them;
- select a node for each host and where it went (the port it left by, or that it stopped there
  when no wire leads on); select a wire for its hosts;
- with nothing selected, the run panel shows the job, status, commit, flow version, failed hosts
  and **Open in AWX**.

An AWX job or workflow that ended is kept with the local runs (`afd.runs.keep`), so it is still
there after a reload: **Run shown** lists it as "AWX job #161" or "AWX workflow #162", and picking
it shows its view again, with the job, commit and **Open in AWX**.

A run still going when VS Code reloads (one waiting at an approval, say) is followed again when
you open its flow in the designer: the canvas shows it as it is in AWX, the approval still waiting
or decided since, and keeps it once it ends, like any other. When AWX cannot be reached then, Run
mode says so ("Could not reach AWX to follow workflow #162 again: …") with **Open in AWX**, and
opening the flow again tries once more. **Cancel** on the notification lets the
run go: it keeps running in AWX, and a reload does not follow it again.
A run launched on another AWX than the one `afd.awx.url` names now is not followed or cancelled: the
run says which AWX it is on.

![Run mode following an AWX job](../images/awx-run-light.png)

## Mark tested

After a passing real run of the current flow version (exit 0, every failure routed, no failed end),
the run panel offers **Mark N nodes tested**. In a format 2 flow each of them keeps the run (its
id, the flow version and, from AWX, the commit). A tested node whose design changes later goes
back to `implemented`. Without such a run, a node can be marked tested by hand with a reason
([canvas basics](canvas-basics.md#nodes)).

In a format 2 flow the runtime is worked out from the flow: AWX when it names a template (Set Up
AWX Template writes it), a workflow when approvals split it, else a job.

## Lenses for AWX

The **Access** lens shows the credentials each node runs with (in a format 2 flow, the flow's) and
flags credentials that only AWX can use.
The **Timing** lens uses real-run durations ([lenses](lenses.md)).
