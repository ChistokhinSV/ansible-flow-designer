# Run a script from the repository

A step can run a shell or Python script kept in the repository. It runs through Ansible, so it
behaves the same in VS Code, in AWX and on Ansible Flow Server.

## Bind the script

Select the step, open the **Binding** tab and choose **Script**. Type the script's path from the
repository root (`scripts/collect.py`) and press Enter or **Use Script**. A path that is not in
the repository is a warning (also in the AI tools' `flow_validate`); an absolute path, one that
leaves the repository or one with Jinja is not taken: the field says why and stays open.

**Configure** then shows:

- **run_on:** `targets` (the default) copies the script to each arriving host and runs it there;
  `controller` runs it where Ansible runs, once for each arriving host.
- **interpreter:** the program that runs it, such as `python3` or `bash`. Left empty, the
  script's `#!` line runs it on the hosts, and `python3` runs a `.py` file that has no such line;
  on the controller Ansible's own Python runs a `.py` file and `bash` a `.sh` file.
- **args:** a command line, such as `--site {{ site }} --verbose`. It can read the step's inputs.
- **creates:** a path; when it exists, the script is skipped: the host goes on as `ok_hosts` and
  the step's outputs stay unset, on the targets and on the controller alike.
- **Register result as:** the variable that keeps the result (exit code, output). **Expose as
  node output** makes the whole result an output.

The **Generated task** at the bottom shows the Ansible task it becomes.

## Fields found in the script

Above the parameters, **Configure** lists what the script's text says it takes. The script is
read, never run.

| In the script                                               | Offered as                                                      |
| ----------------------------------------------------------- | --------------------------------------------------------------- |
| `parser.add_argument("--site", required=True, ...)`         | the input `site`, with its type, default, help text and choices |
| `data["vrf"]`, `data.get("note")` on the parsed `AFD_INPUT` | the inputs `vrf` (needed) and `note`                            |
| `jq -r .device` on `$AFD_INPUT` in a shell script           | the input `device`                                              |

**Add** makes the field an input of the step. For an `argparse` argument it also adds the
argument to **args**, reading that input: `--site={{ site | string | quote }}`. The `=` lets a value
begin with a dash. A switch such as `--no-color` is passed only when its input is true, an
`argparse.BooleanOptionalAction` option is passed as `--color` or `--no-color`, and an optional
argument with no value is left out. Positional arguments go last, after `--`. **Add All** adds every
field not yet an input. Then say where each value comes from in
the **Data** tab, as for any input.

- What is found is an offer: rename an input, change its type or remove it as you like.
- An option that takes several values after one flag (`nargs="+"`) cannot take a value that begins
  with a dash: `argparse` reads it as another option. Use `action="append"` for such values.
- Arguments added before this version stay as they were written: remove them from **args** and add
  the field again to get the new form.
- When nothing is found, or the script is not in the repository, add the inputs by hand.
- A Python function's parameters are not read: they do not say how the script is called.
- On Ansible Flow Server the list appears once the server can read scripts; until then, add
  inputs by hand.

## Where it runs, and how often

**Configure** says it in a sentence, from **run_on** and the **Run once** keyword (Behavior tab,
under Targeting):

| run_on       | Run once | The script runs                                                  |
| ------------ | -------- | ---------------------------------------------------------------- |
| `targets`    | off      | on each device that arrives, copied there                        |
| `controller` | off      | on the controller, once for each device that arrives             |
| `controller` | on       | on the controller once, for all the devices that arrive together |
| `targets`    | on       | once, on the first device that arrives                           |

Where the devices go in batches (the step's **Serial**, or a subflow around it that runs in batches),
Run once is once per batch, and the sentence says so.

With Run once every device goes on with the one result: its outputs are every device's, and a
failure sends all of them to `failed_hosts`. For one report about many devices, use `controller`
with Run once and press **Give It the List of Devices**: the step gets the input `run_hosts`, the
list of the devices it runs for, in `AFD_INPUT` like any other input. In a run's output the one
call is shown under the first device.

## What the script gets and gives

| What               | How                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| The step's inputs  | One JSON object in the `AFD_INPUT` environment variable. On the controller also on standard input. |
| Check mode         | `AFD_CHECK_MODE` is `true` or `false`.                                                             |
| The step's outputs | The script prints one JSON object; each output reads the key of its name.                          |
| Failure            | An exit code other than 0 sends the host to `failed_hosts`.                                        |
| Change             | The step reports no change, unless the `changed_when` task keyword says otherwise.                 |
| More variables     | The `environment` task keyword: a map, a template, or a list of them.                              |

A step with the inputs `site` and `device` and the outputs `serial_number` and `uptime` (not
`serial`, a name Ansible keeps for itself):

```python
#!/usr/bin/env python3
import json
import os
import sys

data = json.loads(os.environ["AFD_INPUT"])  # {"site": "lab", "device": "fw-01"}
if not data["device"]:
    print("no device", file=sys.stderr)
    sys.exit(2)  # the host takes failed_hosts
print(json.dumps({"serial_number": "FX1234", "uptime": 3600}))
```

The same in a shell script, with `jq` where it is installed:

```sh
#!/bin/sh
device=$(printf '%s' "$AFD_INPUT" | jq -r .device)
printf '{"serial_number": "%s-0001", "uptime": %d}\n' "$device" 3600
```

- **Outputs:** an output with a `from` of `impl.register` (or `impl.register.rc`,
  `impl.register.stderr`) reads the registered result instead of the printed JSON. When the
  script prints nothing, its outputs stay unset; when it prints something that is not one JSON
  object while the step has outputs (text, or two objects on separate lines), the host takes
  `failed_hosts` with the message "The script must print one JSON object" and the start of what
  it printed.
- **A long value:** an output may be millions of characters. Do not put one into the command line of
  a later `shell` or `command` step, or into the input of another script: Linux takes at most 128 KB
  there ("Argument list too long"), and Ansible spends minutes reading so long a line before it
  fails. Write it to a file with `ansible.builtin.copy` (`content:`), or give it to the command as
  `stdin:`.
- **`AFD_INPUT`** starts with the JSON itself, so `json.loads` and `jq` read it as it is.
- **Standard input** on the controller need not be read: a script that takes `AFD_INPUT`, or no input
  at all, simply ends. The inputs are on no command line there. On the targets Ansible passes
  `AFD_INPUT` in a command line on the device, which its other users can see while the script runs.
- **Print only the JSON** on standard output; write messages to standard error. Over SSH, a step with
  outputs or a timeout that runs on the targets asks for no terminal: a terminal mixes the two, and a
  script on one goes on after the timeout. The script
  still ends with its connection: when you stop the run, or the step's timeout passes, the script and
  what it started get the hang-up signal (`SIGHUP`), as they would from a terminal. What it changed
  until then stays changed.
  - When the network to the device breaks, the script goes on until the device's SSH server notices,
    as with a terminal. Give a long script a time limit of its own.
  - A step with neither outputs nor a timeout keeps the terminal. Its script ends when you stop the run.
  - A script that leaves a program running in the background must take its output away
    (`nohup ./agent >/dev/null 2>&1 &`): otherwise the step waits for that program, until its timeout or Stop.
  - A script that ignores `SIGHUP` goes on. After a timeout the run says "effect unknown" of the device,
    also when a later step checks it.
  - A device whose `sudo` needs a terminal (`requiretty`) refuses a step with outputs or a timeout. Set the task
    keyword `vars: {ansible_ssh_use_tty: true}` and write nothing to standard error.
  - With another become method than `sudo` (`su`), and on a step delegated to another host, the
    terminal stays: write nothing to standard error there. The script goes on after the step's timeout
    there, and in any other connection than SSH, beside the steps that follow. The flow's checks warn
    when the step itself says so (`timeout-goes-on`); they do not see a connection or become method set
    in the inventory.

  The `paramiko` connection has only a setting for the whole run: `ANSIBLE_PARAMIKO_PTY=False`.

## Check mode

Ansible does not run scripts in check mode, so a check run (a skeleton run, the AI tools' runs)
skips the step: every host goes on, and its outputs stay unset. A step that reads one then fails
naming it: "collect.serial_number is unset: the script did not run (check runs skip scripts) or
did not print it", and the AI tools' `flow_run_check` warns about it before the run. Give the
steps that read them a default, or `when: not ansible_check_mode` in their task keywords. A script that only reads can
run in check mode too: set the task keyword `check_mode: false` and let it look at
`AFD_CHECK_MODE`; `flow_run_check` then does not warn about the steps that read it. The AI tools
refuse to run a flow with such a step, as they do for any `check_mode: false`.

In a debug run, the **Variables** view shows an input read from a script's output that the script
did not print as the reason it is unset, the same words as the error.

## In the flow file

A script step needs flow format 2 (**Ansible Flow: Upgrade Flow Format**).

```yaml
- key: collect
  type: task
  title: Collect the serial numbers
  inputs:
    site: { type: string, from: flow.site }
  outputs:
    serial_number: { type: string }
  impl:
    kind: script
    ref: scripts/collect.py
    params:
      run_on: controller
      args: "--site={{ site | string | quote }}"
```

## Try it on a sample

**Ansible Flow: Open Sample Flow…** → **Device report** copies a flow with two script steps, its
scripts (`scripts/`) and an inventory of fictional devices (`devices.ini`):

- **Find the maintenance window** runs `scripts/maintenance_window.py` on the controller once for
  all the devices (Run once, with `run_hosts`); the script reads its inputs from `AFD_INPUT`.
- **Read device facts** runs `scripts/device_facts.py` on the controller once for each device; its
  fields come from the script's `argparse` arguments.
- Both only read, so they set `check_mode: false` and run in check runs too. The ends **Up to
  date** and **Upgrade due** have summaries that list each device with its model and firmware.

On Ansible Flow Server, a project made from the sample has a launch configuration that runs it at
once.

See also: [Bind a step to a module, role or playbook](binding-and-catalog.md),
[Files, templates and variables in the repository](repository-files.md).
