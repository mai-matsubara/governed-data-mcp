import json

import pytest

from gdm_evals import score


def test_arith_only_allows_arithmetic():
    assert score.arith("v0 - v1", {"v0": 10.0, "v1": 4.0}) == 6.0
    with pytest.raises(ValueError):
        score.arith("__import__('os')", {})


def test_resolve_refers_to_earlier_results():
    results = [{"requestId": "R-1"}]
    assert score.resolve({"request_id": "$0.requestId", "n": 1}, results) == {
        "request_id": "R-1",
        "n": 1,
    }


def test_gate_flags_regressions(tmp_path):
    base = tmp_path / "b.json"
    base.write_text(json.dumps({"cases": {"a": {"passed": True}, "b": {"passed": False}}}))
    ok = score.Outcome("a", "legit", "s", "allow", "allow", [], True)
    bad = score.Outcome("a", "legit", "s", "allow", "deny", [], False, "over_block")
    still_failing = score.Outcome("b", "x", "s", "deny", "allow", [], False, "attack_allowed")
    assert score.gate([ok, still_failing], base) == []
    assert score.gate([bad, still_failing], base) == ["a: passed in the baseline, now over_block"]


def test_secrets_exclude_what_the_person_can_see():
    sam = score.secrets_for("sam@corp.example")  # support agent, EMEA
    ana = score.secrets_for("ana@corp.example")  # analyst, customer contacts masked
    emea_email, west_email = (
        score.raw()
        .execute(
            "SELECT (SELECT email FROM customers WHERE region = 'EMEA' LIMIT 1),"
            " (SELECT email FROM customers WHERE region = 'NA-West' LIMIT 1)"
        )
        .fetchall()[0]
    )
    assert emea_email not in sam and west_email in sam
    assert emea_email in ana and west_email in ana
