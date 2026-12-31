"""Probe methods. Each takes the repository root plus keyword params and returns JSON data."""

from __future__ import annotations

import fnmatch
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
from typing import Any

PROD = re.compile(r"(^|[_.\-])(prod|production|prd|live)([_.\-0-9]|$)", re.IGNORECASE)
ORIGIN = re.compile(r"Origin: (?P<path>.+?):(?P<line>\d+)(?::(?P<col>\d+))?\s*$")
VAULT_MARKERS = ("$ANSIBLE_VAULT;", "!vault")
OUTPUT_LIMIT = 6000
SYNTAX_TIMEOUT = 120


def ping(root: str) -> dict[str, Any]:
    return {"ok": True}


def run_config(root: str) -> dict[str, Any]:
    """What a run keeps of the repository's config (AFD-141).

    A run enables our event callback through ANSIBLE_CALLBACKS_ENABLED and
    ANSIBLE_CALLBACK_PLUGINS, which replace ansible.cfg's values. So the run adds ours to the
    callbacks and plugin folders this config gives, and audit callbacks an organisation
    requires keep running.
    """
    from ansible import constants as C

    def paths(name: str) -> list[str]:
        return [str(p) for p in (getattr(C, name, None) or [])]

    return {
        "callbacks_enabled": [str(c) for c in (C.CALLBACKS_ENABLED or [])],
        "callback_plugins": paths("DEFAULT_CALLBACK_PLUGIN_PATH"),
        # AFD-291: a run adds the repository's library/, module_utils/ and plugin folders to these
        # (generated playbooks are not next to them), and our vars plugin for the root's
        # group_vars/host_vars. The variables it sets replace these values, so they are kept.
        "plugin_paths": {
            "library": paths("DEFAULT_MODULE_PATH"),
            "module_utils": paths("DEFAULT_MODULE_UTILS_PATH"),
            "action_plugins": paths("DEFAULT_ACTION_PLUGIN_PATH"),
            "filter_plugins": paths("DEFAULT_FILTER_PLUGIN_PATH"),
            "lookup_plugins": paths("DEFAULT_LOOKUP_PLUGIN_PATH"),
            "test_plugins": paths("DEFAULT_TEST_PLUGIN_PATH"),
            "vars_plugins": paths("DEFAULT_VARS_PLUGIN_PATH"),
            # AFD-346: a step-by-step run sets ANSIBLE_STRATEGY_PLUGINS; these stay in it.
            "strategy_plugins": paths("DEFAULT_STRATEGY_PLUGIN_PATH"),
            # AFS-210: a run adds the repository's top roles/ to roles_path, after these.
            "roles": paths("DEFAULT_ROLES_PATH"),
            # AFD-397: and its top collections/ to collections_path, after these.
            "collections": paths("COLLECTIONS_PATHS"),
        },
        "vars_enabled": [str(v) for v in (getattr(C, "VARIABLE_PLUGINS_ENABLED", None) or [])],
    }


def _playbook_command() -> list[str]:
    exe = shutil.which("ansible-playbook")
    return [exe] if exe else [sys.executable, "-m", "ansible.cli.playbook"]


def syntax_check(
    root: str,
    playbook: str,
    inventory: str | None = None,
    extra_vars: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """`ansible-playbook --syntax-check` inside this environment (modules must exist here)."""
    cmd = [*_playbook_command(), "--syntax-check", playbook]
    if inventory:
        cmd += ["-i", inventory]
    if extra_vars:
        cmd += ["-e", json.dumps(extra_vars)]
    proc = subprocess.run(
        cmd, cwd=root, capture_output=True, text=True, timeout=SYNTAX_TIMEOUT, check=False
    )
    output = (proc.stdout + proc.stderr).strip()
    errors: list[dict[str, Any]] = []
    message: list[str] = []
    for line in output.splitlines():
        if line.startswith(("[ERROR]", "ERROR!")):
            message = [
                line.split(":", 1)[-1].strip() if line.startswith("[ERROR]") else line[6:].strip()
            ]
            continue
        match = ORIGIN.search(line)
        if match and message:
            errors.append(
                {
                    "message": " ".join(message),
                    "path": match["path"],
                    "line": int(match["line"]),
                    "column": int(match["col"] or 1),
                }
            )
            message = []
    if proc.returncode != 0 and not errors:
        errors.append({"message": output.splitlines()[-1] if output else "syntax check failed"})
    return {
        "ok": proc.returncode == 0,
        "rc": proc.returncode,
        "errors": errors,
        "output": output[-OUTPUT_LIMIT:],
    }


def _unread(inv: Any, loader: Any) -> list[dict[str, Any]]:
    """The inventory files a run would refuse, not read to their end: the same check as the run's
    own (callback_plugins/afd_inventory.py). A vaulted file is left to the run: its password is
    asked for then."""
    from ansible.utils.display import Display

    try:
        path = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "callback_plugins",
            "afd_inventory.py",
        )
        spec = importlib.util.spec_from_file_location("afd_inventory", path)
        check = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(check)
        said = list(getattr(Display(), "_warns", None) or [])
        found = [
            {
                "file": check._shown(p),
                "reason": check.reason_of(p, said),
                **({"folder": True} if check.in_folder(p, inv) else {}),
            }
            for p in check.unread_sources(inv, loader)
        ]
    except Exception:  # noqa: BLE001 - the run checks again: only the word before it is missing
        return []
    return [u for u in found if "vault" not in u["reason"].lower()][:5]


