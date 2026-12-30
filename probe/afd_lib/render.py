# Safe render at a pause (ADR-0040 §5, AFD-370): evaluate, watch, pause point conditions and log
# messages. Before rendering, the Jinja AST is checked: lookup, query and q calls are refused, and
# so are the filters and tests that read the controller's environment, files or vaults. The render
# runs in a forked child: the same ones blocked while it runs (also those a lazy variable runs, or
# whose name is only known then), secrets of the environment not readable, a memory cap, and a time
# limit the parent enforces by killing the child. No SIGALRM: an in-process alarm corrupted the
# template context on 2.19 and did not stop a loop on 2.21. Nothing the child changes reaches the run.
from __future__ import annotations

import json
import os
import re
import resource
import select
import signal
import time
from collections.abc import Callable

try:
    from ansible._internal._datatag._tags import TrustedAsTemplate

    TAGS = True
except ImportError:  # pragma: no cover
    TAGS = False

TIME_LIMIT = 2.0
MAX_TIME_LIMIT = 10.0
MEMORY_EXTRA = 512 * 1024 * 1024
EXPR_LIMIT = 4000
# Lookups a lazy variable may still run while rendering: they read only what is already there.
LOOKUP_ALLOW = {
    "vars", "varnames", "items", "list", "dict", "indexed_items", "sequence", "subelements",
    "nested", "together", "cartesian",
}  # fmt: skip
LOOKUP_CALLS = {"lookup", "query", "q"}
STRINGS = re.compile(r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"", re.S)
# AFD-571: filters and tests of ansible-core that read more than what they are given. A credential
# of the run is in the environment, and any copy of it but the plain one leaves unmasked. All the
# others work on their input alone: abs, normpath, basename and path_join on the text of a path;
# relpath knows the working directory, which is the run's own playbook folder.
_ENV = "it reads the environment of the machine that runs Ansible"
_FILES = "it looks at the files of the machine that runs Ansible"
_VAULT = "it works with vault passwords"
DENY = {
    "filter": {
        "expandvars": _ENV,
        # HOME, or the home folder of any account there.
        "expanduser": _ENV,
        "fileglob": _FILES,
        # Follows the links on the disk.
        "realpath": _FILES,
        "vault": _VAULT,
        "unvault": _VAULT,
    },
    "test": dict.fromkeys(
        (
            "file", "is_file", "directory", "is_dir", "link", "is_link", "exists", "link_exists",
            "same_file", "is_same_file", "mount", "is_mount", "vaulted_file",
        ),
        _FILES,
    ),
}  # fmt: skip
# Filters that run another one whose name they are given: its kind, and which argument it is.
BY_NAME = {
    "map": ("filter", 0),
    "select": ("test", 0),
    "reject": ("test", 0),
    "selectattr": ("test", 1),
    "rejectattr": ("test", 1),
}
# What a filter may still read of the environment: no credential is given under these names.
ENV_ALLOW = {
    "HOME", "PATH", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP", "TERM", "USER", "LOGNAME",
    "SHELL", "PWD",
}  # fmt: skip


class Blocked(Exception):
    pass


def _short(name: object) -> str:
    return str(name).rsplit(".", 1)[-1]


def denied(kind: str, name: object, where: str) -> str | None:
    """Why a filter or test is refused, in words. A collection's own one of the same last name
    (`acme.net.exists`) is another plugin and may run."""
    plain = re.sub(r"^ansible\.(?:builtin|legacy)\.", "", str(name))
    why = DENY[kind].get(plain) or (_VAULT if _short(name) in ("vault", "unvault") else None)
    return f"The {plain} {kind} is not allowed {where}: {why}" if why else None


def precheck(expr: str, environment, where: str = "Evaluate") -> str | None:
    """Why `expr` is refused before anything renders it, in plain words; None when it may run.
    `where` names what refuses it ("Evaluate", "a condition")."""
    if not expr.strip():
        return "Nothing to evaluate"
    if len(expr) > EXPR_LIMIT:
        return f"The expression is longer than {EXPR_LIMIT} characters"
    # Outside its strings: `'}}' in line` is an expression, and Ansible reads it as one.
    if re.search(r"\{[{%#]|[}%#]\}", STRINGS.sub("''", expr)):
        return "Write an expression without {{ }} or {% %}"
    unclosed = not_closed(expr)
    if unclosed:
        return unclosed
    return check_template("{{ " + expr + " }}", environment, where, expression=True)


