# Ansible Flow Designer run events: one JSON object per line in the file named by AFD_EVENTS.
# Stdlib only; enabled with ANSIBLE_CALLBACKS_ENABLED=afd_events next to the normal stdout callback.
from __future__ import annotations

import base64
import contextlib
import datetime
import ipaddress
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.parse
from collections.abc import Iterable, Mapping
from typing import NamedTuple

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
# The failed items of a loop whose message is said; the others are counted.
ITEMS_SAID = 3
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
# The import rules' secret-looking names (src/core/import/secrets.ts SECRET) and, AFD-494, SNMP
# communities. The same as in afd_lib/mask.py, which a run without the debugger does not load.
SECRET_NAME = re.compile(
    r"pass(word|wd)?|secret|token|api_?key|private_?key|vault"
    r"|snmp\w*communit|communit(y|ies)_?string|(^|_)r[ow]_?communit",
    re.IGNORECASE,
)
# AFD-494: the password of a URL (`https://user:password@host`), whatever the variable's name.
URL_PASSWORD = re.compile(r"(://[^\s/:@'\"]*:)([^\s/'\"]+)(?=@)")
# The communities every device ships with: hiding the word everywhere would hide nothing.
COMMON_COMMUNITIES = {"public", "private"}


def url_passwords(text: str) -> set[str]:
    """The passwords in the URLs of a text; a template in their place is none."""
    if "://" not in text:
        return set()
    return {m[2] for m in URL_PASSWORD.finditer(text) if "{{" not in m[2]}


def hide_urls(text: str) -> str:
    """The text with the password of each URL in it replaced."""
    if "://" not in text:
        return text
    return URL_PASSWORD.sub(lambda m: m[0] if "{{" in m[2] else m[1] + REDACTED, text)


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


def _outside() -> set[str]:
    """What a server that runs this read from secret providers, and the values of its environment
    credentials (AFD_EXTERNAL_SECRETS_FILE: a JSON list, or an object by name)."""
    found: set[str] = set()
    path = os.environ.get("AFD_EXTERNAL_SECRETS_FILE")
    if path:
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return found
        if isinstance(data, (dict, list)):
            for v in data.values() if isinstance(data, dict) else data:
                _leaves(v, found)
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


# Shorter pieces of base64 stand in ordinary text too.
MIN_INNER = 8


