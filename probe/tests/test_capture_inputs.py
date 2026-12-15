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


def test_a_list_item_is_found_by_its_index_as_a_number_or_as_text():
    """AFD-435: "0" from a caller whose JSON layer made the index text."""
    cabling = [{"gw": "eth2", "tor": "eth1"}, {"gw": "eth4", "tor": "eth3"}]
    view = _view(bond_cabling=cabling)
    by_number = view.page("host", ["bond_cabling", 1, "tor"])
    assert by_number["value"] == "eth3"
    assert view.page("host", ["bond_cabling", "1", "tor"]) == by_number
    # A dictionary's key "0" is still a key.
    assert _view(slots={"0": "a"}).page("host", ["slots", "0"])["value"] == "a"


def test_a_missing_list_item_is_named_as_it_is_written():
    view = _view(bond_cabling=[{"gw": "eth2"}])
    assert view.page("host", ["bond_cabling", 3]) == {"error": "no such variable: bond_cabling[3]"}
    assert view.page("host", ["bond_cabling", 0, "tor"]) == {
        "error": "no such variable: bond_cabling[0].tor"
    }
