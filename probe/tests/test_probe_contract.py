"""Contract tests: the real probe inside each Ansible image (ADR-0005). Needs Docker.

Images come from AFD_PROBE_IMAGES (comma-separated), default the three stand-in EEs.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
PROBE = REPO / "probe"
IMAGES = os.environ.get(
    "AFD_PROBE_IMAGES", "ps-probe-env:2.19,ps-probe-env:2.20,ps-probe-env:2.21"
).split(",")

pytestmark = pytest.mark.docker


class Session:
    def __init__(self, image: str) -> None:
        # The catalog cache is the one writable mount, as in the extension (M5).
        self.cache = Path(tempfile.mkdtemp(prefix="afd-cache-"))
        self.proc = subprocess.Popen(
            [
                "docker",
                "run",
                "-i",
                "--rm",
                "-v",
                f"{REPO}:/work:ro",
                "-v",
                f"{PROBE}:/afd:ro",
                "-v",
                f"{self.cache}:/afd-cache",
                "-e",
                "ANSIBLE_ROLES_PATH=/work/probe/tests/fixtures/roles:/work/test/fixtures/drift/roles",
                "-e",
                "PYTHONPATH=/afd",
                "-e",
                "PYTHONDONTWRITEBYTECODE=1",
                "-w",
                "/work",
                image,
                "python3",
                "-m",
                "afd_probe",
                "serve",
                "--root",
                "/work",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
        )
        self.ready = self._read()
        self.next = 1

    def _read(self) -> dict:
        assert self.proc.stdout is not None
        line = self.proc.stdout.readline()
        assert line, "probe ended"
        return json.loads(line)

    def call(self, method: str, **params) -> dict:
        assert self.proc.stdin is not None
        req = {"id": self.next, "method": method, "params": params}
        self.next += 1
        self.proc.stdin.write(json.dumps(req) + "\n")
        self.proc.stdin.flush()
        reply = self._read()
        assert reply["id"] == req["id"]
        return reply

    def close(self) -> None:
        if self.proc.stdin:
            self.proc.stdin.close()
        self.proc.wait(timeout=30)
        shutil.rmtree(self.cache, ignore_errors=True)


@pytest.fixture(scope="module", params=IMAGES)
def probe(request):
    session = Session(request.param)
    yield session
    session.close()


def test_ready_line_names_versions(probe):
    assert probe.ready["kind"] == "ready"
    assert probe.ready["ansible_core"].startswith("2.")
    assert probe.ready["root"] == "/work"


def test_unknown_method_and_bad_params_keep_the_session(probe):
    assert probe.call("nope")["error"]["type"] == "LookupError"
    assert "error" in probe.call("inventory", bogus=1)
    assert probe.call("ping")["result"] == {"ok": True}


def test_inventory_resolves_targets_and_flags(probe):
    inv = "test/fixtures/engine/content/inventory.ini"
    result = probe.call("inventory", inventory=inv, targets=["sw-edge-01", "h07", "sw-ghost-09"])[
        "result"
    ]
    assert result["count"] == 2
    assert result["hosts"] == ["sw-edge-01", "h07"]
    assert result["unknown"] == ["sw-ghost-09"]
    # edge_switches has edge as a child (AFD-14 override targets in the engine inventory).
    assert result["groups"] == {"edge": 1, "edge_switches": 1, "lab": 1}
    assert result["prod_groups"] == []
    assert result["vault"] is False


def test_inventory_tree_lists_groups_hosts_and_children(probe):
    inv = "test/fixtures/engine/content/inventory.ini"
    result = probe.call("inventory_tree", inventory=inv)["result"]
    groups = {g["name"]: g for g in result["groups"]}
    assert result["total"] == 15
    assert groups["edge"]["hosts"] == ["sw-edge-01", "sw-edge-02", "sw-edge-03", "sw-edge-04"]
    # A parent group lists its children, not their hosts; its count has them all.
    assert groups["edge_switches"]["hosts"] == []
    assert groups["edge_switches"]["children"] == ["edge"]
    assert groups["edge_switches"]["count"] == 4
    assert "lab" in groups["all"]["children"]


def test_inventory_reads_a_devices_list_name_by_name(probe):
    """AFD-564: a device "core 01" is one name, never group core and 01."""
    inv = "probe/tests/fixtures/blank/inventory.yml"

    def ask(targets, **more):
        return probe.call("inventory", inventory=inv, targets=targets, **more)["result"]

    assert ask(["core 01"], names=True)["hosts"] == ["core 01"]
    assert ask(["core 02"], names=True)["hosts"] == []
    assert ask(["core 02"], names=True)["unknown"] == ["core 02"]
    assert ask(["!odd"], names=True)["misread"] == ["!odd"]
    # A pattern of a play's hosts keeps Ansible's own reading.
    assert ask(["core 01"])["hosts"] == ["sw-core-01", "sw-core-02"]


def test_inventory_has_a_group_without_hosts(probe):
    """AFS-569: such a group is no unknown name, nor is a pattern of such groups."""
    inv = "probe/tests/fixtures/blank/inventory.yml"
    targets = ["core 01", "spare", "parent", "spa*", "core:!core", "ghost", "x*"]
    result = probe.call("inventory", inventory=inv, targets=targets, names=True)["result"]
    assert result["hosts"] == ["core 01"]
    assert result["empty"] == ["spare", "parent", "spa*"]
    # Between commas Ansible does not cut a name at its colons.
    assert result["unknown"] == ["core:!core", "ghost", "x*"]
    for alone, there in (("core:!core", True), ("core:&spare", True), ("core:&ghost", False)):
        got = probe.call("inventory", inventory=inv, targets=[alone])["result"]
        assert (got["empty"], got["unknown"]) == (([alone], []) if there else ([], [alone]))


def test_inventory_says_when_the_same_hosts_are_reached_another_way(probe):
    """AFD-584: what a person agreed to is compared with this before the run starts."""
    book = probe.cache / "book"
    for name in ("one", "two"):
        (probe.cache / name).mkdir()
        (probe.cache / name / "hosts.yml").write_text(
            "site: {hosts: {sw-edge-01: {ansible_host: '{{ mgmt }}', mgmt: 192.0.2.1, mtu: 1500}}}"
        )
    inv = probe.cache / "one"

    def reach(folder: str = "one") -> dict[str, str]:
        reply = probe.call(
            "inventory",
            inventory=f"/afd-cache/{folder}",
            targets=["sw-edge-01"],
            beside=["/afd-cache/book"],
        )
        return reply["result"]["reach"]

    before = reach()
    # A cache written while the inventory is read, and variables of other hosts, are no change.
    (inv / "cache.json").write_text("{}")
    (inv / "host_vars").mkdir()
    (inv / "host_vars" / "sw-edge-02.yml").write_text("ansible_user: lee")
    assert reach() == before
    seen = [before]
    text = (inv / "hosts.yml").read_text()
    (inv / "hosts.yml").write_text(text.replace("192.0.2.1", "192.0.2.2"))
    assert reach() not in seen
    seen.append(reach())
    (inv / "group_vars").mkdir()
    (inv / "group_vars" / "site.yml").write_text("ansible_user: lee")
    assert reach() not in seen
    seen.append(reach())
    (book / "group_vars").mkdir(parents=True)
    (book / "group_vars" / "all.yml").write_text("ansible_port: 2222")
    assert reach() not in seen
    seen.append(reach())
    # An address another host has; a key file that is new at each read leaves the first as it is.
    two = probe.cache / "two" / "hosts.yml"
    text = (
        "site: {hosts: {sw-edge-01: {ansible_host: \"{{ hostvars['gw-01'].mgmt }}\","
        " ansible_private_key_file: /tmp/a}, gw-01: {mgmt: 192.0.2.9}}}"
    )
    two.write_text(text)
    where = reach("two")
    two.write_text(text.replace("/tmp/a", "/tmp/b"))
    now = reach("two")
    assert {k for k in now if now[k] != where[k]} == {"ansible_private_key_file"}
    where = now
    text = text.replace("/tmp/a", "/tmp/b")
    two.write_text(text.replace("192.0.2.9", "192.0.2.8"))
    assert reach("two") != where
    # The address written in a variable file, from what the inventory says.
    two.write_text("site: {hosts: {sw-edge-01: {oob: 192.0.2.1}}}")
    (probe.cache / "two" / "group_vars").mkdir()
    (probe.cache / "two" / "group_vars" / "site.yml").write_text(
        "---\nntp: 192.0.2.7\nansible_host: >-\n  {{ oob }}\n"
    )
    where = reach("two")
    assert reach("two") == where
    two.write_text("site: {hosts: {sw-edge-01: {oob: 192.0.2.2}}}")
    assert reach("two") != where
    # The same in one line, by way of another host's own file; a host nobody names does not count.
    (probe.cache / "two" / "host_vars").mkdir()
    (probe.cache / "two" / "host_vars" / "gw-01.yml").write_text("mgmt: '{{ oob }}'\n")
    (probe.cache / "two" / "group_vars" / "site.yml").write_text(
        '{"ntp": 1, "ansible_host": "{{ hostvars[\'gw-01\'].mgmt }}"}'
    )
    text = (
        "all: {children: {site: {hosts: {sw-edge-01: }}, more: {hosts:"
        " {gw-01: {oob: 192.0.2.9}, gw-02: {oob: 192.0.2.7}}}}}"
    )
    two.write_text(text)
    where = reach("two")
    two.write_text(text.replace("192.0.2.7", "192.0.2.6"))
    assert reach("two") == where
    two.write_text(text.replace("192.0.2.9", "192.0.2.8"))
    assert reach("two") != where
    # A name put together in the template can be any host.
    (probe.cache / "two" / "group_vars" / "site.yml").write_text(
        "ansible_host: \"{{ hostvars['gw-' ~ rack].passive_ip }}\""
    )
    text = text.replace("oob", "passive_ip")
    two.write_text(text)
    where = reach("two")
    two.write_text(text.replace("192.0.2.9", "192.0.2.8"))
    assert reach("two") != where


def test_inventory_notices_another_ssh_config_or_looked_up_address(probe):
    """AFD-592: an address in a file that is neither the inventory nor its variables."""
    inv = probe.cache / "inv"
    (inv / "group_vars").mkdir(parents=True)
    (inv / "hosts.yml").write_text("site: {hosts: {sw-edge-01: }}")

    def reach() -> dict[str, str]:
        reply = probe.call("inventory", inventory="/afd-cache/inv", targets=["site"], beside=[])
        return reply["result"]["reach"]

    variables = inv / "group_vars" / "site.yml"
    variables.write_text("ansible_ssh_common_args: -F /afd-cache/inv/ssh.cfg")
    (inv / "ssh.cfg").write_text("Include /afd-cache/inv/more/*.cfg")
    (inv / "more").mkdir()
    (inv / "more" / "a.cfg").write_text("Host sw-edge-01\n  HostName 192.0.2.1")
    before = reach()
    assert reach() == before
    (inv / "more" / "a.cfg").write_text("Host sw-edge-01\n  HostName 192.0.2.2")
    assert reach() != before

    variables.write_text(
        "ansible_host: \"{{ lookup('csvfile', inventory_hostname, file='addr.csv', col=1) }}\""
    )
    (inv / "addr.csv").write_text("sw-edge-01,192.0.2.1")
    before = reach()
    assert reach() == before
    (inv / "addr.csv").write_text("sw-edge-01,192.0.2.2")
    assert reach() != before


def test_inventory_detects_production_and_vault(probe):
    inv = "probe/tests/fixtures/prod/inventory.ini"
    result = probe.call("inventory", inventory=inv, targets=["core-prd-01", "lab-sw-01"])["result"]
    assert result["prod_groups"] == ["dc_prod"]
    assert result["prod_hosts"] == ["core-prd-01"]
    assert result["vault"] is True


def test_inventory_vault_counts_only_the_targeted_hosts(probe):
    """AFD-402: dc_prod's vaulted value does not make a run on lab-sw-01 need the password."""
    inv = "probe/tests/fixtures/prod/inventory.ini"
    result = probe.call("inventory", inventory=inv, targets=["lab-sw-01"])["result"]
    assert result["count"] == 1
    assert result["vault"] is False
    assert probe.call("inventory", inventory=inv, targets=["dc_prod"])["result"]["vault"] is True