def refusal(text: str) -> dict:
    """A precheck's answer: refused (a lookup, a vault filter, a name starting with _: what
    Evaluate does not allow), or an error (a bracket or quote not closed, not Jinja: the
    expression is not finished, nothing was refused)."""
    return {"error": text, "refused": True} if "not allowed" in text else {"error": text}


PAIRS = {"(": ")", "[": "]", "{": "}"}


def not_closed(expr: str) -> str | None:
    """A bracket or quote the expression opens and never closes (or closes without opening), in
    words: Jinja's own error names the `}}` the expression is wrapped in, never typed."""
    stack: list[str] = []
    quote = ""
    escaped = False
    for ch in expr:
        if quote:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = ""
            continue
        if ch in ("'", '"'):
            quote = ch
        elif ch in PAIRS:
            stack.append(ch)
        elif ch in PAIRS.values():
            if not stack or PAIRS[stack[-1]] != ch:
                return f"A {ch} has no opening bracket before it"
            stack.pop()
    if quote:
        return f"A quote ({quote}) is not closed"
    if stack:
        return f"A bracket ({stack[-1]}) is not closed"
    return None


def _syntax(ex: BaseException, expression: bool) -> str:
    """Jinja's syntax error in plain words, without the parser's own terms."""
    text = (str(ex).strip().splitlines() or [""])[0]
    if expression:
        text = (
            text.replace("expected token 'end of print statement'", "expected the end")
            .replace("'end of print statement'", "the end")
            .replace("unexpected '}'", "unexpected end")
            .replace("unexpected end of template", "unexpected end")
        )
    return text[:300]


def check_template(
    text: str, environment, where: str = "a log message", expression: bool = False
) -> str | None:
    """Why a template (a log message, an expression in braces) is refused; None when it may run.
    `where` names what refuses it, in the words: "lookups are not allowed in Evaluate"."""
    try:
        from jinja2 import nodes

        ast = environment.parse(text)
    except Exception as ex:  # noqa: BLE001
        what = "Not a Jinja expression" if expression else "Not a Jinja template"
        return f"{what}: {_syntax(ex, expression)}"
    lookups = f"lookups are not allowed in {where}: they can read files or run commands"
    for call in ast.find_all(nodes.Call):
        if isinstance(call.node, nodes.Name) and call.node.name in LOOKUP_CALLS:
            return f"{call.node.name}(): {lookups}"
    for name in ast.find_all(nodes.Name):
        if name.name in LOOKUP_CALLS:
            return f"{name.name}: {lookups}"
    for _tag in ast.find_all((nodes.Include, nodes.Import, nodes.FromImport, nodes.Extends)):
        return f"include, import and extends are not allowed in {where}: they read files"
    for f in ast.find_all((nodes.Filter, nodes.Test)):
        kind = "filter" if isinstance(f, nodes.Filter) else "test"
        used = [(kind, f.name)]
        by = BY_NAME.get(_short(f.name)) if kind == "filter" else None
        if by and len(f.args) > by[1] and isinstance(f.args[by[1]], nodes.Const):
            used.append((by[0], f.args[by[1]].value))
        for what in used:
            why = denied(*what, f"in {where}")
            if why:
                return why
    for attr in ast.find_all(nodes.Getattr):
        if str(attr.attr).startswith("_"):
            return f"Attributes starting with _ are not allowed in {where}"
    for name in ast.find_all(nodes.Name):
        if str(name.name).startswith("_"):
            return f"Names starting with _ are not allowed in {where}"
    return None


def names_in(expr: str, environment) -> set[str]:
    """The variable names an expression reads."""
    try:
        from jinja2 import nodes

        ast = environment.parse("{{ " + expr + " }}")
    except Exception:  # noqa: BLE001
        return set()
    return {n.name for n in ast.find_all(nodes.Name)}


