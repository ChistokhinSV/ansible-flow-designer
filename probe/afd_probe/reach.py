"""How the hosts of a run are reached, as one digest per variable (AFD-584). A script inventory can
name a new key file or socket at each read: the caller then leaves out that variable alone.

A person agrees to a run while its question or dialog is open, and a branch can be switched
meanwhile: the names of the hosts stay, their addresses or logins do not. A digest that differs
means another look. What the inventory answers is compared, not its files: reading an inventory can
write a cache beside it. Nothing is decrypted or templated. The files can
have passwords in them, so the digests stay in the extension.
"""

from __future__ import annotations

import glob
import hashlib
import json
import os
import re
from collections.abc import Iterable
from typing import Any

# What says where a host is and who signs in. Facts kept by an inventory's cache do not count.
REACH = re.compile(
    r"^ansible_((\w+_)?(host|port|user|connection|transport|private_key_file|remote_addr)"
    r"|\w+_args|network_os|proxy\w*|\w+_proxy\w*|become\w*|remote_user|\w+_executable|\w+_config_file)$"
)
# Whole words: `passive_ip` is an address.
SECRET = re.compile(r"(^|_)(pass(word|wd|phrase|code)?|secret|token)s?(_|$)", re.IGNORECASE)
WORD = re.compile(r"[A-Za-z_]\w*")
# A host that a template names itself. Another way to say it (`hostvars[gw]`) can be any host.
NAMED = re.compile(r"""\bhostvars\s*\[\s*\\?['"]([^'"\\]+)\\?['"]\s*\]""")
EXTENSIONS = (".yml", ".yaml", ".json")
# Another file that says where a host is: an ssh config (`-F`, `config_file`) and what it includes.
SSH_CONFIG = re.compile(r"""(?:(?<![\w-])-F\s*|config_file\s*[=:]\s*)['"]?([^\s'",]+)""")
SSH_INCLUDE = re.compile(r"^\s*Include\s+(.+)$", re.IGNORECASE | re.MULTILINE)
# The file a lookup reads its answer from (`file='addr.csv'`, `'hosts.txt'`).
LOOKUP = re.compile(r"\b(lookup|query|q)\s*\(")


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
    for group in _groups(host):
        out.update(group.vars)
    return {**out, **host.vars}


def _groups(host: Any) -> list[Any]:
    """The groups of a host, the one that wins last."""
    return sorted(host.get_groups(), key=lambda g: (g.depth, g.priority, g.name))


def _template(value: Any) -> str:
    """A value that is written as a template, as text; nothing for another one."""
    text = value if isinstance(value, str) else json.dumps(_plain(value), default=str)
    return text if "{{" in text or "{%" in text else ""


def _reached(merged: dict[str, Any], first: set[str]) -> tuple[set[str], list[str]]:
    """These variables of a host with those they are written from, and their templates."""
    wanted = {name for name in first if name in merged}
    todo, said = list(wanted), []
    while todo:
        if text := _template(_plain(merged[todo.pop()])):
            said.append(text)
            more = {w for w in WORD.findall(text) if w in merged} - wanted
            wanted |= more
            todo += more
    return wanted, said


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


def _text(content: bytes | None) -> str:
    return (content or b"").replace(b"\0", b"").decode("utf-8", "replace")


def _found(written: str, places: list[str]) -> list[str]:
    """The files a path can mean, from these folders; one with a template in it by its end."""
    name = os.path.expanduser(os.path.expandvars(re.sub(r"^.*\}\}[/\\]*", "", written)))
    if not name:
        return []
    paths = {os.path.normpath(os.path.join(p, name)) for p in places}
    return sorted(f for p in paths for f in glob.glob(p) if os.path.isfile(f))