def test_syntax_check_accepts_generated_examples(probe):
    for playbook in (
        "examples/generated/edge-baseline.yml",
        "examples/generated/os-upgrade-edge.yml",
    ):
        result = probe.call(
            "syntax_check", playbook=playbook, extra_vars={"devices": ["localhost"]}
        )["result"]
        assert result["ok"], result["output"]


def test_syntax_check_reports_origin(probe):
    result = probe.call("syntax_check", playbook="probe/tests/fixtures/broken.yml")["result"]
    assert result["ok"] is False
    first = result["errors"][0]
    assert first["path"].endswith("probe/tests/fixtures/broken.yml")
    assert first["line"] == 4


def test_catalog_dumps_into_the_cache_once(probe):
    first = probe.call("catalog", cache="/afd-cache", jobs=2, only=["ansible.builtin"])["result"]
    builtin = next(c for c in first["collections"] if c["name"] == "ansible.builtin")
    assert builtin["version"] == probe.ready["ansible_core"]
    assert builtin["dumped"] is True and "error" not in builtin
    data = json.loads((probe.cache / builtin["file"]).read_text(encoding="utf-8"))
    assert data["format"] == 1
    ping = next(p for p in data["plugins"] if p["fqcn"] == "ansible.builtin.ping")
    assert ping["type"] == "module" and ping["short_description"]
    assert ping["attributes"]["check_mode"]["support"] == "full"
    assert any(p["type"] == "keyword" and p["fqcn"] == "until" for p in data["plugins"])
    # Short names of the old builtin modules redirect into collections (resolver, 07 2).
    assert data["routing"]["module"]["ios_config"]["redirect"] == "cisco.ios.ios_config"
    again = probe.call("catalog", cache="/afd-cache", jobs=2, only=["ansible.builtin"])["result"]
    assert again["dumped"] == 0


