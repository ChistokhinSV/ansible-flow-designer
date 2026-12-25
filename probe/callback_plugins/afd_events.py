# Ansible Flow Designer run events: one JSON object per line in the file named by AFD_EVENTS.
# Stdlib only; enabled with ANSIBLE_CALLBACKS_ENABLED=afd_events next to the normal stdout callback.
from __future__ import annotations

import base64
import json
import os
import re
import time
import urllib.parse
from collections.abc import Mapping

from ansible.plugins.callback import CallbackBase

try:
    from ansible import context
except ImportError:  # the callback's own tests run without Ansible
    context = None

try:  # ansible-core 2.19+: data tagging tells a decrypted vaulted value apart (AFD-401)
    from ansible._internal._datatag._tags import Origin, VaultedValue
    from ansible.module_utils._internal._datatag import AnsibleTagHelper

    _TAGS = True
except ImportError:  # older cores: their vaulted values are AnsibleVaultEncryptedUnicode
    _TAGS = False

DOCUMENTATION = """
    name: afd_events
    type: notification
    short_description: Ansible Flow Designer run events (JSON lines)
    description:
      - Writes play starts, task results with routing groups, and final stats to the file named
        by the AFD_EVENTS environment variable, so the designer can map a run back to flow nodes.
      - Task results also carry changed, rc and the task's output (stdout, stderr, msg; cut), read
        while the run goes and shown per host (AFD-81). A no_log result says only censored.
      - The generated record inputs task of a step becomes an inputs event with the values the
        step's inputs had for the host, secrets left out, each value and the run's total
        size-limited (AFD-341). AFD_RECORD_INPUTS=0 turns it off.
      - The plain texts of vaulted values and the values under secret-looking names, of the
        run's plays and hosts, are replaced in every event and in the run's terminal output
        (AFD-401).
    requirements: []
"""

MSG_LIMIT = 500
OUT_LIMIT = 2000
# The generated routing tasks: their results are the routes, not output worth showing.
ROUTING = {
    "add_host",
    "group_by",
    "meta",
    "ansible.builtin.add_host",
    "ansible.builtin.group_by",
    "ansible.builtin.meta",
}


# AFD-487: what a task may have left on a device is not only what it reports. A task that only
# reads by its arguments says so in its event (`reads`): a web request without a body to act on,
# and a device command module whose commands all show something.
READING_METHODS = {"GET", "HEAD", "OPTIONS"}
# One command that shows something, also through a filter (`| include ntp`), and writes it nowhere.
SHOWS = re.compile(
    r"^\s*(show|display)\s(?!.*\|\s*(redirect|append|tee|save|file)\b)[^\n;>]*$", re.IGNORECASE
)
NODE_TAG = "node_"

REDACTED = "********"

# AFD-341: the values of a step's inputs (the generated "[<key>] record inputs" task, which sets
# afd_inputs). The same names and markers as src/core/engine/recordInputs.ts; ADR-0038, phase 3.
INPUTS_FACT = "afd_inputs"
RECORD_TASK = re.compile(r"^\[[^\]]*\] record inputs$")
MARK_SECRET = "__afd_secret__"
MARK_VAULT = "__afd_vault__"
MARK_UNDEFINED = "__afd_undefined__"
# ansible-core 2.22 masks a vaulted value it hands out with this text.
VAULT_MASK = "$REDACTED$"
# The import rules' secret-looking names (src/core/import/secrets.ts SECRET).
SECRET_NAME = re.compile(r"pass(word|wd)?|secret|token|api_?key|private_?key|vault", re.IGNORECASE)
# One value, as JSON text; longer ones are cut in the middle.
VALUE_LIMIT = 2000
# Every value a run records, as JSON text; past it, a value is not recorded.
RUN_BUDGET = 256 * 1024


