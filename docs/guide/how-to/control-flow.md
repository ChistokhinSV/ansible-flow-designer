# Decisions, parallel branches, approvals and ends

## Decision

A decision sends each host to `true` or `false` by a **condition**: a Jinja test without braces,
evaluated per host.

```yaml
condition: fw_version == target_version
```

- A condition reads the node's **inputs**, like a task's parameters: give the decision inputs
  `fw_version` (`from: normalize.fw_version`) and `target_version` (`from: flow.target_version`).
- The validator warns (`condition-unknown-var`) when a condition reads anything else, and says where
  the value could come from. Ansible's own variables (`inventory_hostname`, `ansible_*`, …) are
  always fine.
- The field colours and completes the condition as a test: the node's variables, Ansible's,
  filters after `|` and tests after `is`; `@` puts in a name without braces, and a variable that is
  not an input yet becomes one ([Jinja in fields](binding-and-catalog.md#jinja-in-fields)).
- The condition must give true or false. A variable of an INI inventory (`maintenance=false`) and a
  string input hold text, and Jinja takes any text for true. A host whose condition gives the text
  `false`, `no`, `off`, `n`, `f` or `0` stops as failed with a message that says so: write
  `maintenance | bool`. (`when:` accepts no text at all.)
- Write it as a `when:` is written. A condition wrapped whole in `{{ }}` works too, but braces
  inside it (`{{ fw_version }} == target_version`) are an error (`condition-braces`): the
  generated code puts the condition inside a Jinja expression of its own. Braces inside a quoted
  text (`'}}' in line`) are fine.
- A backslash in quotes means what it means in a `when:`: `out.split('\n')` splits at line breaks,
  and a regex can be written `'^\d+'` or `'^\\d+'`. In a condition wrapped in `{{ }}` Ansible keeps
  backslashes as they are written, so `'\n'` is a backslash and an n there.
- Where a `when:` would read a control character nobody means, a decision keeps the backslash as it
  stands, as version 1.3 did: `'\bIOS\b'` is a word in a regex, `'\1'` its first group,
  `'C:\temp'` a path. A `when:` with such a text never matches. Problems names both
  (`condition-backslash`, `when-backslash`). Write the backslash twice, `'\\bIOS\\b'`: that reads the
  same in both. A name such as `'LAB\nadia'` has a line break in it, and Problems says so too.
- For a plain backslash in a regex write four: `'CORP\\\\backup'`. Version 1.3 read two as one; now
  `'CORP\\backup'` has the edge of a word in it and never matches, and `'CORP\\'` is no regex, so every host
  fails. Problems names those, but not `\\s`, `\\d` or `\\w` after a name, which may be meant.

## Parallel and join

A **parallel** node sends every host down each branch (`branch_1` … `branch_n`; set the number of
branches in its Details). A **join** waits for the branches:
- **all** (default): a host continues when every branch it took finished. With the optional
  `failed_hosts` port, hosts that missed a branch go there;
- **any**: hosts continue as they arrive.

A branch is a way a host is sent beside another one: a branch of a parallel, or a step's `always`
port beside its result. Wires a host takes only one of are one branch: `true` and `false` of a
decision, or `ok_hosts`, `unchanged` and `failed_hosts` of a step. So a decision whose `false` goes
straight to the join, and whose `true` goes through one more step, passes both.

Two problems are said before a run:
- `join-never-passes` (an error): the join waits for a branch no host can come by, for example the
  `failed_hosts` of a playbook step, whose failed hosts stop inside the playbook. The steps behind
  the join would never run. Where only failed hosts come to the join, it is a warning.
- `join-holds-hosts` (a warning): a branch can end elsewhere without a failure, so its hosts stop at
  the join while the run reads as a success. Turn on the join's `failed_hosts` and wire it, or set
  the join to **any**.

Use parallel branches for independent work, such as draining traffic on two load balancers. For
one host list processed in batches, use **serial** in the step's Execution settings instead.

## Approval

An approval lets a person decide: `approved`, `rejected`, and optionally `timeout`.

- **In AWX**, top-level approvals become approval nodes of an AWX workflow
  ([approvals](approvals.md)).
- **In local runs** they approve by themselves, unless you choose another outcome with
  `afd_approvals`.
- **Escalate Approval** (a pattern on `rejected` or `timeout`) adds a second approver.

## End

An end node finishes the hosts that reach it, with an **outcome**:
- `success`, like **Done**;
- `failed`, like **Rolled back**, **Excluded** or **Manual recovery**. Hosts on a failed end fail
  in the outcome play at the end of the run, with the end's name in the message.

Use several failed ends with clear names: the run summary then says _why_ each host failed.

## Run on another target

A task, or a subflow (its inner steps inherit it), can run its work once on another host pattern:
**Inventory target** in the Execution settings, e.g. `edge_switches,core_spines` or
`{{ lb_group }}`.
- The arriving hosts wait and leave together: `ok_hosts` when the target finished, `failed_hosts`
  when a target host failed (`max_fail_percentage` tolerates a share).
- The step counts only the target's hosts that are in the run: hosts left out by a limit do not
  fail it. When the pattern matches no host, or none of its hosts is left in the run, the arriving
  hosts take `failed_hosts`, and the run says why.
- **Target may be empty** changes that: the step is then passed over, the hosts go on by `ok_hosts`,
  and the run marks it _passed over_ with the reason. Use it only where doing nothing is right. The
  launch check still names a target that matches no host in the inventory.
- In an imported play, and an imported AWX job with a limit, the target's hosts go through the steps
  inside themselves, each its own way (`target_mode` in the flow file). After a play, the hosts that
  arrived go on, but those that failed in it; after a job, one failed host sends all of them to
  `failed_hosts`. A target you set yourself keeps the rules above. When its subflow has a decision, or a
  rescue for hosts that failed, the problems say that all of its hosts go one way
  (`target-leaves-together`): set `target_mode: play` to change that, or `target_mode: together` when it
  is meant.
- Real-run and AWX confirmations name every target and its host count.
