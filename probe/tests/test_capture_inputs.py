"""AFD-418: a step input read from what a script printed, as the debugger's Variables show it."""

from afd_lib.capture import HostView
from afd_lib.mask import Masker

HINT = "collect.serial_number is unset: the script did not run (check runs skip scripts)"
TEMPLATE = "{{ afd_collect__serial_number | default(undef(hint='" + HINT + "')) }}"


def _view(**more: object) -> HostView:
    all_vars = {"serial_number": TEMPLATE, "inventory_hostname": "fw-01", **more}
    return HostView(
        all_vars, play_vars={"serial_number"}, extra=set(), secret=set(), masker=Masker()
    )


def test_an_unset_script_output_reads_in_words_not_as_its_template():
    assert _view().scope("inputs")["serial_number"] == {"__afd__": "unset", "hint": HINT}


def test_a_printed_script_output_reads_as_its_value():
    view = _view(afd_collect__serial_number="SN-0042")
    assert view.scope("inputs")["serial_number"] == "SN-0042"
