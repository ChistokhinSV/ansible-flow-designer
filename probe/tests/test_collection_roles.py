"""AFD-427: roles of collections are listed by full name, read from the folders (no Ansible)."""

from __future__ import annotations

import json
import os

from afd_probe import catalog

SPECS = {
    "argument_specs": {
        "main": {
            "short_description": "Build the lab",
            "options": {"lab_state": {"type": "str", "required": True}},
        }
    }
}


def _role(base, ns: str, coll: str, role: str, version: str | None = "1.2.0", specs=False):
    coll_dir = base / "ansible_collections" / ns / coll
    role_dir = coll_dir / "roles" / role
    (role_dir / "tasks").mkdir(parents=True)
    (role_dir / "tasks" / "main.yml").write_text("- ansible.builtin.debug: {}\n")
    if version:
        manifest = {"collection_info": {"version": version}}
        (coll_dir / "MANIFEST.json").write_text(json.dumps(manifest))
    if specs:
        (role_dir / "meta").mkdir()
        (role_dir / "meta" / "argument_specs.yml").write_text("# read by the stub below\n")
    return role_dir


def test_collection_roles_by_full_name_first_path_wins(tmp_path, monkeypatch):
    root = tmp_path / "repo"
    inside = root / "collections"
    outside = tmp_path / "site"
    _role(inside, "acme", "network", "lab", specs=True)
    _role(inside, "acme", "network", "backup")
    # The same collection further down the path is hidden whole, as Ansible hides it.
    _role(outside, "acme", "network", "old", version="0.9.0")
    far = _role(outside, "acme", "tools", "report", version=None)
    # A folder without tasks is no role.
    (outside / "ansible_collections" / "acme" / "tools" / "roles" / "empty").mkdir()
    monkeypatch.setattr(catalog, "_collection_bases", lambda _root: [str(inside), str(outside)])
    monkeypatch.setattr(catalog, "_load_yaml", lambda path: SPECS if "argument" in path else None)

    roles = {r["name"]: r for r in catalog.collection_roles(str(root))}

    assert sorted(roles) == ["acme.network.backup", "acme.network.lab", "acme.tools.report"]
    lab = roles["acme.network.lab"]
    assert lab["collection"] == "acme.network"
    assert lab["version"] == "1.2.0"
    assert lab["path"] == "collections/ansible_collections/acme/network/roles/lab"
    assert lab["tasks"] == ["main"]
    assert lab["entry_points"]["main"]["options"]["lab_state"]["required"] is True
    assert roles["acme.network.backup"]["entry_points"] == {}
    # Outside the repository: the full path, and no version when the collection states none.
    report = roles["acme.tools.report"]
    assert report["path"] == str(far).replace("\\", "/")
    assert "version" not in report


def test_a_role_without_a_spec_offers_its_defaults(tmp_path, monkeypatch):
    """AFD-432: type from the value, the comment above as the description, no secret default."""
    role = tmp_path / "roles" / "worker"
    (role / "tasks").mkdir(parents=True)
    (role / "tasks" / "main.yml").write_text("- ansible.builtin.debug: {}\n")
    (role / "defaults").mkdir()
    (role / "defaults" / "main.yml").write_text(
        "# The image the worker runs.\n"
        "# Pinned by tag.\n"
        "worker_image: registry.example.com/afs:1.4\n"
        "\n"
        "# Left over from above? No: a blank line ends a comment.\n"
        "\n"
        "worker_slots: 4\n"
        "worker_registration_token: abc\n"
        "worker_tags:\n"
        "  - lab\n"
    )
    (role / "vars").mkdir()
    (role / "vars" / "main.yml").write_text("worker_unit: afs-worker\n")
    values = {
        "defaults": {
            "worker_image": "registry.example.com/afs:1.4",
            "worker_slots": 4,
            "worker_registration_token": "abc",
            "worker_tags": ["lab"],
        },
        "vars": {"worker_unit": "afs-worker"},
    }
    monkeypatch.setattr(
        catalog,
        "_load_yaml",
        lambda path: values.get(os.path.basename(os.path.dirname(path))),
    )

    entry = catalog._role_entry(str(role), "worker", "roles/worker")

    assert entry["defaults"] == {
        "worker_image": {
            "type": "str",
            "description": "The image the worker runs. Pinned by tag.",
            "default": "registry.example.com/afs:1.4",
        },
        "worker_slots": {"type": "int", "description": "", "default": 4},
        "worker_registration_token": {"type": "str", "description": "", "no_log": True},
        "worker_tags": {"type": "list", "description": "", "default": ["lab"]},
    }
    assert entry["vars"] == ["worker_unit"]
