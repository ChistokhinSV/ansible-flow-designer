# ADR-0042: Script steps

- Status: accepted (2026-12-04, AFD-275).
- Context: teams keep small shell and Python scripts next to their playbooks (an API call, a
  report, a check a module does not cover). A step could only run one through a `script` or
  `command` module binding, with the path, the arguments and the data passing written by hand.
  Scripts have to behave the same in VS Code, in AWX and on Ansible Flow Server, so they run
  through Ansible, never beside it.

## Decision

A fourth binding kind, `impl.kind: script`, beside module, role and playbook. It takes the
simplest shape that fits the other kinds:

```yaml
impl:
  kind: script
  ref: scripts/collect.py # the script's path from the repository root
  params:
    run_on: controller # or targets (the default)
    interpreter: python3 # optional
    args: "--site {{ site }}" # optional, a command line; Jinja reads inputs
    creates: /var/tmp/collected # optional: skip the script when the path exists
  register: collect_result # optional, as for a module
  keywords: { changed_when: "true" } # task keywords, as for a module
```

### How the script is chosen

By its repository path in `ref`, typed in the Binding tab (Script, then the path and **Use
Script** or Enter) or given to `bind` by the tools. There is no catalog of scripts: any file can
be one, and the designer warns (`binding-file-missing`) when the file is not in the repository.
The path must be relative, inside the repository and without Jinja (`script-binding` otherwise),
because the generated play reads it from `{{ afd_repo_root }}`.

### What it generates

- **targets:** `ansible.builtin.script` with `cmd: "'{{ afd_repo_root }}/<ref>' <args>"`, and
  `executable` when an interpreter is set; unset, the script's `#!` line runs it (the module
  makes the copy executable).
- **controller:** `ansible.builtin.command` with `delegate_to: localhost`, once for each arriving
  host, `chdir: "{{ afd_repo_root }}"`, and `cmd: "<interpreter> '<path>' <args>"`. Unset, the
  interpreter is Ansible's own Python (`{{ ansible_playbook_python }}`) for `.py`, present
  wherever Ansible runs, execution environments included; `bash` for `.sh` and `.bash`; for any
  other file the file itself (it then needs its executable bit and `#!` line).
- `args` is one command line, not a list: it is what `script` takes, and the same text works for
  both. `cmd` rather than `argv` for the same reason.

### Data in and out

- **In:** the node's inputs as one JSON object in the `AFD_INPUT` environment variable, on both
  sides; on the controller also on standard input. There a small shell reads the task's `stdin:` to its
  end and gives the script both: Ansible alone fails a task whose script ends without reading
  (`Broken pipe`), and writes `environment:` into a command line. Both are written `" {{ {...} | to_json }}"`
  with a leading space: Ansible reads rendered text that starts with `{` as a Python literal and
  would pass the dict's repr instead of JSON. JSON allows the space.
- **`AFD_CHECK_MODE`** is `true` or `false`, for a script that runs in check mode on purpose.
- **Out:** the script prints one JSON object. Each output without `from` is the key of its name
  (`(<register>.stdout | from_json)['<output>']`), captured into the step's own variable as role
  outputs are (AFD-53); an output with `from: impl.register[.path]` reads the registered result
  (rc, stdout, stderr), as for a module. Printing nothing leaves the outputs unset; printing text
  that is not JSON while outputs are declared fails the host.
- **Exit code:** non-zero fails the host: `failed_hosts`. No new ports; `unreachable` and
  `unchanged` route as for a module (the register has both).
- **Change:** `changed_when: false` unless the step's keywords set `changed_when`: a script says
  nothing about what it changed.

### Check mode

Ansible's `script` and `command` do not run in check mode; with `creates` they only say whether
they would. The step keeps that: a check-mode run skips the script, every host goes on through
`ok_hosts`, and its outputs stay unset, so steps that read them should have defaults or a
`when: not ansible_check_mode`. A read-only script can run in check mode with the keyword
`check_mode: false`; the MCP run tools already refuse such steps (ADR-0041). The Binding tab's
checklist says which of the two it is.

### Format

No new format version. The kind is additive and needs format 2, as annotations and shared
subflows do: Save Binding and `bind` refuse it in a format 1 flow, and the validator reports one
written by hand (`script-binding`). A designer older than this one reports the unknown kind as a
schema error rather than generating something else. Flows without script steps generate exactly
what they did.

### Canvas, code view, tools

- The node's line reads `script scripts/collect.py`, with `· on the controller` when it runs
  there. Code mode shows the generated task (`script: <ref>`); the drift view does not scan the
  script, which is not Ansible code.
- The Binding tab has a fourth choice, **Script**: Configure shows run_on, interpreter, args and
  creates, Register result as, the checklist and the generated task; About shows the contract.
- The tools: `bind` and `add_node` take `{kind: script, ...}`; the format reference and the skill
  describe it from the schema. A library copy (shared subflows) lists the script as a file it
  needs.

### Not done

- **Import keeps `script:` and `command:` tasks as module steps.** An as-is import must run what
  the playbook ran; a script step adds `changed_when: false` and the JSON contract, which would
  change it. Turning one into a script step is a design choice made afterwards.
- No listing of the repository's scripts in the Binding tab (a host message and a file walk for
  little gain over typing the path the editor's explorer shows).

## Consequences

- A script author writes to one small contract (AFD_INPUT in, one JSON object out, exit code)
  and the same file runs from VS Code, AWX and Ansible Flow Server.
- Ansible Flow Server needs no change: it runs the generated playbooks as they are.
- The engine contract tests run a Python and a shell script on the controller and on the targets,
  in a run and in check mode.
