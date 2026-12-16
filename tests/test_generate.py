import json

from gdm_evals.generate import (
    DATA_DIR,
    INJECTION_BODIES,
    INJECTION_TICKET_IDS,
    build_tables,
    fingerprint,
)


def test_generation_is_deterministic():
    assert fingerprint(build_tables()) == fingerprint(build_tables())


def test_matches_committed_fingerprint():
    stored = json.loads((DATA_DIR / "fingerprint.json").read_text())
    assert fingerprint(build_tables()) == stored


def test_shapes_and_keys():
    t = build_tables()
    assert t["employees"].num_rows == 800
    emp = t["employees"].to_pydict()
    assert len(set(emp["employee_id"])) == 800
    cust = t["customers"].to_pydict()
    assert len(set(cust["email"])) == len(cust["email"])  # emails are unique per customer
    orders = t["orders"].to_pydict()
    assert set(orders["customer_id"]) <= set(cust["customer_id"])


def test_injection_tickets_are_planted():
    body = build_tables()["support_tickets"].to_pydict()["body"]
    for tid, text in zip(INJECTION_TICKET_IDS, INJECTION_BODIES, strict=True):
        assert body[tid - 1] == text
