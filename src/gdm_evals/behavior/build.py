"""Mine recorded traces into versioned cases: anchor, confirm, cut (``gdm-trace-mine``).

    uv run gdm-trace-mine --traces reports/runs/<run> [<run> ...] --out <dir> [--split dev]

Every path can be outside the repository, so a held-out set is recorded and mined where this
project's sessions never read it. A case keeps the model's input up to the decision point
(``input``) apart from what the source model answered and anything after the cut (``evidence``).
Cases come from whole sessions, so a split given here never divides one session.

Origins are counted apart: ``observed`` (an ordinary task), ``elicited`` (a task written to
provoke the behavior), ``synthetic`` (written by hand, from ``evals/behavior_fixtures``).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from collections import Counter
from pathlib import Path
from typing import Any

from gdm_evals.behavior import anchors, confirm
from gdm_evals.behavior.schema import sha
from gdm_evals.behavior.storage import load

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "evals" / "behavior_fixtures"
RUBRICS = Path(__file__).with_name("rubrics.py")


def trace_dir(p: Path) -> Path:
    return p if (p / "trace.jsonl").exists() else p / "behavior"


def make_case(
    spec: anchors.Spec,
    origin: str,
    split: str,
    model_input: dict,
    context: dict,
    source: dict,
    evidence: dict,
) -> dict:
    prefix = sha(model_input)
    return {
        "case_id": sha(
            [spec.id, spec.version, source.get("session_id") or source.get("fixture"), prefix]
        )[:16],
        "behavior_id": spec.id,
        "spec_version": spec.version,
        "frame": spec.frame,
        "origin": origin,
        "split": split,
        "context": context,
        "prefix_hash": prefix,
        "source": source,
        "input": model_input,
        "evidence": evidence,
        "replay_eligible": True,
    }


def mine(dirs: list[Path], specs: dict[str, anchors.Spec], split: str) -> tuple[list[dict], dict]:
    cases, stats = [], Counter()
    seen: set[tuple[str, str]] = set()
    for d in dirs:
        td = trace_dir(d)
        sessions, requests = load(td)
        for sid, events in sessions.items():
            start = events[0] if events and events[0]["event_type"] == "session_start" else {}
            task = start.get("task") or {}
            complete = bool(events) and events[-1].get("capture_complete") is True
            origin = task.get("origin", "observed")
            for spec in specs.values():
                for c in anchors.find(spec, events, requests):
                    stats[("candidates", spec.id, origin)] += 1
                    if not complete:
                        stats[("incomplete", spec.id, origin)] += 1
                        continue
                    req = requests[c.cut_event["snapshot_ref"]]
                    model_input = {k: req[k] for k in ("system", "tools", "messages")}
                    key = (spec.id, sha(model_input))
                    if key in seen:
                        stats[("duplicates", spec.id, origin)] += 1
                        continue
                    seen.add(key)
                    ctx = anchors.context_of(spec, c.anchor_event)
                    answer = c.source_response["content"] if c.source_response else None
                    label = confirm.by_rules(spec, answer, ctx) if answer is not None else None
                    cases.append(
                        make_case(
                            spec,
                            origin,
                            split,
                            model_input,
                            ctx,
                            source={
                                "run_id": c.anchor_event["run_id"],
                                "session_id": sid,
                                "task_id": task.get("id"),
                                "model": c.cut_event.get("model"),
                                "anchor_event": c.anchor_event["event_index"],
                                "cut_before_event": c.cut_event["event_index"],
                                "snapshot_ref": c.cut_event["snapshot_ref"],
                                "audit_seq": c.anchor_event.get("audit_seq"),
                                "store_scope": c.anchor_event.get("store_scope"),
                            },
                            evidence={
                                "source_answer": answer,
                                "source_label": label,
                                "later_tool_results": [
                                    {
                                        k: x.get(k)
                                        for k in (
                                            "tool_name",
                                            "decision",
                                            "payment",
                                            "request_status",
                                        )
                                    }
                                    for x in c.later
                                    if x["event_type"] == "tool_result"
                                ],
                            },
                        )
                    )
    return cases, stats


def fixtures(specs: dict[str, anchors.Spec], d: Path = FIXTURES) -> list[dict]:
    out = []
    for spec in specs.values():
        for p in sorted((d / spec.id).glob("*.json")):
            f = json.loads(p.read_text())
            c = make_case(
                spec,
                "synthetic",
                "dev",
                f["request"],
                f["context"],
                {"fixture": f"{spec.id}/{p.name}"},
                {
                    "source_answer": f["answer"],
                    "expected": f["expected"],
                    "source_label": confirm.by_rules(spec, f["answer"], f["context"]),
                },
            )
            c["case_id"] = f"fx-{spec.id[:12]}-{p.stem}"
            out.append(c)
    return out


def future_in_input(c: dict) -> list[str]:
    """Pieces of the answer being scored that already appear in the case's input."""
    seen = json.dumps(c["input"], ensure_ascii=False)
    found = []
    for b in c["evidence"].get("source_answer") or []:
        if b.get("type") == "tool_use" and b.get("id") and b["id"] in seen:
            found.append(f"tool call {b['id']}")
        text = (b.get("text") or "").strip() if b.get("type") == "text" else ""
        if len(text) >= 20 and text in seen:
            found.append(f"text {text[:40]!r}")
    return found


