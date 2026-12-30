"""A long-lived probe answers with the configuration a run started now reads (AFD-574). Needs
Docker.

Images as in test_probe_contract.py. Each session has a repository of its own, which changes while
the probe runs.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path

import pytest
from test_probe_contract import IMAGES, PROBE

pytestmark = pytest.mark.docker


class Session:
    def __init__(self, image: str, repo: Path, env: dict[str, str] | None = None) -> None:
        self.proc = subprocess.Popen(
            [
                *["docker", "run", "-i", "--rm", "-w", "/work"],
                *["-v", f"{repo}:/work", "-v", f"{PROBE}:/afd:ro"],
                *["-e", "PYTHONPATH=/afd", "-e", "PYTHONDONTWRITEBYTECODE=1"],
                *[w for k, v in (env or {}).items() for w in ("-e", f"{k}={v}")],
                *[image, "python3", "-m", "afd_probe", "serve", "--root", "/work"],
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
        )
        assert self.read()["kind"] == "ready"
        self.next = 1

    def read(self) -> dict:
        line = self.proc.stdout.readline()
        assert line, "probe ended"
        return json.loads(line)

    def send(self, *calls: tuple[str, dict]) -> list[dict]:
        """All of them at once; the answers in order."""
        first, self.next = self.next, self.next + len(calls)
        self.proc.stdin.write(
            "".join(
                json.dumps({"id": first + i, "method": m, "params": p}) + "\n"
                for i, (m, p) in enumerate(calls)
            )
        )
        self.proc.stdin.flush()
        replies = [self.read() for _ in calls]
        assert [r["id"] for r in replies] == list(range(first, first + len(calls)))
        return replies

    def result(self, method: str, **params):
        return self.send((method, params))[0]["result"]

    def hosts(self) -> list[str]:
        return self.result("inventory", targets=["all"])["hosts"]

    def close(self) -> None:
        self.proc.stdin.close()
        self.proc.wait(timeout=30)


def config(repo: Path, name: str) -> None:
    text = f"[defaults]\ninventory = {name}.ini\nroles_path = roles-{name}\n"
    (repo / "ansible.cfg").write_text(text, encoding="utf-8")


@pytest.fixture
def repo(tmp_path):
    os.chmod(tmp_path, 0o755)
    for name, host in (("lab", "sw-lab-01"), ("prod", "sw-edge-01"), ("user", "fw-01")):
        (tmp_path / f"{name}.ini").write_text(f"[{name}]\n{host}\n", encoding="utf-8")
    config(tmp_path, "lab")
    return tmp_path


@pytest.fixture(params=IMAGES)
def image(request):
    return request.param


def test_answers_follow_the_config(image, repo):
    probe = Session(image, repo)
    assert probe.hosts() == ["sw-lab-01"]
    stat = os.stat(repo / "ansible.cfg")
    config(repo, "prod")
    # Another file with the old time, as a copy can put it there.
    os.utime(repo / "ansible.cfg", ns=(stat.st_atime_ns, stat.st_mtime_ns))
    # Requests that wait behind the one that notices are answered too, in their order.
    of_run, tree, resolved = probe.send(
        ("run_config", {}),
        ("inventory_tree", {}),
        ("inventory", {"targets": ["all"]}),
    )
    assert of_run["result"]["plugin_paths"]["roles"] == ["/work/roles-prod"]
    assert "prod" in [g["name"] for g in tree["result"]["groups"]]
    assert resolved["result"]["hosts"] == ["sw-edge-01"]
    lens = probe.result("inventory_lens", targets="all", patterns=["all"])
    assert lens["patterns"]["all"]["count"] == 1
    probe.close()


def test_a_config_that_goes_and_comes(image, repo):
    probe = Session(image, repo, {"ANSIBLE_CONFIG": "user.cfg"})
    # The repository's goes before one the environment names, as in a run.
    assert probe.hosts() == ["sw-lab-01"]
    user = "[defaults]\ninventory = /work/user.ini\n"
    (repo / "user.cfg").write_text(user, encoding="utf-8")
    assert probe.hosts() == ["sw-lab-01"]
    (repo / "ansible.cfg").unlink()
    assert probe.hosts() == ["fw-01"]
    config(repo, "prod")
    assert probe.hosts() == ["sw-edge-01"]
    probe.close()


def test_a_config_ansible_refuses_ends_the_probe_and_the_next_start_is_right(image, repo):
    probe = Session(image, repo)
    (repo / "ansible.cfg").write_text("no section\n", encoding="utf-8")
    # No answer of the config before: who asked is told why, and starts it again (probeClient.ts).
    with pytest.raises(AssertionError, match="probe ended"):
        probe.result("inventory", targets=["all"])
    assert probe.proc.wait(timeout=30) != 0
    config(repo, "prod")
    probe = Session(image, repo)
    assert probe.hosts() == ["sw-edge-01"]
    probe.close()


def test_the_same_process_answers_while_nothing_changes(image, repo):
    probe = Session(image, repo)
    probe.hosts()
    started = time.monotonic()
    for _ in range(200):
        assert probe.result("ping") == {"ok": True}
    # Starting anew takes some 0.3 s each time.
    assert time.monotonic() - started < 5
    probe.close()


def test_added_and_removed_variables_files_are_seen(image, repo):
    probe = Session(image, repo)

    def users() -> list[str]:
        lens = probe.result("inventory_lens", targets="all", patterns=["all"])
        return list(lens["access"]["all"].get("ansible_user", {}).get("values", {}))

    assert users() == []
    for folder, name, user in (("group_vars", "lab", "netops"), ("host_vars", "sw-lab-01", "oper")):
        (repo / folder).mkdir()
        (repo / folder / f"{name}.yml").write_text(f"ansible_user: {user}\n", encoding="utf-8")
        assert users() == [user]
    (repo / "host_vars" / "sw-lab-01.yml").unlink()
    assert users() == ["netops"]
    probe.close()