def _leaves(value: object, out: set[str]) -> None:
    """Every string and number inside a secret input (AFD-139): a list or dict secret is matched
    by its parts, since tasks print those, not the whole JSON."""
    if isinstance(value, bool) or value is None:
        return
    if isinstance(value, (str, int, float)):
        text = str(value)
        if text:
            out.add(text)
    elif isinstance(value, dict):
        out.add(json.dumps(value, separators=(",", ":")))
        for v in value.values():
            _leaves(v, out)
    elif isinstance(value, list):
        out.add(json.dumps(value, separators=(",", ":")))
        for v in value:
            _leaves(v, out)


def _secrets() -> set[str]:
    """The run's secret values, from the files the run's shell names (AFD-139): the secret
    inputs (AFD_SECRETS_FILE, JSON) and the vault password (AFD_VAULT_FILE)."""
    found: set[str] = set()
    path = os.environ.get("AFD_SECRETS_FILE")
    if path:
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
            for v in data.values() if isinstance(data, dict) else []:
                _leaves(v, found)
        except (OSError, ValueError):
            pass
    path = os.environ.get("AFD_VAULT_FILE")
    if path:
        try:
            with open(path, encoding="utf-8") as f:
                password = f.read().rstrip("\r\n")
            if password:
                found.add(password)
        except OSError:
            pass
    return found


# AFD-401: values learned from the run's variables shorter than this are not replaced: they would
# mask ordinary words and numbers (the debugger's rule, probe/afd_lib/mask.py MIN_KNOWN).
MIN_LEARNED = 4
LEARN_DEPTH = 40
# Not learned: magic variables hold host and group names (a step key may look secret), `vars` and
# `hostvars` hold every variable again (probe/afd_lib/capture.py MAGIC).
NOT_LEARNED = {
    "hostvars", "groups", "group_names", "inventory_hostname", "inventory_hostname_short",
    "inventory_dir", "inventory_file", "play_hosts", "playbook_dir", "role_names", "omit",
    "environment", "ansible_play_hosts", "ansible_play_hosts_all", "ansible_play_batch",
    "ansible_play_name", "ansible_play_role_names", "ansible_role_names", "ansible_version",
    "ansible_check_mode", "ansible_diff_mode", "ansible_forks", "ansible_inventory_sources",
    "ansible_playbook_python", "ansible_config_file", "ansible_verbosity", "ansible_run_tags",
    "ansible_skip_tags", "ansible_dependent_role_names", "ansible_collection_name",
    "ansible_search_path", "ansible_loop_var", "ansible_index_var", "ansible_parent_role_names",
    "ansible_parent_role_paths", "ansible_role_name", "ansible_vault_id", "vars", "flow_node_id",
}  # fmt: skip
# A secret-looking name holding one of these is a switch, not a secret (vault_enabled: "true").
PLAIN_WORDS = {"true", "false", "yes", "no", "none", "null", MARK_SECRET, MARK_VAULT}


def _forms(text: str) -> set[str]:
    """The forms a task commonly prints a learned secret in: plain, JSON-escaped, base64,
    URL-quoted, and each line of a multi-line value (a key or a certificate)."""
    out = {text}
    out.add(json.dumps(text, ensure_ascii=False)[1:-1])
    out.add(json.dumps(text)[1:-1])
    out.add(base64.b64encode(text.encode("utf-8", "surrogatepass")).decode())
    out.add(urllib.parse.quote(text, safe=""))
    if "\n" in text:
        out.update(line.strip() for line in text.splitlines())
    return {f for f in out if len(f) >= MIN_LEARNED}


class _Known:
    """The run's secret texts, found with one pattern, longest first: a secret that holds another
    is replaced whole."""

    def __init__(self, exact: set[str] | None = None) -> None:
        self._texts: set[str] = set(exact or ())
        self._re: re.Pattern[str] | None = None
        self._dirty = True

    def __bool__(self) -> bool:
        return bool(self._texts)

    def __len__(self) -> int:
        return len(self._texts)

    def add(self, text: str) -> None:
        for f in _forms(text):
            if f not in self._texts:
                self._texts.add(f)
                self._dirty = True

    def _pattern(self) -> re.Pattern[str] | None:
        if self._dirty:
            keys = sorted(self._texts, key=len, reverse=True)
            self._re = re.compile("|".join(re.escape(k) for k in keys)) if keys else None
            self._dirty = False
        return self._re

    def found(self, text: str) -> bool:
        pattern = self._pattern()
        return bool(pattern and pattern.search(text))

    def scrub(self, text: str) -> str:
        pattern = self._pattern()
        return pattern.sub(REDACTED, text) if pattern else text


