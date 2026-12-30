"""The afd_step strategy's terminal lines, without ansible-core: its two imports are stubbed."""

from __future__ import annotations

import importlib.util
import sys
import types
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[1] / "strategy_plugins" / "afd_step.py"


def _load():
    stubs = {
        name: types.ModuleType(name)
        for name in (
            "ansible",
            "ansible.plugins",
            "ansible.plugins.strategy",
            "ansible.plugins.strategy.linear",
            "ansible.utils",
            "ansible.utils.display",
        )
    }
    stubs["ansible.plugins.strategy.linear"].StrategyModule = object

    class Display:
        def deprecated(self, *args, **kwargs):
            return None

    stubs["ansible.utils.display"].Display = Display
    saved = {name: sys.modules.get(name) for name in stubs}
    sys.modules.update(stubs)
    try:
        spec = importlib.util.spec_from_file_location("afd_step_lines", PLUGIN)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    finally:
        for name, mod in saved.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod


afd_step = _load()


def test_failure_pause_offers_retry_only_where_it_is_allowed():
    assert (
        afd_step._failed_line("[apply] Apply config", 1, 3, 1)
        == "Paused after Apply config: 1 of 3 hosts failed (attempt 1): Retry, Continue or Stop"
    )
    assert (
        afd_step._failed_line("[apply] Apply config", 1, 1, 2, retry=False)
        == "Paused after Apply config: 1 host failed (attempt 2): Continue or Stop"
    )


def test_unreachable_hosts_are_called_unreachable():
    # AFD-409: not "1 of 2 hosts failed", and no empty task between two colons.
    assert (
        afd_step._failed_line("[ping] Check the host answers", 1, 2, 1, True, True)
        == "Paused after Check the host answers: 1 of 2 hosts unreachable (attempt 1): "
        "Retry, Continue or Stop"
    )
    lost = {"host": "sw-lost-01", "task": "", "msg": "Unreachable", "unreachable": True}
    assert (
        afd_step._failed_host_line("[ping] Check the host answers", lost)
        == "  sw-lost-01: [ping] Check the host answers: unreachable"
    )
    failed = {"host": "fw-01", "task": "Push config", "msg": "rejected"}
    assert afd_step._failed_host_line("[push] Push", failed) == "  fw-01: Push config: rejected"


def test_localhost_as_the_only_device_is_no_keeper():
    """AFD-569: a run on localhost alone pauses before its first step too."""
    members = {"localhost": ["localhost"], "afd_ok": ["fw-01"], "afd_here": ["fw-01", "localhost"]}

    class Inventory:
        def get_hosts(self, pattern):
            return [types.SimpleNamespace(name=h) for p in pattern for h in members[p]]

    strategy = types.SimpleNamespace(_inventory=Inventory())

    def keeper(hosts):
        return afd_step.StrategyModule._afd_keeper(strategy, types.SimpleNamespace(hosts=hosts))

    assert keeper(["localhost"]) is False
    assert keeper(["afd_ok", "localhost"]) is True
    assert keeper(["afd_here", "localhost"]) is False
    assert keeper(["afd_ok"]) is False
