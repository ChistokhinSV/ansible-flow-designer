# Runs and environments

Designing needs no Ansible. Runs, syntax checks, the module catalog and Code mode need an
**Ansible environment** with ansible-core 2.19 or later.

## Choose an environment

The quickest way: **Set Up Ansible Environment…** (Command Palette, or the button on the error a
run shows when it has nowhere to run). It looks for Docker and Podman and proposes the public
Ansible dev tools image, `ghcr.io/ansible/community-ansible-dev-tools:latest` (ansible-core 2.21
at the time of writing; replace it with your organisation's image if you have one). The first run
pulls it, which takes a few minutes. On Windows it also lists your WSL distributions: Ansible then
runs inside the one you pick, from Windows VS Code, and you install it there yourself
(`pipx install ansible-core`). Or set it by hand:

| You have                                                                 | Set                                                                                                                             |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Docker or Podman                                                         | `afd.environment.image` = an execution environment image, e.g. `registry.example.net/ee/netops:2.19`                            |
| a WSL distribution on Windows with Ansible installed in it               | `afd.environment.kind` = `wsl`, and `afd.environment.wslDistro` = its name (empty: WSL's default)                               |
| a remote Linux host you reach with `ssh`, the repository on this machine | `afd.environment.kind` = `ssh`, and `afd.environment.sshHost` = the host ([A remote Linux host](#a-remote-linux-host-over-ssh)) |
| VS Code Remote (WSL, SSH, Dev Container) with Ansible installed there    | nothing: local mode runs inside the remote                                                                                      |
| a local venv with Ansible                                                | `afd.environment.python` = its interpreter, or leave it to `ansible.python.interpreterPath`                                     |

`afd.environment.kind` is `auto`: `container` when an image is set, else `local`. With the Red Hat
Ansible extension enabled, its execution environment image and container engine are used when ours
are empty. `afd.environment.containerOptions` adds `docker run` arguments, e.g. to mount your SSH
keys: `["-v", "/home/jane/.ssh:/home/ansible/.ssh:ro"]`.

**WSL:** the distribution sees your drives under `/mnt` (`C:\repo` is `/mnt/c/repo`), so the
repository stays on Windows. WSL 1 and WSL 2 both work. Install Ansible there as on Linux, e.g.
`pipx install ansible-core`, and the collections your flows use (`ansible-galaxy collection
install cisco.ios`): an image brings them, a distribution does not. The extension uses the PATH of
a login shell (so `~/.local/bin` counts) and the Python on the first line of `ansible-playbook`,
so a pipx venv needs no setting (`afd.environment.python` overrides it). Name the distribution:
with Docker Desktop, WSL's default may be `docker-desktop`, which has no Ansible.

Runs on `/mnt` are slower than on Linux disks. SSH keys and `~/.ansible` come from your home folder
in the distribution, not from Windows: keep keys there with `chmod 600`, as ssh refuses a key under
`/mnt/c`, which looks readable to everyone. For the same reason Ansible would ignore the
repository's `ansible.cfg`; the extension names it explicitly, as it does for containers. WSL 1
shares the network of Windows: an antivirus that inspects HTTPS breaks downloads in WSL 1 (apt,
`ansible-galaxy`, `get_url`) until the distribution trusts the antivirus's root certificate. WSL 2
is not affected.

The extension talks to the environment through a small Python helper that uses only the standard
library, so any image with ansible-core works.

### Switch between environments

Once more than one is set up (an image for this machine, a WSL distribution, an SSH host), **Switch
Ansible Environment…** goes from one to another in one click: the first button on the **Inventory**
view's title, **Change** beside "Runs in" in the launch dialog, or the Command Palette. It lists
the environments your settings describe and the WSL distributions of this machine, with the one in
use marked, and **Set Up Another…** for anything else. A switch writes `afd.environment.kind` in
the workspace settings and asks nothing: the host, the distribution and the images stay as they
are, so you can switch back.

### A remote Linux host over SSH

A shared host can run your flows while the repository stays on your machine: a jump host, an
operations server, the place your team already runs Ansible from. **Set Up Ansible Environment…**
offers **A Remote Linux Host over SSH**: it lists the hosts of your SSH config, connects, looks at
what the host has, and writes the settings of this workspace (an SSH host is per workspace; the
other choices write your user settings, unless the workspace already sets an environment). A host
with Ansible on its PATH runs that, also when your user settings name an image: the image on the
host is a setting of its own. By hand:

| Setting                           | Value                                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| `afd.environment.kind`            | `ssh`                                                                                           |
| `afd.environment.sshHost`         | a `Host` of your `~/.ssh/config`, or `user@host`                                                |
| `afd.environment.sshDir`          | the folder there for this workspace; empty is `~/.afd/<workspace folder name>`                  |
| `afd.environment.sshImage`        | empty: the `ansible-playbook` on the account's PATH runs. Set: Ansible runs in this image there |
| `afd.environment.containerEngine` | with an image: `docker` (default) or `podman`, the host's                                       |
- **The connection is yours.** The extension runs your `ssh` with your config, keys and agent. It
  never asks for a password and never stores one: the host must connect from a terminal with
  `ssh <host>` without a question. Host keys are checked as your config says.
- **What runs is what you have now.** Before a run, and before the probe answers (lenses, the
  module catalog, the launch dialog's host counts), the repository is copied to the host: the
  files Git tracks and the untracked ones no `.gitignore` names, as they are on disk, so
  uncommitted work runs. The files of submodules and of repositories inside the folder come too,
  and links, with what they lead to. `.git` is not copied. A run of part of a flow copies its
  `.afd-run-…` folder too.
- **Something the run needs that cannot be copied stops it before it starts,** by name: a file that
  cannot be read, or a link that leads out of the folder where Ansible would read it (inventory,
  `group_vars`, `host_vars`, roles, collections, library and plugin folders, `files`, `templates`,
  `tasks`, `ansible.cfg`, a path the flow or `ansible.cfg` names). Put the files into the folder; or,
  when the run does not need the link, name it in `.gitignore` and, if Git has it, take it out with
  `git rm --cached <link>`. Any other link that leads out is left out, and the first line of the
  run's output names it. A path that only a playbook or a script of yours names is not looked at.
  A run in a container on this machine looks at the links too: it has the folder mounted, and what
  is outside of it is another file there, or none.
- **The host is asked each time whether its copy is still the one that was sent.** Then only the
  changes travel. A copy that was put back from a snapshot, or where a file or
  a folder was changed, moved or deleted there, is made new. Files a run adds there do not count.
- **A run keeps the files it started with.** Each run reads a copy of its own there
  (`repo-…-run1/`, `-run2/` for one beside it), so a lens, **Generate** or another run changes
  nothing under it. The copy is used again by the next run. A file a playbook writes into the
  repository folder on the host stays in that copy; keep such files outside of it, or fetch them.
- **Ansible on the host:** either its own (`pipx install ansible-core`, 2.19 or later, on the PATH
  of a login shell, with the collections your flows use), or an execution environment image with
  the host's Docker or Podman. An image runs as it does on your machine: the copy mounted
  read-only at `/work`.
- **The folder on the host** (`afd.environment.sshDir`) holds the copies (`repo-…/`), the helper
  (`probe-…/`), the runs (`runs/`), the catalog's dumps (`cache/`) and files you copied
  (`files/`). It is made readable by the account alone. Each folder of each person and installation
  has a copy of its own there (`~/.afd/installation-id` on this machine says whose), so two folders with the same name
  (production and staging, say), or two people on one account, never run each other's files. The files in `files/` are shared by all who
  use the folder. Versions before 2.0 kept one copy in `repo/` and `probe/`: these are not used
  any more. Delete them once nobody uses the older version there; the copies of folders you no
  longer work with, and those of an installation that is gone, can go too.
- **Secrets:** a vault password and secret inputs go to the host on the connection's input, never
  as command arguments, into files only the account reads, removed when the run ends. Other
  inputs are written to the run's folder there and removed with it.
- **A vault password file, a key an inventory script needs:** a run finds on the host only what is
  in the repository. **Ansible Flow: Copy a File to the SSH Host…** copies one file of this
  machine there, readable by the account alone, to a path you choose (it proposes the `files/`
  folder); name that path where it is used, for example `vault_password_file` in `ansible.cfg`.
  Typing the vault password at each run, as with every other environment, needs no file.
- **While it runs** the canvas shows the run as it goes, and **Stop Run** ends it on the host. Stop
  also holds while a run is still being prepared (the inventory is read, the copy is made): it does
  not start then.
- **When the connection breaks,** the run on the host may go on. The extension connects again and
  follows it to its end. When the host does not answer for a minute, the run ends here as
  **connection lost, may still go on**: neither done nor passed, with what was seen of it last. Look on
  the host in the folder the message names (`runs/<run>/`): the file `exit` appears when the run has
  ended (`0`: all went well), `events.jsonl` holds its steps. Such a folder is removed a week after
  its run ended. The next run of the same folder says first when an earlier one still goes on there.
  Stop says the same when it cannot reach the host.
- **Limits:**
  - This machine needs OpenSSH's `ssh` and `tar` on its PATH: Windows 10 (1803) or later has
    both; older Windows does not.
  - The host is a Linux machine with GNU `tar` and `find` (Debian, Ubuntu, Red Hat and their like).
  - A name that is not UTF-8 stops the run, by name. In a folder that is no Git repository,
    `node_modules` is left out.
  - Files copied from Windows have no executable bit of their own: the ones Git marks executable
    are made executable there, the rest are not. Line endings travel as they are on disk.
  - Paths outside the repository (an inventory elsewhere on this machine) are not copied.
  - The command-line scenario runner (`afd-scenarios`) has no SSH option; scenarios verified from
    the designer do run on the host.

## Run as Skeleton

**Run as Skeleton** in the designer (top bar, or Ctrl+F5) opens the **launch dialog**:
- every flow input, by name and type, with what it was last time (remembered per flow) or its
  default. A first skeleton run suggests `localhost` for the hosts, or, when the inventory has
  groups, starts empty so you pick one. An input's description, when the flow has one, says what
  it is for. In the flow panel, each input has its description and a **Default** (read by its
  type: text, a whole number, true or false, a list with commas). A new input starts as required;
  giving it a default makes it optional, since the default then fills it;
- host lists take hosts or groups, comma-separated. A device whose name has a blank in it is
  written as a JSON list, `["core 01"]`, and runs as that one device: `core 01` as plain text is
  refused, since it could be one device or two names. The inventory's groups are buttons under the
  field, each with its number of hosts ("lab · 4") and their names in the tooltip; past a dozen
  groups, **N more** shows the rest. Lists take items separated by commas (`10.20.0.10, 10.20.0.11`) or a JSON list, and the
  dialog says what the field reads as ("2 items: …"). Dicts take `key: value` lines or JSON;
- a field that starts with a value and is emptied gives the run an empty value (an empty text, list
  or dict), not the inventory's value of that name. A field that starts empty and stays empty is not
  given; an emptied number or true/false takes the input's default;
- the hosts the targets match in the inventory, counted again as you change them, even before
  the other inputs are filled in;
- **Run as Skeleton**, which generates the code and runs `ansible-playbook --check` in your
  environment. Escape or Cancel closes the dialog.

A playbook step whose playbook has a `vars_prompt` without a default needs a flow input of that name:
nobody can answer the prompt in a run, so without a value the run does not start and says which one.

From the Command Palette (**Ansible Flow: Run as Skeleton**), or with no designer open, the run
asks for each input in an input box instead. When some step changes hosts in a check run too, or it
is not known whether it does, a question names those steps before the run starts.

### Run part of a flow

Right-click a step of the top level:

- **Run from Here (Skeleton)** starts the hosts at that step and runs the rest of the flow.
- **Run This Step (Skeleton)** runs that step alone, then ends.

Both are skeleton runs (check mode), with the inputs remembered from the last run or asked for in
input boxes. The steps before the one you chose do not run, so what they would have made is not
there: a bound step that reads one of them runs as its TODO stub instead, and the Run panel says
which steps those were. This is why a part of a flow cannot be run for real. The same question about steps that change
hosts in a check run comes first.

The run uses a trimmed copy of the flow, generated into a folder `.afd-run-<run>` beside `generated/`
for the time of the run and removed after it; the flow's own generated code is not touched. The
folder ignores itself in Git.

## While a run goes

- **The canvas follows it.** A run started from the designer switches it to **Run** mode. The step
  that runs now has a pulsing outline and reads "running…"; a subflow does too while a step inside
  it runs. Steps that are done show their hosts as they finish, about every half second, and steps
  not reached yet read "waiting". The top bar says which step runs.
- **The terminal stays out of the way** while the flow's designer is open: the run's output goes
  to its own terminal, which is not brought forward.
  - It shows by itself when the canvas cannot explain the run: the run did not start, produced no
    events, or failed before its first step (an inventory or syntax error).
  - **Show Terminal** (top bar, run panel) brings forward that run's terminal, not just the last
    one. With no designer open, the terminal shows as before.
- **No new events for 20 s:** a notification and the top bar say so, with **Show Terminal**. A
  step may be slow, or the run may be waiting for input there (an SSH host key question, a
  `pause`).
- **When the window is reloaded or closed,** a run can go on without it. **Run shown** then lists it as
  running, and with how it ended once it has (open the flow again to read the list anew). A real
  run you start meanwhile in the same folder asks first: both would work on the same devices. **Stop
  Run** (Shift+F5, or **Stop** where the canvas still shows it as running) ends every run of the open
  flow that no window follows, also after the extension host crashed. It asks the run afterwards:
  it says "Stopped by the user" only when the run has ended, and otherwise that it may still go on,
  where, and what to do. A run that another window follows is stopped in that window.

Unbound steps print `TODO: <intent>`. Bound modules run in check mode; the catalog badges say which
modules support it.

## The Flows view

**Flows**, in the **Ansible Flows** view of the Activity Bar (or **Flows View** in a flow's panel,
under the Readiness counts, which says what the workspace's flows need: "In this workspace: 1 flow
with errors, 1 with code edited by hand"; when a flow needs a look, the line shows at the top of
the panel too), lists the repository's flows by folder (a folder that only holds its own flow is not a level of its own). Each flow says what needs
a look:

- its errors and warnings, which the Problems panel lists too, open or not;
- **code out of date**: its generated playbooks do not match the flow yet, and a save writes them;
- **code edited by hand**: a generated playbook was changed in an editor, so a save leaves it alone
  (Generate Code asks before it writes over the change; the flow's Code mode lists the file, with
  what changed in it). Kept with a reason there, it reads "code edited by hand, kept" and needs
  no look;
- **no code yet**.

The tooltip explains the state. **Run as Skeleton** (the play button on a flow) opens it with its
launch dialog. **Peek Code** opens its generated playbook.

## The Inventory view

The **Problems** panel lists every flow's errors and warnings, read in the background after
start-up (`afd.problems.scope: open` for open flows only). An open flow also gets the checks that
need the module catalog, so it can list more. A generated playbook edited by hand gets a warning
there, with **Open the Flow**.

**Inventory**, in the **Ansible Flows** view of the Activity Bar, lists the inventory the runs use
(`afd.run.inventory`, else `ansible.cfg`'s: its title says which, as the run dialogs do,
"inventory.ini (from ansible.cfg)"), read in your Ansible environment. Each group shows its
host count and opens into its child groups and its hosts. **Run Flow on This Group…** (the play
button on a group or a host) opens the launch dialog of the flow you are working on, with that group
as its targets.

The view and the inventory's files stay together:

- **Click a host**, or use **Open in Editor** on a host or a group, to go to the line it is written
  on. A host that is one of a range (`sw[01:10]`) opens at the range.
- **Sources**, at the top, lists the files the inventory is read from and what each is: YAML or INI
  (static: the hosts are written there), or dynamic (an inventory plugin's configuration, a script:
  the hosts come from elsewhere, so they have no line to open). A folder inventory shows the files
  Ansible reads from it, `.ini` files too; as Ansible does, it skips `.cfg` files, notes and
  backups there (`inventory_ignore_extensions` in `ansible.cfg` changes which).
- **Names** are those Ansible gives: `sw-01:2222` and `"sw-01"` in a file are the host `sw-01`, and
  the port shows as its `ansible_port`. A rename keeps the port. A name YAML reads as a number, a
  date or yes and no (`10:`) is listed as a problem: Ansible refuses the file until it stands in
  quotes (`"10":`).
- **A name written twice** in one place of a YAML file (a host, a group, a variable): Ansible uses only
  the last, and so does the view, with a note at its line. Such a file is not edited from the view
  until one of them is gone.
- **Saving** an inventory file, a file under `group_vars/` or `host_vars/`, or `ansible.cfg` reads
  the view again. **Refresh Inventory** does it by hand, for a dynamic source that changed. The run
  dialogs read `ansible.cfg` as it is when they open, also after a switch to another branch.
- **New Inventory…** (the view's `…` menu, or the link shown when there are no hosts) creates a YAML
  inventory with no hosts yet, makes it this workspace's inventory and opens it.

### Edit the inventory from the view

**Add Group…** on the view's title makes a group at the top level. Everything else is on the
right-click menu of a group, a host or a variable. Each change is written into the inventory's YAML
or INI file as the smallest edit that says it: your comments, order and layout stay. The file is
saved, and the view reads it again.

| On         | You can                                                                                                        |
| ---------- | -------------------------------------------------------------------------------------------------------------- |
| a group    | **Add Host…**, **Add Child Group…**, **Add Variable…**, **Move to Group…**, **Rename…**, **Delete…**           |
| a host     | **Set Address…**, **Add Variable…**, **Move to Group…**, **Rename…**, **Delete…** (from the group it is under) |
| a variable | **Edit Value…**, **Delete…**; a click opens it where it is written                                             |
- **A host's address:** **Add Host…** asks for the name and then for the address (an IP address or
  a DNS name; empty when the name itself resolves). It is the variable `ansible_host`, shown beside
  the host; **Set Address…** changes or clears it.
- **Move to Group…** on a group takes it, with everything in it, under another group or to the top
  level.
- **A file Ansible will not read as written** shows at the top of the view with its line and how
  to write it instead; a click goes there. The usual one is a host given its address as a value
  (`sw-01: 192.0.2.11` instead of `ansible_host: 192.0.2.11` under it): Ansible then leaves out the
  group, or the whole file, and the hosts are missing.
- **Variables** show under their host or group, each with where it is written: the inventory file,
  or a file in `host_vars/` or `group_vars/`. A plain number (`120`, `1.5`), `true` or `false`, a
  list `[a, b]` and a mapping `{k: v}` are that; anything else you type is text and is written so
  that Ansible reads that text (`23:00`, `0644`, `no`, `1.10`). A value that was text stays text,
  also when you type `120` over it: to make it a number, change it in the file. Over a yes or no,
  `no` is false. A host of a range also shows the variables
  written on the range's line (`leaf-[01:03] site=lab-a`); those are changed as text, or set in
  `host_vars/` for that host. A variable written in several places shows once for the inventory
  files, as the value Ansible reads last, and once for each variables file; the last one listed is
  what a run uses. **Edit Value…** and **Delete…** change the file of the row you picked.
- **A variables file Ansible does not read**, such as `group_vars/core.yml` beside a folder
  `group_vars/core/`, is named at the top of the view; its variables are not listed.
- **Where a new variable goes:** into `host_vars/` or `group_vars/` when the repository has that
  folder, into the inventory file otherwise; when the host or group already has variables in both,
  you are asked. An INI line holds simple values only: a list or a mapping goes to a variables file.
- **A move** takes the variables written on the host with it. **A rename** changes the name
  everywhere it is written and renames its variables file; playbooks and flows that name a group
  are not changed.
- **What is not edited here**, and opens as text instead: a host that is one of a range
  (`sw[01:10]`; its variables still go to a variables file), hosts of a dynamic source (a plugin, a
  script), vault-encrypted values and files, YAML that uses anchors, and Ansible's own groups `all`
  and `ungrouped`.
- A file with unsaved changes in an editor is not touched: save it first.

The view's title line says which inventory it shows and in which environment. Two buttons there
change them:

- **Switch Ansible Environment…**: see [Switch between environments](#switch-between-environments).
- **Switch Inventory…** lists the inventories found in the repository (a `hosts` or `inventory`
  file at the root, the `inventory/` folder and its files, one folder or file for each environment
  under `inventories/`), **The default of ansible.cfg**, and **Browse…** for one kept elsewhere in
  the repository. The pick is this workspace's `afd.run.inventory`: runs, the launch dialog and the
  Hosts lens use it from then on.

The launch dialog shows both too ("Runs in: … · Inventory: …"), each with **Change**. With no
inventory picked, it names the one the folder's `ansible.cfg` names ("Inventory: inventory.ini
(from ansible.cfg)"), else Ansible's own default.

## Run for real

**Run for Real…** (under the arrow of _Run as Skeleton_) opens the same dialog. It also says, in
words, what the run touches:
- the inventory (`afd.run.inventory`, else `ansible.cfg`'s default);
- how many hosts match the targets, and hosts missing from the inventory;
- the hosts steps run on or delegate to beyond the targets;
- groups whose names look like production;
- steps that can cut the run short, with work of other hosts left undone. Tick **Run it anyway** to run
  the flow as it is, or [expand the playbook step](roles.md#a-playbook-step) first.

**Run for Real** in the dialog waits until the hosts of what you typed are read, then runs with no
further question. Just before it starts, the run
counts the hosts again: when the inventory answers differently from what the dialog showed, nothing
runs, and the dialog opens again with the new facts. From the Command Palette the same facts come
as a confirmation.

The vault password is asked per run (in the dialog, a field) when the inventory or repository vars contain vault data
(`afd.run.askVaultPassword`). Once the hosts are known, only the variables of the hosts the run
targets count: a vaulted password in `host_vars/vault-01.yml` does not make a run on `fw-01` ask
for it. It is passed through an environment variable, never stored or logged.
Secret inputs are typed hidden, travel the same way and are never remembered. Other input values
are written for the run only and deleted when it ends.

What you type for an input is data. `{{ }}` in it is not evaluated, so `{{ lookup('env', 'HOME') }}`
reaches the steps as that text. Only a default written in the flow, left as it is, is still a
template (`{{ groups['web'] }}`). The same holds for a value typed as a condition: a step with
`when: "{{ my_input }}"` fails for a text such as `x == 1`; write the comparison in the flow
(`when: my_input == 'prod'`).

An input is a secret when its name looks like one (password, secret, token, API key, private key or
vault), unless the flow says otherwise. In the flow panel, open the input and tick or untick
**Secret**:

- tick it for a secret under a harmless name (`device_pin`);
- untick it for a plain value whose name only looks secret (`api_token_ttl`, a number of seconds).

The flow keeps the choice as `secret: true` or `secret: false` on the input; with neither, the name
decides. A step's input has the same box: its value is then never recorded for the run.

Inside the environment, the password and the secret inputs go into owner-only temporary files that
are removed however the run ends, Stop included. Their variables are unset before
`ansible-playbook` starts, so tasks, inventory scripts and `lookup('env')` never see them. The
run's events (what the canvas and **Show output** read) never contain their values: a list or dict
secret is hidden by its parts too.

The same goes for the values of vaulted variables and of variables whose name looks like a secret
(`db_password`, `api_token`), from the inventory, group and host variables, the play's variables
and facts set while the run goes. Wherever a task prints one (a failure message, `msg`, `stdout`,
`stderr`, the terminal, a pause reason, the kept run and what the AI tools answer) it reads
`********`, also base64-encoded, JSON-escaped or URL-quoted, and a multi-line value line by line.
Values shorter than four characters, templates and switches (`vault_enabled: true`) are not
replaced. A variable that is a secret under a harmless name (`device_pin`) is not known as
one: name it so it looks secret, or vault it. A flow input can be marked **Secret** instead, as
above.

A run adds Ansible Flow's event callback to the `callbacks_enabled` and `callback_plugins` of your
`ansible.cfg`, so your own callbacks (ARA, syslog, audit) keep recording runs started here.

SSH host keys are checked, as Ansible does by default; the `afd-ee` image no longer turns that
off. Give the environment your `known_hosts` (a mount in `afd.environment.containerOptions`), or,
for a lab only, set `host_key_checking = False` in the lab repository's `ansible.cfg`.

## After a run

- While a run goes, the Run button is **Stop** (or **Ansible Flow: Stop Run**, Shift+F5): it ends
  the run, which shows as stopped, not failed. Every Ansible process of the run ends with it, the
  workers running a task included, and no command of a running shell step starts after it; one that
  does not end within a few seconds is killed. What a step runs on that machine as another user
  (`become`) cannot be ended without that user's rights: the message then says that it may go on. The
  step it was running reads "stopped while running", and its **Run** tab lists the hosts that were
  in it as "stopped here (the run was stopped)". Stopped at a failure pause, the hosts held there
  read "stopped at the pause". Ansible's temporary files of the run on the
  machine that runs Ansible go with it: the run keeps them in a folder of its own, and the files
  of the task that was running (its arguments, a script step's inputs among them) are removed
  too. On the hosts a stopped task ran on, Ansible's own cleanup does not run, as when you interrupt
  `ansible-playbook` yourself: the folder of that task (`~/.ansible/tmp/ansible-tmp-*`) stays there
  with the task's arguments, secrets included, readable by the connecting user only. Remove it when
  the arguments held a secret. With `pipelining = True` under `[ssh_connection]` in `ansible.cfg`,
  most modules leave no such files.
- To pause before each step and go on one step at a time, see
  [Run step by step](step-by-step.md).
- The top bar shows hosts, failures and the exit code; **Show terminal** brings the output back.
- A host that failed in a loop says which items failed and why, the first three of them
  ("fw-02: peer fw-02 is down (1 of 3 items failed)").
- When the run has ended, the Run panel's **Where hosts ended** counts each host once by the end
  it reached ("5 hosts: 2 upgraded · 2 skipped · 1 rolled back") and says, for each host a
  rollback ran for, whether its recovery was verified; a failed one counts as "recovery failed". See
  [Say what the hosts came to](ports-and-failure-patterns.md#say-what-the-hosts-came-to-and-check-a-rollback).
  When [an end stopped the run](ports-and-failure-patterns.md#stop-the-run-for-every-host), it
  names that end and says how many hosts were still going. A host whose parallel branches reached
  different ends counts at the failed one; one that failed in a branch is never counted at an end
  that did not fail, and one stopped before a branch had ended counts as stopped. A stopped host
  reads **stopped in** the step it had started and not finished (the step may have changed it), and
  **stopped before** a step it had not started.
- In **Run** mode, nodes show "3 hosts · 1 failed · 2.1 s", wires show how many hosts took them.
  Select a node or a wire to list the hosts and why they failed. For a local run, **Output** on a
  host's row shows what each task of that step printed for it: `msg`, `stdout` and `stderr` (up to
  2000 characters each), changed and the return code. A `no_log` task shows only that its output
  is hidden. Secret inputs, vaulted values and values under secret-looking names never appear:
  they read `********`.
  The variable icon on a host's row lists the values the step's inputs had for that host, and
  **Details › Data** shows them under each input
  ([the value in a run](data-between-steps.md#the-value-in-a-run)). With nothing selected, the panel
  lists the **Failed steps** of every level; click one to open it where it is, and **‹ Run
  Results** at the top of its Details brings the list back.
- Every launch goes to a local audit log (**Ansible Flow: Show Run Audit Log**): who, when, which
  flow version, which targets, without input values. A run that was stopped is logged as stopped,
  with who stopped it (or that nobody answered a pause) and the step it was in. It rotates at 1 MB and keeps two older files;
  each flow keeps the event logs of its last 30 runs (`afd.runs.keep`).
- **Earlier runs:** the Run panel lists the local runs kept of the flow, the newest first, each
  with its time, kind and result. Choose one and the canvas shows it again: where each host went,
  the failed steps, each host's output. A run of an earlier version of the flow says so, since
  steps may have changed. Runs made before this list existed, and AWX runs, are not in it.
- Runs need a trusted workspace: in Restricted Mode you can design and generate, but not run
  ([settings](../reference/settings.md#restricted-mode)).
- After a passing real run of the current flow version, the run panel offers **Mark N nodes
  tested**.

![Run mode](../images/run-mode-light.png)

## Approvals in local runs

Approvals approve by themselves in local runs. To try another path, run the generated playbook from
a terminal with `afd_approvals` ([approvals](approvals.md)).

## Syntax check

**Ansible Flow: Check Flow** runs `ansible-playbook --syntax-check` in the
environment and puts errors on the generated files in the Problems panel.