def block_lookups() -> None:
    """Every lookup outside LOOKUP_ALLOW raises. Patches the module global the templating engine
    uses (a private one: the engine suite checks it on every core): call it in the child only."""
    import ansible._internal._templating._jinja_plugins as jp

    real = jp.lookup_loader

    class _Guard:
        def get(self, name, *a, **kw):
            if _short(name) not in LOOKUP_ALLOW:
                raise Blocked(
                    f"lookups are not allowed while debugging (a variable runs lookup {name!r})"
                )
            return real.get(name, *a, **kw)

        def __getattr__(self, attr):
            return getattr(real, attr)

    jp.lookup_loader = _Guard()


def block_reads() -> None:
    """AFD-571: every filter and test of DENY raises, however it was named and whoever runs it (a
    lazy variable too), and so does a filter or test that reads a variable of the environment that may
    be a secret: a collection's can do that under any name. Only while one runs, and not while it has
    a host's variables loaded: vars plugins (ours, the repository's) are set up by the environment.
    In the child only, as block_lookups."""
    import ansible._internal._templating._jinja_plugins as jp
    from ansible.vars.manager import VariableManager

    # Whether a filter or test runs, innermost last.
    inside = [False]

    def within(state: bool, call: Callable[..., object], *a, **kw):
        inside.append(state)
        try:
            return call(*a, **kw)
        finally:
            inside.pop()

    load = VariableManager.get_vars
    VariableManager.get_vars = lambda *a, **kw: within(False, load, *a, **kw)

    real = jp.JinjaPluginIntercept._invoke_plugin  # noqa: SLF001

    def guarded(instance, *a, **kw):
        why = denied(instance.plugin_type, instance.ansible_name, "while debugging")
        if why:
            raise Blocked(f"{why} (a variable or a name given as text runs it)")
        return within(True, real, instance, *a, **kw)

    jp.JinjaPluginIntercept._invoke_plugin = staticmethod(guarded)  # noqa: SLF001

    environ = type(os.environ)

    class _Environ(environ):
        def __getitem__(self, key):
            value = environ.__getitem__(self, key)
            name = os.fsdecode(key)
            if not inside[-1] or name in ENV_ALLOW or name.startswith("LC_"):
                return value
            raise Blocked(
                f"the environment is not readable while debugging (a filter reads {name})"
            )

    # The class of the one object every module holds, whatever name it imported it under.
    os.environ.__class__ = _Environ
    os.environb.__class__ = _Environ


def trusted(text: str) -> object:
    return TrustedAsTemplate().tag(text) if TAGS else text


# AFD-560: how a decision reads the backslashes of its texts. The rules are those of the generator
# (src/core/flow/backslashes.ts, which says why); test/engine/debug.test.ts runs both on one table.
_TEXT = re.compile(r"""'[^'\\]*(?:\\.[^'\\]*)*'|"[^"\\]*(?:\\.[^"\\]*)*\"""", re.S)
_PATTERN = re.compile(
    r"""(?:\bis\s+(?:not\s+)?(?:ansible\.builtin\.)?(?:search|match|regex)|\bregex_(?:search|findall|replace))"""
    r"""\s*\(?\s*(?:pattern\s*=\s*)?$|['"](?:ansible\.builtin\.)?(?:search|match|regex(?:_(?:search|findall|replace))?)['"]\s*,\s*$"""
)
_ESCAPE = re.compile(
    r"\\(?:x[\da-fA-F]{2}|u[\da-fA-F]{4}|U(?:000[\da-fA-F]|0010)[\da-fA-F]{4}"
    r"|N\{[\w -]+\}|[0-7]{1,3}|.)",
    re.S | re.A,
)
_PATH = re.compile(r"[a-z]:\\(?!x[\da-f]{2})\w{2}|\\\\[\w.$-]+\\(?!\\)", re.I | re.A)
_PATH_REGEX = re.compile(r"\^?[a-z]:\\\\?(?!\\)(?!x[\da-f]{2})\w{2}", re.I | re.A)


def _regex_only(rest: str, after: str, regex: bool) -> bool:
    """Whether nobody means the escape (without its backslash): it is part of a regex or a name."""
    if re.fullmatch(r"b|\n|[1-7][0-7]?|[xuUN]", rest):
        return True
    if rest in ("a", "f", "v"):
        return bool(re.match("[a-z]", after))
    if not regex or len(rest) < 2 or rest[0] == "N":
        return False
    code = int(rest, 8) if rest[0] in "01234567" else int(rest[1:], 16)
    return chr(code) in ".^$*+?()[]{}|"