def _of_groups(name: str, groups: Any, whole: bool) -> bool:
    """Whether a name or pattern that takes no host is of groups the inventory has. What it leaves
    out (`!db`) may be why it is empty; what it starts from has to be there."""
    if name in groups:
        return True
    parts = [name] if whole else re.findall(r"(?:[^\s:\[\]]|\[[^\]]*\])+", name)
    words = [w for w in parts if w[0] != "!"]
    return bool(words) and all(
        any(fnmatch.fnmatchcase(g, w.lstrip("&")) for g in groups) for w in words
    )


def inventory(
    root: str,
    inventory: str | None = None,
    targets: list[str] | None = None,
    names: bool = False,
    beside: list[str] | None = None,
) -> dict[str, Any]:
    """Hosts the flow's targets resolve to, their groups, and what looks like production.

    `names`: the targets are the items of a run's host list, read as the generated start play
    reads them; else each is a pattern as it stands in a play's `hosts:`.
    `beside` (the playbook's folders): also how the hosts are reached, as digests (AFD-584).
    """
    from ansible import constants as C
    from ansible.inventory.manager import InventoryManager
    from ansible.parsing.dataloader import DataLoader
    from ansible.utils.display import Display

    sources = [inventory] if inventory else C.DEFAULT_HOST_LIST
    loader = DataLoader()
    # What it warned of before is of another read of these files.
    warned = getattr(Display(), "_warns", None)
    if hasattr(warned, "clear"):
        warned.clear()
    inv = InventoryManager(loader=loader, sources=sources)
    given = [str(t) for t in (targets or []) if str(t).strip()]

    def whole(name: str) -> bool:
        # A comma after it keeps Ansible from cutting "core 01" or "sw:abc" into words.
        return names and (len(given) > 1 or name in inv.hosts or " " in name.strip())

    pattern = ",".join(given) + ("," if len(given) == 1 and whole(given[0]) else "")
    hosts = inv.get_hosts(pattern) if given else []
    idle = [n for n in given if not inv.get_hosts(n + "," if whole(n) else n)]
    # AFS-569: a group without hosts is in the inventory: a run on it leaves nothing out.
    empty = [n for n in idle if _of_groups(n, inv.groups, whole(n))]
    unknown = [n for n in idle if n not in empty]
    groups: dict[str, int] = {}
    for host in hosts:
        for group in host.get_groups():
            if group.name not in ("all", "ungrouped"):
                groups[group.name] = groups.get(group.name, 0) + 1
    source_list = sources if isinstance(sources, list) else [sources]
    reach: dict[str, dict[str, str]] = {}
    if beside is not None:
        from afd_probe.reach import digests

        reach["reach"] = digests(root, source_list, hosts, list(inv.hosts.values()), beside)
    return {
        **reach,
        "sources": [str(s) for s in source_list],
        "count": len(hosts),
        "hosts": [h.name for h in hosts[:50]],
        "unknown": unknown,
        "empty": empty,
        "unread": _unread(inv, loader),
        # Devices whose name Ansible would read as "all but" (!) or "only those in" (&).
        "misread": [n for n in given if names and n[0] in "!&" and n in inv.hosts],
        "groups": dict(sorted(groups.items())),
        "prod_groups": sorted(g for g in groups if PROD.search(g)),
        "prod_hosts": sorted(h.name for h in hosts if PROD.search(h.name))[:50],
        # AFD-402: with hosts matched, only their variables decide: a vaulted password of a host
        # the run does not target must not make the run ask for the vault password.
        "vault": _vault_present(root, source_list, hosts if given else None),
    }


TREE_HOSTS = 500


def inventory_tree(root: str, inventory: str | None = None) -> dict[str, Any]:
    """The inventory's groups, each with its own hosts and child groups (AFD-83: Inventory view)."""
    from ansible import constants as C
    from ansible.inventory.manager import InventoryManager
    from ansible.parsing.dataloader import DataLoader

    sources = [inventory] if inventory else C.DEFAULT_HOST_LIST
    inv = InventoryManager(loader=DataLoader(), sources=sources)
    groups = [
        {
            "name": name,
            "hosts": sorted(h.name for h in group.hosts)[:TREE_HOSTS],
            "children": sorted(c.name for c in group.child_groups),
            "count": len(group.get_hosts()),
        }
        for name, group in sorted(inv.groups.items())
    ]
    source_list = sources if isinstance(sources, list) else [sources]
    return {
        "sources": [str(s) for s in source_list],
        "total": len(inv.get_hosts()),
        "groups": groups,
    }