def test_roles_read_argument_specs(probe):
    roles = probe.call("roles")["result"]
    role = next(r for r in roles if r["name"] == "edge_report")
    assert role["tasks"] == ["main", "verify"]
    main = role["entry_points"]["main"]
    assert main["short_description"] == "Report the edge baseline of a site"
    assert main["options"]["site"]["required"] is True
    assert main["options"]["site"]["type"] == "str"
    assert "verify" in role["entry_points"]


DRIFT = "test/fixtures/drift"


def test_compile_matches_generated_plays_to_nodes(probe):
    generated = f"{DRIFT}/flows/edge-drift/generated/edge-drift.yml"
    result = probe.call("compile", playbooks=[generated, "missing.yml"])["result"]
    book, missing = result["playbooks"]
    assert missing["error"] == "not found"
    tags = {t for p in book["plays"] for t in p["tags"] if t.startswith("node_")}
    # Top level, the imported subflow level, and the bound playbook's own play.
    for node in ("05", "11", "12", "02"):
        assert f"node_01JCR6N00000000000000000{node}" in tags
    validate = next(p for p in book["plays"] if p["name"].startswith("[validate]"))
    assert validate["origin"]["path"] == generated
    assert isinstance(validate["origin"]["line"], int)
    precheck = next(p for p in book["plays"] if p["name"] == "Pre-checks")
    assert precheck["origin"]["path"] == f"{DRIFT}/playbooks/precheck.yml"
    assert [t["action"] for t in precheck["tasks"]] == [
        "ansible.builtin.ping",
        "ansible.builtin.debug",
    ]
    # Role bindings are dynamic in generated code: compile lists the include, not its tasks.
    assert any(t["dynamic"] for t in validate["tasks"])


