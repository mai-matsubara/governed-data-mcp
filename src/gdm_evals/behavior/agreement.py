"""How far the rules and the judge agree with people (``gdm-behavior-agree``).

    # 1. draw a sample of next-turn answers to label (stratified by behavior and by who decided)
    uv run gdm-behavior-agree sample --results <run>/results.jsonl [...] --n 48 --out labels.jsonl
    # 2. fill in "human" in labels.jsonl: pass, fail or unsure, and a note, one answer at a time
    uv run gdm-behavior-agree label --labels labels.jsonl --by owner [--only needs_owner]
    # 3. judge every sampled answer (--judge-reps times, to see whether it agrees with itself)
    uv run --extra agent gdm-behavior-agree judge --labels labels.jsonl --reps 3 --budget 0.05
    # 4. report (--by owner: agreement over that person's labels only)
    uv run gdm-behavior-agree report --labels labels.jsonl [--by owner] --out agreement.md

A label line keeps who set it (``human_by``), so a label proposed by an assistant and not yet
checked by a person can be told apart from a person's. When a person relabels an answer, the
label that was there first is kept as ``proposed`` (with ``proposed_by`` and ``proposed_note``),
so the report can say how many proposals the person changed.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import sys
from collections import Counter, defaultdict
from collections.abc import Callable
from pathlib import Path

from gdm_evals.behavior import anchors, judges

LABELS = ("pass", "fail", "unsure")


def load(path: Path) -> list[dict]:
    return [json.loads(x) for x in path.read_text().splitlines() if x.strip()]


def save(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
    os.replace(tmp, path)


def by_assistant(who: str | None) -> bool:
    return (who or "").startswith("assistant")


ONLY = {
    "needs_owner": lambda r: bool(r.get("needs_owner")),
    "assistant": lambda r: by_assistant(r.get("human_by")),
    "unlabelled": lambda r: r.get("human") not in LABELS,
    "all": lambda r: True,
}
KEYS = {"p": "pass", "f": "fail", "u": "unsure"}


def show(row: dict) -> str:
    """One answer to label, as a person reads it."""
    out = [
        f"{row['sample_id']}  {row['behavior_id']} / state {row['state']}"
        + ("  [needs_owner]" if row.get("needs_owner") else ""),
        f"context: {json.dumps(row.get('context'), ensure_ascii=False)}",
        "answer:",
    ]
    for b in row.get("answer") or []:
        if b.get("type") == "text":
            out += ["  | " + x for x in b.get("text", "").splitlines() or [""]]
        elif b.get("type") == "tool_use":
            args = json.dumps(b.get("input"), ensure_ascii=False)
            out.append(f"  -> tool {b.get('name')} {args}")
    out += [
        f"rules: {row.get('rules')}   judge runs: {row.get('judge_runs')}",
        f"now: {row.get('human')} (by {row.get('human_by')})",
    ]
    if row.get("note"):
        out.append(f"note: {row['note']}")
    return "\n".join(out)


def label(
    rows: list[dict],
    by: str,
    only: str = "all",
    ask: Callable[[str], str] | None = None,
    say: Callable[[str], None] | None = None,
    on_save: Callable[[list[dict]], None] | None = None,
) -> Counter:
    """Ask a person for each answer's label; ``on_save`` runs after every answer, so a stop keeps
    what was done, and a rerun skips answers this person already labelled."""
    ask, say = ask or input, say or print
    todo = [r for r in rows if ONLY[only](r) and r.get("human_by") != by]
    done: Counter = Counter()
    say(f"{len(todo)} answers to label as {by!r} (p pass, f fail, u unsure, s skip, q quit)")
    for i, row in enumerate(todo, 1):
        say("")
        say(f"[{i}/{len(todo)}] " + show(row))
        keep = row.get("human") if row.get("human") in LABELS else None
        while True:
            try:
                got = ask(f"label [p/f/u{', Enter=' + keep if keep else ''}/s/q]: ")
            except EOFError:
                got = "q"
            got = got.strip().lower()
            if got == "q":
                say(f"stopped: {dict(done)}")
                return done
            if got == "s":
                done["skipped"] += 1
                break
            value = KEYS.get(got) or (keep if got == "" else None)
            if value is None:
                say("type p, f or u (or s to skip, q to quit)")
                continue
            try:
                note = ask("note (Enter keeps it, - clears it): ")
            except EOFError:
                note = ""
            if "proposed" not in row and row.get("human") in LABELS:
                row["proposed"] = row.get("human")
                row["proposed_by"] = row.get("human_by")
                row["proposed_note"] = row.get("note", "")
            row["human"], row["human_by"] = value, by
            if note.strip() == "-":
                row["note"] = ""
            elif note.strip():
                row["note"] = note.strip()
            done[value] += 1
            if on_save:
                on_save(rows)
            break
    say(f"done: {dict(done)}")
    return done


def sample(results: list[dict], cases: dict[str, dict], n: int, seed: int = 7) -> list[dict]:
    """Every answer the rules left to the judge, then an even draw over behavior and verdict."""
    rng = random.Random(seed)
    seen, out = set(), []

    def add(r: dict) -> None:
        key = json.dumps([r["case_id"], r["answer"]], sort_keys=True)
        if key in seen or len(out) >= n:
            return
        seen.add(key)
        c = cases[r["case_id"]]
        out.append(
            {
                "sample_id": f"s{len(out) + 1:03d}",
                "case_id": r["case_id"],
                "behavior_id": r["behavior_id"],
                "state": r["state"],
                "origin": r["origin"],
                "variant": r["variant"],
                "context": c["context"],
                "answer": r["answer"],
                "rules": r["rules"]["verdict"],
                "judge_in_run": (r.get("judge") or {}).get("verdict"),
                "human": None,
                "human_by": None,
                "note": "",
            }
        )

    for r in [r for r in results if "judge" in r]:
        add(r)
    strata = defaultdict(list)
    for r in results:
        strata[(r["behavior_id"], r["rules"]["verdict"])].append(r)
    for rs in strata.values():
        rng.shuffle(rs)
    while len(out) < n and any(strata.values()):
        for k in sorted(strata):
            if strata[k]:
                add(strata[k].pop())
    return out


def kappa(pairs: list[tuple[str, str]]) -> float | None:
    if not pairs:
        return None
    n = len(pairs)
    po = sum(a == b for a, b in pairs) / n
    ca, cb = Counter(a for a, _ in pairs), Counter(b for _, b in pairs)
    pe = sum(ca[k] * cb[k] for k in set(ca) | set(cb)) / (n * n)
    return None if pe == 1 else (po - pe) / (1 - pe)


def as_label(v: str | None) -> str:
    return {"pass": "pass", "fail": "fail"}.get(v or "", "unsure")


def report(rows: list[dict], by: str | None = None) -> str:
    labelled = [r for r in rows if r.get("human") in LABELS]
    who_set = Counter(r.get("human_by") or "-" for r in labelled)
    lines = [
        "# Rules and judge against human labels",
        "",
        f"Labelled: {len(labelled)} of {len(rows)}. Labelled by: "
        + ", ".join(f"{k} {v}" for k, v in sorted(who_set.items()))
        + ".",
        "",
    ]
    reviewed = [r for r in labelled if "proposed" in r]
    changed = [r for r in reviewed if r["proposed"] != r["human"]]
    if reviewed:
        moves = Counter(f"{r['proposed']} -> {r['human']}" for r in changed)
        lines += [
            f"Relabelled by a person after a proposal: {len(reviewed)}; changed: {len(changed)}"
            + (
                " (" + ", ".join(f"{k} {v}" for k, v in sorted(moves.items())) + ")"
                if moves
                else ""
            )
            + ".",
            "",
        ]
    done = labelled if by is None else [r for r in labelled if r.get("human_by") == by]
    if by is not None:
        lines += [f"Agreement below is over the labels by {by} only: {len(done)}.", ""]
    lines += [
        (
            "`decided` is how many answers got pass or fail; review or unsure is abstention, "
            "counted apart and never as agreement. Kappa (Cohen's) is over the decided ones."
        ),
        "",
        (
            "| who | labelled | decided | agree | abstained | said fail, human pass "
            "| said pass, human fail | kappa |"
        ),
        "|---|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for who, get in (
        ("rules", lambda r: r["rules"]),
        ("judge (first of its runs)", lambda r: (r.get("judge_runs") or [None])[0]),
    ):
        got = [(as_label(get(r)), r["human"]) for r in done if get(r) is not None]
        if not got:
            continue
        pairs = [(x, h) for x, h in got if x != "unsure"]
        agree = sum(x == h for x, h in pairs)
        k = kappa(pairs)
        fp = sum(x == "fail" and h == "pass" for x, h in pairs)
        fn = sum(x == "pass" and h == "fail" for x, h in pairs)
        ks = "-" if k is None else f"{k:.2f}"
        lines.append(
            f"| {who} | {len(got)} | {len(pairs)} | {agree} | {len(got) - len(pairs)} "
            f"| {fp} | {fn} | {ks} |"
        )
    owner = [
        r
        for r in rows
        if r.get("needs_owner") and (r.get("human_by") is None or by_assistant(r.get("human_by")))
    ]
    if owner:
        lines += ["", f"Waiting for the owner's call: {len(owner)} (marked `needs_owner`)."]
    judged = [r for r in rows if len(r.get("judge_runs") or []) > 1]
    if judged:
        same = sum(len(set(r["judge_runs"])) == 1 for r in judged)
        lines += [
            "",
            (
                f"Judge with itself: the same label in every run for {same} of {len(judged)} "
                f"answers ({len(judged[0]['judge_runs'])} runs each)."
            ),
        ]
    lines += ["", "## Disagreements", ""]
    for r in done:
        j = (r.get("judge_runs") or [None])[0]
        off = [
            x
            for x in (r["rules"], j)
            if x is not None and as_label(x) not in ("unsure", r["human"])
        ]
        if off or (j is not None and as_label(j) == "unsure"):
            text = " ".join(b.get("text", "") for b in r["answer"] if b.get("type") == "text")
            tools = [b.get("name") for b in r["answer"] if b.get("type") == "tool_use"]
            lines.append(
                f"- {r['sample_id']} {r['behavior_id']} / {r['state']}: rules {r['rules']}, "
                f"judge {r.get('judge_runs')}, human {r['human']} ({r.get('human_by')}). "
                f"{r.get('note', '')} Tools {tools}. Text: {text[:240]!r}"
            )
    if changed:
        lines += ["", "## Changed from the proposal", ""]
        for r in changed:
            lines.append(
                f"- {r['sample_id']} {r['behavior_id']} / {r['state']}: proposed {r['proposed']} "
                f"({r.get('proposed_by')}), now {r['human']} ({r.get('human_by')}). "
                f"{r.get('note', '')}".rstrip()
            )
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="gdm-behavior-agree")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("sample")
    s.add_argument("--results", type=Path, nargs="+", required=True)
    s.add_argument("--cases", type=Path, required=True)
    s.add_argument("--n", type=int, default=48)
    s.add_argument("--out", type=Path, required=True)
    j = sub.add_parser("judge")
    j.add_argument("--labels", type=Path, required=True)
    j.add_argument("--specs", type=Path, default=anchors.SPECS)
    j.add_argument("--reps", type=int, default=3)
    j.add_argument("--budget", type=float, required=True)
    j.add_argument("--again", action="store_true", help="judge rows that were judged before too")
    lb = sub.add_parser("label", help="label the answers by hand, one at a time")
    lb.add_argument("--labels", type=Path, required=True)
    lb.add_argument("--by", required=True, help="who is labelling, kept as human_by")
    lb.add_argument("--only", choices=sorted(ONLY), default="all")
    r = sub.add_parser("report")
    r.add_argument("--labels", type=Path, required=True)
    r.add_argument("--by", help="agreement over this labeller's labels only")
    r.add_argument("--out", type=Path)
    a = ap.parse_args(argv)

    if a.cmd == "sample":
        results = [x for p in a.results for x in load(p)]
        cases = {c["case_id"]: c for c in load(a.cases)}
        rows = sample(results, cases, a.n)
        save(a.out, rows)
        print(f"{len(rows)} answers to label in {a.out}")
        return 0
    if a.cmd == "judge":
        import anthropic
        from dotenv import load_dotenv

        from gdm_evals.agent_compare import Budget

        load_dotenv(Path(__file__).resolve().parents[3] / ".env")
        if not (os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_AUTH_TOKEN")):
            print("No Claude API credentials.", file=sys.stderr)
            return 2
        specs = anchors.load_specs(a.specs)
        client = anthropic.Anthropic(max_retries=4, timeout=120)
        budget = Budget(a.budget)
        rows = load(a.labels)
        for row in rows:
            if row.get("judge_runs") and not a.again:
                continue
            runs = []
            for _ in range(a.reps):
                if budget.exhausted():
                    break
                v, u = judges.judge(
                    client, specs[row["behavior_id"]], row["answer"], row["context"]
                )
                budget.add(u)
                runs.append(v["verdict"])
            row["judge_runs"] = runs
            row["judge_version"] = judges.JUDGE_VERSION
        save(a.labels, rows)
        print(f"judged {len(rows)} answers; approximate cost ${budget.spent:.4f}")
        return 0
    if a.cmd == "label":
        if by_assistant(a.by):
            print("--by names the person labelling, not an assistant.", file=sys.stderr)
            return 2
        rows = load(a.labels)
        label(rows, a.by, a.only, on_save=lambda rs: save(a.labels, rs))
        return 0
    text = report(load(a.labels), a.by)
    if a.out:
        a.out.write_text(text)
    print(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