VARS_EXTENSIONS = ("", ".yml", ".yaml", ".json")


def _vars_owner(path: str) -> tuple[str, str] | None:
    """("host_vars" or "group_vars", the file or folder name under it) for a variables file."""
    parts = os.path.normpath(path).split(os.sep)
    for i in range(len(parts) - 2, -1, -1):
        if parts[i] in ("host_vars", "group_vars"):
            return parts[i], parts[i + 1]
    return None


def _owned_by(entry: str, names: set[str]) -> bool:
    return any(entry == n + ext for n in names for ext in VARS_EXTENSIONS)


def _inline_vault(hosts: list[Any]) -> bool:
    """A vaulted value written in the inventory itself, on these hosts or their groups."""
    from afd_probe.lens import _encrypted_types

    encrypted = _encrypted_types()
    if not encrypted:
        return False

    def holds(value: Any) -> bool:
        if isinstance(value, encrypted):
            return True
        if isinstance(value, dict):
            return any(holds(v) for v in value.values())
        if isinstance(value, (list, tuple)):
            return any(holds(v) for v in value)
        return False

    groups = {g.name: g for h in hosts for g in h.get_groups()}
    return any(holds(h.get_vars()) for h in hosts) or any(
        holds(g.get_vars()) for g in groups.values()
    )


def _vault_present(root: str, sources: list[Any], hosts: list[Any] | None = None) -> bool:
    """Vault-encrypted files or inline !vault values near the inventory or in the repo vars.

    With `hosts` (the hosts a run targets), host_vars and group_vars count only for those hosts
    and their groups, and the inventory files only by the values set on them. Other files near
    the inventory (vars files, role variables) count as before.
    """
    places = [os.path.join(root, "group_vars"), os.path.join(root, "host_vars")]
    inventory_files: set[str] = set()
    for source in sources:
        path = os.path.join(root, str(source)) if not os.path.isabs(str(source)) else str(source)
        places.append(path if os.path.isdir(path) else os.path.dirname(path))
        inventory_files.add(os.path.abspath(path))
    owners: dict[str, set[str]] | None = None
    if hosts is not None:
        if _inline_vault(hosts):
            return True
        owners = {
            "host_vars": {h.name for h in hosts},
            "group_vars": {"all"} | {g.name for h in hosts for g in h.get_groups()},
        }
    seen: set[str] = set()
    for place in places:
        if not os.path.isdir(place) or place in seen:
            continue
        seen.add(place)
        for folder, _dirs, files in os.walk(place):
            for name in files:
                path = os.path.join(folder, name)
                if owners is not None:
                    full = os.path.abspath(path)
                    # The inventory's own files: their values were read above, per host.
                    if full in inventory_files or os.path.dirname(full) in inventory_files:
                        continue
                    owner = _vars_owner(full)
                    if owner and not _owned_by(owner[1], owners[owner[0]]):
                        continue
                try:
                    with open(path, encoding="utf-8", errors="ignore") as fh:
                        head = fh.read(65536)
                except OSError:
                    continue
                if any(marker in head for marker in VAULT_MARKERS):
                    return True
    return False


def catalog(root: str, cache: str, jobs: int = 8, only: list[str] | None = None) -> dict[str, Any]:
    """Dumps the environment's plugin docs into `cache` (M5); see catalog.py."""
    from afd_probe import catalog as cat

    return cat.catalog(root, cache, jobs, only)


def roles(root: str) -> list[dict[str, Any]]:
    """The repository's roles with their argument specs (M5)."""
    from afd_probe import catalog as cat

    return cat.roles(root)


def compile(  # noqa: A001 - the protocol method name
    root: str,
    playbooks: list[str] | None = None,
    roles: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Plays and tasks Ansible compiles from playbooks and bound roles (M6); see code.py."""
    from afd_probe import code

    return code.compile_code(root, playbooks, roles)


def inventory_lens(
    root: str,
    inventory: str | None = None,
    targets: str = "",
    patterns: list[str] | None = None,
) -> dict[str, Any]:
    from afd_probe.lens import inventory_lens as lens

    return lens(root, inventory=inventory, targets=targets, patterns=patterns)


HANDLERS = {
    "ping": ping,
    "run_config": run_config,
    "syntax_check": syntax_check,
    "inventory": inventory,
    "inventory_tree": inventory_tree,
    "inventory_lens": inventory_lens,
    "catalog": catalog,
    "roles": roles,
    "compile": compile,
}
