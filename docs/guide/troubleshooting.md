# Troubleshooting

Back to the [guide](README.md).

## The flow does not open in the designer

- **It opens as text.** Right-click the file → _Open With…_ → **Ansible Flow Designer**. Only files
  named `*.flow.yaml` open in it.
- **"… is not a flow document yet"** with an error: the YAML does not parse. **Open in Text Editor**, fix
  the line it names, and the designer comes back.
- **An empty `*.flow.yaml`** shows **Create a flow here**, which writes a start and a done node.
- **"Written by hand" banner:** the file lacks IDs. Click **Complete IDs**
  ([hand-written YAML](how-to/hand-written-yaml.md)).
- **Edits are refused with "The document has YAML errors":** fix the YAML in the text editor
  first.

## A field says my text is not saved

A field keeps what you typed until the flow holds it. Two notes say when it does not:

- **"Not saved: …"**: the save was refused, or the server did not answer. **Try Again** (or Enter)
  sends it again, **Drop Mine** goes back to the stored text. It is never sent again by itself. When
  another step is shown, a note over the canvas names the field: **Open** goes back to it, **Drop**
  gives it up. A text the field cannot take, such as a condition written with `{{ }}`, stays there
  the same way with the reason: until you correct it, the flow has the old value.
- **"This field was changed elsewhere while you typed"**: another person, an agent or an undo changed
  the same field. Neither text is written over the other until you choose: **Save Mine** or
  **Take Theirs**.

These texts live in the open designer only: closing it drops them. In a web page the browser asks
first.

## The designer or a panel could not be drawn

One error while drawing no longer leaves an empty page. The message says what failed and shows the
text you typed in the step's fields and had not saved, so you can copy it.

- **The designer could not be drawn:** **Draw Again** opens the flow at the top level with nothing
  selected, and your text is in its fields again. The file is as it was last saved. Shown again at
  once, the flow holds something this version cannot draw: in VS Code, **Open in Text Editor** shows
  the file.
- **This panel could not be drawn:** the canvas goes on. Select another step, or **Try Again**.

## Runs, the catalog or Code mode do not work

These need an Ansible environment with ansible-core 2.19 or later
([runs and environments](how-to/runs-and-environments.md)).

- **"docker" (or "podman") not found:** install it, or start Docker Desktop, or set
  `afd.environment.containerEngine`. On native Windows a container is the only option; or open the
  folder in WSL.
- **The image is not found:** pull it first (`docker pull <image>`), or check
  `afd.environment.image`.
- **ansible-core is older than 2.19:** the error names the version found. Use a newer image or
  venv.
- **A lens, Re-sync or a run waits for the catalog:** it no longer does: reading the collection
  docs runs in a probe of its own. A call that times out restarts the probe for the next one; the
  details are in the _Ansible Flow_ output channel.
- **Hosts are unreachable in a container run:** the container needs your SSH keys and name
  resolution. Mount the keys with `afd.environment.containerOptions`.
- **"No hosts matched":** the targets you entered are not in the inventory. Check
  `afd.run.inventory`, or enter `localhost` for a first skeleton run (the dialog suggests it when
  the inventory has no groups).
- **"Ansible could not read the inventory … to its end":** the run did not start, because hosts
  after the mistake would be left out unnoticed. The message names the file and what Ansible
  said; a file in an inventory folder that lists no hosts can be moved out of it, or be given an
  ending Ansible skips, such as `.bak`. The Inventory view shows a mistake in a host range such as `sw[01:04]` at its line. A
  run started for a host the inventory does not have says so and does not count as passed.
- **"Runs need an Ansible environment":** nothing runs Ansible yet, typically on native Windows.
  Choose **Set Up Ansible Environment…** on the error (or in the Command Palette).
- **The module search finds nothing:** the first search reads the collection docs (about 30
  seconds). After installing collections, run **Rebuild Module Catalog**.

## Generated code