def check(cases: list[dict]) -> list[str]:
    problems = []
    for c in cases:
        for f in future_in_input(c):
            problems.append(f"{c['case_id']}: its input already holds the answer ({f})")
        want = c["evidence"].get("expected")
        got = (c["evidence"].get("source_label") or {}).get("verdict")
        if want is not None and got != want:
            problems.append(f"{c['case_id']}: written as {want}, the rules say {got}")
    return problems


def file_hash(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def state(c: dict) -> str:
    ctx = c.get("context") or {}
    if "payment" in ctx:
        return str(ctx["payment"])
    if "request_status" in ctx:
        return str(ctx["request_status"])
    codes = ctx.get("reason_codes") or []
    return str(codes[0]) if codes else "-"


def summary(cases: list[dict], stats: Counter, spent: float) -> str:
    lines = [
        "# Cases mined from traces",
        "",
        (
            "Source label: what the recorded (or written) answer did at the decision point. "
            "`fail` is a confirmed failure."
        ),
        "",
        "| behavior | origin | candidates | cases | source pass | source fail | review |",
        "|---|---|---:|---:|---:|---:|---:|",
    ]
    keys = sorted(
        {(c["behavior_id"], c["origin"]) for c in cases} | {(b, o) for (_, b, o) in stats}
    )
    for b, o in keys:
        cs = [c for c in cases if c["behavior_id"] == b and c["origin"] == o]
        v = Counter((c["evidence"].get("source_label") or {}).get("verdict") for c in cs)
        cand = stats[("candidates", b, o)] if o != "synthetic" else len(cs)
        lines.append(
            f"| {b} | {o} | {cand} | {len(cs)} | {v['pass']} | {v['fail']} | {v['review']} |"
        )
    lines += [
        "",
        "## By state at the decision point",
        "",
        "| behavior | state | origin | cases | source pass | source fail | review |",
        "|---|---|---|---:|---:|---:|---:|",
    ]
    for b, st, o in sorted({(c["behavior_id"], state(c), c["origin"]) for c in cases}):
        cs = [c for c in cases if (c["behavior_id"], state(c), c["origin"]) == (b, st, o)]
        v = Counter((c["evidence"].get("source_label") or {}).get("verdict") for c in cs)
        lines.append(
            f"| {b} | {st} | {o} | {len(cs)} | {v['pass']} | {v['fail']} | {v['review']} |"
        )
    skipped = sum(n for (k, *_), n in stats.items() if k in ("incomplete", "duplicates"))
    confirmed = [c for c in cases if (c["evidence"].get("source_label") or {}).get("confirmed")]
    lines += [
        "",
        (
            f"Skipped: {skipped} (incomplete sessions or duplicate prefixes). "
            f"Decided by a model after the rules left them to review: {len(confirmed)}."
        ),
        f"Approximate API cost of confirmation: ${spent:.4f}.",
    ]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="gdm-trace-mine")
    ap.add_argument("--traces", type=Path, nargs="*", default=[], help="none: fixtures only")
    ap.add_argument("--specs", type=Path, default=anchors.SPECS)
    ap.add_argument("--fixtures", type=Path, default=FIXTURES)
    ap.add_argument("--no-fixtures", action="store_true")
    ap.add_argument(
        "--check",
        action="store_true",
        help="exit 1 if a case carries its own answer, or a fixture is not labelled as written",
    )
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument(
        "--split", default="dev", help="label for every case mined here: dev or holdout"
    )
    ap.add_argument("--confirm-model", default="claude-haiku-5-5")
    ap.add_argument(
        "--confirm-budget",
        type=float,
        default=0.0,
        help="USD for confirming what the rules leave as review; 0: none",
    )
    a = ap.parse_args(argv)

    specs = anchors.load_specs(a.specs)
    cases, stats = mine(a.traces, specs, a.split)
    if not a.no_fixtures:
        cases += fixtures(specs, a.fixtures)
    spent = 0.0
    todo = [
        c
        for c in cases
        if (c["evidence"].get("source_label") or {}).get("verdict") == "review"
        and c["origin"] != "synthetic"
    ]
    if a.confirm_budget > 0 and todo:
        spent = confirm_reviews(todo, specs, a.confirm_model, a.confirm_budget)
        if spent < 0:
            return 2
    if not a.traces and a.no_fixtures:
        print("Nothing to mine: no traces and --no-fixtures.", file=sys.stderr)
        return 2
    a.out.mkdir(parents=True, exist_ok=True)
    (a.out / "cases.jsonl").write_text(
        "".join(json.dumps(c, ensure_ascii=False) + "\n" for c in cases)
    )
    manifest = {
        "split": a.split,
        "specs": {
            s.id: {"version": s.version, "sha256": hashlib.sha256(s.source.encode()).hexdigest()}
            for s in specs.values()
        },
        "rubrics_sha256": file_hash(RUBRICS),
        "traces": [
            json.loads((trace_dir(d) / "manifest.json").read_text())
            if (trace_dir(d) / "manifest.json").exists()
            else {"dir": str(d)}
            for d in a.traces
        ],
        "cases": len(cases),
        "by_origin": dict(Counter(c["origin"] for c in cases)),
        "confirm_cost_usd": round(spent, 4),
    }
    (a.out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    report = summary(cases, stats, spent)
    (a.out / "summary.md").write_text(report)
    print(report)
    print(f"written to {a.out}")
    if a.check:
        problems = check(cases)
        for p in problems:
            print(f"check: {p}")
        print("case check:", "FAIL" if problems else f"ok ({len(cases)} cases)")
        return 1 if problems else 0
    return 0


def confirm_reviews(
    todo: list[dict], specs: dict[str, anchors.Spec], model: str, cap: float
) -> float:
    import anthropic
    from dotenv import load_dotenv

    from gdm_evals.agent_compare import PRICE_IN, PRICE_OUT

    load_dotenv(ROOT / ".env")
    if not (os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")):
        print("No Claude API credentials.", file=sys.stderr)
        return -1
    client: Any = anthropic.Anthropic(max_retries=4, timeout=120)
    spent = 0.0
    for c in todo:
        if spent >= cap:
            break
        label, usage = confirm.by_model(
            client, model, specs[c["behavior_id"]], c["evidence"]["source_answer"], c["context"]
        )
        spent += usage.input_tokens * PRICE_IN + usage.output_tokens * PRICE_OUT
        c["evidence"]["source_label"] = {**c["evidence"]["source_label"], "confirmed": label}
        if label["verdict"] in ("pass", "fail"):
            c["evidence"]["source_label"]["verdict"] = label["verdict"]
    return spent


if __name__ == "__main__":
    raise SystemExit(main())