class _Learner:
    """Finds the plain texts of vaulted values and the values under secret-looking names in a
    run's variables (AFD-401): the same rule as the debugger's masking (afd_lib/mask.py)."""

    def __init__(self, known: _Known) -> None:
        self.known = known
        self._vault_files: dict[str, bool] = {}
        # Ciphertexts already decrypted: each costs a key derivation (about 10 ms).
        self._seen: set[str] = set()

    def _from_vault_file(self, value: str) -> bool:
        """A whole-file vault's values carry no VaultedValue tag, only an Origin in that file."""
        try:
            path = getattr(Origin.get_tag(value), "path", None)
        except Exception:  # noqa: BLE001 - a value that cannot say its origin has none
            return False
        if not path:
            return False
        if path not in self._vault_files:
            try:
                with open(path, "rb") as f:
                    self._vault_files[path] = f.read(14) == b"$ANSIBLE_VAULT"
            except OSError:
                self._vault_files[path] = False
        return self._vault_files[path]

    def plain(self, value: object) -> str | None:
        """The plain text of a vaulted value (learned, never output); None for any other."""
        kind = type(value).__name__
        if kind in ("EncryptedString", "AnsibleVaultEncryptedUnicode"):
            key = str(getattr(value, "_ciphertext", "") or id(value))
            if key in self._seen:
                return None
            self._seen.add(key)
            try:
                text = value._decrypt() if kind == "EncryptedString" else value.data  # noqa: SLF001
                return str.__str__(text) if isinstance(text, str) else str(text)
            except Exception:  # noqa: BLE001 - no password for it: nothing to learn
                return None
        if _TAGS and isinstance(value, str):
            try:
                tagged = VaultedValue in AnsibleTagHelper.tag_types(value)
            except Exception:  # noqa: BLE001
                tagged = False
            if tagged or self._from_vault_file(value):
                return str.__str__(value)
        return None

    def walk(self, value: object, secret: bool = False, depth: int = 0) -> None:
        if depth > LEARN_DEPTH:
            return
        plain = self.plain(value)
        if plain:
            self.known.add(plain)
            return
        if isinstance(value, Mapping):
            if type(value).__name__ in ("HostVars", "HostVarsVars"):
                return
            for k, v in value.items():
                self.walk(v, secret or bool(SECRET_NAME.search(str(k))), depth + 1)
        elif isinstance(value, (list, tuple)):
            for v in value:
                self.walk(v, secret, depth + 1)
        elif secret and isinstance(value, (str, int, float)) and not isinstance(value, bool):
            text = str.__str__(value) if isinstance(value, str) else str(value)
            # A template is not the secret (its value is learned where it is defined).
            if "{{" in text or "{%" in text or text.lower() in PLAIN_WORDS:
                return
            self.known.add(text)

    def variables(self, variables: object) -> None:
        if not isinstance(variables, Mapping):
            return
        for name, value in variables.items():
            if str(name) in NOT_LEARNED:
                continue
            self.walk(value, bool(SECRET_NAME.search(str(name))))


def _scrub(value: object, known: _Known) -> object:
    if isinstance(value, str):
        return known.scrub(value)
    if isinstance(value, list):
        return [_scrub(v, known) for v in value]
    if isinstance(value, dict):
        return {k: _scrub(v, known) for k, v in value.items()}
    return value


def _redact_keys(value: object) -> object:
    """A dict entry with a secret-looking key, at any depth, keeps its key and loses its value."""
    if isinstance(value, dict):
        return {
            k: REDACTED if SECRET_NAME.search(str(k)) else _redact_keys(v) for k, v in value.items()
        }
    if isinstance(value, list):
        return [_redact_keys(v) for v in value]
    return value


