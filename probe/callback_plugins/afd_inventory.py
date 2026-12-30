"""Stops a run whose inventory Ansible could not read to its end, before its first play, and says
which hosts and groups the run was started for that the inventory does not have.

Ansible itself only warns: it keeps what it read of a file up to the mistake, leaves the rest out
and ends with success. ANSIBLE_INVENTORY_ANY_UNPARSED_IS_FAILED is no way out: it also refuses an
inventory folder for a README or a requirements.yml in it.

What it says goes to the run's output and, as one event, to the run's events: `unread` (the files,
each with the reason) or `missing` (names of AFD_WANTED, a JSON list in a file, that are neither a
host, a group nor a pattern that takes a host). `missing` is said again at the end: a name the run
itself added (add_host, group_by) is no longer in it.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time

from ansible import constants as C
from ansible.inventory.manager import split_host_pattern
from ansible.plugins.callback import CallbackBase
from ansible.utils.path import unfrackpath

DOCUMENTATION = """
    name: afd_inventory
    type: aggregate
    short_description: Refuses an inventory that was not read to its end
    description:
        - Ends the run before its first play when a source of the inventory could not be read.
"""

WAY_OUT = (
    ". If it lists no hosts, move it out of the inventory folder, or give it an ending Ansible "
    "skips, such as .bak"
)
REFUSED = "Not started: "
# The same exit code as Ansible's own for an inventory or a playbook it cannot read.
EXIT_CODE = 4
CONTROLLER = ("localhost", "127.0.0.1", "::1")

# Beside inventories in a folder: these never list hosts, though Ansible tries to read them.
PAPERS = re.compile(
    r"^(readme|licen[cs]e|copying|notice|authors|changelog|changes|codeowners|contribut(ing|ors)|"
    r"maintainers|todo|makefile|gnumakefile|justfile|taskfile|dockerfile|containerfile|vagrantfile|"
    r"jenkinsfile|pyproject|pipfile|requirements|galaxy)\b",
    re.IGNORECASE,
)
# The endings Ansible passes over by itself are here too: ansible.cfg can set others in their place.
OTHER = re.compile(
    r"(\.(py|pyc|pyo|sh|bash|ps1|js|ts|rb|go|j2|jinja2?|md|rst|adoc|csv|tsv|xlsx?|docx?|pdf|html?|"
    r"xml|sql|tf|tfvars|tfstate|log|lock|pem|key|crt|cer|csr|pub|p12|png|jpe?g|gif|svg|drawio|vsdx?|"
    r"zip|gz|tgz|tar|rpm|env|example|sample|template|tmpl|tpl|dist|disabled|off|tmp|swp|swo|bak|"
    r"backup|old|orig|rej|retry|save|cfg|sha256|sig|asc)|~|\#)$",
    re.IGNORECASE,
)
DATA = (".yml", ".yaml", ".json")
# A line only an INI inventory has: a [section], a host range, a connection variable.
INVENTORY_LINE = re.compile(
    r"^\s*\[[^\]]+\]\s*([#;].*)?$|^\s*[\w.-]+\[[^\]\s]+\]|\bansible_\w+\s*=", re.MULTILINE
)
INVENTORY_NAME = re.compile(r"host|invent", re.IGNORECASE)
# A line of a flat list of hosts: a name and its variables, or a lone name that is no common word.
HOST_LINE = re.compile(
    r"(\w([\w.:-]*\w)?(\s+[\w.-]+=(\"[^\"]*\"|'[^']*'|\S*))+|(?=.*[\d.-])\w([\w.:-]*\w)?)\s*(#.*)?"
)
# A program that answers Ansible with hosts; another one beside the inventory is a tool.
GIVES_HOSTS = re.compile(
    r"--list\b|_meta\b|hostvars|\bhosts\b|inventory|json|argv|argparse|\$[@*1]", re.IGNORECASE
)


def _starts(path: str) -> str:
    try:
        with open(path, "rb") as f:
            return f.read(200_000).decode("utf-8", "replace")
    except OSError:
        return ""


def _is_other(path: str, loader) -> bool:
    """A file of an inventory folder that is no inventory: that Ansible cannot read it loses no
    host. In doubt it counts as one."""
    name = os.path.basename(path)
    text = _starts(path)
    if text.startswith("#!") and os.access(path, os.X_OK):
        return not GIVES_HOSTS.search(text)
    if PAPERS.search(name) or OTHER.search(name):
        return True
    ending = os.path.splitext(name)[1].lower()
    if ending in DATA or not ending:
        try:
            data = loader.load_from_file(path, cache="none")
        except TypeError:
            data = loader.load_from_file(path)
        except Exception:  # noqa: BLE001 - does not read: as data it may have held hosts
            if ending:
                return False
        else:
            if isinstance(data, dict):
                return False
            if ending:
                # A list (requirements.yml) or a text: never hosts.
                return True
    if ending in (".ini", ".toml"):
        return False
    # A program that is no text may be the inventory's.
    if "\0" in text:
        return not os.access(path, os.X_OK)
    if INVENTORY_LINE.search(text) or INVENTORY_NAME.search(name):
        return False
    # A flat list with a mistake in it is mostly lines of hosts; a text for people is not.
    lines = [x for x in map(str.strip, text.splitlines()) if x and x[0] not in "#;"]
    return 2 * sum(1 for x in lines if HOST_LINE.fullmatch(x)) < len(lines) or not lines


def _ignored(name: str) -> bool:
    try:
        from ansible.inventory.manager import IGNORED

        return bool(IGNORED.search(name)) if isinstance(IGNORED.pattern, str) else bool(
            IGNORED.search(name.encode("utf-8", "surrogateescape"))
        )
    except ImportError:
        return name.startswith(".") or name in ("host_vars", "group_vars", "vars_plugins")


def _files(folder: str, depth: int = 0) -> list[str]:
    out: list[str] = []
    for name in sorted(os.listdir(folder)):
        path = os.path.join(folder, name)
        if _ignored(name):
            continue
        if not os.path.isdir(path):
            out.append(path)
        elif depth < 20:
            out.extend(_files(path, depth + 1))
    return out


def unread_sources(manager, loader) -> list[str]:
    """The sources that were there and that no inventory plugin could read to the end."""
    read = {str(s) for s in manager._inventory.processed_sources if s}
    out: list[str] = []
    for source in manager._sources or []:
        source = str(source)
        if not source:
            continue
        path = source if "," in source else unfrackpath(source, follow=False)
        if path in read:
            continue
        if "," in source:
            out.append(source)
        elif os.path.isdir(path):
            out.extend(f for f in _files(path) if f not in read and not _is_other(f, loader))
        # One that is not there holds nothing that was left out of it.
        elif os.path.exists(path):
            out.append(path)
    return out


def in_folder(path: str, manager) -> bool:
    """Whether the file is one of an inventory folder, not a source of its own."""
    return "," not in path and path not in {
        unfrackpath(str(s), follow=False) for s in manager._sources or [] if s
    }


def _shown(path: str) -> str:
    here = os.path.join(os.getcwd(), "")
    return path[len(here) :] if path.startswith(here) else path


def _plugin_for(path: str) -> str:
    """The inventory plugin whose complaint is the one that matters for this file."""
    ending = os.path.splitext(path)[1].lower()
    text = _starts(path)
    if text.startswith("#!"):
        return "script"
    if ending in DATA:
        return "auto" if re.search(r"^plugin\s*:", text, re.MULTILINE) else "yaml"
    if ending == ".toml":
        return "toml"
    return "yaml" if re.match(r"\s*(---|#[^\n]*\n|\s)*\s*[\w-]+:\s*(\n|$)", text) else "ini"


def reason_of(path: str, said) -> str:
    """Why, out of the warnings Ansible gave as it read the inventory."""
    found: dict[str, str] = {}
    # The whole name: "hosts" is no part of "hosts.tmpl" beside it.
    named = re.compile(re.escape(path) + r"(?![\w~-]|\.\w)")
    # 2.19 and later: "Failed to parse inventory with 'yaml' plugin: <reason>", an empty line, the
    # same once more with the path. Before: "* Failed to parse <path> with yaml plugin: <reason>",
    # cut into lines of 79.
    for text in map(str, said):
        if not (named.search("".join(text.split("\n"))) or named.search(" ".join(text.split()))):
            continue
        first = " ".join(text.strip().split("\n\n")[0].split())
        m = re.search(r"Failed to parse \S+ with '?([\w.]+)'? (?:inventory )?plugin: *(.*)", first)
        if m:
            why = re.sub(r"^Failed to parse inventory: ", "", m.group(2))
            found[m.group(1).rsplit(".", 1)[-1]] = why.strip()
    why = found.get(_plugin_for(path)) or next(reversed(list(found.values())), "")
    # Ansible's words for a word after a host name, a ";" most often, tell nobody what to do. The word
    # is left out: it can be a password.
    why = re.sub(
        r"Expected key=value host variable assignment, got: (;?).*",
        lambda m: "after a host only # starts a comment, not ;"
        if m.group(1)
        else "a word after a host is not name=value",
        why,
    )
    if len(why) > 400:
        why = why[:400].rstrip() + "..."
    return why or "Ansible could not parse it"


class CallbackModule(CallbackBase):
    CALLBACK_VERSION = 2.0
    CALLBACK_TYPE = "aggregate"
    CALLBACK_NAME = "afd_inventory"
    CALLBACK_NEEDS_ENABLED = True
    _manager = None

    def _say(self, **event: object) -> None:
        """One line in the run's events, through the masks of the callback that writes them."""
        path = os.environ.get("AFD_EVENTS")
        if not path:
            return
        scrub = getattr(self._display, "_afd_scrub", None)
        if callable(scrub) and "unread" in event:
            event["unread"] = [{**u, "reason": scrub(u["reason"])} for u in event["unread"]]
        line = json.dumps({"event": "inventory", **event, "ts": round(time.time(), 3)})
        try:
            with open(path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError:
            pass

    def _wanted(self) -> list[str]:
        try:
            with open(os.environ["AFD_WANTED"], encoding="utf-8") as f:
                names = json.load(f)
        except (KeyError, OSError, ValueError):
            return []
        return [n for n in names if isinstance(n, str) and n]

    @staticmethod
    def _takes(manager, pattern: str) -> bool:
        try:
            return bool(manager.get_hosts(pattern, ignore_limits=True, ignore_restrictions=True))
        except Exception:  # noqa: BLE001 - not a pattern Ansible reads: it takes no host
            return False

    def _missing(self, manager) -> list[str]:
        out = []

        def lacks(name: str) -> bool:
            # With a comma a name is one pattern, whatever blanks or colons it has.
            return not (
                name in CONTROLLER
                or name in manager.hosts
                or name in manager.groups
                or self._takes(manager, name + ",")
            )

        wanted = self._wanted()
        for name in wanted:
            if not lacks(name):
                continue
            # Ansible cuts a pattern at its colons only where it stands alone (`web:!db`); among
            # others it is one name. Each name in it is asked for, but those it leaves out.
            if len(wanted) == 1 and " " not in name and self._takes(manager, name):
                words = split_host_pattern(name)
                out.extend(w for w in words if w[0] not in "!&~" and lacks(w))
                continue
            # A text of several names with blanks between them, as Ansible reads one.
            words = name.split()
            if len(words) > 1 and all(self._takes(manager, w) for w in words):
                continue
            out.append(name)
        return out

    def v2_playbook_on_start(self, playbook) -> None:
        try:
            plays = playbook.get_plays()
            manager = plays[0].get_variable_manager()._inventory
            unread = unread_sources(manager, playbook._loader)
        except (AttributeError, IndexError):
            # Another Ansible than these names are of: it goes on as it would without this check.
            return
        if not unread:
            missing = self._missing(manager)
            if missing:
                self._manager = manager
                self._say(missing=missing)
            return
        # What Ansible has warned of so far: it keeps it, to say each thing once.
        said = list(getattr(self._display, "_warns", None) or [])
        found = [
            {
                "file": _shown(p),
                "reason": reason_of(p, said),
                **({"folder": True} if in_folder(p, manager) else {}),
            }
            for p in unread[:5]
        ]
        self._say(unread=found)
        more = f" ({len(unread) - 1} more could not be read)" if len(unread) > 1 else ""
        first = found[0]
        line = (
            f"{REFUSED}Ansible could not read the inventory {first['file']} to its end, so hosts "
            f"may be missing from it{more}: {first['reason']}"
        )
        if first.get("folder"):
            line = line.rstrip(". ") + WAY_OUT
        sys.stdout.flush()
        self._display.display(line)
        sys.stdout.flush()
        raise SystemExit(EXIT_CODE)

    def v2_playbook_on_stats(self, stats) -> None:
        if self._manager is not None:
            self._say(missing=self._missing(self._manager))
