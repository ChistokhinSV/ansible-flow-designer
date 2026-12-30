"""The afd_inventory callback on real Ansible: an inventory that was not read to its end starts
nothing, one that is only untidy runs as before. Needs Docker (images as the contract tests).
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

PROBE = Path(__file__).resolve().parents[1]
IMAGES = os.environ.get(
    "AFD_PROBE_IMAGES", "ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21"
).split(",")

pytestmark = pytest.mark.docker

YAML = "all:\n  hosts:\n    sw-edge-01:\n    {second}:\n    sw-edge-03:\n"
GOOD = YAML.format(second="sw-lab-[01:02]")
TYPO = YAML.format(second="sw-lab-[01-02]")
PLAY = """- hosts: all
  gather_facts: false
  connection: local
  tasks:
    - ansible.builtin.meta: noop
    - ansible.builtin.debug: {msg: "ran here"}
"""
RANGE = "host range must be begin:end or begin:end:step"


def run(image: str, files: dict[str, str], wanted: list[str] | None = None):
    """The run's exit code, how many hosts ran, and what the callback said of the inventory."""
    folder = Path(tempfile.mkdtemp(prefix="afd-inventory-"))
    folder.chmod(0o777)
    try:
        for name, text in {**files, "play.yml": PLAY, "wanted.json": json.dumps(wanted or [])}.items():
            path = folder / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8", newline="\n")
        cmd = ["docker", "run", "--rm", "-v", f"{folder}:/work", "-v", f"{PROBE}:/afd:ro"]
        for name, value in {
            "ANSIBLE_CALLBACK_PLUGINS": "/afd/callback_plugins",
            "ANSIBLE_CALLBACKS_ENABLED": "afd_events,afd_inventory",
            "AFD_EVENTS": "/tmp/events.jsonl",
            "AFD_WANTED": "/work/wanted.json",
            "PYTHONDONTWRITEBYTECODE": "1",
        }.items():
            cmd += ["-e", f"{name}={value}"]
        script = (
            "ansible-playbook -i inv play.yml; rc=$?; echo; "
            "echo EVENTS; grep '\"inventory\"' /tmp/events.jsonl; exit $rc"
        )
        proc = subprocess.run(
            [*cmd, "-w", "/work", image, "sh", "-c", script],
            capture_output=True,
            text=True,
            timeout=180,
            check=False,
        )
        output, _, events = proc.stdout.partition("EVENTS\n")
        said = [json.loads(line) for line in events.splitlines() if line.startswith("{")]
        return proc.returncode, output.count("ran here"), said[0] if said else {}, output
    finally:
        shutil.rmtree(folder, ignore_errors=True)


@pytest.mark.parametrize("image", IMAGES)
def test_a_file_cut_short_starts_nothing(image: str) -> None:
    rc, ran, said, output = run(image, {"inv/hosts.yml": TYPO, "inv/more.ini": "sw-edge-09\n"})
    assert (rc, ran) == (4, 0)
    assert said["unread"] == [{"file": "inv/hosts.yml", "reason": RANGE, "folder": True}]
    assert "give it an ending Ansible skips, such as .bak" in output
    # The way out the message names is one.
    rc, ran, said, _ = run(image, {"inv/hosts.yml.bak": TYPO, "inv/more.ini": "sw-edge-09\n"})
    assert (rc, ran, said) == (0, 1, {})
    assert "Not started: Ansible could not read the inventory inv/hosts.yml to its end" in output


@pytest.mark.parametrize("image", IMAGES)
def test_papers_beside_an_inventory_and_an_empty_group_are_no_reason(image: str) -> None:
    rc, ran, said, _ = run(
        image,
        {
            "inv/hosts.yml": GOOD,
            "inv/more.ini": "[spare]\n[core]\ncore-01\n",
            "inv/README.md": "# Hosts\n\nEdge: see hosts.yml\n",
            "inv/requirements.yml": "- name: netops.common\n",
        },
        ["core-01", "spare", "sw-lab-01", "core", "localhost"],
    )
    assert (rc, ran, said) == (0, 5, {})


@pytest.mark.parametrize("image", IMAGES)
def test_a_template_or_a_tool_beside_an_inventory_is_no_reason(image: str) -> None:
    rc, ran, said, _ = run(
        image,
        {
            "inv/hosts.yml": GOOD,
            "inv/hosts.tmpl": "{{ name }}:\n  hosts: {\n",
            "inv/notes": "Ask the night shift: before a change, [after] it too\n",
        },
    )
    assert (rc, ran, said) == (0, 4, {})
    # A flat list with a mistake is one all the same, and why is said in words.
    rc, ran, said, _ = run(image, {"inv/hosts.yml": GOOD, "inv/edge": "sw-edge-07 ; spare\nsw-edge-08\n", "inv/edge.tmpl": "sw-edge-09 rack 3\n"})
    assert (rc, ran) == (4, 0)
    assert said["unread"][0]["reason"].endswith("after a host only # starts a comment, not ;")


@pytest.mark.parametrize("image", IMAGES)
def test_names_the_inventory_lacks_are_said(image: str) -> None:
    rc, ran, said, _ = run(image, {"inv": GOOD}, ["sw-edge-01", "sw-edge-9", "core 01", "sw-*"])
    assert (rc, ran) == (0, 4)
    assert said["missing"] == ["sw-edge-9", "core 01"]


@pytest.mark.parametrize("image", IMAGES)
def test_a_lone_pattern_is_no_name_and_its_names_are(image: str) -> None:
    for wanted, missing in {
        "sw-edge-01:sw-edge-03": None,
        "all:!sw-edge-01": None,
        "all:!ghost": None,
        "sw-edge-01:ghost": ["ghost"],
        "ghost": ["ghost"],
    }.items():
        assert run(image, {"inv": GOOD}, [wanted])[2].get("missing") == missing, wanted
    # Among others Ansible reads it as one name, and takes no host for it.
    said = run(image, {"inv": GOOD}, ["sw-edge-01:sw-edge-03", "sw-lab-01"])[2]
    assert said["missing"] == ["sw-edge-01:sw-edge-03"]