def test_compile_expands_roles_and_skips_the_spec_check(probe):
    roles = [
        {"name": "netops_validate"},
        {"name": "push_baseline", "tasks_from": "ntp"},
        {"name": "push_baseline"},
        {"name": "not_a_role"},
    ]
    validate, ntp, whole, nope = probe.call("compile", roles=roles)["result"]["roles"]
    real = [t for t in validate["tasks"] if not t["auto"]]
    assert [t["action"] for t in real] == ["ansible.builtin.command"]
    assert real[0]["register"] == ["diff_report"]
    assert real[0]["origin"]["path"] == f"{DRIFT}/roles/netops_validate/tasks/main.yml"
    assert any(
        t["action"].endswith("validate_argument_spec") for t in validate["tasks"] if t["auto"]
    )
    assert [t["name"] for t in ntp["tasks"]] == ["Push NTP servers"]
    assert [t["dynamic"] for t in whole["tasks"]] == [True, True, True]
    assert "not_a_role" in nope["error"] and nope["tasks"] == []


def test_inventory_lens_counts_patterns_and_never_decrypts(probe):
    """M8 Inventory and Access lenses: counts, hosts outside the targets, origins, vault names."""
    inv = "test/fixtures/lens/inventory/hosts.yml"
    patterns = ["edge_switches", "core_spines", "edge_switches,core_spines", "all", "ghost_group"]
    raw = probe.call("inventory_lens", inventory=inv, targets="edge_switches", patterns=patterns)
    r = raw["result"]
    assert r["total"] == 9
    assert r["patterns"]["edge_switches"] == {"count": 6, "outside": 0, "sample": []}
    assert r["patterns"]["core_spines"]["count"] == 2
    assert r["patterns"]["core_spines"]["outside"] == 2
    assert r["patterns"]["edge_switches,core_spines"]["count"] == 8
    assert (r["patterns"]["all"]["count"], r["patterns"]["all"]["outside"]) == (9, 3)
    assert len(r["patterns"]["all"]["sample"]) == 3
    assert r["patterns"]["ghost_group"]["count"] == 0
    assert r["scope"]["count"] == 9
    assert r["scope"]["groups"] == {"core_spines": 2, "dc_prod": 2, "edge_switches": 6}
    assert r["prod_groups"] == ["dc_prod"]
    spines = r["access"]["core_spines"]
    assert spines["ansible_user"]["values"] == {"spine-admin": 2}
    assert spines["ansible_user"]["origins"] == [
        "test/fixtures/lens/inventory/group_vars/core_spines.yml:2"
    ]
    assert spines["ansible_become"]["values"] == {"true": 2}
    assert r["access"]["edge_switches"]["ansible_user"]["values"] == {"netops": 6}
    assert r["vaulted"] == {
        "spine_enable_secret": "test/fixtures/lens/inventory/group_vars/core_spines.yml:3"
    }
    # The vaulted value is never read: neither the plaintext nor the ciphertext comes back.
    text = json.dumps(raw)
    assert "fictional" not in text
    assert "$ANSIBLE_VAULT" not in text
    assert r["dynamic"] == []
