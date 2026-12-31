"""How the hosts of a run are reached, as one digest (AFD-584).

A person agrees to a run while its question or dialog is open, and a branch can be switched
meanwhile: the names of the hosts stay, their addresses or logins do not. Two digests that differ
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
SECRET = re.compile(r"pass|secret|token", re.IGNORECASE)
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


def _picked(own: dict[str, Any], merged: dict[str, Any]) -> dict[str, Any]:
    """The variables of `own` that reach the host, with those an address is written from."""
    wanted = {k for k in merged if REACH.match(k)}
    todo = list(wanted)
    while todo:
        text = json.dumps(_plain(merged.get(todo.pop())), default=str)
        if "{{" in text or "{%" in text:
            more = {w for w in WORD.findall(text) if w in merged} - wanted
            wanted |= more
            todo += more
    return {k: _plain(own[k]) for k in sorted(wanted) if k in own and not SECRET.search(k)}


def _files(path: str) -> Iterable[str]:
    if os.path.isfile(path):
        yield path
    elif os.path.isdir(path):
        for name in sorted(os.listdir(path)):
            yield from _files(os.path.join(path, name))


def digest(root: str, sources: list[Any], hosts: list[Any], beside: list[str] | None) -> str:
    """The digest for these hosts; `beside`: folders of the playbooks, relative to the root."""
    out = hashlib.sha256()

    def add(*parts: Any) -> None:
        out.update(json.dumps(parts, sort_keys=True, default=str).encode("utf-8", "replace"))

    def add_file(path: str) -> None:
        try:
            with open(path, "rb") as fh:
                add(path, hashlib.sha256(fh.read()).hexdigest())
        except OSError:
            add(path, None)

    groups = {g.name: g for h in hosts for g in h.get_groups()}
    for host in sorted(hosts, key=lambda h: h.name):
        mine = host.get_groups()
        merged: dict[str, Any] = {}
        for g in mine:
            merged.update(g.vars)
        merged.update(host.vars)
        add(host.name, _picked(host.vars, merged), sorted(g.name for g in mine))
        for g in sorted(mine, key=lambda x: x.name):
            add(g.name, g.depth, g.priority, _picked(g.vars, merged))

    # The variable files of these hosts and groups, as they are: some are encrypted as a whole.
    places = [root, *(os.path.join(root, b) for b in beside or [])]
    for source in sources:
        path = os.path.join(root, str(source))
        places.append(path if os.path.isdir(path) else os.path.dirname(path))
    owners = {"group_vars": {"all", *groups}, "host_vars": {h.name for h in hosts}}
    for place in dict.fromkeys(os.path.normpath(p) for p in places):
        for kind, names in owners.items():
            folder = os.path.join(place, kind)
            if not os.path.isdir(folder):
                continue
            for entry in sorted(os.listdir(folder)):
                stem, ext = os.path.splitext(entry)
                if entry in names or (ext in EXTENSIONS and stem in names):
                    for path in _files(os.path.join(folder, entry)):
                        add_file(path)
    # The login and the ssh options every host has.
    from ansible import constants as C

    if C.CONFIG_FILE:
        add_file(str(C.CONFIG_FILE))
    return out.hexdigest()