def _ssh_configs(texts: Iterable[str], places: list[str]) -> list[str]:
    """The ssh configs these options name, and those they include."""
    out: list[str] = []
    todo = [f for t in texts for n in SSH_CONFIG.findall(t) for f in _found(n, places)]
    # Read when no option names another.
    todo += _found("~/.ssh/config", places)
    while todo:
        path = todo.pop()
        if path in out or len(out) >= 50:
            continue
        out.append(path)
        for line in SSH_INCLUDE.findall(_text(_bytes(path))):
            for name in line.split():
                todo += _found(name.strip("\"'"), [os.path.expanduser("~/.ssh")])
    return out


def digests(
    root: str, sources: list[Any], hosts: list[Any], every: list[Any], beside: list[str]
) -> dict[str, str]:
    """The digests for these hosts, of `every` one of the inventory; `beside`: folders of the
    playbooks, relative to the root."""
    places = [root, *(os.path.join(root, b) for b in beside)]
    for source in sources:
        path = os.path.join(root, str(source))
        places.append(path if os.path.isdir(path) else os.path.dirname(path))
    known = {h.name: h for h in every}
    targets = {h.name for h in hosts}
    read = {h.name: h for h in hosts}
    merged: dict[str, dict[str, Any]] = {}
    files: dict[str, bytes | None] = {}
    # Every word of the templates in the variable files, and of those that read other hosts: what
    # an address is written from there can stand in the inventory, with any host it names.
    words: set[str] = set()

    looked: set[str] = set()

    def follow(text: str) -> None:
        if LOOKUP.search(text):
            for name in re.split(r"[\s'\"=,()\[\]{}\\]+", text):
                if "." in name or "/" in name:
                    looked.update(_found(name, [*places, *(f"{p}/files" for p in places)]))
        said = len(re.findall(r"\bhostvars\b", text))
        names = NAMED.findall(text)
        if said:
            words.update(WORD.findall(text))
            sure = len(names) == said and all(n in known for n in names)
            more = {n: known[n] for n in names} if sure else known
            for name, host in more.items():
                read.setdefault(name, host)

    size = (-1, -1)
    while size != (len(read), len(words)):
        size = (len(read), len(words))
        for path in _var_files(places, list(read.values())):
            if path not in files:
                files[path] = _bytes(path)
                text = _template(_text(files[path]))
                words.update(WORD.findall(text))
                follow(text)
        seen: set[str] = set()
        for name, host in list(read.items()):
            own = merged.setdefault(name, _merged(host))
            ways = {k for k in own if REACH.match(k)} if name in targets else set()
            for text in _reached(own, words | ways)[1]:
                if text not in seen:
                    seen.add(text)
                    follow(text)

    out: dict[str, Any] = {}

    def add(name: str, *parts: Any) -> None:
        text = json.dumps(parts, sort_keys=True, default=str)
        out.setdefault(name, hashlib.sha256()).update(text.encode("utf-8", "replace"))

    for host in sorted(read):
        own = merged[host]
        ways = {k for k in own if REACH.match(k)} if host in targets else set()
        # No variable has these names: the groups, whose files win over another, and the files.
        add("(groups)", host, [(g.name, g.depth, g.priority) for g in _groups(read[host])])
        for name, value in _picked(own, _reached(own, words | ways)[0]).items():
            add(name, host, value)
    # The login and the ssh options every host has.
    from ansible import constants as C

    config = str(C.CONFIG_FILE) if C.CONFIG_FILE else ""
    said = [_text(_bytes(config))] if config else []
    said += [_text(content) for content in files.values()]
    said += [v for k, v in os.environ.items() if k.startswith("ANSIBLE_")]
    said += [f"{k}={v}" for own in merged.values() for k, v in own.items() if REACH.match(k)]
    # Each under its own name: one can be new at every read.
    for path in sorted({*_ssh_configs(said, places), *looked} - {*files}):
        add(f"(file {path})", hashlib.sha256(_bytes(path) or b"").hexdigest())
    for path in [*sorted(files), *([config] if config else [])]:
        content = files[path] if path in files else _bytes(path)
        add("(files)", path, None if content is None else hashlib.sha256(content).hexdigest())
    return {name: digest.hexdigest() for name, digest in sorted(out.items())}