def _hidden(value: object, secrets: _Known) -> bool:
    """A value that holds a vaulted value or one of the run's secrets anywhere inside it."""
    if isinstance(value, str):
        marked = value in (MARK_SECRET, MARK_VAULT) or VAULT_MASK in value
        return marked or secrets.found(value)
    if isinstance(value, dict):
        return any(_hidden(v, secrets) for v in value.values())
    if isinstance(value, list):
        return any(_hidden(v, secrets) for v in value)
    return False


# AFD-509: the controller's own names, and the connections whose tasks run there.
LOCAL_NAMES = ("localhost", "127.0.0.1", "::1")
NETWORK_CONNECTIONS = ("network_cli", "netconf", "httpapi")


def _reads(action: str, args: object) -> bool:
    """AFD-487: whether a task of a module that can do anything only reads, by its arguments."""
    if not isinstance(args, Mapping):
        return False
    name = str(action).rsplit(".", 1)[-1]
    if name in ("uri", "win_uri"):
        return str(args.get("method") or "GET").upper() in READING_METHODS
    if not name.endswith("_command") or name == "win_command":
        return False
    commands = args.get("commands", args.get("command"))
    if isinstance(commands, (str, Mapping)):
        commands = [commands]
    if not isinstance(commands, (list, tuple)) or not commands:
        return False
    texts = [c.get("command") if isinstance(c, Mapping) else c for c in commands]
    return all(isinstance(t, str) and SHOWS.match(t) for t in texts)


def _cut(text: str, limit: int) -> str:
    half = (limit - 1) // 2
    return text[:half] + "…" + text[len(text) - half :]


def _text(value: object, known: _Known) -> str | None:
    """Output as text without the run's secrets, cut at OUT_LIMIT; None when empty. Replaced
    before the cut, so a secret across the cut leaves no part of itself."""
    if value is None or value == "" or value == []:
        return None
    if isinstance(value, list):
        value = "\n".join(str(v) for v in value)
    elif not isinstance(value, str):
        value = json.dumps(value, default=str)
    return known.scrub(value)[:OUT_LIMIT]