def _in_base64(raw: bytes) -> set[str]:
    """A secret inside the base64 of a longer text (`user:password`, a manifest): one of three
    ways by the byte it starts at, without the characters it shares with its neighbours."""
    out: set[str] = set()
    for before in range(3):
        text = base64.b64encode(b"\0" * before + raw).decode()
        inner = text[-(-before * 8 // 6) : (before + len(raw)) * 8 // 6]
        if len(inner) >= MIN_INNER:
            out.update((inner, inner.replace("+", "-").replace("/", "_")))
    return out


def _forms(text: str) -> set[str]:
    """The forms a task commonly prints a secret in: plain, JSON-escaped, base64 (alone or inside
    a longer one), URL-quoted (Jinja's urlencode leaves `/`), and each line of a multi-line value
    (a key or a certificate)."""
    out = {text}
    out.add(json.dumps(text, ensure_ascii=False)[1:-1])
    out.add(json.dumps(text)[1:-1])
    raw = text.encode("utf-8", "surrogatepass")
    out.add(base64.b64encode(raw).decode())
    out |= _in_base64(raw)
    out.update(urllib.parse.quote(text, safe=safe) for safe in ("", "/"))
    if "\n" in text:
        out.update(line.strip() for line in text.splitlines())
    return {f for f in out if len(f) >= MIN_LEARNED}


class _Known:
    """The run's secret texts, found with one pattern, longest first: a secret that holds another
    is replaced whole."""

    def __init__(self, exact: set[str] | None = None) -> None:
        self._texts: set[str] = set(exact or ())
        self._re: re.Pattern[str] | None = None
        self._held: re.Pattern[str] | None = None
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
            # A secret of one to three characters stands in ordinary words too: only by itself.
            parts = [
                re.escape(k) if len(k) >= MIN_LEARNED else rf"(?<![^\W_]){re.escape(k)}(?![^\W_])"
                for k in keys
            ]
            # Looked for at every place, so that a short one does not hide the start of a long one.
            self._held = re.compile("(?=" + "|".join(parts) + ")") if parts else None
            self._dirty = False
        return self._re

    def found(self, text: str) -> bool:
        pattern = self._pattern()
        return bool(pattern and pattern.search(text)) or bool(url_passwords(text))

    def holds(self, value: str | int | float) -> bool:
        """Whether a value that would be kept while a run waits holds a secret."""
        self._pattern()
        if not isinstance(value, str):
            return str(value) in self._texts
        return bool(self._held and self._held.search(value)) or bool(url_passwords(value))

    def scrub(self, text: str) -> str:
        pattern = self._pattern()
        return hide_urls(pattern.sub(REDACTED, text) if pattern else text)


class _Words:
    """What the words and values of a run lose: its own secrets, and what a server hands to it. The
    latter may be an ordinary word or a host's name (an environment variable), so an event's
    results, hosts and steps are never matched against it."""

    def __init__(self, *known: _Known) -> None:
        self._known = known

    def __bool__(self) -> bool:
        return any(self._known)

    def found(self, text: str) -> bool:
        return any(k.found(text) for k in self._known)

    def holds(self, value: str | int | float) -> bool:
        return any(k.holds(value) for k in self._known)

    def scrub(self, text: str) -> str:
        for k in self._known:
            text = k.scrub(text)
        return text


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
        elif not secret and isinstance(value, str):
            for password in url_passwords(str.__str__(value)):
                self.known.add(password)
        elif secret and isinstance(value, (str, int, float)) and not isinstance(value, bool):
            text = str.__str__(value) if isinstance(value, str) else str(value)
            # A template is not the secret (its value is learned where it is defined).
            if "{{" in text or "{%" in text or text.lower() in PLAIN_WORDS | COMMON_COMMUNITIES:
                return
            self.known.add(text)
            for password in url_passwords(text):
                self.known.add(password)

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


# Never a secret, whatever its text: what an event is, and how its task went.
FACTS = ("event", "status", "action", "node", "step", "steps", "kind", "command", "reason", "id")
# The keys that hold the names of hosts and groups (in a stats event, `hosts` has them as keys).
NAME_KEYS = {"host", "hosts", "matched", "on", "group", "groups"}
# The keys whose values are the run's own, whatever keys are inside them.
VALUE_KEYS = {"out", "inputs", "custom"}
# What Ansible names itself, and how the names of the generator's own groups start.
OWN_NAMES = {"all", "ungrouped", "localhost", "127.0.0.1", "::1"}
OWN_GROUPS = ("flow_", "afd_")
# The keys that hold words and values of the run, at any depth of an event.
WORD_KEYS = {
    "msg", "message", "error", "why", "refused", "task", "out", "value",
    "afd_outputs", "afd_summaries", "afd_messages",
}  # fmt: skip
ROUTES = ("group_by", "add_host")


def _scrub_values(value: object, words: _Words) -> object:
    """Every text and number inside a value; keys stay."""
    if isinstance(value, str):
        return words.scrub(value)
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return REDACTED if words.scrub(str(value)) == REDACTED else value
    if isinstance(value, list):
        return [_scrub_values(v, words) for v in value]
    if isinstance(value, dict):
        return {k: _scrub_values(v, words) for k, v in value.items()}
    return value


HELD = object()


def _without_secrets(value: object, words: _Words, at: list, held: list) -> object:
    """A value without the parts that hold a secret, whose places go to `held`; HELD when nothing
    is left of it. A part is left out, never masked: the masked text would reach the devices. A
    list with such an item goes whole, as its other items would change their places."""
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, (str, int, float)):
        return HELD if words.holds(value) else value
    if isinstance(value, dict):
        if any(words.holds(k) for k in value):
            return HELD
        out = {}
        for k, v in value.items():
            kept = _without_secrets(v, words, [*at, k], held)
            if kept is HELD:
                held.append([*at, k])
            else:
                out[k] = kept
        return out
    if isinstance(value, list):
        inside: list = []
        items = [_without_secrets(v, words, [*at, i], inside) for i, v in enumerate(value)]
        if any(i is HELD for i in items):
            return HELD
        held.extend(inside)
        return items
    return value


def _json(value: object) -> str:
    """JSON of an event. One value with a date for a key must not cost the whole event."""
    try:
        return json.dumps(value, default=str)
    except TypeError:
        return json.dumps(_text_keys(value), default=str)


def _text_keys(value: object) -> object:
    if isinstance(value, Mapping):
        return {
            k if isinstance(k, (str, int, float, type(None))) else str(k): _text_keys(v)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [_text_keys(v) for v in value]
    return value


def _unlike_json(value: object) -> bool:
    """Whether JSON gives another value back: keys that are no text, dates, bytes (AFD-560)."""
    if isinstance(value, Mapping):
        return any(not isinstance(k, str) or _unlike_json(v) for k, v in value.items())
    if isinstance(value, (list, tuple)):
        return any(_unlike_json(v) for v in value)
    return isinstance(value, (datetime.date, datetime.time, bytes))


def _whole_exact(kept: dict, was: dict, host: str, held: list) -> None:
    """A value carried as YAML too (`afd_exact`) goes whole when a part of it holds a secret: the
    text has the secret in it, and without it a map would have lost its number keys."""
    exact = kept.get("afd_exact")
    names = was.get("afd_exact")
    for name in names if isinstance(names, dict) else ():
        whole = [host, "afd_exact"]
        if not any(at[:2] == [host, name] or at in (whole, [*whole, name]) for at in held):
            continue
        kept.pop(name, None)
        if isinstance(exact, dict):
            exact.pop(name, None)
        held[:] = [at for at in held if at[:2] != [host, name] and at != [*whole, name]]
        held.append([host, name])


def _scrub_words(value: object, words: _Words) -> object:
    """An event with its words and values scrubbed, and nothing else in it."""
    if isinstance(value, list):
        return [_scrub_words(v, words) for v in value]
    if isinstance(value, dict):
        return {
            k: _scrub_values(v, words) if k in WORD_KEYS else _scrub_words(v, words)
            for k, v in value.items()
        }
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


def _hidden(value: object, secrets: _Known | _Words) -> bool:
    """A value that holds a vaulted value or one of the run's secrets anywhere inside it."""
    if isinstance(value, str):
        marked = value in (MARK_SECRET, MARK_VAULT) or VAULT_MASK in value
        return marked or secrets.found(value)
    if isinstance(value, dict):
        return any(_hidden(v, secrets) for v in value.values())
    if isinstance(value, list):
        return any(_hidden(v, secrets) for v in value)
    return False


# AFD-509: the controller's own names, and the connections whose file tasks run there.
LOCAL_NAMES = ("localhost", "127.0.0.1", "::1")
NETWORK_CONNECTIONS = ("network_cli", "netconf", "httpapi")
# The connections that look their host's name up. To the others (docker, kubectl) it is an id.
NAMED_CONNECTIONS = (
    "ssh",
    "smart",
    "paramiko",
    "paramiko_ssh",
    "libssh",
    "winrm",
    "psrp",
    *NETWORK_CONNECTIONS,
)
CONNECTION_KEYS = (
    "ansible_connection",
    "ansible_host",
    "ansible_ssh_host",
    "ansible_port",
    "ansible_ssh_port",
)


class _Place(NamedTuple):
    """Where a task goes: `local`, `network`, `remote`, or `unknown` when it cannot be read."""

    kind: str
    addresses: frozenset[str] = frozenset()
    port: str | None = None
    # Its addresses are names of the network, not ids of a container.
    named: bool = True


LOCAL = _Place("local")
UNKNOWN = _Place("unknown")

# Runs beside Ansible: a lookup that hangs must not hold the run, and a thread of this process
# would be copied into the workers it forks. Each answer is written at once, for a cut one.
# AFD-516: a name may be known only to the ssh configuration, which may also give it another
# address or port. One behind a jump host is looked up there: `localhost` is not this machine then.
LOOK_UP = """
import json, socket, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

def configured(name):
    try:
        said = subprocess.run(["ssh", "-G", "--", name], stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=2).stdout
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}
    pairs = (line.split(" ", 1) for line in said.decode("utf-8", "replace").splitlines())
    return dict(p for p in pairs if len(p) == 2)

def ask(name):
    ssh = configured(name)
    jumps = any(ssh.get(k, "none") != "none" for k in ("proxyjump", "proxycommand"))
    try:
        found = sorted({a[4][0] for a in socket.getaddrinfo(
            ssh.get("hostname", name), 22, proto=socket.IPPROTO_TCP)})
    except (OSError, UnicodeError):
        found = []
    if jumps and any(a == "::1" or a.startswith("127.") for a in found):
        found = []
    sys.stdout.write(json.dumps([name, [found, ssh.get("port", "22")]]) + chr(10))
    sys.stdout.flush()

with ThreadPoolExecutor(32) as pool:
    list(pool.map(ask, json.load(sys.stdin)))
"""
LOOK_UP_SECONDS = 5.0


def _look_up(names: list[str], seconds: float) -> dict[str, tuple[list[str], str]]:
    """The addresses the controller has for names, and the ssh port each is configured with; a
    name without an answer in time is left out."""
    try:
        said = subprocess.run(
            [sys.executable, "-I", "-c", LOOK_UP],
            input=json.dumps(names).encode(),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=seconds,
            check=False,
        ).stdout
    except subprocess.TimeoutExpired as ex:
        said = ex.stdout
    except OSError:
        said = b""
    # A cut answer ends in a part of a line.
    lines = (said or b"").decode("utf-8", "replace").split("\n")[:-1]
    return dict(json.loads(line) for line in lines)


def _number(text: str) -> str | None:
    try:
        return str(ipaddress.ip_address(text))
    except ValueError:
        return None


def _is_mine(number: str) -> bool:
    """AFD-516: whether an IP address is the controller's own. Connecting a datagram socket sends
    nothing: the system only picks the address it would send from, which is that same one."""
    ip = ipaddress.ip_address(number)
    if ip.is_loopback or ip.is_unspecified:
        return True
    try:
        with socket.socket(
            socket.AF_INET6 if ip.version == 6 else socket.AF_INET, socket.SOCK_DGRAM
        ) as s:
            s.connect((number, 9))
            return _number(s.getsockname()[0]) == number
    except OSError:
        return False


class _Places:
    """AFD-509: which machine a task really worked on. Ansible does not say it, so it is read from
    the variables the task had. A machine is another one only where that is certain."""

    def __init__(self, vm, usual: str | None) -> None:
        self._vm = vm
        self._usual = usual or "ssh"
        self._own: dict[str, _Place] = {}
        self._given: dict[object, bool] = {}
        self._numbers: dict[str, frozenset[str]] = {}
        self._ports: dict[str, str] = {}
        self._mine: dict[str, bool] = {}
        self._asked = False
        self._found: dict[_Place, tuple[list[str], list[str], list[str]]] = {}
        # What looking names up may take of one run in all.
        self._seconds = 4 * LOOK_UP_SECONDS

    @property
    def inventory(self):
        return self._vm._inventory

    def known(self, name: str) -> bool:
        return name in self.inventory.hosts

    def hosts(self) -> list:
        """Every host of the inventory: a task may go to one outside its play, batch or limit."""
        return self.inventory.get_hosts(ignore_limits=True, ignore_restrictions=True)

    def forget(self) -> None:
        """After an add_host, which may give a host another address."""
        self._asked = False
        self._own.clear()
        self._found.clear()

    def _ask(self, places: Iterable[_Place]) -> None:
        names = {a for p in places for a in p.addresses if not _number(a)} - set(self._numbers)
        if not names:
            return
        found: dict[str, tuple[list[str], str]] = {}
        if self._seconds > 0:
            began = time.monotonic()
            found = _look_up(sorted(names), min(LOOK_UP_SECONDS, self._seconds))
            self._seconds -= time.monotonic() - began
        for name in names:
            addresses, port = found.get(name, ([], "22"))
            self._numbers[name] = frozenset(n for n in map(_number, addresses) if n)
            self._ports[name] = str(port)

    def ask_run(self, place: _Place) -> None:
        """AFD-516: looks up a host's name with those of all the run's hosts: one by one, each that
        does not answer would hold the run."""
        own = [place]
        if self._asked:
            self._ask(own)
            return
        self._asked = True
        for host in self.inventory.get_hosts(ignore_restrictions=True):
            # One that cannot be read is said so when it is linked.
            with contextlib.suppress(Exception):
                own.append(self.own(host.get_name()))
        self._ask(own)

    def port(self, place: _Place) -> str:
        """The port of a place, by the ssh configuration where Ansible names none."""
        if place.port not in (None, "22") or len(place.addresses) != 1:
            return place.port or "22"
        return self._ports.get(min(place.addresses), "22")

    def controller(self, place: _Place) -> str:
        """Whether an address is the controller's: `same`, `near` (one of its addresses is), or
        `other`, also for a name nobody here knows: the controller knows its own."""
        # A port of the controller forwarded to somewhere else is another machine.
        if self.port(place) != "22":
            return "other"
        if place.addresses & {*LOCAL_NAMES, socket.gethostname().lower()}:
            return "same"
        numbers = self.numbers(place) or frozenset()
        for n in numbers - set(self._mine):
            self._mine[n] = _is_mine(n)
        mine = {n for n in numbers if self._mine[n]}
        return "other" if not mine else "same" if mine == numbers else "near"

    def numbers(self, place: _Place) -> frozenset[str] | None:
        """The IP addresses of a place; None when one of its names has none here."""
        out: set[str] = set()
        for address in place.addresses:
            number = _number(address)
            found = frozenset({number}) if number else self._numbers.get(address)
            if not found:
                return None
            out |= found
        return frozenset(out) or None

    def compare(self, a: _Place, b: _Place) -> str:
        """`same` machine, `near` (it may be: one address with two ports, or one of several
        addresses), `other`, or `blind` when nothing tells."""
        if "unknown" in (a.kind, b.kind):
            return "blind"
        if "local" in (a.kind, b.kind):
            other = b if a.kind == "local" else a
            return "same" if other.kind == "local" else self.controller(other)
        ports = self.port(a) == self.port(b)
        if a.addresses and a.addresses == b.addresses:
            return "same" if ports else "near"
        if a.addresses & b.addresses:
            return "near"
        x, y = self.numbers(a), self.numbers(b)
        if x is None or y is None:
            return "blind"
        four = [frozenset(n for n in s if ":" not in n) for s in (x, y)]
        if all(four):
            x, y = four
        if x == y and ports:
            return "same"
        return "near" if x & y else "other"

    def _kind(self, values: Mapping, keyword: object) -> str:
        used = str(values.get("ansible_connection") or keyword or self._usual)
        return used if "{{" in used else used.rsplit(".", 1)[-1]

    def _somewhere(self, values: Mapping, keyword: object) -> _Place:
        """A place whose address cannot be read. Over a network connection a task that works with
        files is on the controller all the same."""
        network = self._kind(values, keyword) in NETWORK_CONNECTIONS
        return _Place("network") if network else UNKNOWN

    def _read(self, name: str, variables: Mapping, keyword: object, full) -> _Place:
        values = {k: variables.get(k) for k in CONNECTION_KEYS}
        # The controller is that wherever the other values point.
        if self._kind(values, keyword) == "local":
            return LOCAL
        if any("{{" in str(v) for v in values.values()):
            from ansible.template import Templar

            templar = Templar(loader=getattr(self._vm, "_loader", None), variables=full())
            for key, value in values.items():
                # One that cannot be rendered is left as written: not known.
                if "{{" in str(value):
                    with contextlib.suppress(Exception):
                        values[key] = templar.template(value)
        kind = self._kind(values, keyword)
        if any("{{" in str(v) for v in values.values()) or "{{" in kind:
            return self._somewhere(values, keyword)
        if kind == "local":
            return LOCAL
        given = {values["ansible_host"], values["ansible_ssh_host"]} - {None, ""}
        port = values["ansible_port"] or values["ansible_ssh_port"]
        return _Place(
            "network" if kind in NETWORK_CONNECTIONS else "remote",
            frozenset(str(a).lower() for a in given) or frozenset({name.lower()}),
            str(port or "22"),
            kind in NAMED_CONNECTIONS,
        )

    def own(self, name: str) -> _Place:
        """The place of an inventory host by its own variables, read once per run."""
        if name not in self._own:
            if self.known(name):
                host = self.inventory.get_host(name)
                variables = self._vm.get_vars(host=host, include_hostvars=False)
                self._own[name] = self._read(
                    name, variables, None, lambda: self._vm.get_vars(host=host)
                )
            else:
                outside = _Place("remote", frozenset({name.lower()}), "22")
                self._own[name] = LOCAL if name in LOCAL_NAMES else outside
        return self._own[name]

    def _overridden(self, name: str, play, task) -> bool:
        """Whether something beside the inventory says how to reach the host: the variables of the
        play, its files, a role or the task, or a fact set while the run goes."""
        key = getattr(task, "_uuid", None) or id(task)
        if key not in self._given:
            try:
                variables = self._vm.get_vars(play=play, task=task, include_hostvars=False)
                self._given[key] = any(k in variables for k in CONNECTION_KEYS)
            except Exception:  # noqa: BLE001 - then every host is asked
                self._given[key] = True
        if self._given[key]:
            return True
        for cache in ("_nonpersistent_fact_cache", "_vars_cache"):
            facts = getattr(self._vm, cache, None)
            if facts is None:
                return True
            if any(k in (facts.get(name) or {}) for k in CONNECTION_KEYS):
                return True
        return False

    def at(self, name: str, play, task, keyword: object, delegated: bool) -> _Place:
        """Where a task for (or delegated to) `name` went."""
        own = self.own(name)
        if not self._overridden(name, play, task):
            # A host that says how it is connected keeps to it, whatever the keyword says.
            if not keyword or str(keyword) == self._usual or not self.known(name):
                return own
            host = self.inventory.get_host(name)
            variables = self._vm.get_vars(host=host, include_hostvars=False)
            return self._read(name, variables, keyword, lambda: self._vm.get_vars(host=host))
        host = self.inventory.get_host(name) if self.known(name) else None
        if host is None:
            if name in LOCAL_NAMES and not delegated:
                return own
            from ansible.inventory.host import Host

            host = Host(name=name)
            if name in LOCAL_NAMES:
                host.vars = {"ansible_connection": "local"}

        def full() -> Mapping:
            return self._vm.get_vars(play=play, host=host, task=task)

        variables = full()
        # A template of a delegated task may read the variables of either host. One the inventory
        # gives is about the host it is written for.
        if delegated and self._kind(variables, keyword) != "local":
            given = host.vars
            if self.known(name):
                given = self._vm.get_vars(host=host, include_hostvars=False)
            if any(
                "{{" in str(variables.get(k)) and variables.get(k) != given.get(k)
                for k in CONNECTION_KEYS
            ):
                return self._somewhere(variables, keyword)
        return self._read(name, variables, keyword, lambda: variables)

    def names(self, place: _Place) -> tuple[list[str], list[str], list[str]]:
        """The inventory hosts that are this machine, those that may be it, and those of which
        nothing tells."""
        if place not in self._found:
            hosts = {h.get_name(): self.own(h.get_name()) for h in self.hosts()}
            if place.kind != "local":
                self._ask([place, *hosts.values()])
            by: dict[str, list[str]] = {"same": [], "near": [], "blind": [], "other": []}
            for name, own in hosts.items():
                by[self.compare(own, place)].append(name)
            self._found[place] = (by["same"], by["near"], by["blind"])
        return self._found[place]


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


def _text(value: object, known: _Known | _Words) -> str | None:
    """Output as text without the run's secrets, cut at OUT_LIMIT; None when empty. Replaced
    before the cut, so a secret across the cut leaves no part of itself."""
    if value is None or value == "" or value == []:
        return None
    if isinstance(value, list):
        value = "\n".join(str(v) for v in value)
    elif not isinstance(value, str):
        value = json.dumps(value, default=str)
    return known.scrub(value)[:OUT_LIMIT]


def _unlearned(result) -> bool:
    """A skipped task says why when its `when` or an empty loop left it out. One without a reason
    was skipped by the module itself; no_log hides the reason of a task with a condition."""

    def silent(data: Mapping) -> bool:
        items = data.get("results")
        if isinstance(items, list):
            return any(silent(item) for item in items if isinstance(item, Mapping))
        return not any(k in data for k in ("skip_reason", "skipped_reason", "false_condition"))

    return silent(result._result)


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
        own = _secrets()
        self._secrets = _Known(own)
        for text in own:
            self._secrets.add(text)
        outside = _Known()
        for text in _outside():
            outside.add(text)
        self._words = _Words(self._secrets, outside)
        # AFD-401: and the plain texts of the run's vaulted values and of its values under
        # secret-looking names, learned per play and per host before their tasks run.
        self._learner = _Learner(self._secrets)
        self._vm = None
        # The hosts and groups of the inventory as the run started: names, never secrets.
        self._names_known: frozenset[str] | None = None
        self._hosts_learned: set[str] = set()
        # AFD-509: which machine each task worked on, and the names one machine has.
        self._play = None
        self._places: _Places | None = None
        self._linked: dict[str, _Place] = {}
        self._names: dict[object, str] = {}
        self._numbered: dict[object, list[str]] = {}
        self._here: list[str] = []
        self._said: set[object] = set()
        self._joined: dict[bool, dict[str, str]] = {True: {}, False: {}}
        self._items: dict[tuple[str, object], list[tuple[dict[str, object], dict[str, bool]]]] = {}
        # AFD-559: the same, with what failed: core 2.21 does not say that in the loop's results.
        self._loops: dict[tuple[str, object], list[Mapping]] = {}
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
            return self._words.scrub(text)
        except Exception:  # noqa: BLE001 - output is never lost to the masking
            return text

    def scrub_event(self, event: object) -> object:
        carries = isinstance(event, dict) and isinstance(event.get("custom"), dict)
        if not carries and not self._words and "://" not in str(event):
            return event
        whole = json.loads(_json(event))
        if not isinstance(whole, dict):
            return _scrub(whole, self._secrets)
        out = _scrub(whole, self._secrets)
        out.update({k: whole[k] for k in FACTS if k in whole})
        out = _scrub_words(out, self._words)
        self._put_names_back(whole, out)
        # The name of a routing task holds the port its hosts leave by.
        if self._routes(whole):
            out["task"] = whole["task"]
        name = out.get("name")
        if isinstance(name, str) and not name.endswith("] Outcome"):
            out["name"] = self._words.scrub(name)
        if isinstance(whole.get("custom"), dict):
            out["custom"] = self._carry(whole["custom"])
            held = out["custom"].get("afd_held")
            if held:
                # Data of the flow's own set_stats steps: only JSON goes on, so it is said.
                given = event["custom"].items()
                changed = [
                    str(k) for k, v in given if not str(k).startswith("afd_") and _unlike_json(v)
                ]
                if changed:
                    held["changed"] = changed
        return out

    def _name(self, name: object) -> object:
        """A host or a group. One of the inventory, or of the generated code, is what it is called,
        whatever secret has the same text: masked, the run would go on with a host that is not
        there. One made while the run goes (add_host) may be built from a secret."""
        if not isinstance(name, str) or name in OWN_NAMES or name.startswith(OWN_GROUPS):
            return name
        if name in (self._names_known or ()) or not self._secrets.holds(name):
            return name
        return self._secrets.scrub(name)

    def _put_names_back(self, whole: dict, out: dict) -> None:
        for k, v in whole.items():
            if k in VALUE_KEYS:
                continue
            if k in NAME_KEYS and isinstance(v, dict):
                out[k] = {self._name(n): out[k][n] for n in v}
            elif k in NAME_KEYS and isinstance(v, list):
                out[k] = [self._name(n) for n in v]
            elif k in NAME_KEYS:
                out[k] = self._name(v)
            elif isinstance(v, dict):
                self._put_names_back(v, out[k])
            elif isinstance(v, list):
                for was, now in zip(v, out[k], strict=True):
                    if isinstance(was, dict):
                        self._put_names_back(was, now)

    def _carry(self, custom: dict) -> dict:
        """The set_stats data: what the next part of a run after an approval starts with. Real names
        and values, or none: `afd_held` says what was left out because it holds a secret, and its
        being there that nothing in the rest was masked."""
        out: dict[str, object] = {}
        carried: list = []
        stats: list = []
        hosts: set[str] = set()

        def known(host: str) -> bool:
            shown = self._name(host)
            if shown != host:
                hosts.add(str(shown))
            return shown == host

        for key, value in custom.items():
            if key in ("afd_summaries", "afd_messages"):
                out[key] = _scrub_values(value, self._words)
            elif key == "afd_outputs" and isinstance(value, dict):
                out[key] = {self._name(h): _scrub_values(v, self._words) for h, v in value.items()}
            elif key == "afd_hostsets" and isinstance(value, dict):
                out[key] = {
                    k: [h for h in v if known(h)] if isinstance(v, list) else v
                    for k, v in value.items()
                }
            elif key == "afd_carried" and isinstance(value, dict):
                out[key] = {}
                for host in filter(known, value):
                    kept = _without_secrets(value[host], self._words, [host], carried)
                    if kept is not HELD:
                        if isinstance(kept, dict):
                            _whole_exact(kept, value[host], host, carried)
                        out[key][host] = kept
            elif key in ("afd_gate_empty", "afd_stopped_all"):
                out[key] = value
            else:
                kept = _without_secrets(value, self._words, [], [])
                # Whole or not at all: nobody is told which part of it is missing.
                if kept == value:
                    out[key] = value
                else:
                    stats.append(self._words.scrub(key) if self._words.holds(key) else key)
        if "afd_hostsets" in custom or "afd_carried" in custom:
            out["afd_held"] = {"carried": carried, "stats": stats, "hosts": sorted(hosts)}
        return out

    @staticmethod
    def _routes(event: dict[str, object]) -> bool:
        return "task" in event and str(event.get("action")).rsplit(".", 1)[-1] in ROUTES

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
        self._out.write(_json(event) + "\n")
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
        self._play = play
        if self._names_known is None and self._vm is not None:
            inventory = getattr(self._vm, "_inventory", None)
            self._names_known = frozenset(
                str(n) for kind in ("hosts", "groups") for n in getattr(inventory, kind, None) or ()
            )
        if self._vm is not None and self._places is None:
            usual = (getattr(context, "CLIARGS", None) or {}).get("connection")
            self._places = _Places(self._vm, usual)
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
        self._link(name)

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
            if SECRET_NAME.search(name) or _hidden(value, self._words):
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

    def _untold(self, result, item: bool = False) -> dict[str, object]:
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
        if self._places and str(task.action).rsplit(".", 1)[-1] == "add_host":
            self._places.forget()
            self._moved(result._result)
        out.update(self._whereabouts(fields, result, item, out))
        out.update(self._background(fields, result))
        return out

    @staticmethod
    def _sleeps(fields: Mapping, task) -> bool:
        """AFD-509: a wait_for with nothing to wait for is a pause."""
        args = fields.get("args", getattr(task, "args", None))
        return isinstance(args, Mapping) and not (args.get("port") or args.get("path"))

    def _ends(self, status: str, result) -> dict[str, object]:
        """What Ansible does with a result beyond its host. `fatal`: the failure ends the play for
        every host of it, and nothing is reported of the others ("limit": it does when more hosts
        failed than max_fail_percentage lets, where a lost host does not count). `unchecked`: the
        check run skipped the task (a command, a module that cannot check), not a condition of its
        author."""
        task = result._task
        if status in ("failed", "unreachable") and not getattr(task, "ignore_errors", None):
            if getattr(task, "any_errors_fatal", None) or getattr(task, "run_once", None):
                return {"fatal": True}
            limit = getattr(self._play, "max_fail_percentage", None)
            return {"fatal": "limit"} if status == "failed" and limit is not None else {}
        check = bool(context and (getattr(context, "CLIARGS", None) or {}).get("check"))
        return {"unchecked": True} if status == "skipped" and check and _unlearned(result) else {}

    def _where(self, fields: Mapping, result) -> dict[str, object]:
        """AFD-487, AFD-509: the machine the task worked on when that is not its host: `on`, by the
        inventory's name where it has one. `unsure`: that may be its host all the same. `stray`: it
        may be any host of the run. `files`: a task that works with files did so on the controller,
        since only a network module reaches the device over such a connection."""
        task, name = result._task, result._host.get_name()
        delegated = result._result.get("_ansible_delegated_vars")
        on = delegated.get("ansible_delegated_host") if isinstance(delegated, Mapping) else None
        # Before core 2.21 the result a callback gets has lost that name; the task's fields have it.
        on = str(on or fields.get("delegate_to") or getattr(task, "delegate_to", None) or name)
        if "{{" in on:
            return {"unsure": True, "stray": True}
        try:
            return self._machine(on, name, fields, task)
        except Exception:  # noqa: BLE001 - what cannot be read is not known, and is said so
            return {**({"on": on} if on != name else {}), "unsure": True, "stray": True}

    def _machine(self, on: str, name: str, fields: Mapping, task) -> dict[str, object]:
        places = self._places
        if places is None:
            return {} if on == name else {"on": on}
        if on != name and not places.known(on) and on not in LOCAL_NAMES:
            # Ansible takes the host with this address, with its variables.
            by_address = (h for h in places.hosts() if h.address == on)
            on = next((h.get_name() for h in by_address), on)
        keyword = getattr(task, "connection", None)
        if not keyword or "{{" in str(keyword):
            keyword = fields.get("connection")
        place = places.at(on, self._play, task, keyword, on != name)
        where = self._reached(place, on, name)
        if place.kind == "network":
            self._link("localhost")
            where["files"] = True
        return where

    def _reached(self, place: _Place, on: str, name: str) -> dict[str, object]:
        """What to say of a task of `name` that went to `on`, which is at `place`."""
        places = self._places
        if place.kind != "local" and not place.addresses:
            return {**({"on": on} if on != name else {}), "unsure": True, "stray": True}
        if place == places.own(on) and (places.known(on) or place == LOCAL):
            if on == name:
                return {}
            on = on if places.known(on) else "localhost"
            self._link(on)
            if place != LOCAL:
                sure, near, _blind = places.names(place)
                for other in sure:
                    self._tell(other, on, True)
                for other in near:
                    self._tell(other, on, False)
            return {"on": on}
        if place == LOCAL:
            self._link("localhost")
            return {"on": "localhost"}
        sure, near, blind = places.names(place)
        if name in sure:
            return {}
        # The inventory's own name for it leads nowhere: this address is how it is reached.
        nameless = name in blind and places.numbers(places.own(name)) is None
        if on == name and nameless and not sure and not near:
            return {}
        unsure = {"unsure": True} if name in near or name in blind else {}
        if sure:
            self._link(sure[0])
            return {"on": sure[0], **unsure}
        address = min(place.addresses)
        # The controller by a name of its own, which the inventory does not have.
        here = places.compare(place, LOCAL)
        if here == "same":
            if places.own(name) == LOCAL:
                return {}
            self._link("localhost")
            return {"on": "localhost", **unsure, **({"stray": True} if blind else {})}
        if here == "near":
            self._tell("localhost", address, False)
        for other in near:
            self._tell(other, address, False)
        return {"on": address, **unsure, **({"stray": True} if blind else {})}

    def _link(self, name: str) -> None:
        """AFD-509: says of a name that it is the machine of an earlier one, or may be: a device
        with two names, or the controller among the hosts."""
        if self._places is None or name in self._linked:
            return
        self._linked[name] = UNKNOWN
        try:
            self._linked[name] = place = self._places.own(name)
            self._places.ask_run(place)
            self._relate(name, place)
        except Exception as ex:  # noqa: BLE001 - what cannot be read may be any machine
            self._display.vvv(f"afd_events: place of {name} not read: {type(ex).__name__}")
            self._blind(name)

    def _relate(self, name: str, place: _Place) -> None:
        places = self._places
        here = "other" if place.kind == "unknown" else places.compare(place, LOCAL)
        if here != "other":
            # A host over ssh at the controller is that machine. One on a local connection may be
            # it too, or a device managed from there.
            for other in self._here:
                if not place == self._linked[other] == LOCAL:
                    self._own_too(other, name)
            if here == "same":
                first = self._names.setdefault(LOCAL, name)
                if first != name:
                    self._tell(first, name, True, here=True)
            elif LOCAL in self._names:
                self._tell(self._names[LOCAL], name, False, here=True)
            self._here.append(name)
            if here == "same":
                return
        if not place.addresses:
            self._blind(name)
            return
        first = self._names.setdefault((place.addresses, place.port), name)
        if first != name:
            self._tell(first, name, True)
        for address in place.addresses:
            self._tell(self._names.setdefault(address, name), name, False)
        # AFD-516: and by the addresses its names have: one host by a name, another by its address.
        numbers = places.numbers(place)
        if numbers is None:
            if place.named:
                self._blind(name)
            return
        # Of many devices behind one address, each by its port, the first stands for all.
        port = places.port(place)
        met = {o for n in numbers for o in self._numbered.get((n, port), [])}
        met |= {o for n in numbers for o in self._numbered.get(n, [])[:1]}
        for other in sorted(met - {name}):
            # An add_host may have moved it since.
            known = places.own(other)
            how = places.compare(known, place)
            if how in ("same", "near"):
                self._tell(other, name, how == "same")
            if how == "near" and places.port(known) == port:
                self._own_too(other, name)
        for n in numbers:
            for key in (n, (n, port)):
                self._numbered.setdefault(key, []).append(name)

    def _moved(self, data: Mapping) -> None:
        """AFD-516: an add_host may give a host the run knows another address: it is the machine
        there from now on, and may be one the run knows by another name."""
        results = data.get("results")
        names: list[object] = []
        for one in results if isinstance(results, list) else [data]:
            added = one.get("add_host") if isinstance(one, Mapping) else None
            # Hidden by no_log, it may be any of them.
            names += [added.get("host_name")] if isinstance(added, Mapping) else self._linked
        for name in dict.fromkeys(names):
            if name not in self._linked:
                continue
            try:
                stays = self._places.own(name) == self._linked[name]
            except Exception:  # noqa: BLE001 - linking it says that it is not known
                stays = False
            if not stays:
                del self._linked[name]
                if name in self._here:
                    self._here.remove(name)
                self._link(name)

    def _blind(self, name: str) -> None:
        """AFD-516: nothing tells which machine the name is: it may be that of any other host."""
        if name not in self._said:
            self._said.add(name)
            self._emit(event="blind", host=name)

    def _own_too(self, a: str, b: str) -> None:
        """AFD-516: two hosts that may be one machine, where what either does to itself it may have
        done to the other. Not said of one address with two ports: those are mostly two machines."""
        pair = frozenset((a, b))
        if pair not in self._said:
            self._said.add(pair)
            self._emit(event="alike", hosts=sorted(pair))

    def _tell(self, a: str, b: str, sure: bool, **more: object) -> None:
        """One event per name at most: what follows from the earlier ones is not said again."""

        def root(names: dict[str, str], name: str) -> str:
            while name in names:
                name = names[name]
            return name

        joined = self._joined[sure]
        x, y = root(joined, a), root(joined, b)
        if x == y:
            return
        joined[y] = x
        if sure:
            near = self._joined[False]
            x, y = root(near, a), root(near, b)
            if x != y:
                near[y] = x
        self._emit(event="same", hosts=[a, b], **({} if sure else {"maybe": True}), **more)

    @staticmethod
    def _key(result) -> tuple[str, object]:
        task = result._task
        return (result._host.get_name(), getattr(task, "_uuid", None) or id(task))

    def _whereabouts(self, fields: Mapping, result, item: bool, out: Mapping) -> dict[str, object]:
        """The machine of a task or of a loop's item. A loop's own result names at most the machine
        of its last item, and on core 2.21 not its changed_when: it says of its host what the items
        together say."""
        key = self._key(result)
        if item:
            where = self._where(fields, result)
            told = {k: True for k in ("changed_when", "real") if k in out}
            self._items.setdefault(key, []).append((where, told))
            return where
        items = self._items.pop(key, None)
        if not items:
            return self._where(fields, result)
        places = [where for where, _told in items]
        own = [w for w in places if "on" not in w and not w.get("unsure")]
        unsure = [w for w in places if w.get("unsure")]
        said = dict((own or unsure or places)[0])
        for _where, told in items:
            said.update(told)
        return said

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

    def _why(self, status: str, task, data: Mapping) -> object:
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
            conditions = getattr(task, "failed_when", None) or []
            if isinstance(conditions, str):
                conditions = [conditions]
            said = " and ".join(str(c) for c in conditions if c is not None)
            message = "Its failed_when condition was true" + (f": {said}" if said else "")
        return message

    def _items_failed(self, task, items: list) -> str:
        """AFD-559: which items of a loop failed, and why; Ansible says "One or more items failed".
        An item under no_log is counted, and neither its name nor its message is said."""
        failed = [i for i in items if isinstance(i, Mapping) and i.get("failed")]
        said = []
        for item in failed:
            if len(said) == ITEMS_SAID or "censored" in item or item.get("_ansible_no_log"):
                continue
            name = item.get(str(item.get("ansible_loop_var") or "item"))
            name = item.get("_ansible_item_label", name)
            if not isinstance(name, str):
                name = json.dumps(_redact_keys(name), default=str)
            why = self.scrub_text(str(self._why("failed", task, item) or "failed")).strip()
            said.append(f"{self.scrub_text(name)[:80]}: {why[:200]}")
        count = f"{len(failed)} of {len(items)} items failed"
        return f"{'; '.join(said)} ({count})" if said else count if failed else ""

    def _result(self, status: str, result, **extra: object) -> None:
        if self._inputs(status, result):
            return
        data = result._result
        if extra.get("item"):
            self._loops.setdefault(self._key(result), []).append({})
            items = None
        else:
            items = self._loops.pop(self._key(result), None)
            if not items and isinstance(data.get("results"), list):
                items = data["results"]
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
            **self._untold(result, bool(extra.get("item"))),
            **self._ends(status, result),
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
        message = self._why(status, result._task, data)
        if status == "failed" and items:
            message = self._items_failed(result._task, items) or message
        if status in ("failed", "unreachable") and message:
            event["msg"] = self.scrub_text(str(message))[:MSG_LIMIT]
        routing = "group" in event or "added" in event or result._task.action in ROUTING
        if not routing:
            if "changed" in data:
                event["changed"] = bool(data["changed"])
            if isinstance(data.get("rc"), int):
                event["rc"] = data["rc"]
            out = {
                k: t for k in ("stdout", "stderr", "msg") if (t := _text(data.get(k), self._words))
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
        self._loops.setdefault(self._key(result), []).append({**result._result, "failed": True})
        self._emit(
            event="item",
            status="failed",
            host=result._host.get_name(),
            task=result._task.get_name(),
            action=result._task.action,
            node=self._node,
            **self._step_of(result._task),
            **self._untold(result, True),
        )

    def v2_runner_item_on_skipped(self, result) -> None:
        self._loops.setdefault(self._key(result), []).append({})

    def v2_playbook_on_stats(self, stats) -> None:
        hosts = sorted(stats.processed.keys())
        # set_stats data (per_host: false): what an AWX workflow passes to the next segment.
        custom = (getattr(stats, "custom", None) or {}).get("_run")
        extra = {"custom": custom} if custom else {}
        self._emit(event="stats", hosts={h: stats.summarize(h) for h in hosts}, **extra)
        if self._out is not None:
            self._out.close()
            self._out = None