def as_decision(expr: str) -> str:
    """A bare expression with its texts as a decision reads them, written for a `when:`."""
    if "\\" not in expr:
        return expr

    def read(m: re.Match) -> str:
        inner = m[0][1:-1]
        regex = bool(_PATTERN.search(expr[: m.start()]))
        path = (_PATH_REGEX if regex else _PATH).match(inner)

        def escape(e: re.Match) -> str:
            rest = e[0][1:]
            keep = path or _regex_only(rest, inner[e.end() :], regex)
            return e[0].replace("\\", "\\\\") if keep and rest not in "'\"" else e[0]

        return m[0][0] + _ESCAPE.sub(escape, inner) + m[0][0]

    return _TEXT.sub(read, expr)


def evaluated(templar, expr: str) -> object:
    """The value of a bare expression as a decision reads it: as a `when:` does (`'\\n'` is a line
    break: Ansible doubles the backslashes of the strings unless told not to), but `'\\b'`."""
    return templar.evaluate_expression(trusted(as_decision(expr)), escape_backslashes=False)


def _vm_bytes() -> int:
    try:
        with open("/proc/self/statm") as f:
            return int(f.read().split()[0]) * os.sysconf("SC_PAGE_SIZE")
    except (OSError, ValueError):
        return 0


def error_text(ex: BaseException) -> str:
    # What was refused, in our words alone: Ansible wraps them in its own, one or more times.
    inner: BaseException | None = ex
    for _ in range(20):
        if inner is None:
            break
        if isinstance(inner, Blocked):
            return str(inner)
        inner = inner.__cause__ or inner.__context__
    text = str(ex).strip().splitlines()
    first = text[0] if text else ""
    if isinstance(ex, MemoryError):
        return "The expression needed more memory than a debugger may use"
    return f"{type(ex).__name__}: {first[:400]}" if first else type(ex).__name__


def in_child(fn: Callable[[], object], timeout: float = TIME_LIMIT) -> dict:
    """Runs fn() in a forked child with a memory cap; the parent kills it at `timeout`.
    Returns {"value": <JSON>} or {"error": <text>}, and the time it took in ms."""
    timeout = max(0.1, min(float(timeout), MAX_TIME_LIMIT))
    r, w = os.pipe()
    t0 = time.perf_counter()
    pid = os.fork()
    if pid == 0:  # the child: no display, no logging; it ends with os._exit
        try:
            os.close(r)
            base = _vm_bytes()
            if base:
                limit = base + MEMORY_EXTRA
                resource.setrlimit(resource.RLIMIT_AS, (limit, limit))
            block_lookups()
            block_reads()
            data = json.dumps({"value": fn()}, default=str).encode()
        except BaseException as ex:  # noqa: BLE001
            try:
                data = json.dumps({"error": error_text(ex)}).encode()
            except BaseException:  # noqa: BLE001
                data = b'{"error": "The expression failed"}'
        try:
            view = memoryview(data)
            while view:
                n = os.write(w, view)
                view = view[n:]
        finally:
            os._exit(0)
    os.close(w)
    chunks: list[bytes] = []
    deadline = time.monotonic() + timeout
    killed = False
    try:
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                os.kill(pid, signal.SIGKILL)
                killed = True
                break
            ready, _, _ = select.select([r], [], [], left)
            if ready:
                chunk = os.read(r, 65536)
                if not chunk:
                    break
                chunks.append(chunk)
    finally:
        os.close(r)
        os.waitpid(pid, 0)
    ms = round((time.perf_counter() - t0) * 1000, 1)
    if killed:
        return {
            "error": f"Stopped after the time limit of {timeout:g} s",
            "ms": ms,
            "timeout": True,
        }
    try:
        out = json.loads(b"".join(chunks) or b'{"error": "No answer (the memory limit?)"}')
    except ValueError:
        out = {"error": "No answer (the memory limit?)"}
    out["ms"] = ms
    return out