- **A generated file was edited by hand:** the extension leaves it alone and asks before
  overwriting it. Code mode's Design vs code panel lists the file with **Show Changes**,
  **Overwrite…** and **Keep, with Reason…** ([Code mode](how-to/code-mode.md#code-edited-by-hand)). Keep your change in a
  role you bind, then let it regenerate.
- **Nothing is generated on save:** the flow has errors (Problems panel), or `afd.codegen.onSave` is
  off.

## AWX

- **"The flow has no AWX job template":** run **Set Up AWX Template** first. Run mode shows the
  attempt as **AWX launch (not started)**.
- **The setup names missing playbooks:** commit and push the flow and `generated/`, then sync the
  AWX project.
- **TLS errors with a lab AWX:** turn off `afd.awx.verifyTls` in your user settings (only for a
  self-signed lab certificate). A workspace setting is not read.
- **"Not sending the AWX token unencrypted":** the address is `http://`. Use https, or for a lab
  AWX turn on `afd.awx.allowHttp` in your user settings.
- **401 or 403:** the token expired or lacks rights. Run **Set AWX Token** again.
- **The run warns about another commit:** AWX runs what its project checks out. Push your changes.

## Imports

- **"No playbooks in …":** a playbook is a YAML list of plays (`hosts:`) or `import_playbook`
  entries. Task files, vars files and roles are imported through the playbooks that use them.
- **A role step is a draft, or the notes say "add its folder to roles_path":** generated playbooks
  find roles in `roles/` at the top of the repository and through the repository's `ansible.cfg`.
  Move the role to `roles/`, or add its folder to `roles_path` under `[defaults]`, then import
  again.
- **A step is a draft with "not fully qualified":** the module's short name is not an
  `ansible.builtin` module and the module catalog is not loaded. Open the step's properties and bind
  the full name (for example `cisco.ios.ios_config`), or open a flow first so the catalog loads.
- **"not read in because its file name is templated" or "it runs in a loop":** dynamic includes have
  no fixed content to import. Bind the step, or make it a subflow by hand.
- **A file "is encrypted with Ansible Vault as a whole":** the import never decrypts. Values from it
  are read by name where tasks use them.
- **"The sample playbooks bring ansible.cfg, …":** open an empty folder for Tutorial 5's sample.
- **"All hosts of … leave … together":** the flow was imported with an earlier version, or its target was
  set by hand. See [after an upgrade](how-to/import.md#play-vars).
- **With an AI assistant, nothing happens after pasting the prompt:** the assistant needs the
  Ansible Flow tools. Run **Set Up AI Assistants…** and restart it.

## AI assistants

- **The agent does not see the flow tools:** run **Set Up AI Assistants…** and restart the agent.
  Gemini enables MCP servers only in trusted folders.
- **The agent draws PlantUML, Mermaid or draw.io instead:** say "an Ansible Flow Designer flow
  (`*.flow.yaml`)". With the skill installed, "Ansible flow" is enough.
- **"The flow changed since revision …":** the file changed between the agent's read and its edit,
  for example because you or another agent edited it. The agent reads it again and retries. Of two
  agents that write one flow, its scenarios or the inventory at the same moment, one is refused
  with "the file changed while the tool worked".
- **"another program is writing … now":** another agent's server is writing that file. If none is,
  one was stopped in the middle of a write: delete the `.<file name>.afd-lock` file (and the
  `.afd-lock.old` one, if there is one) beside the flow or inventory file. A lock whose program has
  ended is removed by itself.
- **A terminal agent's edit clashes with unsaved changes** in VS Code: save first. VS Code asks
  which version to keep.

## Still stuck?

**Check Flow** lists every problem with its fix ([problem codes](reference/problems.md)). Runs
print to their terminal (**Show terminal** in the run panel). The _Ansible Flow_ output channel
(View → Output) logs the Ansible probe: when it starts, which ansible-core it found, its warnings
and timeouts (set the channel's level to Debug for every probe line), and what _Set Up AI
Assistants_ wrote (lines starting with "AI setup").
