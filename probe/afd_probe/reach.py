"""How the hosts of a run are reached, as two digests (AFD-584): where they are and who signs in,
and the other ways there. A script inventory can name a new key file or socket at each read;
the caller then still has the first to compare.

A person agrees to a run while its question or dialog is open, and a branch can be switched
meanwhile: the names of the hosts stay, their addresses or logins do not. Digests that differ
mean another look. What the inventory answers is compared, not its files: reading an inventory can
write a cache beside it. Nothing is decrypted or templated, and no secret goes in.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from collections.abc import Iterable
from typing import Any

# What says where a host is and who signs in. Facts kept by an inventory's cache do not count.
REACH = re.compile(
    r"^ansible_((\w+_)?(host|port|user|connection|transport|private_key_file|remote_addr)"
    r"|\w+_args|network_os|proxy\w*|\w+_proxy\w*|become\w*|remote_user|\w+_executable)$"
)
WHERE = re.compile(r"^ansible_((\w+_)?(host|port|user|connection|remote_addr)|remote_user)$")
SECRET = re.compile(r"pass|secret|token", re.IGNORECASE)
KEY = re.compile(r"^[\s{,]*[\"']?([A-Za-z_]\w*)[\"']?\s*:")
WORD = re.compile(r"[A-Za-z_]\w*")
EXTENSIONS = (".yml", ".yaml", ".json")


def _plain(value: Any) -> Any:
    from afd_probe.lens import _encrypted_types

    encrypted = _encrypted_types()
    if encrypted and isinstance(value, encrypted):
        return "(vaulted)"
    if isinstance(value, dict):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v) for v in value]
    return value if isinstance(value, (bool, int, float)) or value is None else str(value)


def _merged(host: Any) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for group in host.get_groups():
        out.update(group.vars)
    return {**out, **host.vars}


def _defined(text: str) -> dict[str, str]:
    """The variables of a variable file, each as it is written there: from its name at the start of
    a line to the next one. Read without YAML's tags, which may need a password or a plugin."""
    out: dict[str, str] = {}
    name = None
    for line in text.splitlines():
        if at := KEY.match(line):
            name = at.group(1)
            out[name] = ""
        if name:
            out[name] += line + "\n"
    return out


def _reached(
    merged: dict[str, Any], files: dict[str, str], first: re.Pattern[str]
) -> tuple[set[str], set[str], str]:
    """The names of the variables that reach a host, with those they are written from; the words of
    the ones that read other hosts (`hostvars['gw'].mgmt`), and all their templates."""
    wanted = {k for k in [*merged, *files] if first.match(k)}
    todo, others, said = list(wanted), set(), ""
    while todo:
        name = todo.pop()
        text = files.get(name, "")
        if name in merged:
            text += json.dumps(_plain(merged[name]), default=str).replace(chr(92), "")
        if "{{" not in text and "{%" not in text:
            continue
        said += text
        words = set(WORD.findall(text))
        if "hostvars" in words:
            others |= words
        more = {w for w in words if w in merged or w in files} - wanted
        wanted |= more
        todo += more
    return wanted, others, said


def _picked(own: dict[str, Any], names: set[str]) -> dict[str, Any]:
    return {k: _plain(own[k]) for k in sorted(names) if k in own and not SECRET.search(k)}


def _files(path: str) -> Iterable[str]:
    if os.path.isfile(path):
        yield path
    elif os.path.isdir(path):
        for name in sorted(os.listdir(path)):
            yield from _files(os.path.join(path, name))


def _bytes(path: str) -> bytes | None:
    try:
        with open(path, "rb") as fh:
            return fh.read()
    except OSError:
        return None


def _var_files(places: list[str], hosts: Iterable[Any]) -> Iterable[str]:
    """The variable files of these hosts and their groups; some are encrypted as a whole."""
    hosts = list(hosts)
    owners = {
        "group_vars": {"all", *(g.name for h in hosts for g in h.get_groups())},
        "host_vars": {h.name for h in hosts},
    }
    for place in dict.fromkeys(os.path.normpath(p) for p in places):
        for kind, names in owners.items():
            folder = os.path.join(place, kind)
            if not os.path.isdir(folder):
                continue
            for entry in sorted(os.listdir(folder)):
                stem, ext = os.path.splitext(entry)
                if entry in names or (ext in EXTENSIONS and stem in names):
                    yield from _files(os.path.join(folder, entry))


def digests(
    root: str, sources: list[Any], hosts: list[Any], every: list[Any], beside: list[str]
) -> list[str]:
    """The digests for these hosts, of `every` one of the inventory; `beside`: folders of the
    playbooks, relative to the root."""
    where, how = hashlib.sha256(), hashlib.sha256()

    def add(out: Any, *parts: Any) -> None:
        out.update(json.dumps(parts, sort_keys=True, default=str).encode("utf-8", "replace"))

    def add_host(out: Any, host: Any, names: set[str]) -> None:
        add(out, host.name, _picked(host.vars, names))
        for g in sorted(host.get_groups(), key=lambda x: x.name):
            add(out, g.name, g.depth, g.priority, _picked(g.vars, names))

    places = [root, *(os.path.join(root, b) for b in beside)]
    for source in sources:
        path = os.path.join(root, str(source))
        places.append(path if os.path.isdir(path) else os.path.dirname(path))
    # What the variable files write an address from can stand in the inventory.
    files: dict[str, str] = {}
    for path in _var_files(places, hosts):
        for name, text in _defined((_bytes(path) or b"").decode("utf-8", "replace")).items():
            files[name] = files.get(name, "") + text

    read = {h.name: h for h in hosts}
    for host in sorted(hosts, key=lambda h: h.name):
        merged = _merged(host)
        for out, first in ((where, WHERE), (how, REACH)):
            names, others, said = _reached(merged, files, first)
            add_host(out, host, names)
            if not others:
                continue
            # The hosts it names; every one when the name is only known in the run.
            quoted = set(re.findall(r"['\"]([^'\"]+)['\"]", said))
            named = [h for h in every if h.name in quoted]
            for other in sorted(named or every, key=lambda h: h.name):
                own = _merged(other)
                also, _, _ = _reached(
                    own, files, re.compile("^(" + "|".join(sorted(others)) + ")$")
                )
                add_host(out, other, also)
                read[other.name] = other

    for path in _var_files(places, read.values()):
        add(where, path, _bytes(path))
    # The login and the ssh options every host has.
    from ansible import constants as C

    if C.CONFIG_FILE:
        add(where, str(C.CONFIG_FILE), _bytes(str(C.CONFIG_FILE)))
    return [where.hexdigest(), how.hexdigest()]
