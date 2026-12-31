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


def _written(value: Any) -> set[str]:
    """The words of a value written as a template; nothing for another one."""
    text = json.dumps(_plain(value), default=str)
    return set(WORD.findall(text)) if "{{" in text or "{%" in text else set()


def _reached(merged: dict[str, Any], first: re.Pattern[str]) -> tuple[set[str], set[str]]:
    """The names of the variables that reach a host, with those they are written from, and the
    words of the ones that read other hosts (`hostvars['gw'].mgmt`)."""
    wanted = {k for k in merged if first.match(k)}
    todo, others = list(wanted), set()
    while todo:
        words = _written(merged[todo.pop()])
        if "hostvars" in words:
            others |= words
        more = {w for w in words if w in merged} - wanted
        wanted |= more
        todo += more
    return wanted, others


def _picked(own: dict[str, Any], names: set[str]) -> dict[str, Any]:
    return {k: _plain(own[k]) for k in sorted(names) if k in own and not SECRET.search(k)}


def _files(path: str) -> Iterable[str]:
    if os.path.isfile(path):
        yield path
    elif os.path.isdir(path):
        for name in sorted(os.listdir(path)):
            yield from _files(os.path.join(path, name))


def digests(
    root: str, sources: list[Any], hosts: list[Any], every: list[Any], beside: list[str]
) -> list[str]:
    """The digests for these hosts, of `every` one of the inventory; `beside`: folders of the
    playbooks, relative to the root."""
    where, how = hashlib.sha256(), hashlib.sha256()

    def add(out: Any, *parts: Any) -> None:
        out.update(json.dumps(parts, sort_keys=True, default=str).encode("utf-8", "replace"))

    def add_file(path: str) -> None:
        try:
            with open(path, "rb") as fh:
                add(where, path, hashlib.sha256(fh.read()).hexdigest())
        except OSError:
            add(where, path, None)

    def add_host(out: Any, host: Any, names: set[str]) -> None:
        add(out, host.name, _picked(host.vars, names))
        for g in sorted(host.get_groups(), key=lambda x: x.name):
            add(out, g.name, g.depth, g.priority, _picked(g.vars, names))

    read = {h.name: h for h in hosts}
    for host in sorted(hosts, key=lambda h: h.name):
        merged = _merged(host)
        for out, first in ((where, WHERE), (how, REACH)):
            names, others = _reached(merged, first)
            add_host(out, host, names)
            if not others:
                continue
            # The hosts it names; every one when the name is only known in the run.
            text = json.dumps([_plain(merged[n]) for n in sorted(names)], default=str)
            quoted = set(re.findall(r"['\"]([^'\"]+)['\"]", text.replace(chr(92), "")))
            named = [h for h in every if h.name in quoted]
            for other in sorted(named or every, key=lambda h: h.name):
                own = _merged(other)
                also, _ = _reached(own, re.compile("^(" + "|".join(sorted(others)) + ")$"))
                add_host(out, other, also)
                read[other.name] = other

    groups = {g.name for h in read.values() for g in h.get_groups()}
    # The variable files of these hosts and groups, as they are: some are encrypted as a whole.
    places = [root, *(os.path.join(root, b) for b in beside)]
    for source in sources:
        path = os.path.join(root, str(source))
        places.append(path if os.path.isdir(path) else os.path.dirname(path))
    owners = {"group_vars": {"all", *groups}, "host_vars": set(read)}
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
    return [where.hexdigest(), how.hexdigest()]
