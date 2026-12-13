"""Module catalog dump (M5, ADR-0011): what the environment can run, normalized for the host index.

`ansible-doc --metadata-dump` is internal, so everything it returns goes through `_plugin`. One
process per collection runs in parallel (07 §2: 37 s instead of 257 s for 93 collections), and a
collection is dumped again only when its version or ansible-core's minor version changed.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

DUMP_TIMEOUT = 600
KEPT_TYPES = ("module", "filter", "test", "lookup", "keyword")
FORMAT = 1

# Ansible doc markup → text; code-like parts keep backticks so the UI can show them as code.
_MARKUP = [
    (re.compile(r"L\(([^)]*?),\s*([^)]*?)\)"), r"\1 (\2)"),
    (re.compile(r"[CMOVRPE]V?\(([^)]*)\)"), r"`\1`"),
    (re.compile(r"[IBU]\(([^)]*)\)"), r"\1"),
    (re.compile(r":(?:ref|class|meth|func|attr|term):`([^`<]*?)(?:\s*<[^>]*>)?`"), r"\1"),
    (re.compile(r"HORIZONTALLINE"), ""),
]


def text(value: Any) -> str:
    """Ansible doc strings (or lists of them) as one plain paragraph text."""
    if value is None:
        return ""
    parts = value if isinstance(value, list) else [value]
    out = []
    for part in parts:
        s = str(part)
        for pattern, repl in _MARKUP:
            s = pattern.sub(repl, s)
        out.append(s.strip())
    return "\n".join(p for p in out if p)


def _option(opt: dict) -> dict:
    out: dict[str, Any] = {
        "type": opt.get("type") or "str",
        "description": text(opt.get("description")),
    }
    for key in ("required", "default", "choices", "elements", "aliases", "no_log", "version_added"):
        if opt.get(key) not in (None, False, [], ""):
            out[key] = opt[key]
    subs = opt.get("suboptions") or opt.get("options")
    if isinstance(subs, dict):
        out["suboptions"] = {k: _option(v) for k, v in subs.items() if isinstance(v, dict)}
    return out


def _returns(ret: Any) -> dict:
    if not isinstance(ret, dict):
        return {}
    out = {}
    for name, r in ret.items():
        if not isinstance(r, dict):
            continue
        item = {"type": r.get("type") or "raw", "description": text(r.get("description"))}
        if r.get("returned"):
            item["returned"] = text(r.get("returned"))
        if isinstance(r.get("contains"), dict):
            item["contains"] = _returns(r["contains"])
        out[name] = item
    return out


def _deprecated(dep: Any) -> dict | None:
    if not isinstance(dep, dict):
        return None
    return {
        "removed_in": str(
            dep.get("removed_in") or dep.get("version") or dep.get("removed_at_date") or ""
        ),
        "why": text(dep.get("why")),
        "alternative": text(dep.get("alternative") or dep.get("alternatives")),
    }


def _plugin(ptype: str, fqcn: str, entry: dict) -> dict | None:
    if ptype == "keyword":
        return {
            "type": "keyword",
            "fqcn": fqcn,
            "collection": "ansible.builtin",
            "name": fqcn,
            "short_description": text(entry.get("description")).split("\n")[0],
            "description": text(entry.get("description")),
            "applies_to": entry.get("applies_to") or [],
        }
    doc = entry.get("doc")
    if not isinstance(doc, dict):
        return None
    attributes = {}
    for name, attr in (doc.get("attributes") or {}).items():
        if isinstance(attr, dict):
            attributes[name] = {
                "support": attr.get("support"),
                "description": text(attr.get("description")),
            }
    return {
        "type": ptype,
        "fqcn": fqcn,
        "collection": doc.get("collection") or ".".join(fqcn.split(".")[:2]),
        "name": fqcn.split(".")[-1],
        "short_description": text(doc.get("short_description")),
        "description": text(doc.get("description")),
        "options": {
            k: _option(v) for k, v in (doc.get("options") or {}).items() if isinstance(v, dict)
        },
        "returns": _returns(entry.get("return")),
        "examples": entry.get("examples") if isinstance(entry.get("examples"), str) else "",
        "attributes": attributes,
        "notes": text(doc.get("notes")),
        "requirements": text(doc.get("requirements")),
        "deprecated": _deprecated(doc.get("deprecated")),
        "version_added": str(doc.get("version_added") or ""),
    }


def _routing(runtime: Any) -> dict:
    """plugin_routing of a runtime.yml: redirects, deprecations, tombstones (removed plugins)."""
    out: dict[str, dict] = {}
    if not isinstance(runtime, dict):
        return out
    for ptype, plugins in (runtime.get("plugin_routing") or {}).items():
        kind = "module" if ptype == "modules" else ptype.rstrip("s")
        for name, entry in (plugins or {}).items():
            if not isinstance(entry, dict):
                continue
            item: dict[str, Any] = {}
            if entry.get("redirect"):
                item["redirect"] = str(entry["redirect"])
            for key in ("deprecation", "tombstone"):
                if isinstance(entry.get(key), dict):
                    item[key] = {
                        "removal_version": str(
                            entry[key].get("removal_version")
                            or entry[key].get("removal_date")
                            or ""
                        ),
                        "warning_text": text(entry[key].get("warning_text")),
                    }
            if item:
                out.setdefault(kind, {})[name] = item
    return out


def _load_yaml(path: str) -> Any:
    from ansible.parsing.dataloader import DataLoader

    try:
        return DataLoader().load_from_file(path)
    except Exception:
        return None


def installed_collections() -> list[dict]:
    """Collections the environment sees, first path wins (Ansible's own precedence)."""
    exe = shutil.which("ansible-galaxy")
    cmd = [exe] if exe else [sys.executable, "-m", "ansible.cli.galaxy"]
    proc = subprocess.run(
        [*cmd, "collection", "list", "--format", "json"],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    seen: dict[str, dict] = {}
    try:
        data = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        data = {}
    for path, colls in data.items():
        for name, info in (colls or {}).items():
            if name in seen or name.startswith("ansible._"):
                continue
            seen[name] = {
                "name": name,
                "version": str((info or {}).get("version") or "0"),
                "path": os.path.join(path, *name.split(".")),
            }
    return sorted(seen.values(), key=lambda c: c["name"])


def _doc_command() -> list[str]:
    exe = shutil.which("ansible-doc")
    return [exe] if exe else [sys.executable, "-m", "ansible.cli.doc"]


def _dump(name: str, version: str, path: str | None, core: str) -> dict:
    """Dumps one collection (or ansible.builtin) and returns the normalized file content."""
    started = time.monotonic()
    proc = subprocess.run(
        [*_doc_command(), "--metadata-dump", "--no-fail-on-errors", name],
        capture_output=True,
        text=True,
        timeout=DUMP_TIMEOUT,
        check=False,
    )
    try:
        raw = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        raw = {}
    plugins = []
    for ptype, entries in (raw.get("all") or {}).items():
        if ptype not in KEPT_TYPES or not isinstance(entries, dict):
            continue
        # Keywords come with every dump; keep them once, with ansible.builtin.
        if ptype == "keyword" and name != "ansible.builtin":
            continue
        for fqcn, entry in entries.items():
            if isinstance(entry, dict):
                p = _plugin(ptype, fqcn, entry)
                if p:
                    plugins.append(p)
    if name == "ansible.builtin":
        import ansible

        runtime = _load_yaml(
            os.path.join(os.path.dirname(ansible.__file__), "config", "ansible_builtin_runtime.yml")
        )
    else:
        runtime = _load_yaml(os.path.join(path or "", "meta", "runtime.yml"))
    errors = raw.get("errors") or []
    return {
        "format": FORMAT,
        "collection": name,
        "version": version,
        "core": core,
        "plugins": plugins,
        "routing": _routing(runtime),
        "errors": [text(e if isinstance(e, str) else e.get("msg", e)) for e in errors][:50],
        "seconds": round(time.monotonic() - started, 2),
        "stderr": proc.stderr[-2000:] if proc.returncode else "",
    }


_DUMP_COLLECTION = re.compile(r"^[\w-]+\.[\w-]+$", re.ASCII)
_DUMP_VERSION = re.compile(r"^[\w.+*-]+$", re.ASCII)


def _dump_name_ok(c: dict) -> bool:
    """Whether `<name>@<version>.json` is one plain file name (AFD-134)."""
    return bool(
        _DUMP_COLLECTION.match(str(c.get("name", "")))
        and _DUMP_VERSION.match(str(c.get("version", "")))
    )


def catalog(root: str, cache: str, jobs: int = 8, only: list[str] | None = None) -> dict:
    """Dumps what is missing from `cache` and returns the manifest of this environment.

    `only` limits the manifest to these collections (a partial refresh; contract tests).
    """
    from ansible.release import __version__ as core_version

    core_minor = ".".join(core_version.split(".")[:2])
    folder = os.path.join(cache, core_minor)
    os.makedirs(folder, exist_ok=True)
    wanted = [
        {"name": "ansible.builtin", "version": core_version, "path": None},
        *installed_collections(),
    ]
    if only:
        wanted = [c for c in wanted if c["name"] in only]
    # AFD-134: the name and version become a file name in the cache, which local and WSL runs
    # share with the host; a collection whose metadata could name another path is left out.
    for c in [c for c in wanted if not _dump_name_ok(c)]:
        print(
            f"afd_probe: catalog skips {c['name']!r} {c['version']!r}: not a safe file name",
            file=sys.stderr,
        )
    wanted = [c for c in wanted if _dump_name_ok(c)]
    todo = []
    entries = []
    for c in wanted:
        file = f"{c['name']}@{c['version']}.json"
        entries.append({"name": c["name"], "version": c["version"], "file": f"{core_minor}/{file}"})
        if not os.path.isfile(os.path.join(folder, file)):
            todo.append((c, file))
    started = time.monotonic()

    def work(item: tuple[dict, str]) -> tuple[str, int, str | None]:
        c, file = item
        try:
            data = _dump(c["name"], c["version"], c["path"], core_version)
        except Exception as exc:  # one broken collection never stops the catalog
            return file, 0, str(exc)
        fd, tmp = tempfile.mkstemp(dir=folder, suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        os.replace(tmp, os.path.join(folder, file))
        return file, len(data["plugins"]), None

    results = {}
    with ThreadPoolExecutor(max_workers=max(1, min(jobs, len(todo) or 1))) as pool:
        for file, count, error in pool.map(work, todo):
            results[file] = {"plugins": count, "error": error}
    for e in entries:
        done = results.get(os.path.basename(e["file"]))
        e["dumped"] = done is not None
        if done and done["error"]:
            e["error"] = done["error"]
    return {
        "core": core_version,
        "collections": entries,
        "dumped": len(todo),
        "seconds": round(time.monotonic() - started, 2),
    }


def _role_entry(role_dir: str, name: str, path: str) -> dict:
    """One role: its argument specs (meta/argument_specs.yml) and task files."""
    spec_file = next(
        (
            os.path.join(role_dir, "meta", f)
            for f in ("argument_specs.yml", "argument_specs.yaml")
            if os.path.isfile(os.path.join(role_dir, "meta", f))
        ),
        None,
    )
    specs = _load_yaml(spec_file) if spec_file else None
    entry_points = {}
    for ep, spec in ((specs or {}).get("argument_specs") or {}).items():
        if isinstance(spec, dict):
            entry_points[ep] = {
                "short_description": text(spec.get("short_description")),
                "description": text(spec.get("description")),
                "options": {
                    k: _option(v)
                    for k, v in (spec.get("options") or {}).items()
                    if isinstance(v, dict)
                },
            }
    tasks_dir = os.path.join(role_dir, "tasks")
    files = sorted(f for f in os.listdir(tasks_dir) if f.endswith((".yml", ".yaml")))
    tasks = [f.rsplit(".", 1)[0] for f in files]
    out = {
        "name": name,
        "path": path,
        "entry_points": entry_points,
        "tasks": tasks,
        "includes": _task_includes(tasks_dir, files, set(tasks)),
    }
    # AFD-432: without a spec for main, the role's defaults are what can be passed to it.
    if "main" not in entry_points:
        defaults = _role_vars(role_dir, "defaults")
        if defaults:
            out["defaults"] = defaults
        fixed = sorted(_role_vars(role_dir, "vars"))
        if fixed:
            out["vars"] = fixed
    return out


_SECRET_NAME = re.compile(r"pass(word|wd)?|secret|token|(^|_)key($|_)|credential", re.I)
_TOP_KEY = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\s*:")


def _var_type(value: Any) -> str:
    if isinstance(value, bool):
        return "bool"
    if isinstance(value, int):
        return "int"
    if isinstance(value, float):
        return "float"
    if isinstance(value, list):
        return "list"
    if isinstance(value, dict):
        return "dict"
    return "str" if isinstance(value, str) else "raw"


def _comments(path: str) -> dict[str, str]:
    """The comment lines right above each top-level key of a YAML file, as its description."""
    out: dict[str, str] = {}
    pending: list[str] = []
    try:
        with open(path, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except (OSError, UnicodeDecodeError):
        return out
    for line in lines:
        if line.startswith("#"):
            pending.append(line.lstrip("#").strip())
            continue
        key = _TOP_KEY.match(line)
        if key and pending:
            out[key.group(1)] = " ".join(p for p in pending if p)
        # A blank line or any other top-level line ends the comment block.
        if not line.startswith(" "):
            pending = []
    return out


def _role_vars(role_dir: str, part: str) -> dict[str, dict]:
    """A role's defaults (or vars) as parameters: main.yml, or the files of a main/ folder.

    A value is given as the default to show, never for a secret-looking name; a later file of the
    folder wins, as Ansible reads them.
    """
    base = os.path.join(role_dir, part)
    files = [os.path.join(base, f) for f in ("main.yml", "main.yaml")]
    folder = os.path.join(base, "main")
    if os.path.isdir(folder):
        files += [
            os.path.join(folder, f)
            for f in sorted(os.listdir(folder))
            if f.endswith((".yml", ".yaml"))
        ]
    found: dict[str, dict] = {}
    for path in files:
        if not os.path.isfile(path):
            continue
        data = _load_yaml(path)
        if not isinstance(data, dict):
            continue
        notes = _comments(path)
        for name, value in data.items():
            if not isinstance(name, str):
                continue
            option: dict[str, Any] = {
                "type": _var_type(value),
                "description": notes.get(name, ""),
            }
            if _SECRET_NAME.search(name):
                option["no_log"] = True
            elif value not in (None, ""):
                option["default"] = value
            found[name] = option
    return found


def _subdirs(path: str) -> list[str]:
    try:
        return sorted(n for n in os.listdir(path) if os.path.isdir(os.path.join(path, n)))
    except OSError:
        return []


def _collection_bases(root: str) -> list[str]:
    """Folders that hold `ansible_collections`, in Ansible's order: the first one wins.

    Read from the folders, not from `ansible-galaxy collection list`: that is a process of a
    second or more, and the role list is asked for every time the picker opens.
    """
    from ansible import constants as C

    bases = [os.path.join(root, "collections")]
    for p in C.COLLECTIONS_PATHS or []:
        bases.append(p if os.path.isabs(p) else os.path.join(root, p))
    # The collections that come with the `ansible` package.
    bases.extend(p for p in sys.path if p)
    seen: set[str] = set()
    out = []
    for base in bases:
        full = os.path.normpath(base)
        if full not in seen and os.path.isdir(os.path.join(full, "ansible_collections")):
            seen.add(full)
            out.append(full)
    return out


def _collection_version(coll_dir: str) -> str:
    manifest = os.path.join(coll_dir, "MANIFEST.json")
    try:
        with open(manifest, encoding="utf-8") as f:
            return str(json.load(f)["collection_info"]["version"])
    except (OSError, ValueError, KeyError, TypeError):
        galaxy = _load_yaml(os.path.join(coll_dir, "galaxy.yml"))
        return str(galaxy.get("version") or "") if isinstance(galaxy, dict) else ""


def collection_roles(root: str) -> list[dict]:
    """AFD-427: the roles of the collections the environment sees, by full name (ns.coll.role)."""
    found: dict[str, dict] = {}
    seen: set[str] = set()
    for base in _collection_bases(root):
        top = os.path.join(base, "ansible_collections")
        for ns in _subdirs(top):
            for coll in _subdirs(os.path.join(top, ns)):
                fqcn = f"{ns}.{coll}"
                if fqcn in seen:
                    continue
                seen.add(fqcn)
                coll_dir = os.path.join(top, ns, coll)
                version = None
                for role in _subdirs(os.path.join(coll_dir, "roles")):
                    role_dir = os.path.join(coll_dir, "roles", role)
                    if not os.path.isdir(os.path.join(role_dir, "tasks")):
                        continue
                    if version is None:
                        version = _collection_version(coll_dir)
                    rel = os.path.relpath(role_dir, root)
                    # A role outside the repository keeps its full path: it is no file of the
                    # repository (nothing there to open or to watch for changes).
                    inside = not rel.startswith("..") and not os.path.isabs(rel)
                    path = (rel if inside else role_dir).replace(os.sep, "/")
                    entry = _role_entry(role_dir, f"{fqcn}.{role}", path)
                    entry["collection"] = fqcn
                    if version:
                        entry["version"] = version
                    found[entry["name"]] = entry
    return sorted(found.values(), key=lambda r: r["name"])


def roles(root: str) -> list[dict]:
    """Roles of the repository (roles_path), then of the collections, with their argument specs."""
    from ansible import constants as C

    found: dict[str, dict] = {}
    paths = [os.path.join(root, "roles"), *[p for p in (C.DEFAULT_ROLES_PATH or [])]]
    for base in paths:
        base = base if os.path.isabs(base) else os.path.join(root, base)
        if not os.path.isdir(base):
            continue
        for name in sorted(os.listdir(base)):
            role_dir = os.path.join(base, name)
            if name in found or not os.path.isdir(os.path.join(role_dir, "tasks")):
                continue
            path = os.path.relpath(role_dir, root).replace(os.sep, "/")
            found[name] = _role_entry(role_dir, name, path)
    return [*sorted(found.values(), key=lambda r: r["name"]), *collection_roles(root)]


_TASK_INCLUDES = {
    "include_tasks",
    "import_tasks",
    "include",
    "ansible.builtin.include_tasks",
    "ansible.builtin.import_tasks",
}


def _task_includes(tasks_dir: str, files: list[str], names: set[str]) -> dict[str, list[str]]:
    """Task file -> the task files of the same role it includes by a literal name (AFD-151).

    A file reached only through another (main -> install -> install_Debian) is part of what
    includes it, so drift does not offer it as a step of its own. Templated names are skipped.
    """

    def walk(items: object, out: set[str]) -> None:
        for task in items if isinstance(items, list) else []:
            if not isinstance(task, dict):
                continue
            for key in ("block", "rescue", "always"):
                walk(task.get(key), out)
            for module in _TASK_INCLUDES & task.keys():
                value = task[module]
                target = value.get("file") if isinstance(value, dict) else value
                if not isinstance(target, str) or "{{" in target or "{%" in target:
                    continue
                stem = os.path.basename(target.strip()).rsplit(".", 1)[0]
                if stem in names:
                    out.add(stem)

    graph: dict[str, list[str]] = {}
    for f in files:
        found: set[str] = set()
        walk(_load_yaml(os.path.join(tasks_dir, f)), found)
        if found:
            graph[f.rsplit(".", 1)[0]] = sorted(found)
    return graph
