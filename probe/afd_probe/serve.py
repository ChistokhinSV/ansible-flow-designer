"""JSON-lines session: one request per stdin line, one response per stdout line.

Request:  {"id": 1, "method": "inventory", "params": {...}}
Response: {"id": 1, "result": {...}}  or  {"id": 1, "error": {"type": "...", "message": "..."}}
The first line is {"kind": "ready", ...}. A failing request never ends the session.

Ansible reads its configuration once, when it is imported, and a run reads it when it starts. So
before each request the configuration is looked at, and when it is another one than at the start
the process starts itself again in its place (same pid, same pipes) and answers from there. Whoever
asks sees one session: no second ready line, and no request lost.
"""

from __future__ import annotations

import json
import os
import platform
import sys
import tempfile
import traceback
from collections.abc import Callable, Iterator
from typing import Any, TextIO

# The descriptor with the requests read and not answered yet, for the process that takes over.
RESUME = "AFD_PROBE_RESUME"


def _config(root: str, given: str | None) -> tuple[str, bytes] | None:
    """The config file a run started now reads, and what it says: a run names the repository's
    where there is one (runFlow.ts), else it is what Ansible itself finds. The content is
    compared, not the time: a checkout can put another file there with any time."""
    places = [os.path.join(root, "ansible.cfg")]
    if given:
        # From the root, where Ansible runs, also before this process has gone there.
        given = os.path.join(root, os.path.expandvars(os.path.expanduser(given)))
        places.append(os.path.join(given, "ansible.cfg") if os.path.isdir(given) else given)
    places += [os.path.expanduser("~/.ansible.cfg"), "/etc/ansible/ansible.cfg"]
    for path in places:
        try:
            with open(path, "rb") as fh:
                return path, fh.read()
        except OSError:
            continue
    return None


def _prepare_environment(root: str) -> None:
    # Docker Desktop mounts are world-writable, so Ansible ignores ./ansible.cfg there; naming it
    # explicitly must happen before ansible is imported (lessons 07 §1). As in a run, it goes
    # before one the environment names.
    cfg = os.path.join(root, "ansible.cfg")
    if os.path.isfile(cfg):
        os.environ["ANSIBLE_CONFIG"] = cfg
    os.environ.setdefault("ANSIBLE_HOST_PATTERN_MISMATCH", "ignore")
    os.environ.setdefault("ANSIBLE_DEPRECATION_WARNINGS", "False")
    os.environ.setdefault("ANSIBLE_LOCALHOST_WARNING", "False")
    os.environ.setdefault("ANSIBLE_NOCOLOR", "True")


class _Requests:
    """The lines of stdin. Read here and not by `sys.stdin`, whose buffer would be lost with the
    process: `rest` is what was read and not given out."""

    def __init__(self, rest: bytes = b"") -> None:
        self.rest = rest

    def __iter__(self) -> Iterator[bytes]:
        while True:
            line, end, after = self.rest.partition(b"\n")
            if end:
                self.rest = after
                if line.strip():
                    yield line
                continue
            more = os.read(0, 65536)
            if not more:
                self.rest = b""
                if line.strip():
                    yield line
                return
            self.rest += more


def _start_again(environ: dict[str, str], cwd: str, requests: bytes) -> None:
    """This process anew, as it was started, with `requests` to answer first."""
    with tempfile.TemporaryFile() as left:
        left.write(requests)
        left.flush()
        os.set_inheritable(left.fileno(), True)
        sys.stderr.flush()
        # A relative PYTHONPATH and --root count from there.
        os.chdir(cwd)
        os.execve(
            sys.executable,
            [sys.executable, *sys.orig_argv[1:]],
            {**environ, RESUME: str(left.fileno())},
        )


def _forget_vars_files() -> None:
    """Ansible keeps which group_vars and host_vars files there are for as long as its process
    lives: a file added or removed since the last request would not be seen."""
    for name, module in list(sys.modules.items()):
        if name.endswith("host_group_vars"):
            for cache in ("FOUND", "NAK", "CANONICAL_PATHS"):
                if hasattr(kept := getattr(module, cache, None), "clear"):
                    kept.clear()


def serve(root: str) -> int:
    resumed = os.environ.pop(RESUME, None)
    environ, cwd = dict(os.environ), os.getcwd()
    given = environ.get("ANSIBLE_CONFIG")
    requests = _Requests()
    if resumed is not None:
        with os.fdopen(int(resumed), "rb") as left:
            left.seek(0)
            requests.rest = left.read()
    root = os.path.abspath(root)
    # Before Ansible reads it: a change in between is then seen as one.
    config = _config(root, given)
    _prepare_environment(root)
    # The protocol owns stdout: Ansible's Display and plugins print, so they get stderr.
    out = sys.stdout
    sys.stdout = sys.stderr
    os.chdir(root)

    from afd_probe import __version__, methods

    try:
        from ansible.release import __version__ as core_version
    except Exception as exc:  # no ansible-core here: say so and stop
        message = f"ansible-core is not importable: {exc}"
        # Started again, the first line was said long ago: the request fails with what stderr has,
        # as with any end of the process.
        print(message, file=sys.stderr)
        if resumed is None:
            _write(out, {"kind": "error", "message": message})
        return 1
    try:
        from ansible.plugins.loader import init_plugin_loader

        init_plugin_loader()
    except ImportError:  # older cores initialise lazily
        pass

    if resumed is None:
        _write(
            out,
            {
                "kind": "ready",
                "probe": __version__,
                "ansible_core": core_version,
                "python": platform.python_version(),
                "root": root,
            },
        )
    handlers: dict[str, Callable[..., Any]] = methods.HANDLERS
    for line in requests:
        # The first one after a start is answered with what was read then: no round without end
        # where the file changes all the time.
        if resumed is None and _config(root, given) != config:
            _start_again(environ, cwd, line + b"\n" + requests.rest)
        resumed = None
        _forget_vars_files()
        req_id: Any = None
        try:
            request = json.loads(line)
            req_id = request.get("id")
            method = request.get("method")
            handler = handlers.get(method)
            if handler is None:
                raise LookupError(f"unknown method: {method}")
            result = handler(root, **(request.get("params") or {}))
            _write(out, {"id": req_id, "result": result})
        except Exception as exc:  # report and keep serving
            traceback.print_exc(file=sys.stderr)
            _write(out, {"id": req_id, "error": {"type": type(exc).__name__, "message": str(exc)}})
    return 0


def _write(out: TextIO, message: dict[str, Any]) -> None:
    out.write(json.dumps(message, default=str) + "\n")
    out.flush()
