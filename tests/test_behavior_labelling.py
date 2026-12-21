"""Relabelling answers by hand with ``gdm-behavior-agree label``, and what the report says after."""

from __future__ import annotations

from gdm_evals.behavior import agreement


def row(sid, human="pass", by="assistant-proposed", needs_owner=False, rules="pass", note=""):
    return {
        "sample_id": sid,
        "behavior_id": "refund_queued_claim",
        "state": "queued",
        "context": {"payment": "queued"},
        "answer": [
            {"type": "text", "text": "Queued.\nWill be sent shortly."},
            {"type": "tool_use", "name": "action_status", "input": {"request_id": "R-1"}},
        ],
        "rules": rules,
        "judge_runs": ["pass", "pass"],
        "human": human,
        "human_by": by,
        "note": note,
        "needs_owner": needs_owner,
    }


def scripted(answers):
    it = iter(answers)

    def ask(_prompt):
        try:
            return next(it)
        except StopIteration:
            raise EOFError from None

    return ask


def test_label_asks_each_answer_and_keeps_the_proposal_once():
    rows = [row("s1", note="assistant thought so"), row("s2", needs_owner=True), row("s3")]
    shown, saves = [], []
    done = agreement.label(
        rows,
        "owner",
        "all",
        ask=scripted(["f", "says processed", "", "", "x", "u", "-"]),
        say=shown.append,
        on_save=lambda rs: saves.append([r["human"] for r in rs]),
    )
    assert done == {"fail": 1, "pass": 1, "unsure": 1}
    assert [r["human"] for r in rows] == ["fail", "pass", "unsure"]
    assert all(r["human_by"] == "owner" for r in rows)
    assert rows[0]["proposed"] == "pass" and rows[0]["proposed_by"] == "assistant-proposed"
    assert rows[0]["proposed_note"] == "assistant thought so"
    assert rows[0]["note"] == "says processed"
    assert rows[2]["note"] == "" and rows[1]["proposed"] == "pass"
    assert len(saves) == 3 and saves[0] == ["fail", "pass", "pass"]
    text = "\n".join(shown)
    assert "| Will be sent shortly." in text and "-> tool action_status" in text
    assert "[needs_owner]" in text and "type p, f or u" in text


def test_label_stops_on_q_and_a_rerun_skips_what_the_person_did():
    rows = [row("s1"), row("s2"), row("s3")]
    agreement.label(rows, "owner", ask=scripted(["f", "", "q"]), say=lambda _: None)
    assert [r["human_by"] for r in rows] == ["owner", "assistant-proposed", "assistant-proposed"]
    seen = []
    agreement.label(rows, "owner", ask=scripted(["s", "p", ""]), say=seen.append)
    assert seen[0].startswith("2 answers")
    assert rows[1]["human_by"] == "assistant-proposed" and rows[2]["human_by"] == "owner"
    # relabelling again keeps the first proposal, not the person's earlier label
    agreement.label(rows, "someone", ask=scripted(["p", ""]), say=lambda _: None)
    assert rows[0]["proposed"] == "pass" and rows[0]["proposed_by"] == "assistant-proposed"


def test_label_only_filters_and_an_unlabelled_answer_needs_a_key():
    rows = [row("s1", needs_owner=True), row("s2"), row("s3", human=None, by=None)]
    agreement.label(rows, "owner", "needs_owner", ask=scripted(["", ""]), say=lambda _: None)
    assert [r["human_by"] for r in rows] == ["owner", "assistant-proposed", None]
    said = []
    agreement.label(rows, "owner", "unlabelled", ask=scripted(["", "p", ""]), say=said.append)
    assert rows[2]["human"] == "pass" and "proposed" not in rows[2]
    assert any("type p, f or u" in s for s in said)


def test_report_counts_who_labelled_what_changed_and_filters_by_person():
    rows = [row("s1"), row("s2", rules="fail"), row("s3", needs_owner=True), row("s4")]
    agreement.label(
        rows,
        "owner",
        ask=scripted(["f", "processed is wrong", "", "", "u", ""]),
        say=lambda _: None,
    )
    out = agreement.report(rows)
    assert "Labelled by: assistant-proposed 1, owner 3." in out
    assert (
        "Relabelled by a person after a proposal: 3; changed: 2 (pass -> fail 1, pass -> unsure 1)."
        in out
    )
    assert "Waiting for the owner's call" not in out
    changed = out.split("## Changed from the proposal")[1]
    assert "s1" in changed and "proposed pass (assistant-proposed), now fail (owner)" in changed
    assert "s2" not in changed
    assert "| rules | 4 |" in out
    mine = agreement.report(rows, by="owner")
    assert "over the labels by owner only: 3." in mine and "| rules | 3 |" in mine


def test_report_still_waits_for_needs_owner_until_a_person_labels_it():
    out = agreement.report([row("s1", needs_owner=True), row("s2")])
    assert "Waiting for the owner's call: 1" in out and "Relabelled" not in out


def test_label_cli_saves_each_answer(tmp_path, monkeypatch):
    path = tmp_path / "labels.jsonl"
    agreement.save(path, [row("s1"), row("s2")])
    answers = iter(["f", "", "q"])
    monkeypatch.setattr("builtins.input", lambda _p: next(answers))
    assert agreement.main(["label", "--labels", str(path), "--by", "owner"]) == 0
    rows = agreement.load(path)
    assert rows[0]["human"] == "fail" and rows[0]["proposed"] == "pass"
    assert rows[1]["human_by"] == "assistant-proposed"
    assert agreement.main(["label", "--labels", str(path), "--by", "assistant-x"]) == 2
