"""AFD-401: the afd_events callback masks the plain texts of vaulted values and the values under
secret-looking names in every event and terminal line, not only the run's secret inputs.

Runs without Ansible: the callback's one Ansible import is stood in for when it is missing.
"""

from __future__ import annotations

import base64
import datetime
import importlib.util
import json
import sys
import types
from pathlib import Path

import pytest

CALLBACK = Path(__file__).resolve().parents[1] / "callback_plugins" / "afd_events.py"

# Fictional values; none may leave a run.
VAULTED = "Fict-Vault-Login-81Qz"
DB_PASS = "Db-Fict-Pass-26Wn"
KEY = "-----BEGIN FICT KEY-----\nAAAAFictLine1Xq\nBBBBFictLine2Yr\n-----END FICT KEY-----"


class _Display:
    def __init__(self) -> None:
        self.lines: list[str] = []

    def display(self, msg: str, color: str | None = None, stderr: bool = False) -> None:
        self.lines.append(msg)

    def vvv(self, msg: str) -> None:
        self.lines.append(msg)


def _load():
    try:
        import ansible.plugins.callback  # noqa: F401
    except ImportError:
        base = types.ModuleType("ansible.plugins.callback")

        class CallbackBase:
            def __init__(self) -> None:
                self._display = _Display()

        base.CallbackBase = CallbackBase
        for name in ("ansible", "ansible.plugins"):
            sys.modules.setdefault(name, types.ModuleType(name))
        sys.modules["ansible.plugins.callback"] = base
    spec = importlib.util.spec_from_file_location("afd_events_under_test", CALLBACK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


events = _load()


class AnsibleVaultEncryptedUnicode:
    """Stands in for an older core's vaulted value: decrypted on .data."""

    def __init__(self, plain: str) -> None:
        self._ciphertext = f"$ANSIBLE_VAULT;1.1;AES256\n{abs(hash(plain))}"
        self._plain = plain

    @property
    def data(self) -> str:
        return self._plain


class _Host:
    def __init__(self, name: str) -> None:
        self._name = name

    def get_name(self) -> str:
        return self._name


class _VM:
    def __init__(self, hosts: dict[str, dict], play: dict) -> None:
        self.hosts = hosts
        self.play = play

    def get_vars(self, play=None, host=None, include_hostvars=True):
        return self.hosts[host.get_name()] if host is not None else self.play


class _Play:
    def __init__(self, vm: _VM) -> None:
        self.vars = {"flow_node_id": "n-login"}
        self._vm = vm

    def get_variable_manager(self):
        return self._vm

    def get_name(self) -> str:
        return "[login] Log in"


class _Task:
    def __init__(self, name: str, action: str = "ansible.builtin.fail") -> None:
        self._name = name
        self.action = action

    def get_name(self) -> str:
        return self._name


class _Result:
    def __init__(self, host: _Host, task: _Task, data: dict) -> None:
        self._host = host
        self._task = task
        self._result = data


@pytest.fixture
def run(tmp_path, monkeypatch):
    out = tmp_path / "events.jsonl"
    monkeypatch.setenv("AFD_EVENTS", str(out))
    monkeypatch.delenv("AFD_SECRETS_FILE", raising=False)
    monkeypatch.delenv("AFD_VAULT_FILE", raising=False)
    monkeypatch.delenv("AFD_EXTERNAL_SECRETS_FILE", raising=False)
    cb = events.CallbackModule()
    # A display of the test's own, so what reaches the terminal can be read.
    cb._display = _Display()
    cb._guard_display()
    host = _Host("fw-01")
    vm = _VM(
        {
            "fw-01": {
                "vaulted_login": AnsibleVaultEncryptedUnicode(VAULTED),
                "db_password": DB_PASS,
                "ansible_password": "{{ vaulted_login }}",
                "vault_enabled": "true",
                "api_token": "abc",
                "deploy": {"private_key": KEY},
                "inventory_hostname": "fw-01",
                "ntp_server": "192.0.2.10",
            }
        },
        {"snmp_secret": "Snmp-Fict-Play-63Lp"},
    )
    play = _Play(vm)
    cb.v2_playbook_on_play_start(play)
    task = _Task("[login] check the login")
    cb.v2_runner_on_start(host, task)
    return cb, host, task, out


def _lines(out: Path) -> list[dict]:
    return [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines() if line]


def test_failure_message_and_output_lose_vaulted_and_secret_named_values(run):
    cb, host, task, out = run
    msg = f"bad login {VAULTED} for db {DB_PASS} via 192.0.2.10"
    cb.v2_runner_on_failed(_Result(host, task, {"msg": msg, "stderr": "x" * 1995 + DB_PASS}))
    cb.v2_playbook_on_stats(types.SimpleNamespace(processed={}, custom={}))
    text = out.read_text(encoding="utf-8")
    for secret in (VAULTED, DB_PASS):
        assert secret not in text
    failed = [e for e in _lines(out) if e.get("event") == "result"][0]
    assert failed["msg"] == "bad login ******** for db ******** via 192.0.2.10"
    # Replaced before the cut: no part of a secret is left at the end of the output.
    assert DB_PASS[:5] not in failed["out"]["stderr"]


def test_terminal_lines_lose_them_too(run):
    cb, *_ = run
    display = cb._display
    display.display(f'fatal: [fw-01]: FAILED! => {{"msg": "bad login {VAULTED}"}}')
    display.display(msg=f"play secret Snmp-Fict-Play-63Lp and {json.dumps(KEY)[1:-1]}")
    printed = "\n".join(display.lines)
    assert "bad login ********" in printed
    assert VAULTED not in printed
    assert "Snmp-Fict-Play-63Lp" not in printed
    assert "FictLine1Xq" not in printed


def test_learned_forms_and_limits():
    known = events._Known()
    learner = events._Learner(known)
    learner.variables(
        {
            "db_password": DB_PASS,
            "deploy": {"private_key": KEY},
            "api_token": "abc",
            "vault_enabled": "true",
            "ansible_become_pass": "{{ vault_become }}",
            "hostvars": {"fw-02": {"db_password": "never-walked-1"}},
            "groups": {"flow_secret_ok_hosts": ["sw-edge-01"]},
        }
    )
    assert known.scrub(base64.b64encode(DB_PASS.encode()).decode()) == events.REDACTED
    assert known.scrub("AAAAFictLine1Xq") == events.REDACTED  # a key printed line by line
    assert known.scrub("abc true sw-edge-01 never-walked-1") == "abc true sw-edge-01 never-walked-1"
    assert known.scrub("{{ vault_become }}") == "{{ vault_become }}"


def test_inputs_holding_a_learned_value_are_left_out(run):
    cb, host, _task, out = run
    record = _Task("[login] record inputs", "ansible.builtin.set_fact")
    creds = {"user": "admin", "password": DB_PASS}
    facts = {"afd_inputs": {"user": "admin", "login": f"x{VAULTED}", "creds": creds}}
    cb.v2_runner_on_ok(_Result(host, record, {"ansible_facts": facts}))
    inputs = [e for e in _lines(out) if e.get("event") == "inputs"][0]["inputs"]
    assert inputs["login"] == {"missing": "secret"}
    assert inputs["user"] == {"value": "admin"}
    # A dict keeps its other keys: its secret-looking one loses the (learned) value first.
    assert inputs["creds"] == {"value": {"user": "admin", "password": events.REDACTED}}


def test_a_secret_set_while_the_run_goes_is_masked_after(run):
    cb, host, task, out = run
    cb.v2_runner_on_ok(
        _Result(
            host,
            _Task("[login] set", "ansible.builtin.set_fact"),
            {"ansible_facts": {"session_token": "Tok-Fict-Run-90Ab"}},
        )
    )
    cb.v2_runner_on_failed(_Result(host, task, {"msg": "token Tok-Fict-Run-90Ab refused"}))
    assert "Tok-Fict-Run-90Ab" not in out.read_text(encoding="utf-8")


def test_what_a_server_hands_over_is_masked_in_words_and_values_only(tmp_path, monkeypatch):
    # An environment variable may be an ordinary word, or a host's name.
    out = tmp_path / "events.jsonl"
    handed = tmp_path / "external.json"
    env = "Env-Fict-Value-55Tz"
    handed.write_text(json.dumps([env, "failed", "sw-edge-01", 48151623]), encoding="utf-8")
    monkeypatch.setenv("AFD_EVENTS", str(out))
    monkeypatch.setenv("AFD_EXTERNAL_SECRETS_FILE", str(handed))
    monkeypatch.delenv("AFD_SECRETS_FILE", raising=False)
    monkeypatch.delenv("AFD_VAULT_FILE", raising=False)
    cb = events.CallbackModule()
    cb._display = _Display()
    cb._guard_display()
    host = _Host("sw-edge-01")
    data = {"msg": f"refused {env}", "stdout": base64.b64encode(f"netops:{env}".encode()).decode()}
    cb.v2_runner_on_failed(_Result(host, _Task(f"Send {env}"), data))
    route = _Task("[login] route failed", "ansible.builtin.group_by")
    cb.v2_runner_on_ok(_Result(host, route, {"add_group": "flow_login_failed"}))
    custom = {
        "afd_outputs": {"sw-edge-01": {"seen": env, "pin": 48151623}},
        "afd_carried": {"sw-edge-01": {"seen": env, "code": 7}},
    }
    cb.v2_playbook_on_stats(types.SimpleNamespace(processed={}, custom={"_run": custom}))
    failed, routed, stats = _lines(out)
    assert (failed["event"], failed["status"], failed["host"]) == ("result", "failed", "sw-edge-01")
    assert (failed["msg"], failed["task"]) == ("refused ********", "Send ********")
    assert base64.b64encode(env.encode()).decode()[4:16] not in json.dumps(failed)
    assert (routed["task"], routed["group"]) == ("[login] route failed", "flow_login_failed")
    seen = {"sw-edge-01": {"seen": events.REDACTED, "pin": events.REDACTED}}
    assert stats["custom"]["afd_outputs"] == seen
    # What the next part of the run starts with has it neither as it is nor masked, and says so.
    assert stats["custom"]["afd_carried"] == {"sw-edge-01": {"code": 7}}
    assert stats["custom"]["afd_held"]["carried"] == [["sw-edge-01", "seen"]]
    cb._display.display(f"ok: {env}")
    assert cb._display.lines[-1] == "ok: ********"


def test_a_secret_input_is_masked_in_base64_too(tmp_path, monkeypatch):
    out = tmp_path / "events.jsonl"
    given = tmp_path / "secrets.json"
    pin = "Fict-pin-4471-aa"
    given.write_text(json.dumps({"vpin": pin, "word": "failed"}), encoding="utf-8")
    monkeypatch.setenv("AFD_EVENTS", str(out))
    monkeypatch.setenv("AFD_SECRETS_FILE", str(given))
    monkeypatch.delenv("AFD_VAULT_FILE", raising=False)
    monkeypatch.delenv("AFD_EXTERNAL_SECRETS_FILE", raising=False)
    cb = events.CallbackModule()
    alone = base64.b64encode(pin.encode()).decode()
    text = f"{alone} and {base64.b64encode(f'dana:{pin}'.encode()).decode()}"
    cb.v2_runner_on_failed(_Result(_Host("fw-01"), _Task("Show"), {"msg": text}))
    failed = _lines(out)[0]
    assert failed["status"] == "failed"
    assert failed["msg"].startswith("******** and ")
    left = failed["msg"].split(" and ")[1].split(events.REDACTED)[0]
    assert pin[:4] not in base64.b64decode(left + "=" * (-len(left) % 4)).decode()


def test_a_host_a_step_started_on_is_named_once_per_play(run):
    # AFD-418: a run stopped in a step's first task still knows the host ran there.
    cb, host, task, out = run
    cb.v2_runner_on_start(host, _Task("[login] second task"))
    cb.v2_runner_on_start(_Host("sw-edge-01"), task)
    started = [(e["host"], e["node"]) for e in _lines(out) if e["event"] == "host"]
    assert started == [("fw-01", "n-login"), ("sw-edge-01", "n-login")]


def test_what_a_report_leaves_out_is_said_with_it(run, monkeypatch):
    # AFD-484, AFD-487: "changed: false" is no proof; the event says why.
    cb, host, _task, out = run
    task = _Task("[batch] change", "ansible.builtin.file")
    task.changed_when = [False]
    task.get_vars = lambda: {"flow_node_id": "n-inner"}
    result = _Result(host, task, {"changed": False, "_ansible_no_log": True})
    result._result["_ansible_delegated_vars"] = {"ansible_delegated_host": "sw-edge-01"}
    result._task_fields = {"check_mode": False}
    monkeypatch.setattr(events, "context", types.SimpleNamespace(CLIARGS={"check": True}))
    cb.v2_runner_on_start(host, task)
    cb.v2_runner_on_ok(result)
    started, said = _lines(out)[-2:]
    assert (started["node"], started["step"]) == ("n-login", "n-inner")
    assert said["censored"] is True
    keys = ("step", "changed_when", "real", "on", "changed")
    assert [said[k] for k in keys] == ["n-inner", True, True, "sw-edge-01", False]


def test_a_delegated_task_and_one_that_only_shows_are_said_to_be(run):
    # AFD-509: core 2.19 and 2.20 name the other machine only in the task's fields.
    cb, host, _task, out = run
    stat = _Task("[check] look", "ansible.builtin.stat")
    for fields in ({"delegate_to": "localhost"}, {"delegate_to": "fw-01"}, {"check_mode": True}):
        result = _Result(host, stat, {"changed": False})
        result._task_fields = fields
        cb.v2_runner_on_ok(result)
    said = [(e.get("on"), e.get("shown")) for e in _lines(out)[-3:]]
    assert said == [("localhost", None), (None, None), (None, True)]


class _Inventory:
    def __init__(self, names: list[str]) -> None:
        self.hosts = {n: _Host(n) for n in names}
        for host in self.hosts.values():
            host.address, host.vars = host.get_name(), {}

    def get_host(self, name):
        return self.hosts.get(name)

    def get_hosts(self, ignore_limits=False, ignore_restrictions=False):
        # A play of one host: the others are found only by who asks for all.
        return list(self.hosts.values())[: None if ignore_limits and ignore_restrictions else 1]


def test_where_a_task_worked_is_another_machine_only_when_that_is_certain(run, monkeypatch):
    # AFD-509
    known = {"backup.example.com": ["192.0.2.50"], "edge.example.com": ["192.0.2.11"]}
    asked: list[str] = []

    def look_up(names, _seconds):
        asked.extend(names)
        return {n: (known[n], "22") for n in names if n in known}

    monkeypatch.setattr(events, "_look_up", look_up)
    cb, _host, _task, out = run
    own = {
        "fw-01": {"ansible_host": "192.0.2.11"},
        "fw-02": {"ansible_host": "192.0.2.12", "ansible_port": 22},
        "fw-03": {"ansible_ssh_host": "192.0.2.12"},
        "sw-edge-01": {"ansible_connection": "local"},
        "sw-edge-02": {
            "ansible_connection": "ansible.netcommon.network_cli",
            "ansible_host": "192.0.2.14",
        },
    }

    class Vars(_VM):
        _nonpersistent_fact_cache: dict = {}
        _vars_cache: dict = {}

        def get_vars(self, play=None, host=None, task=None, include_hostvars=True):
            return {**(own.get(host.get_name(), {}) if host else {}), **getattr(task, "given", {})}

    vm = cb._vm = Vars({}, {})
    vm._inventory = _Inventory(list(own))
    cb._places = events._Places(vm, "ssh")
    hosts = vm._inventory.hosts

    def where(host: str, given: dict | None = None, **fields):
        task = _Task("look", "ansible.builtin.stat")
        task.given = given or {}
        task._uuid = object()
        result = _Result(hosts[host], task, {"changed": False})
        result._task_fields = fields
        cb.v2_runner_on_ok(result)
        said = _lines(out)[-1]
        return {k: said[k] for k in ("on", "unsure", "stray", "files") if k in said}

    there = {"on": "localhost"}
    assert where("fw-01") == {}
    assert where("fw-01", connection="local") == there
    assert where("fw-01", {"ansible_connection": "local"}) == there
    assert where("fw-01", {"ansible_connection": "ssh"}, connection="local") == {}
    vm._nonpersistent_fact_cache = {"fw-01": {"ansible_connection": "local"}}
    own["fw-01"]["ansible_connection"] = "local"
    assert where("fw-01") == there
    vm._nonpersistent_fact_cache = {}
    del own["fw-01"]["ansible_connection"]
    # A host that is the controller, and one whose network modules run there.
    assert where("sw-edge-01", connection="local") == {}
    assert where("sw-edge-02") == {"files": True}
    network = {"ansible_connection": "ansible.netcommon.network_cli"}
    said = where("fw-01", {**network, "ansible_host": "{{ x }}"}, delegate_to="fw-02")
    assert said == {"on": "fw-02", "unsure": True, "stray": True, "files": True}
    # The controller is that wherever the play's other variables point.
    assert where("fw-01", {"ansible_host": "{{ x }}", "ansible_connection": "local"}) == there
    # An address is the host that has it; one or a name nobody has may be any host.
    assert where("fw-01", delegate_to="192.0.2.11") == {}
    assert where("fw-01", {"ansible_host": "192.0.2.12"}) == {"on": "fw-02"}
    assert where("fw-01", delegate_to="192.0.2.99") == {"on": "192.0.2.99"}
    assert asked == []
    assert where("fw-01", delegate_to="backup.example.com") == {"on": "backup.example.com"}
    assert where("fw-01", delegate_to="edge.example.com") == {}
    assert where("fw-02", delegate_to="edge.example.com") == {"on": "fw-01"}
    unknown = {"on": "fw.example.com", "unsure": True, "stray": True}
    assert where("fw-01", delegate_to="fw.example.com") == unknown
    assert where("fw-01", delegate_to="{{ item }}") == {"unsure": True, "stray": True}
    # Two names of one machine are said once.
    for name in ("sw-edge-01", "fw-02", "fw-03", "fw-03"):
        cb._link(name)
    same = [e["hosts"] for e in _lines(out) if e["event"] == "same"]
    assert same == [["localhost", "sw-edge-01"], ["fw-02", "fw-03"]]
    # Many devices behind one address: one event each, not one for each pair.
    for n in range(2, 60):
        own[f"nat-{n}"] = {"ansible_host": "192.0.2.30", "ansible_port": n}
        hosts[f"nat-{n}"] = _Host(f"nat-{n}")
        cb._link(f"nat-{n}")
    assert sum(e["event"] == "same" for e in _lines(out)) == 2 + 57


def test_a_lookup_that_hangs_is_cut_and_keeps_its_answers():
    # AFD-509
    assert events._look_up(["127.0.0.1", "no such name"], 20) == {
        "127.0.0.1": [["127.0.0.1"], "22"],
        "no such name": [[], "22"],
    }
    assert events._look_up(["127.0.0.1"], 0.001) == {}


def test_a_loop_says_of_its_items_what_core_2_21_leaves_out(run):
    # AFD-509
    cb, host, _task, out = run
    task = _Task("write", "ansible.builtin.copy")
    task.changed_when = ["false"]
    cb.v2_runner_item_on_ok(_Result(host, task, {"changed": False}))
    task.changed_when = None
    cb.v2_runner_on_ok(_Result(host, task, {"changed": False}))
    assert _lines(out)[-1]["changed_when"] is True


def test_a_failed_item_says_where_it_worked_and_a_sleep_that_it_only_waits(run):
    cb, host, _task, out = run
    shell = _Result(host, _Task("[spread] run", "ansible.builtin.shell"), {"changed": True})
    shell._task_fields = {"delegate_to": "fw-02"}
    cb.v2_runner_item_on_failed(shell)
    said = _lines(out)[-1]
    assert (said["event"], said["status"], said["on"]) == ("item", "failed", "fw-02")
    wait = _Task("wait", "ansible.builtin.wait_for")
    for args in ({"timeout": 1}, {"port": 22}):
        result = _Result(host, wait, {"changed": False})
        result._task_fields = {"args": args}
        cb.v2_runner_on_ok(result)
    assert [e.get("waits") for e in _lines(out)[-2:]] == [True, None]


def test_a_loop_says_which_item_failed_and_why(run):
    # AFD-559
    cb, host, _task, out = run

    def said(*results: dict, **more) -> str:
        data = {"msg": "One or more items failed", "failed": True, "results": list(results)}
        task = _Task("[peers] check")
        task.failed_when = more.get("failed_when")
        cb.v2_runner_on_failed(_Result(host, task, data))
        return _lines(out)[-1]["msg"]

    def item(name: object, msg: str = "", **more) -> dict:
        return {"item": name, "ansible_loop_var": "item", "failed": bool(msg), "msg": msg, **more}

    fine = item("fw-01")
    down = item("fw-02", "peer fw-02 is down")
    assert said(fine, down) == "fw-02: peer fw-02 is down (1 of 2 items failed)"
    # Its label, and its secrets as anywhere.
    peer = {"name": "fw-02", "password": "Fict-Loop-88Qz"}
    told = said(item(peer, f"bad login {VAULTED}"))
    label = '{"name": "fw-02", "password": "********"}'
    assert told == f"{label}: bad login ******** (1 of 1 items failed)"
    assert said(item(peer, "down", _ansible_item_label="fw-02")).startswith("fw-02: down (")
    # Under no_log neither the item nor its message.
    hidden = item("fw-03", "Fict-Loop-88Qz", _ansible_no_log=True)
    assert said(hidden, fine) == "1 of 2 items failed"
    assert said(down, hidden) == "fw-02: peer fw-02 is down (2 of 2 items failed)"
    # Core 2.21 says one by one which items failed, not in the loop's own results.
    task = _Task("[peers] check")
    cb.v2_runner_item_on_ok(_Result(host, task, fine))
    cb.v2_runner_item_on_failed(_Result(host, task, down))
    cb.v2_runner_item_on_skipped(_Result(host, task, {"skipped": True}))
    silent = [{k: v for k, v in i.items() if k != "failed"} for i in (fine, down, fine)]
    whole = _Result(host, task, {"msg": "One or more items failed", "results": silent})
    cb.v2_runner_on_failed(whole)
    assert _lines(out)[-1]["msg"] == "fw-02: peer fw-02 is down (1 of 3 items failed)"
    cb.v2_runner_on_failed(whole)
    assert _lines(out)[-1]["msg"] == "One or more items failed"
    # The first ones, and how many.
    many = said(*[item(f"fw-{i}", "down") for i in range(9)])
    assert many == "fw-0: down; fw-1: down; fw-2: down (9 of 9 items failed)"
    unknown = item("fw-02", "Unknown error", failed_when_result=True)
    assert "fw-02: Its failed_when condition was true: item.rc > 1" in said(
        unknown, failed_when=["item.rc > 1"]
    )


def test_a_task_left_in_the_background_is_going_until_its_end_is_seen(run):
    # AFD-483: its result is only its start, also when no_log hides which job it is.
    cb, host, _task, out = run
    shell = _Task("[batch] change", "ansible.builtin.shell")
    started = {"changed": True, "started": 1, "finished": 0, "ansible_job_id": "j1.2"}
    waited = {"changed": True, "started": 1, "finished": 1, "ansible_job_id": "j1.2"}
    for data in (started, {"changed": True, "censored": "hidden"}, waited):
        result = _Result(host, shell, data)
        result._task_fields = {"async_val": 60, "poll": 0 if data is not waited else 5}
        cb.v2_runner_on_ok(result)
    cb.v2_runner_on_ok(_Result(host, _Task("wait", "ansible.builtin.async_status"), waited))
    said = [(e.get("going"), e.get("ended")) for e in _lines(out)[-4:]]
    assert said == [("j1.2", None), (True, None), (None, None), (None, "j1.2")]


def test_a_task_over_its_timeout_may_still_be_going(run):
    # AFD-513: Ansible gives up on it, the device does not; no_log hides which failure it was.
    cb, host, _task, out = run
    shell = _Task("[batch] change", "ansible.builtin.shell")
    for data in (
        {"failed": True, "timedout": {"period": 3}},
        {"failed": True, "censored": "hidden"},
        {"failed": True, "rc": 1},
    ):
        result = _Result(host, shell, data)
        result._task_fields = {"timeout": 3}
        cb.v2_runner_on_failed(result)
    assert [e.get("going") for e in _lines(out)[-3:]] == [True, True, None]


def test_only_a_task_that_reads_is_said_to_read():
    assert events._reads("ansible.builtin.uri", {"url": "https://example.com"})
    assert not events._reads("ansible.builtin.uri", {"method": "POST"})
    assert events._reads("cisco.ios.ios_command", {"commands": ["show version"]})
    assert events._reads("cisco.ios.ios_command", {"commands": [{"command": "show clock"}]})
    assert events._reads("cisco.ios.ios_command", {"commands": ["show run | include ntp"]})
    assert not events._reads("cisco.ios.ios_command", {"commands": ["show version", "reload"]})
    assert not events._reads("cisco.ios.ios_command", {"commands": ["show version\nreload"]})
    assert not events._reads("cisco.ios.ios_command", {"commands": ["show run | redirect tftp:"]})
    assert not events._reads("ansible.builtin.command", {"cmd": "show version"})


# AFD-494: SNMP communities and the passwords in URLs, in the events and in the debugger.
URL = "https://deploy:Url-Fict-19Kd@git.example.com/net.git"


def test_communities_and_url_passwords_are_learned_and_hidden():
    known = events._Known()
    learner = events._Learner(known)
    learner.variables(
        {
            "snmp_community": "Snmp-Fict-Ro-77",
            "snmp_rw_community": "public",
            "bgp_community": "65000:100",
            "repo": URL,
            "templated": "https://deploy:{{git_password}}@git.example.com/net.git",
        }
    )
    line = "snmp-server community Snmp-Fict-Ro-77; public 65000:100; cloned with Url-Fict-19Kd"
    assert known.scrub(line) == (
        "snmp-server community ********; public 65000:100; cloned with ********"
    )
    # A URL no variable held, as a command printed it.
    empty = events._Known()
    assert empty.scrub(f"origin {URL} (fetch)") == (
        "origin https://deploy:********@git.example.com/net.git (fetch)"
    )
    assert events._hidden({"repo": URL}, empty)
    plain = "https://git.example.com:8443/a@b https://deploy:{{git_password}}@h"
    assert empty.scrub(plain) == plain


def test_the_debugger_hides_them_with_the_reason():
    from afd_lib.mask import Known, Masked, Masker

    masker = Masker(Known())
    shown = masker.mask(
        "", {"snmp_community": "public", "repo": URL, "peer": {"bgp_community": "65000:100"}}
    )
    assert isinstance(shown["snmp_community"], Masked) and shown["snmp_community"].kind == "name"
    assert isinstance(shown["repo"], Masked) and shown["repo"].kind == "url"
    assert shown["peer"] == {"bgp_community": "65000:100"}
    masker.learn({"repo": URL, "api_token": "https://a:Url-Fict-20Le@example.com"})
    assert masker.kind("said", "https://a:Url-Fict-20Le@example.com") == "name"
    assert masker.kind("said", "with Url-Fict-20Le") == "url"
    assert masker.kind("said", "with Url-Fict-19Kd") == "url"
    text, kinds = Masker(Known()).scrub(f"from {URL}")
    assert "Url-Fict" not in text and kinds == {"url"}


def test_the_callback_and_the_debugger_hide_by_the_same_rule():
    from afd_lib import mask

    assert events.SECRET_NAME.pattern == mask.SECRET_NAME.pattern
    assert events.URL_PASSWORD.pattern == mask.URL_PASSWORD.pattern


def _named(tmp_path, monkeypatch, secrets: dict, hosts: list[str]):
    """A run given these secret inputs, over an inventory with these hosts."""
    out = tmp_path / "events.jsonl"
    given = tmp_path / "secrets.json"
    given.write_text(json.dumps(secrets), encoding="utf-8")
    monkeypatch.setenv("AFD_EVENTS", str(out))
    monkeypatch.setenv("AFD_SECRETS_FILE", str(given))
    for name in ("AFD_VAULT_FILE", "AFD_EXTERNAL_SECRETS_FILE"):
        monkeypatch.delenv(name, raising=False)
    cb = events.CallbackModule()
    cb._display = _Display()
    cb._guard_display()
    vm = _VM({h: {"enable_password": "acme"} for h in hosts}, {})
    vm._inventory = types.SimpleNamespace(
        hosts=dict.fromkeys(hosts), groups={"all": None, "cisco_edge": None}
    )
    cb.v2_playbook_on_play_start(_Play(vm))
    return cb, out


def test_hosts_and_groups_of_the_inventory_keep_their_names_whatever_is_secret(
    tmp_path, monkeypatch
):
    # cisco: a secret input; acme: a password among the host's variables.
    hosts = ["cisco-sw1", "acme-sw2"]
    cb, out = _named(tmp_path, monkeypatch, {"key": "cisco"}, hosts)
    for h in hosts:
        cb.v2_runner_on_start(_Host(h), _Task("[apply] Apply"))
    host = _Host("cisco-sw1")
    cb.v2_runner_on_failed(_Result(host, _Task("Apply"), {"msg": "cisco-sw1 refused cisco"}))
    route = _Task("[cisco] route ok", "ansible.builtin.group_by")
    cb.v2_runner_on_ok(_Result(host, route, {"add_group": "flow_cisco_ok_hosts"}))
    cb.v2_runner_on_ok(_Result(host, _Task("own group"), {"add_group": "cisco_edge"}))
    # A host made while the run goes may be built from the secret: its name stays masked.
    made = {"host_name": "made-cisco", "groups": ["cisco_edge", "from_cisco"]}
    cb.v2_runner_on_ok(_Result(host, _Task("add"), {"add_host": made}))
    pause = cb.scrub_event(
        {
            "event": "pause",
            "id": "p-cisco",
            "hosts": hosts,
            "failed": [{"host": "acme-sw2", "msg": "bad acme"}],
        }
    )
    assert pause == {
        "event": "pause",
        "id": "p-cisco",
        "hosts": hosts,
        "failed": [{"host": "acme-sw2", "msg": "bad ********"}],
    }
    custom = {
        "afd_hostsets": {"flow_cisco_waiting": [*hosts, "made-cisco"]},
        "afd_carried": {"cisco-sw1": {"n": 1}, "made-cisco": {"n": 2}},
        "afd_outputs": {"acme-sw2": {"said": "acme"}},
        "afd_gate_empty": False,
    }
    stats = types.SimpleNamespace(
        processed=dict.fromkeys(hosts), custom={"_run": custom}, summarize=lambda _h: {"ok": 1}
    )
    cb.v2_playbook_on_stats(stats)
    got = _lines(out)
    assert [e["host"] for e in got if e["event"] == "host"] == hosts
    failed, routed, own, added = [e for e in got if e["event"] == "result"]
    assert (failed["host"], failed["msg"]) == ("cisco-sw1", "********-sw1 refused ********")
    assert (routed["task"], routed["group"]) == ("[cisco] route ok", "flow_cisco_ok_hosts")
    assert own["group"] == "cisco_edge"
    assert added["added"] == {"host": "made-********", "groups": ["cisco_edge", "from_********"]}
    end = got[-1]
    assert sorted(end["hosts"]) == sorted(hosts)
    assert end["custom"] == {
        "afd_hostsets": {"flow_cisco_waiting": hosts},
        "afd_carried": {"cisco-sw1": {"n": 1}},
        "afd_outputs": {"acme-sw2": {"said": "********"}},
        "afd_gate_empty": False,
        "afd_held": {"carried": [], "stats": [], "hosts": ["made-********"]},
    }


def test_what_is_carried_over_an_approval_is_real_or_left_out(tmp_path, monkeypatch):
    key = "Zq7/fict-Community9"
    cb, out = _named(tmp_path, monkeypatch, {"key": key, "pin": 7, "word": "a"}, ["fw-01"])
    line = f"snmp-server community {key} ro"
    result = {
        "cmd": line,
        "stdout": "enable password ********",
        "changed": True,
        "rc": 7,
        "items": [{"cmd": line, "stdout": "done 17"}, {"stdout": "cat"}],
        "lines": ["ok", line],
        "url": "https://192.0.2.1/?k=Zq7/fict-Community9",
        "slot": "slot 7 up",
        "said": "a",
    }
    custom = {
        "afd_hostsets": {"flow_gate_waiting": ["fw-01"]},
        "afd_carried": {"fw-01": {"build_result": result}},
        "own_stat": {"line": line, "n": 1},
        "own_other": "left as it is ********",
    }
    cb.v2_playbook_on_stats(types.SimpleNamespace(processed={}, custom={"_run": custom}))
    text = out.read_text(encoding="utf-8")
    assert key not in text
    got = _lines(out)[-1]["custom"]
    # Stars that a device printed itself are its own words.
    assert got["afd_carried"]["fw-01"]["build_result"] == {
        "stdout": "enable password ********",
        "changed": True,
        "items": [{"stdout": "done 17"}, {"stdout": "cat"}],
    }
    at = ["fw-01", "build_result"]
    assert sorted(got["afd_held"]["carried"], key=str) == sorted(
        [
            [*at, "cmd"],
            [*at, "rc"],
            [*at, "items", 0, "cmd"],
            [*at, "lines"],
            [*at, "url"],
            [*at, "slot"],
            [*at, "said"],
        ],
        key=str,
    )
    assert got["own_other"] == "left as it is ********"
    assert "own_stat" not in got
    assert got["afd_held"]["stats"] == ["own_stat"]


def test_a_secret_with_a_slash_is_hidden_as_jinja_writes_it_in_a_url():
    known = events._Known()
    known.add("Fict/pass word/9")
    assert known.scrub("https://h/?p=Fict/pass%20word/9") == "https://h/?p=********"
    assert known.scrub("https://h/?p=Fict%2Fpass%20word%2F9") == "https://h/?p=********"
    from afd_lib import mask

    assert "Fict/pass%20word/9" in mask.forms("Fict/pass word/9")


def test_values_that_json_would_change_go_whole_or_are_named(tmp_path, monkeypatch):
    # AFD-560: their YAML (`afd_exact`) goes along, but never one with a secret in it.
    key = "Zq7/fict-Community9"
    cb, out = _named(tmp_path, monkeypatch, {"key": key}, ["fw-01"])
    day = datetime.date(2026, 12, 28)
    custom = {
        "afd_hostsets": {},
        "afd_carried": {
            "fw-01": {
                "vlans": {10: "users"},
                "ports": {443: "https", 8443: key},
                "days": {day: "x"},
                "afd_exact": {
                    "vlans": "{10: users}",
                    "ports": f"{{443: https, 8443: {key}}}",
                    "days": "{2026-12-28: x}",
                },
            }
        },
        "own_map": {443: "https"},
        "own_day": [day],
        "own_text": {"443": "https", "n": [1, 1.5, None, True]},
    }
    cb.v2_playbook_on_stats(types.SimpleNamespace(processed={}, custom={"_run": custom}))
    assert key not in out.read_text(encoding="utf-8")
    got = _lines(out)[-1]["custom"]
    assert got["afd_carried"]["fw-01"] == {
        "vlans": {"10": "users"},
        "days": {"2026-12-28": "x"},
        "afd_exact": {"vlans": "{10: users}", "days": "{2026-12-28: x}"},
    }
    assert got["afd_held"]["carried"] == [["fw-01", "ports"]]
    assert sorted(got["afd_held"]["changed"]) == ["own_day", "own_map"]