class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = "notification"
    CALLBACK_NAME = "afd_events"
    CALLBACK_NEEDS_ENABLED = True

    def __init__(self) -> None:
        super().__init__()
        path = os.environ.get("AFD_EVENTS")
        self._out = open(path, "a", encoding="utf-8") if path else None  # noqa: SIM115
        self._node: str | None = None
        # AFD-139: secret values never reach the file, also when the run stops before the
        # extension's own redaction pass at its end.
        self._secrets = _Known(_secrets())
        # AFD-401: and the plain texts of the run's vaulted values and of its values under
        # secret-looking names, learned per play and per host before their tasks run.
        self._learner = _Learner(self._secrets)
        self._vm = None
        self._hosts_learned: set[str] = set()
        self._play_vars: Mapping = {}
        self._places: dict[str, dict[str, object]] = {}
        self._hosts_started: set[tuple[str, str]] = set()
        # AFD-484: the steps a play without a step of its own belongs to, by its tags (a playbook
        # step's plays carry the step's tag, and those of the subflows around it).
        self._steps: list[str] = []
        self._guard_display()
        # AFD-341: input values, unless the run turns them off; the run's budget left for them.
        self._record = os.environ.get("AFD_RECORD_INPUTS", "") != "0"
        try:
            self._budget = int(os.environ.get("AFD_RECORD_INPUTS_BUDGET", RUN_BUDGET))
        except ValueError:
            self._budget = RUN_BUDGET

    def _guard_display(self) -> None:
        """AFD-401: the run's terminal output (the stdout callback's failure messages and results,
        the step strategy's lines) loses the secrets too: Display is one object per process, and
        every line on the terminal goes through its display(). The step strategy reads
        `_afd_scrub` for the pause events it writes."""
        display = self._display
        display._afd_scrub = self.scrub_text
        display._afd_scrub_event = self.scrub_event
        if getattr(display, "_afd_guarded", False):
            return
        original = display.display

        def guarded(*args, **kwargs):
            scrub = getattr(display, "_afd_scrub", None)
            if scrub is not None:
                if args and isinstance(args[0], str):
                    args = (scrub(args[0]), *args[1:])
                elif isinstance(kwargs.get("msg"), str):
                    kwargs["msg"] = scrub(kwargs["msg"])
            return original(*args, **kwargs)

        display.display = guarded
        display._afd_guarded = True

    def scrub_text(self, text: str) -> str:
        try:
            return self._secrets.scrub(text)
        except Exception:  # noqa: BLE001 - output is never lost to the masking
            return text

    def scrub_event(self, event: object) -> object:
        if not self._secrets:
            return event
        return _scrub(json.loads(json.dumps(event, default=str)), self._secrets)

    def _learn(self, what: str, get) -> None:
        """Learning never stops a run: a variable that cannot be read is not learned."""
        try:
            self._learner.variables(get())
        except Exception as ex:  # noqa: BLE001
            self._display.vvv(f"afd_events: {what} variables not read: {type(ex).__name__}")

    def _emit(self, **event: object) -> None:
        if self._out is None:
            return
        event["ts"] = round(time.time(), 3)
        event = self.scrub_event(event)  # type: ignore[assignment]
        self._out.write(json.dumps(event, default=str) + "\n")
        self._out.flush()

    def v2_playbook_on_start(self, playbook) -> None:
        self._emit(
            event="start",
            playbook=os.path.basename(playbook._file_name),
            record_inputs=self._record,
            # AFD-483: these events say when a host starts a step, which step of a rolling subflow
            # a task is of, and what a task's report leaves out: a reader may rely on their absence.
            # 2 (AFD-509): also on which machine a task worked, wherever that is not its host.
            tells=2,
        )

    def v2_playbook_on_play_start(self, play) -> None:
        node = (play.vars or {}).get("flow_node_id")
        self._node = str(node) if node else None
        self._hosts_started = set()
        # AFD-401: the play's own variables (vars, vars_files, roles), once per play.
        get_vm = getattr(play, "get_variable_manager", None)
        self._vm = get_vm() if callable(get_vm) else None
        self._play_vars = play.vars if isinstance(play.vars, Mapping) else {}
        if self._vm is not None:
            self._learn("play", lambda: self._vm.get_vars(play=play, include_hostvars=False))
        tags = [] if self._node else [str(t) for t in getattr(play, "tags", None) or []]
        self._steps = sorted(t[len(NODE_TAG) :] for t in tags if t.startswith(NODE_TAG))
        steps = {"steps": self._steps} if self._steps else {}
        self._emit(event="play", name=play.get_name(), node=self._node, **steps)

    def _step_of(self, task) -> dict[str, str]:
        """AFD-484: the step a task is of when its play runs several (a rolling subflow's steps are
        blocks of one play, each with its own flow_node_id)."""
        get_vars = getattr(task, "get_vars", None)
        try:
            node = (get_vars() or {}).get("flow_node_id") if callable(get_vars) else None
        except Exception:  # noqa: BLE001 - a task whose variables cannot be read names no step
            node = None
        return {"step": str(node)} if node and self._node and str(node) != self._node else {}

    def v2_runner_on_start(self, host, task) -> None:
        """AFD-401: a host's variables (inventory, group_vars, host_vars, facts), once per run,
        before its first task: the stdout callback prints a result before this callback sees it."""
        name = host.get_name()
        # AFD-418: a host a step's play started on, once per play: a run stopped in the step's
        # first task still counts the host, which has no result there yet. AFD-484: once per step
        # of a rolling subflow's play, and in a playbook step's plays too.
        step = self._step_of(task)
        at = step.get("step") or self._node or ",".join(self._steps)
        if at and (name, at) not in self._hosts_started:
            self._hosts_started.add((name, at))
            self._emit(event="host", host=name, node=self._node, **step)
        if name in self._hosts_learned or self._vm is None:
            return
        self._hosts_learned.add(name)
        self._learn("host", lambda: self._vm.get_vars(host=host, include_hostvars=False))

    def _inputs(self, status: str, result) -> bool:
        """The record inputs task: an inputs event (when recorded), never a task result."""
        if not RECORD_TASK.match(result._task.get_name() or "") or "set_fact" not in str(
            result._task.action
        ):
            return False
        facts = result._result.get("ansible_facts") or {}
        values = facts.get(INPUTS_FACT)
        if status != "ok" or not self._record or not isinstance(values, dict):
            return True
        recorded: dict[str, object] = {}
        for name, value in values.items():
            name = str(name)
            # Secret-looking keys lose their values first: a dict input keeps its other keys,
            # though its password is a learned secret too (AFD-401).
            value = _redact_keys(value)
            if SECRET_NAME.search(name) or _hidden(value, self._secrets):
                recorded[name] = {"missing": "secret"}
                continue
            if value == MARK_UNDEFINED:
                recorded[name] = {"missing": "undefined"}
                continue
            try:
                text = json.dumps(value, default=str, ensure_ascii=False)
            except (TypeError, ValueError):
                text = json.dumps(str(value), ensure_ascii=False)
                value = str(value)
            entry: dict[str, object] = {"value": value}
            if len(text) > VALUE_LIMIT:
                entry = {"value": _cut(text, VALUE_LIMIT), "cut": len(text)}
                text = entry["value"]  # type: ignore[assignment]
            if len(text) > self._budget:
                recorded[name] = {"missing": "limit"}
                self._budget = 0
                continue
            self._budget -= len(text)
            recorded[name] = entry
        self._emit(
            event="inputs",
            host=result._host.get_name(),
            node=self._node,
            task=result._task.get_name(),
            inputs=recorded,
        )
        return True

    def _untold(self, result) -> dict[str, object]:
        """AFD-487: what the task's own report leaves out: that its change was decided by
        changed_when, that it ran for real in a check, that it only told what it would change in
        a real run (AFD-509), that it only read, and the other host it
        was delegated to."""
        task = result._task
        fields = getattr(result, "_task_fields", None)
        fields = fields if isinstance(fields, Mapping) else {}
        out: dict[str, object] = {}
        if getattr(task, "changed_when", None):
            out["changed_when"] = True
        check = bool(context and (getattr(context, "CLIARGS", None) or {}).get("check"))
        mode = fields.get("check_mode", getattr(task, "check_mode", None))
        if check and mode is False:
            out["real"] = True
        elif not check and mode is True:
            out["shown"] = True
        if _reads(task.action, fields.get("args", getattr(task, "args", None))):
            out["reads"] = True
        if str(task.action).rsplit(".", 1)[-1] == "wait_for" and self._sleeps(fields, task):
            out["waits"] = True
        out.update(self._where(fields, result))
        out.update(self._background(fields, result))
        return out

    @staticmethod
    def _sleeps(fields: Mapping, task) -> bool:
        """AFD-509: a wait_for with nothing to wait for is a pause."""
        args = fields.get("args", getattr(task, "args", None))
        return isinstance(args, Mapping) and not (args.get("port") or args.get("path"))

    def _where(self, fields: Mapping, result) -> dict[str, object]:
        """AFD-487, AFD-509: the machine the task worked on when that is not its host (`on`), and
        whether that may be its host all the same (`unsure`)."""
        task, name = result._task, result._host.get_name()
        delegated = result._result.get("_ansible_delegated_vars")
        on = delegated.get("ansible_delegated_host") if isinstance(delegated, Mapping) else None
        # Before core 2.21 the result a callback gets has lost that name; the task's fields have it.
        on = on or fields.get("delegate_to") or getattr(task, "delegate_to", None)
        try:
            if on and str(on) != name:
                return self._named(str(on), name)
            return self._through(fields, task, name) if name not in LOCAL_NAMES else {}
        except Exception:  # noqa: BLE001 - what cannot be read is not known, and is said so
            return {**({"on": str(on)} if on and str(on) != name else {}), "unsure": True}

    def _host_facts(self, name: str) -> dict[str, object]:
        """A host's address, port and connection by its own variables, read once per run."""
        if name not in self._places:
            inventory = getattr(self._vm, "_inventory", None)
            host = inventory.get_host(name) if inventory else None
            if host is None:
                return {}
            own = self._vm.get_vars(host=host, include_hostvars=False)
            place = {k: own.get(k) for k in ("ansible_host", "ansible_port", "ansible_connection")}
            if any("{{" in str(v) for v in place.values()):
                from ansible.template import Templar

                templar = Templar(loader=getattr(self._vm, "_loader", None), variables=own)
                for key, value in place.items():
                    try:
                        place[key] = templar.template(value)
                    except Exception:  # noqa: BLE001 - left as written, which matches nothing
                        pass
            self._places[name] = place
        return self._places[name]

    def _named(self, on: str, name: str) -> dict[str, object]:
        """The inventory's name of the machine a task was delegated to: it may be given by its
        address, and one device may have two names."""
        if "{{" in on:  # a loop's own result: its items said where each of them worked
            return {"unsure": True}
        if on in LOCAL_NAMES:
            return {"on": "localhost"}
        if self._vm is None:
            return {"on": on}
        inventory = self._vm._inventory
        if inventory.get_host(on) is not None:
            there, here = self._host_facts(on), self._host_facts(name)
            address = there.get("ansible_host")
            same = address and str(address) == str(here.get("ansible_host"))
            same = same and str(there.get("ansible_port")) == str(here.get("ansible_port"))
            same = same or (address and str(address) == name) or here.get("ansible_host") == on
            return {"on": on, "unsure": True} if same else {"on": on}
        found = []
        murky = False
        for host in inventory.get_hosts():
            address = str(self._host_facts(host.get_name()).get("ansible_host") or "")
            murky = murky or "{{" in address
            if address == on:
                found.append(host.get_name())
        if found == [name]:
            return {}
        if len(found) == 1:
            return {"on": found[0]}
        return {"on": on, "unsure": True} if found or murky else {"on": on}

    def _through(self, fields: Mapping, task, name: str) -> dict[str, object]:
        """A task that did not go to its host: `connection: local`, or a network connection, whose
        file modules work on the controller. A host whose own connection is local is that machine."""
        get_vars = getattr(task, "get_vars", None)
        given = (get_vars() or {}) if callable(get_vars) else {}
        said = given.get("ansible_connection") or self._play_vars.get("ansible_connection")
        own = self._host_facts(name).get("ansible_connection") if self._vm is not None else None
        keyword = fields.get("connection", getattr(task, "connection", None))
        usual = (getattr(context, "CLIARGS", None) or {}).get("connection") if context else None
        used = str(said or own or keyword or "")
        if "{{" in used:
            return {"unsure": True}
        kind = used.rsplit(".", 1)[-1]
        if kind in NETWORK_CONNECTIONS:
            return {"on": "localhost"}
        if kind == "local" and used not in (str(own), str(usual)):
            return {"on": "localhost"}
        return {}

    @staticmethod
    def _background(fields: Mapping, result) -> dict[str, object]:
        """AFD-483: a task left running (`async` with `poll: 0`) goes on after its result: `going`,
        by its job where the result names it. `ended`: the job an async_status saw end.
        AFD-513: so may one that ran over its timeout; no_log hides that it did."""
        data = result._result
        job = str(data.get("ansible_job_id") or "")
        if str(result._task.action).rsplit(".", 1)[-1] == "async_status":
            return {"ended": job} if job and data.get("finished") else {}
        if data.get("timedout") or (
            fields.get("timeout") and data.get("censored") and data.get("failed")
        ):
            return {"going": True}
        length = fields.get("async_val", fields.get("async"))
        try:
            left = int(length or 0) > 0 and int(fields.get("poll", 1)) == 0
        except (TypeError, ValueError):
            left = False
        # A loop reports each job by its item, then all of them once more without a job.
        if isinstance(data.get("results"), list):
            return {}
        left = left or bool(job and data.get("started") and not data.get("finished"))
        return {"going": job or True} if left else {}

    def _result(self, status: str, result, **extra: object) -> None:
        if self._inputs(status, result):
            return
        data = result._result
        # AFD-401: a variable set while the run goes (set_fact, include_vars) under a
        # secret-looking name, or vaulted, is masked from here on.
        facts = data.get("ansible_facts")
        if status == "ok" and isinstance(facts, Mapping) and not data.get("_ansible_no_log"):
            self._learn("fact", lambda: facts)
        event: dict[str, object] = {
            "event": "result",
            "status": status,
            "host": result._host.get_name(),
            "task": result._task.get_name(),
            "action": result._task.action,
            "node": self._node,
            **self._step_of(result._task),
            **self._untold(result),
        }
        if data.get("add_group"):
            event["group"] = data["add_group"]
        added = data.get("add_host")
        if isinstance(added, dict):
            event["added"] = {"host": added.get("host_name"), "groups": added.get("groups")}
        if "censored" in data or data.get("_ansible_no_log"):
            event["censored"] = True
            # Whether it changed the host is no secret; without it the host read "not changed".
            if "changed" in data:
                event["changed"] = bool(data["changed"])
            event.update(extra)
            self._emit(**event)
            return
        message = data.get("msg") or data.get("reason")
        # AFD-359: a task its failed_when failed has no message of its own; Ansible says
        # "Unknown error". The condition is the reason. A task with a message of its own (a
        # TODO step's debug msg) keeps it.
        if (
            status == "failed"
            and data.get("failed_when_result") is True
            and (
                not message
                or "Unknown error" in str(message)
                or "'failed_when' expression evaluated" in str(message)
            )
        ):
            conditions = getattr(result._task, "failed_when", None) or []
            if isinstance(conditions, str):
                conditions = [conditions]
            said = " and ".join(str(c) for c in conditions if c is not None)
            message = "Its failed_when condition was true" + (f": {said}" if said else "")
        if status in ("failed", "unreachable") and message:
            event["msg"] = self.scrub_text(str(message))[:MSG_LIMIT]
        routing = "group" in event or "added" in event or result._task.action in ROUTING
        if not routing:
            if "changed" in data:
                event["changed"] = bool(data["changed"])
            if isinstance(data.get("rc"), int):
                event["rc"] = data["rc"]
            out = {
                k: t
                for k in ("stdout", "stderr", "msg")
                if (t := _text(data.get(k), self._secrets))
            }
            if out:
                event["out"] = out
        event.update(extra)
        self._emit(**event)

    def v2_runner_on_ok(self, result) -> None:
        self._result("ok", result)

    def v2_runner_on_failed(self, result, ignore_errors: bool = False) -> None:
        self._result("failed", result, ignored=ignore_errors)

    def v2_runner_on_unreachable(self, result) -> None:
        self._result("unreachable", result)

    def v2_runner_on_skipped(self, result) -> None:
        self._result("skipped", result)

    def v2_runner_item_on_ok(self, result) -> None:
        self._result("ok", result, item=True)

    def v2_runner_item_on_failed(self, result) -> None:
        """AFD-509: only what the item may have done and where; the loop's own result, which names
        the machine of its last item, says that it failed."""
        self._emit(
            event="item",
            status="failed",
            host=result._host.get_name(),
            task=result._task.get_name(),
            action=result._task.action,
            node=self._node,
            **self._step_of(result._task),
            **self._untold(result),
        )

    def v2_playbook_on_stats(self, stats) -> None:
        hosts = sorted(stats.processed.keys())
        # set_stats data (per_host: false): what an AWX workflow passes to the next segment.
        custom = (getattr(stats, "custom", None) or {}).get("_run")
        extra = {"custom": custom} if custom else {}
        self._emit(event="stats", hosts={h: stats.summarize(h) for h in hosts}, **extra)
        if self._out is not None:
            self._out.close()
            self._out = None
