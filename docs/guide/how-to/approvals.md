# Approvals

An **approval** node lets a person decide whether hosts go on: `approved`, `rejected`, and an
optional `timeout` port.

## Who decides

An approval node can say who may decide it, who is told it waits, and what they read first. Set
them in the node's Details (Approvers, Notify, Message), or in the flow file:

```yaml
- key: change-approval
  type: approval
  title: Approve the change
  settings:
    timeout: 4h
  approval:
    approvers: [change-board, dana]
    notify: [netops-oncall]
    message: Check the change ticket and the maintenance window
```

- `approvers`: users or groups, by login or group name, who may decide. Without it, whoever the
  runner lets approve. On Ansible Flow Server's pages an empty **Approvers** says who that is
  ("Asks: change-board, Sam Reyes").
- `notify`: users or groups told it waits, beside the approvers.
- `message`: what the approvers read before deciding. Like a summary (below) it is Markdown with
  `{{ }}` values that the run renders when hosts reach the approval, so it can name the hosts and
  values it is about. In AWX the text as written becomes the approval's description.

[Ansible Flow Server](https://github.com/ChistokhinSV/ansible-flow-server) reads them. AWX sets
its approvers in AWX, and local runs approve by themselves. Who approves is not part of what the
node does: changing it keeps the node tested.

## A summary computed by the run

A **summary** is a template the run renders, so the approvers read what the flow found: which hosts will change, how large the difference is. An **end** of the flow takes
one too: what the finished run says. Set it in the node's Details (**Summary**), or in the file:

```yaml
- key: change-approval
  type: approval
  title: Approve the change
  inputs:
    target_version:
      type: string
      from: plan.target_version
  summary: |
    **{{ afd_hosts | length }} hosts** go to {{ target_version }}:

    {% for host, has in afd_each | dictsort %}
    - {{ host }}: now {{ has.target_version }}
    {% endfor %}
```

- It is Markdown with Jinja values, and HTML is allowed. Ansible Flow Server renders it (scripts
  and the like removed); VS Code's Run panel shows the Markdown that notes on the canvas show
  (paragraphs, lists, bold, italic, code, links), and HTML tags as text.
- It is rendered **once per run**, when hosts reach the step, not per host. It reads:
  - the step's inputs, as the first host there has them;
  - `afd_hosts`: the hosts that reached the step;
  - `afd_each`: each of those hosts with the step's inputs it has (`afd_each['fw-01'].target_version`);
  - `hostvars`, for anything else a host has.
- Everything the text reads must be an input of the node, also what it reads of each host through
  `afd_each` (`has.os_version`). Problems names what is not (`template-unknown-var`), with **Add as
  input**.
- A summary that cannot be rendered (a variable no host has, a filter that does not exist) is left
  out and the task says why in the run's output. No host fails for it.
- The text is kept with the run (at most 20,000 characters): do not put secrets in it.
- Where it shows: for an approval, with the question, where the runner asks a person (Ansible Flow
  Server), and in the step's Run tab; for an end, in the Run panel under **Summary**. AWX keeps
  showing the `message` as the approval's description: it cannot render one per run.
- What it may use: Markdown and HTML for text marks, lists, tables, headings and links. Styles and
  pictures (`<p style="color:red;">Checked {{ afd_hosts | length }} hosts</p>`, `<img>` from
  `https`) show only when you trust the HTML: the setting **Ansible Flow: Run: Summary HTML**
  (`afd.run.summaryHtml`) set to `trusted` in VS Code, and **Summary HTML** set to `trusted` on
  Ansible Flow Server. Scripts, forms and frames are always removed.
- **Message** and **Summary** are edited in a box that colours `{{ }}`, offers the variables the
  step can read (with `afd_hosts` and `afd_each`) as you type, and shows where a name's value comes
  from when you hover it. A variable picked that the step does not have yet becomes one of its
  inputs. The expand button beside the label opens the box large: `Ctrl+Enter` (or **Keep**) keeps
  the text, `Escape` drops it. Every field of several lines in Details has that button.
- On any other step, or on an end inside a subflow (an exit), nothing shows it
  (`summary-not-shown`).

## Runs that wait for a person

A runner that waits between the segments (Ansible Flow Server, or a program using `runSegments`
from `@ansible-flow/node`) runs the same segments as AWX, with one difference: it can tell a
**timeout** from a **rejection**, so hosts that waited too long take the approval's `timeout` port.
In Run mode the approval shows **waiting for approval**, then who decided, when and their comment.
Where the runner lets you decide, its Run tab has **Approve** and **Reject** with a comment.

On Ansible Flow Server the Run tab also says how the run compares with the earlier check of the same
operation: "Compared with check 12: inputs and devices differ; inventory not verified", or that
there was no check to compare with. It names what differs, not the values; the server's run page
shows the whole comparison. Your decision is of that comparison: if it changed since it was shown,
the server refuses the decision and asks you to look again.

## In AWX: real approval nodes

A flow whose approvals are on the **top level**, with **one waiting at a time**, runs in AWX as a
**workflow**:
- the playbook is cut into segments at each approval (`generated/<key>.seg_*.yml`, written on save);
- _Set Up AWX Template_ creates a job template per segment and the workflow, with an approval node
  at each gate. The approval's `settings.timeout` becomes the AWX timeout;
- approving continues with the hosts that waited at the gate; denying, or a timeout, sends them to
  `rejected` (AWX cannot tell the two apart, so route `rejected` and `timeout` the same way);
- if nobody reaches a gate, AWX skips it without asking anyone.

In Run mode the approval node shows **waiting**, **approved**, **denied** or **timed out**, with a
link to decide it in AWX. See [AWX](awx.md).

**An approval on one branch of a parallel:** the other branch goes on while hosts wait. Where the
branches meet again (a join, or a step both lead to), hosts that wait at the approval stay before
it until the decision, and then go through once. Hosts that do not wait are not held back. On
`rejected` an **any** join still lets hosts on that came by the other branch; an **all** join does
not.

**Steps that work once:** a step with an **Inventory target**, or with `run_once`, does its work once
for the hosts that arrive together. When some hosts reach it without the approval and others only
after the decision, a run that waits does the work twice: once for each part. Problems says so
(`once-per-part`). A local run that approves by itself does it once.

Approvals inside subflows, or two that could wait at once, cannot become segments, for AWX or for
a runner that waits for a person. The validator says why (`awx-segments`); they still run locally.

## In local runs: you choose

Local runs (skeleton and real, from VS Code) approve every approval by themselves. The generated
playbook says so in its header, and logs "Change approval: approved in this local run".

To take another port, pass the extra var `afd_approvals` with the approval's key path when you run
the generated playbook from a terminal:

```bash
ansible-playbook -i inventories/lab/hosts.yml generated/firewall-upgrade.yml -e '{"afd_approvals": {"approve": "rejected"}}'
```

- The key is the approval's key, or `subflow/approval` inside a subflow.
- Values: `approved`, `rejected`, and `timeout` when the approval has that port.
- Any other value stops the run with an error naming the allowed values.

## Patterns for approvals

A host that a decision sends to a failed end says so in the run's output: "Rejected at [approve]
Change approval. Ended at [stopped] Stopped (outcome: failed)" (or "No decision in time at …").
Ansible still prints the lines of the generated playbook where that host failed.

On `rejected` or `timeout`: **Stop Flow**, **Notify On-Call and Stop** (it notifies the
requester), or **Escalate Approval** (a second approver whose `approved` rejoins the flow).
