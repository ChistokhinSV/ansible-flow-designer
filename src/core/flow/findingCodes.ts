// Every problem the designer reports, with what it means and how to fix it (AFD-19): shown by AI
// tools next to each finding and listed in the skill's generated reference.
export interface FindingCode {
  meaning: string;
  fix: string;
}

export const FINDING_CODES: Record<string, FindingCode> = {
  schema: {
    meaning: 'The file breaks the flow schema (a field of the wrong type or an unknown field).',
    fix: 'Correct the field named in the message; see the format reference.',
  },
  'input-default-type': {
    meaning:
      'A host_list or list flow input has a string default; the generated code joins it letter by letter.',
    fix: 'Write the default as a list: default: [edge] (set_io on flow with field {type: host_list, default: [edge]}).',
  },
  'keyword-reserved': {
    meaning:
      'A task keyword in impl.keywords that the flow models itself (register, tags, become, timeout, retries, until, notify, block) or that is no task keyword.',
    fix: 'Move it where the message says (impl.register, settings, a handler step, a subflow), or remove it.',
  },
  'binding-field-ignored': {
    meaning:
      'impl (or undo, or subflow) holds a field nothing reads, such as when or become beside params: the step runs without it. An error where it then runs otherwise than written, unseen (when, loop, delegate_to, run_once, check_mode, no_log, until, a field that belongs in params); a warning for the others (become, tags, timeout).',
    fix: 'Move it where the message says: task keywords go in impl.keywords, become and tags in settings.',
  },
  'contract-field-ignored': {
    meaning: 'An input or output holds a field the format does not have, so it does nothing.',
    fix: 'Remove it, or use one of the fields the message lists.',
  },
  'setting-ignored': {
    meaning:
      'A field in settings that nothing reads: an Ansible keyword that belongs elsewhere (an error where the step would run otherwise than written, unseen, such as delegate_to, run_once or when; a warning for the others), a name settings does not have, or on a subflow a setting only a step has (serial, max_fail_percentage, timeout, retries, delay, until): the steps inside run without it.',
    fix: 'Move it where the message says (delegate_to: impl.keywords.delegate_to), correct its name, or remove it. Set a limit on the steps inside the subflow; for batches use rolling instead of serial.',
  },
  'keyword-ignored': {
    meaning:
      'Task keywords that cannot apply: on a playbook binding, or vars on a role binding (role variables belong in params).',
    fix: 'Remove them, or bind a module or role; move role variables to params.',
  },
  'missing-id': {
    meaning:
      'Written by hand: a node, wire or the flow has no ID, or a reference names a node by key.',
    fix: 'Run Complete IDs (designer banner or quick fix, or flow_complete_ids). Never invent IDs.',
  },
  'unknown-key': {
    meaning: 'A reference names a key no node has (or several nodes have).',
    fix: 'Use an existing key; inside subflows keys are per level.',
  },
  'duplicate-id': {
    meaning: 'Two items share an ID.',
    fix: 'Remove the id of the copy and run Complete IDs.',
  },
  'duplicate-key': {
    meaning: 'Two nodes on one level share a key.',
    fix: 'Rename one (update_node key); from: references follow.',
  },
  'edge-missing-node': {
    meaning: 'A wire names a node that does not exist.',
    fix: 'Delete the wire or point it at an existing node.',
  },
  'edge-cross-level': {
    meaning: 'A wire joins nodes on different levels.',
    fix: 'Wires stay on one level; use the subflow entry (set_entry) or an exit (add_exit).',
  },
  'edge-bad-port': {
    meaning: 'A wire uses a port the node type does not have.',
    fix: 'Use one of the ports of that type (port catalog).',
  },
  'edge-direction': {
    meaning: 'A wire starts at an input or ends at an output.',
    fix: 'Wires go from an output port to an input port (usually in).',
  },
  'edge-port-not-enabled': {
    meaning: 'A wire uses an optional port the node has not enabled.',
    fix: 'enable_port for that node and port.',
  },
  'port-multiple-edges': {
    meaning: 'An output port has more than one wire.',
    fix: 'One wire per output: fan out with a parallel node.',
  },
  'port-not-supported': {
    meaning: 'The port is enabled on a node type that does not support it.',
    fix: 'disable_port, or change the node type.',
  },
  'port-role-unroutable': {
    meaning:
      'A role or a task file (include_tasks) gives no signal for this port (e.g. unchanged).',
    fix: 'Bind a module instead, or do not use the port.',
  },
  'playbook-port-unroutable': {
    meaning:
      'A wire starts at a port of a playbook step that never carries a host: only ok_hosts does. A host that fails inside a playbook stops there, so a recovery wired to failed_hosts never runs: the run stops there for that host, and fails. A warning, also in the launch check: the hosts that finish go on.',
    fix: 'To handle the failure, expand the playbook into steps (Expand into Subflow in the step menu). Otherwise disconnect it.',
  },
  'open-fail-port': {
    meaning:
      'A fail port (failed_hosts, unreachable, timeout, rejected) is not wired: its hosts fail the run.',
    fix: 'Wire it to a handler (apply_pattern), or leave_open with a reason. On a playbook step only leave_open: its failed hosts cannot be routed.',
  },
  'decision-no-reason': {
    meaning: 'A port is left open on purpose without a reason.',
    fix: 'Give a reason (leave_open again with reason).',
  },
  'decision-not-fail': {
    meaning: 'Only fail ports can be left open on purpose.',
    fix: 'reopen it; wire the port instead.',
  },
  'decision-on-connected': {
    meaning: 'A port marked open on purpose is wired.',
    fix: 'reopen it (the wire decides).',
  },
  'duplicate-decision': {
    meaning: 'The same port has two decisions.',
    fix: 'Keep one: reopen, then leave_open once.',
  },
  'annotation-target-missing': {
    meaning:
      'A note is on a node that is not on its level (or gone), a section or text is on a node, or the file is format 1.',
    fix: 'Detach the note (its menu, or remove `on`), or attach it again; for format 1, Upgrade Flow Format.',
  },
  'stale-decision': {
    meaning:
      'A decision refers to a node, port or item that is gone, or an accepted check that no warning matches any more.',
    fix: 'Remove the decision (reopen, or unaccept).',
  },
  'layout-orphan': {
    meaning: 'A position for a node that does not exist.',
    fix: 'Harmless; tidy_up or a move rewrites positions.',
  },
  'status-overclaim': {
    meaning: 'A status claims more than the node has (e.g. implemented without impl).',
    fix: 'Lower the status, or add what it needs (contract for specified, impl for implemented).',
  },
  'setting-on-flow': {
    meaning:
      'Format 2: credential or execution_environment on a node; the AWX template has one set, on the flow.',
    fix: 'Set them on the flow (runtime.credentials, runtime.execution_environment), or let Set Up AWX Template ask.',
  },
  'flow-output-unresolved': {
    meaning:
      'A flow output (what a run gives back) reads nothing: its from: names no top-level step, or the step has no such output.',
    fix: "Point from: at a top-level step's output (<step>.<output>), or give the step that output first (set_io).",
  },
  'bad-name': {
    meaning:
      'An input, output or register name Ansible cannot use as a variable: not a letter or _ then letters, digits and _, or a Python or Jinja keyword (in, not, true, none, class). A warning: the name of an Ansible function (q, lookup, now), which a text gets where the variable is not set.',
    fix: 'Rename it, e.g. retry_count for retry-count; the readers of an output follow a rename made in the designer.',
  },
  'keyword-is-setting': {
    meaning: 'Format 2: a task keyword the flow now models as a setting (become_user).',
    fix: 'Set it in Execution › Privilege instead; on a subflow it applies to the steps inside.',
  },
  'renamed-field': {
    meaning:
      'Format 2: a node keeps a format 1 field name (handler, now purpose: it is not an Ansible handler).',
    fix: 'Rename the key to purpose, or pick the purpose again in Details › General.',
  },
  'status-out-of-step': {
    meaning:
      'Format 2: the stored status is not the one the node’s content gives (a hand edit of the file).',
    fix: 'Any edit of the node in the designer sets it again; or write the status the message names.',
  },
  'tested-without-record': {
    meaning: 'Format 2: a node is tested but has no `tested` record (a run, or a reason).',
    fix: 'Mark Tested… with a reason, or run the flow; else set the status it has.',
  },
  'import-gone': {
    meaning:
      'Re-import from Source found that the task this step was imported from is no longer in the source; the step stays.',
    fix: "Delete the step, or keep it: remove its origin to make it this flow's own.",
  },
  'shared-edited': {
    meaning:
      "A shared subflow (a copy of another flow's subflow) was changed here (its steps, outputs, or an input's type or default; where an input comes from is not a change), so it no longer matches the version it was copied from; or it sits in a format 1 flow.",
    fix: "Edit the source flow and Update, which brings its steps and outputs back and keeps this flow's settings, wiring and the values given to its inputs, or Unlink to make the copy this flow's own.",
  },
  'shared-source': {
    meaning:
      "A shared subflow's source is missing (the file or the subflow key), is not a .flow.yaml inside the workspace folder, or has a newer version than the copy.",
    fix: 'Update Shared Subflow for a newer version; fix ref.from or Unlink when the source is gone.',
  },
  'role-source': {
    meaning:
      'A subflow expanded from a role or a playbook: the role or playbook changed since it was expanded (info), or its files are gone (warning).',
    fix: 'Update Expanded Role (or Playbook) reads it again (changes made in the subflow are lost); when the files are gone, the subflow runs as it is.',
  },
  'rolling-unsupported': {
    meaning:
      'A rolling subflow has a step that needs plays of its own (a subflow, approval, parallel, join, playbook binding, inventory_target, or its own serial or max_fail_percentage), or rolling is set on a node that is not a subflow.',
    fix: 'Move that step out of the subflow, or remove rolling: without it the steps run play by play.',
  },
  'legacy-port': {
    meaning:
      'A node has the undo or cancelled port, which were never built: Rollback wires explicit undo steps, and a cancelled job routes no host.',
    fix: 'Upgrade Flow Format removes them and their wires (format 2: remove them); apply Rollback for undo steps.',
  },
  'timeout-unreadable': {
    meaning:
      'settings.timeout is not a duration the generated code can read, so the step runs without a timeout. A template ({{ … }}) is read at run time on a step, but not on an approval, whose AWX template needs a number.',
    fix: 'Write it as 30s, 15m or 1h30m (update_node settings.timeout); on a step, a template of whole seconds reading an input works too.',
  },
  'timeout-goes-on': {
    meaning:
      'At its timeout the step fails and is not tried again, but the command or script it started goes on. Ansible stops only its own waiting; a script step is stopped only over plain SSH, with no become or sudo.',
    fix: 'Give the command its own limit: `timeout 60 …` in the command line, or impl.keywords async: 60 and poll: 5 (command and shell; it ends the command) with a longer settings.timeout or none. For a script step, remove delegate_to or the become method, or let the script end itself and remove settings.timeout.',
  },
  'timing-not-applied': {
    meaning:
      'settings.timeout on a playbook step, or settings.retries on a playbook or role step: Ansible has neither for a whole playbook, nor retries for a role.',
    fix: 'Remove the setting, or set it on a module or script step; a timeout on a role step limits each of its tasks.',
  },
  'timeout-without-setting': {
    meaning: 'The timeout port is enabled but settings.timeout is not set.',
    fix: 'Set settings.timeout (update_node settings).',
  },
  'inventory-target-ignored': {
    meaning: 'inventory_target is set where it has no effect.',
    fix: 'Remove it, or move it to a task or a subflow without inner steps.',
  },
  'target-leaves-together': {
    meaning:
      'A subflow with an inventory_target holds something that differs per host (a decision, a way for hosts that failed; in an imported play also steps that a failed host does not reach), but all hosts of the target go one way. Plays imported with an earlier version are like that.',
    fix: 'Import the playbook again as a new flow, or set target_mode: play on the subflow, so that each host goes its own way. When all of them are to go together, set target_mode: together.',
  },
  'host-list-input': {
    meaning: 'A node-level host_list input is informational: hosts come from the wire.',
    fix: 'Usually nothing; the arriving hosts decide.',
  },
  'no-targets': {
    meaning: 'No flow input seeds the hosts entering the start node.',
    fix: 'Add a host_list flow input with targets: true (set_io flow).',
  },
  'reads-disabled': {
    meaning:
      'A from: reads an output of a disabled node (or of a step inside a disabled subflow), which runs nothing and so makes nothing.',
    fix: 'Give the input a default, read the value from another step, or enable the node (update_node with disabled: null).',
  },
  'disabled-ends-path': {
    meaning:
      'A disabled node the hosts cannot pass through: it does not go on to one next step (no main output is wired, or a decision or parallel has several), so the hosts that reach it stop there.',
    fix: 'Wire exactly one of its main outputs, or enable the node; to take a branching step out, delete it and wire the path by hand.',
  },
  'disabled-not-removed': {
    meaning:
      'A disabled node cannot be taken out of the flow, for the reason the message gives. No code is generated, since the node would run.',
    fix: 'Fix what the message names, enable the node, or delete it.',
  },
  'disabled-not-allowed': {
    meaning: 'disabled: true on a start or an end node, which are the ends of the path.',
    fix: 'Remove disabled from the node.',
  },
  'from-unresolved': {
    meaning: 'A from: names nothing this node can read.',
    fix: "Use <node_key>.<output> of a node that runs before, flow.<input>, or inside a subflow <subflow_key>.<input>; give a path (sub/step.output) to set_io to lift a step inside another subflow. A step's own result is impl.register.<field> in its outputs (from: impl.register.stdout), not the register's name.",
  },
  'register-collision': {
    meaning:
      'A from: reads a register (impl.register) that another step also registers between the producer and the reader, or that a flow input also names: the reader gets the value set last, and a flow input always wins. Steps that reuse the register before the producer or after the reader are fine.',
    fix: 'Give one of the steps its own register name (Binding › Register result as), or rename the flow input.',
  },
  'ref-may-be-undefined': {
    meaning:
      "A from: reads an output of a step that does not run before this one on every path, or that hosts reach after failing in it: some hosts arrive without the value. A step that sets the input's own name (set_fact, register, an output of that name) counts too: the generated play passes the input as a play var, and that fact wins over it.",
    fix: 'Read it after the paths join on the producing step, or wire the failure path elsewhere. If the step handles a missing value itself (x is defined, | default), guard the read that way or mark the input optional: true; a default makes the value defined, so an "is defined" test would always pass.',
  },
  'input-shadowed': {
    meaning:
      "Another step sets the input's own name (set_fact, register, an output of that name) where it runs after the from: step, or before the reader when the from: step does not set that name. The generated play passes the input as a play var, and Ansible ranks set_fact and register above play vars: the step reads the value set last, not the one from: names.",
    fix: 'Rename the input (the binding then reads the new name), or read from: the step that sets the name last. If the value set last is what the step should get, accept it with that reason.',
  },
  'input-hides-inventory': {
    meaning:
      "An input has a default and no from:, and the repository's inventory (the inventory file, group_vars or host_vars) sets a variable of the same name. The generated play passes the default as a play var, which Ansible ranks above group and host variables: the step never gets the inventory's value. Shown only where the designer has read the repository.",
    fix: "Remove the default so the step reads the host's own value. If the default is meant to win, accept the finding with that reason.",
  },
  'handler-not-after': {
    meaning:
      "A handler is notified by a step it does not come after on the hosts' way: it would run before the change, or not at all.",
    fix: 'Move the handler after the step that notifies it (later on the same path), or notify another handler.',
  },
  'handler-not-task': {
    meaning: 'Something other than a step is marked Runs When Notified.',
    fix: 'Mark a step instead; a subflow or a decision does not run when notified.',
  },
  'handler-unnotified': {
    meaning: 'A step runs only when notified, and no step of its level notifies it: it never runs.',
    fix: 'Add it (or a topic it listens to) to the Notifies of the step whose change it follows, or clear Runs When Notified.',
  },
  'notify-no-change': {
    meaning:
      'A step notifies handlers but cannot say it changed something: only a step bound to a module reports a change, not a role, a task file (include_tasks) or a playbook.',
    fix: 'Notify from the module step that makes the change, or bind this step to a module.',
  },
  'notify-unknown': {
    meaning:
      "A step notifies a name that is no handler's key and no topic a handler of its level listens to.",
    fix: "Mark the step to notify Runs When Notified, add the name to a handler's topics, or fix the name.",
  },
  'generated-clash': {
    meaning:
      'Another flow in the same folder has the same key. Generated files are named by the key, so both write generated/<key>.yml and the flow saved last stands there.',
    fix: 'Give one of the flows another key (set_flow), then generate its code again.',
  },
  'binding-file-missing': {
    meaning:
      'A step reads a repository file (a template or copy source, the src of a network module such as ios_config, a script, a vars file) that is not there. Generated plays read a relative path from the repository root. A path that begins with ../ and has a template in it, or is the src of a network module, is taken from the folder of the generated code.',
    fix: 'Write the path from the repository root (templates/motd.j2), or add the file there.',
  },
  'binding-file-in-templates': {
    meaning:
      'The src of a network module (ios_config and the like, net_put) is at the path written and, with other content, at the same path under templates/. The step sends the one at the path written, from the repository root. Code generated before sent the one under templates/ when the run started at the root.',
    fix: 'Write templates/<path> to keep the file sent before, or {{ afd_repo_root }}/<path> to send the other one without the warning.',
  },
  'script-binding': {
    meaning:
      'A script step that cannot run: on a node that is not a task, in a format 1 flow, with a path outside the repository (absolute, templated, climbing out) or with params other than run_on, interpreter, args and creates.',
    fix: 'Bind the script on a task, upgrade the flow format, name it by its path from the repository root (scripts/check.py), and pass values as inputs: the script reads them as JSON from AFD_INPUT.',
  },
  'tag-never': {
    meaning:
      'A step has the tag never: Ansible skips it unless a run asks for the tag, which a flow run does not. Its hosts go no further, so nothing behind it runs, and the run still ends without an error.',
    fix: 'Take never out of settings.tags to run the step, or disable the step (disabled: true) to pass it by.',
  },
  'module-cannot-run': {
    meaning:
      'A module step names an action that cannot run as one: include_role and the removed include end the run before its first step, import_playbook fails on every host.',
    fix: 'Bind the role (kind role) or the playbook (kind playbook) itself; for a task file use ansible.builtin.include_tasks.',
  },
  'module-unknown': {
    meaning:
      "The step's module is not one of Ansible's own, though its name says so (ansible.builtin.shel), or it is a letter away from one. Where the environment has no such module, the run ends before its first step.",
    fix: 'Correct the name, or write the full name with its collection (community.docker.docker_container).',
  },
  'binding-playbook-dir': {
    meaning:
      "A binding reads playbook_dir. Generated plays run from the flow's generated/ folder, so paths next to the source playbook are not found there.",
    fix: 'Write repository paths from {{ afd_repo_root }}, the repository root the generated play sets; a shared task file can use {{ afd_repo_root | default(playbook_dir) }} so it works from the source playbook too.',
  },
  'binding-connection-local': {
    meaning:
      'A step runs a network module (CLI, NETCONF or REST), and the repository\'s inventory sets ansible_connection: local for its hosts: the run fails with "Connection type local is not valid for this module". Shown only where the designer has read the repository.',
    fix: 'Set ansible_connection to ansible.netcommon.network_cli (or httpapi, netconf) for those hosts in the inventory, or bind a module that runs locally.',
  },
  'binding-unknown-var': {
    meaning:
      "A binding parameter (assert that included) uses a variable no input provides. In an assert's that, x is defined is the test itself, not a fallback: a warning, since the assert fails wherever nothing sets x.",
    fix: 'Add the input the message names (set_io) or fix the name. A variable set outside the flow at run time (AWX or Kestra extra vars, inventory, a caller) goes into flow.external_vars (update_flow).',
  },
  'summary-not-shown': {
    meaning:
      'A step has a summary, and it is not an approval or an end of the flow (an end inside a subflow is an exit): nothing renders it or shows it.',
    fix: 'Move the summary to the approval or the top-level end the person sees (update_node summary), or remove it (summary: null).',
  },
  'result-not-shown': {
    meaning:
      'A result label on a node that is not an end of the flow (an end inside a subflow is an exit): no count shows it.',
    fix: 'Move it to the top-level end (update_node result), or remove it (result: null).',
  },
  'stops-not-failed-end': {
    meaning:
      'A node marked as stopping the run is not an end with outcome failed: nothing stops there.',
    fix: 'Set the end to failed (update_node outcome: failed), or take the mark off (stops_run: null).',
  },
  'verifies-not-step': {
    meaning:
      'A node marked as verifying a recovery or a change is not a task or a subflow: it checks nothing.',
    fix: 'Take the mark off (update_node verifies_recovery: null, or verifies_change: null).',
  },
  'undo-elsewhere': {
    meaning:
      'An undo step of a Rollback reverses a step with an inventory_target of its own, but has none: it runs on the hosts that failed, and the target keeps the change.',
    fix: 'Give the undo step the same target (update_node settings.inventory_target), or rename it if it is meant for the failed hosts.',
  },
  'rollback-not-verified': {
    meaning:
      'The flow rolls back, and no step verifies the recovery after it (a check inside the rollback, or before it, does not count): a run says the rollback ran, not that the host is sound again ("recovery not verified").',
    fix: 'Add a step that checks the host after the rollback, outside its subflow, and mark it (update_node verifies_recovery: true), or accept the note.',
  },
  'condition-braces': {
    meaning:
      'A decision condition has {{ }} or {% %} inside it; it is a bare expression, as a when: is, so every host would hit a condition error.',
    fix: 'Write the expression without the braces: x == 1, not {{ x }} == 1.',
  },
  'condition-backslash': {
    meaning:
      "A text in a decision's condition has a backslash that can be read in two ways. '\\b', '\\1' and a path such as 'C:\\temp' keep the backslash as it stands, as up to version 1.3, where a when: reads a control character; a name such as 'LAB\\nadia' is read as a when: does, with a line break in it. In a regex \\\\ is one backslash, which changes the character after it: 'CORP\\\\backup' never matches, and 'CORP\\\\' is an error on every host.",
    fix: "Write each backslash that is meant twice ('\\\\bIOS\\\\b', 'C:\\\\temp'): a decision and a when: then read the same. In a regex a plain backslash takes four. Accept it where a line break or a tab is meant.",
  },
  'when-backslash': {
    meaning:
      "A when, until, failed_when, changed_when or assert has '\\b', '\\1' or the like in a text: Ansible reads a control character there, so a regex does not match what it looks like. Or it has a regex Ansible cannot read, such as 'CORP\\\\', which is an error on every host.",
    fix: "Write the backslash twice: '\\\\bIOS\\\\b'. For a plain backslash in a regex write four.",
  },
  'condition-unknown-var': {
    meaning:
      'A decision condition or until uses a variable that is not an input (or, for until, the result).',
    fix: 'Add the input the message names (set_io) or fix the name.',
  },
  'subflow-output-unset': {
    meaning:
      'A subflow output names no inner output, and no single inner step has one of that name.',
    fix: 'Set its from to <inner_step>.<output> (set_io).',
  },
  'input-unfed': {
    meaning:
      'A step input has no from and no default, so nothing gives it a value; the generated task reads a host variable of that name, if any. A name in flow.external_vars counts as given.',
    fix: 'Set its from to an upstream output or a flow input (set_io), or give it a default; for the result of a step, make it an output there first.',
  },
  'setting-unknown-var': {
    meaning:
      'settings.retries, delay or timeout is given at run time ({{ … }}) and reads a variable that is not an input of the step.',
    fix: 'Add the input the message names (set_io, from: flow.<name>), or use ask_at_run_time, which adds the flow input and the node input.',
  },
  'template-unknown-var': {
    meaning:
      "A summary or an approval's message reads a variable that is not an input of the node, by itself or of each host (afd_each has the node's inputs only). The run renders it apart from the steps before, and leaves out a text it cannot render.",
    fix: 'Add the input the message names (set_io), from the step or the flow input that has the value, or fix the name.',
  },
  'setting-input-type': {
    meaning:
      'settings.retries, delay or timeout reads an input of a type that holds no number (boolean, list, dict, host_list), so the task fails when Ansible renders it.',
    fix: 'Read an integer input (set_io type integer), or write a number.',
  },
  'until-whole-result': {
    meaning:
      'settings.until compares the whole registered result with a value (r == "x", "x" in r); the result is a dict, so the test never holds.',
    fix: 'Test a field of the result, like <register>.stdout or <register>.rc (update_node settings.until).',
  },
  'until-never-fails': {
    meaning:
      'A step with settings.until has failed_when: false: when until never holds, the step still leaves by ok_hosts, as in Ansible.',
    fix: 'Remove failed_when: a try that fails counts as "not yet" anyway. Or test the result in a decision after the step.',
  },
  'until-not-module': {
    meaning: 'settings.until on a role or playbook step, where Ansible cannot retry.',
    fix: 'Move the polling into a module step, or remove until.',
  },
  'approval-split': {
    meaning: 'Approval outcomes go to different places in a way AWX cannot express.',
    fix: 'Route rejected and timeout the same way.',
  },
  'approval-fields': {
    meaning:
      'A node that is not an approval has approval fields (approvers, notify, message): nothing reads them.',
    fix: 'Remove them, or make the node an approval.',
  },
  'awx-segments': {
    meaning:
      'Approvals inside subflows, or two that can wait at once, cannot become segments: AWX workflows and Ansible Flow Server wait at top-level approvals, one at a time.',
    fix: 'Keep approvals on the top level, one at a time.',
  },
  'runtime-kind': {
    meaning:
      'flow.runtime.kind does not fit the flow (e.g. a job for a flow with approvals); in format 2, it is derived and not written.',
    fix: 'Use awx_workflow with approvals, awx_job without; in format 2, remove it.',
  },
  'rollback-unreachable': {
    meaning: 'A Rollback node cannot be reached by any failed hosts.',
    fix: 'Wire a fail port to it, or delete it.',
  },
  'boundary-ref': {
    meaning: 'The subflow entry or an exit names something that is not on its inner level.',
    fix: 'set_entry / add_exit with an inner node of that subflow.',
  },
  'boundary-no-entry': {
    meaning: 'A subflow has inner steps but no entry: hosts cannot get in.',
    fix: 'set_entry to its first step.',
  },
  'boundary-port-unfed': {
    meaning: 'A subflow port has wires outside but no inner exit feeds it.',
    fix: 'add_exit from an inner output to that port.',
  },
  'inner-exit-unmapped': {
    meaning:
      'A success port of a step inside a subflow is neither wired nor an exit of the subflow: its hosts never reach an outer port.',
    fix: 'Wire it to the next inner step, or add_exit from it to a port of the subflow.',
  },
  'success-port-unwired': {
    meaning:
      'A success port on the top level is not wired: its hosts stop there without reaching an end node.',
    fix: 'Wire it to the next step or to an end node (Done).',
  },
  'join-never-passes': {
    meaning:
      'An "all" join waits for a branch no host can come by, for example the failed_hosts of a playbook step (its failed hosts stop inside the playbook): the steps behind the join never run. A warning where only failed hosts come to the join.',
    fix: 'Remove the wire that cannot deliver hosts, or set join_mode: any.',
  },
  'join-holds-hosts': {
    meaning:
      'Hosts can reach an "all" join by one branch while another branch ends elsewhere without a failure: they stop at the join, and the run says nothing about the steps behind it.',
    fix: 'Enable failed_hosts on the join and wire it, wire the other branch to the join too, or set join_mode: any.',
  },
  'step-can-end-run': {
    meaning:
      'Ansible ends the whole run when this step loses all its hosts (a playbook step whose hosts all fail, or a role in batches when all hosts of one batch are unreachable): the other batches and the hosts of other branches then get no later step, a rollback included.',
    fix: 'A playbook: Expand into Subflow in the step menu makes steps of it. Batches: take serial or rolling off. Or accept it with a reason. A real run asks about it first.',
  },
  'once-per-part': {
    meaning:
      'A step with an inventory_target or run_once can be reached both before an approval is decided and after it. A run that waits for the decision does its work once in each part.',
    fix: 'Give each side a step of its own, bring all hosts through the approval, or accept it with a reason when a second run does no harm.',
  },
  'fail-limit-goes-on': {
    meaning:
      'A step has max_fail_percentage, and its failed_hosts comes back to a step its ok_hosts leads to. When more hosts fail than it allows, every host of the step takes failed_hosts, and by it goes on there: the run does not stop.',
    fix: 'End the failure way before that step where too many failures must stop the run, or accept it with a reason.',
  },
  'fail-limit-not-counted': {
    meaning:
      'max_fail_percentage is set where no failures are counted: on a playbook step without an inventory_target, a subflow, a decision, an approval, a parallel or a join. It does nothing there.',
    fix: 'Set it on the steps that can fail; for a playbook, in its own plays, or import the playbook as steps.',
  },
  'codegen-cycle': {
    meaning: 'Wires form a cycle; flows run top-down.',
    fix: 'Remove a wire; retries use apply_pattern retry.',
  },
  'codegen-no-input': {
    meaning: 'A node gets no hosts: nothing wires into it.',
    fix: 'Wire an output into its in port, or delete it.',
  },
  'codegen-no-targets': {
    meaning: 'The generated playbook has no hosts to start with.',
    fix: 'Add a host_list flow input with targets: true.',
  },
  'codegen-playbook-ports': {
    meaning: 'A playbook binding cannot route this port.',
    fix: 'Use ok_hosts/failed_hosts, or bind a role or module.',
  },
  'codegen-segments': {
    meaning: 'Approval segments cannot be generated for this flow.',
    fix: 'See awx-segments.',
  },
  'codegen-target-ports': {
    meaning:
      'A node with inventory_target uses a port that cannot be routed for the arriving hosts.',
    fix: 'Use ok_hosts, failed_hosts or timeout.',
  },
  'number-changes': {
    meaning:
      'A parameter or a default is written as a whole number with a point (17.0). The flow holds it as 17, so a version or an image name made of it loses the ".0".',
    fix: 'Write it in quotes ("17.0"): it is then given as that text. Where only the number counts, write 17.',
  },
  'key-becomes-text': {
    meaning:
      "A map in a default, in vars or in set_fact has a key written as a number, a yes/no or null ({443: https}). The flow holds keys as text, so a run finds it as '443' and not as 443.",
    fix: "Read it as text (ports['443']), or make the map in a step from YAML text with from_yaml, which keeps number keys.",
  },
  'value-lost-at-approval': {
    meaning:
      'A step, or a file it runs (its template, role, playbook or task file), reads a registered result, a set_fact value or an output by its bare name, and an approval lies between it and the step that makes the value. A run that waits at the approval goes on as a run of its own, without that value: the name is undefined.',
    fix: 'Declare it: an output of the step that makes it and an input of the step that reads it (set_io). Inputs are carried past an approval.',
  },
  'facts-lost-at-approval': {
    meaning:
      'A step, or a file it runs (its template, role, playbook or task file), reads gathered facts, and the step that gathers them is before an approval. A run that waits there goes on without them, unless Ansible keeps a fact cache.',
    fix: 'Add a step that gathers the facts again after the approval.',
  },
  'groups-lost-at-approval': {
    meaning:
      'A step, or a file it runs (its template, role, playbook or task file), uses a group that group_by makes, or a group or host that add_host adds (in groups, group_names, hostvars, a host pattern, as its inventory_target or in delegate_to), and an approval lies between them. A run that waits there goes on with the inventory as it was: the group is empty or missing, the host unknown.',
    fix: 'Run the group_by or add_host step again after the approval (with the facts it reads), or use an output of an earlier step in a decision: outputs are carried past an approval.',
  },
  'approval-carries-secret': {
    meaning:
      'A step before an approval puts a secret input in an output that a step after the approval reads: a secret is not kept while a run waits, so the run stops before the approval.',
    fix: 'Give the later step the secret input itself (from: flow.<input>), or make the value after the approval.',
  },
  'binding-not-in-ee': {
    meaning: 'The bound module or role is not in the execution environment.',
    fix: 'Pick another, or add its collection to the environment.',
  },
  'binding-removed': { meaning: 'The bound module was removed.', fix: 'Bind its replacement.' },
  'binding-deprecated': {
    meaning: 'The bound module is deprecated.',
    fix: 'Bind its replacement.',
  },
  'binding-redirect': {
    meaning: 'The bound name redirects to another module.',
    fix: 'Use the final name.',
  },
  'binding-unknown-param': {
    meaning: 'A parameter the module does not have.',
    fix: 'Remove or rename it (module docs in the catalog).',
  },
  'binding-missing-param': {
    meaning: 'A required module parameter is missing.',
    fix: 'Add it to impl.params.',
  },
  'binding-no-check-mode': {
    meaning: 'The module does not support check mode: skeleton runs skip it.',
    fix: 'Usually fine; real runs only.',
  },
};
