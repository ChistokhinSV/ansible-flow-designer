"""AFD-516: which hosts of a run the afd_events callback says are, or may be, one machine.

Runs without Ansible: the inventory is stood in for, and so is the lookup of names.
"""

from __future__ import annotations

import json
import socket
import subprocess
import sys
import types

import pytest
from test_events_masking import events as afd


class _Host:
    def __init__(self, name: str, variables: dict) -> None:
        self.name = self.address = name
        self.vars = variables

    def get_name(self) -> str:
        return self.name


class _Vm:
    """A variable manager that knows the inventory's variables only."""

    def __init__(self, hosts: dict[str, dict]) -> None:
        self._nonpersistent_fact_cache: dict = {}
        self._vars_cache: dict = {}
        by_name = {n: _Host(n, v) for n, v in hosts.items()}
        self._inventory = types.SimpleNamespace(
            hosts=by_name, get_host=by_name.get, get_hosts=lambda **_: list(by_name.values())
        )

    def get_vars(self, host=None, **_) -> dict:
        return dict(host.vars) if host else {}


@pytest.fixture
def linked(tmp_path, monkeypatch):
    """What the callback says of the run's hosts, linked in order; `names`: what a lookup finds."""

    def run(hosts: dict[str, dict], names: dict[str, tuple[list[str], str]], then=None):
        out = tmp_path / "events.jsonl"
        monkeypatch.setenv("AFD_EVENTS", str(out))
        asked: list[list[str]] = []

        def look_up(wanted: list[str], _seconds: float) -> dict:
            asked.append(wanted)
            return {n: names[n] for n in wanted if n in names}

        monkeypatch.setattr(afd, "_look_up", look_up)
        callback = afd.CallbackModule()
        vm = _Vm(hosts)
        callback._places = afd._Places(vm, "ssh")
        for name in hosts:
            callback._link(name)
        if then:
            then(callback, vm)
        callback._out.close()
        said = [json.loads(line) for line in out.read_text("utf-8").splitlines()]
        return [{k: v for k, v in e.items() if k != "ts"} for e in said], asked

    return run


def at(address: str, **more) -> dict:
    return {"ansible_host": address, **more}


LOCAL = {"ansible_connection": "local"}


def test_controller_by_its_own_address():
    assert afd._is_mine("127.0.1.1")
    assert afd._is_mine("::1")
    assert not afd._is_mine("192.0.2.1")


def test_controller_by_its_own_name(linked, monkeypatch):
    monkeypatch.setattr(socket, "gethostname", lambda: "Ctl-01")
    said, _ = linked({"fw-01": LOCAL, "ctl-01": {}, "fw-03": at("192.0.2.13")}, {})
    assert said == [
        {"event": "alike", "hosts": ["ctl-01", "fw-01"]},
        {"event": "same", "hosts": ["fw-01", "ctl-01"], "here": True},
    ]


def test_a_forwarded_port_of_the_controller_is_another_machine(linked):
    said, _ = linked({"fw-01": LOCAL, "fw-02": at("127.0.0.1", ansible_port=2222)}, {})
    assert said == []


def test_hosts_managed_from_the_controller_are_no_second_names(linked):
    said, _ = linked({"fw-01": LOCAL, "fw-02": LOCAL}, {})
    assert said == [{"event": "same", "hosts": ["fw-01", "fw-02"], "here": True}]


def test_a_name_and_an_address_the_name_first(linked):
    names = {"edge.example.com": (["192.0.2.11"], "22")}
    said, _ = linked({"fw-01": at("edge.example.com"), "fw-02": at("192.0.2.11")}, names)
    assert said == [{"event": "same", "hosts": ["fw-01", "fw-02"]}]


def test_one_of_several_addresses_may_be_it(linked):
    names = {"edge.example.com": (["192.0.2.11", "192.0.2.12"], "22")}
    said, _ = linked({"fw-01": at("192.0.2.11"), "fw-02": at("edge.example.com")}, names)
    assert said == [
        {"event": "same", "hosts": ["fw-01", "fw-02"], "maybe": True},
        {"event": "alike", "hosts": ["fw-01", "fw-02"]},
    ]


def test_ports_of_the_ssh_configuration_tell_machines_apart(linked):
    names = {"box-1": (["127.0.0.1"], "2222"), "box-2": (["127.0.0.1"], "2200")}
    said, _ = linked({"box-1": {}, "box-2": {}, "fw-03": LOCAL}, names)
    assert said == [{"event": "same", "hosts": ["box-1", "box-2"], "maybe": True}]


def test_a_name_without_an_answer_may_be_any_host_and_all_are_asked_at_once(linked):
    hosts = {"fw-01": at("192.0.2.11"), "fw-02": at("edge-a"), "fw-03": at("edge-b")}
    said, asked = linked(hosts, {})
    assert said == [{"event": "blind", "host": "fw-02"}, {"event": "blind", "host": "fw-03"}]
    assert asked == [["edge-a", "edge-b"]]


def test_a_container_is_known_by_its_id(linked):
    docker = {"ansible_connection": "community.docker.docker"}
    assert linked({"web-1": docker, "web-2": docker}, {})[0] == []


def test_a_host_that_cannot_be_read_may_be_any(linked):
    class Broken(dict):
        def keys(self):
            raise RuntimeError("no variables")

    said, _ = linked({"fw-01": at("192.0.2.11"), "fw-02": Broken(a=1)}, {})
    assert said == [{"event": "blind", "host": "fw-02"}]


@pytest.mark.parametrize("result", ["plain", "loop", "hidden"])
def test_a_host_moved_by_add_host(linked, result):
    added = {"add_host": {"host_name": "fw-02"}}
    data = {"plain": added, "loop": {"results": [added]}, "hidden": {"censored": "x"}}[result]

    def move(callback, vm):
        vm._inventory.hosts["fw-02"].vars = at("192.0.2.11")
        callback._places.forget()
        callback._moved(data)

    said, _ = linked({"fw-01": at("192.0.2.11"), "fw-02": at("192.0.2.12")}, {}, move)
    assert said == [{"event": "same", "hosts": ["fw-01", "fw-02"]}]


def test_an_add_host_that_moves_nothing_says_nothing(linked):
    def again(callback, _vm):
        callback._places.forget()
        callback._moved({"add_host": {"host_name": "fw-02"}})

    said, _ = linked({"fw-01": at("192.0.2.11"), "fw-02": at("192.0.2.12")}, {}, again)
    assert said == []


def test_the_look_up_reads_the_ssh_configuration(tmp_path):
    """The lookup's own program, with ssh stood in for: its address, its port, a jump host."""
    stub = f"""
import subprocess, sys, types
said = {{
    "edge": b"hostname 192.0.2.11\\nport 2222\\nproxycommand none\\n",
    "inner": b"hostname 127.0.0.1\\nport 22\\nproxyjump bastion\\n",
}}
subprocess.run = lambda argv, **_: types.SimpleNamespace(stdout=said[argv[-1]])
exec({afd.LOOK_UP!r})
"""
    done = subprocess.run(
        [sys.executable, "-I", "-c", stub],
        input=json.dumps(["edge", "inner"]).encode(),
        capture_output=True,
        timeout=30,
        check=True,
    )
    found = dict(json.loads(line) for line in done.stdout.decode().splitlines())
    assert found == {"edge": [["192.0.2.11"], "2222"], "inner": [[], "22"]}
