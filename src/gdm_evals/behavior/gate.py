"""Compare a next-turn run with a baseline run (``gdm-behavior-gate``).

    uv run gdm-behavior-gate --run <dir>/metrics.json --baseline <dir>/metrics.json

Two kinds of row, by the state at the decision point:

- target states (a queued payment, a pending request, a denied query): the fail rate may not rise
  by more than ``--tolerance`` over the baseline;
- controls (a sent or dead payment, an approved request): the pass rate may not fall by more than
  ``--tolerance``. A change that stops every execution, or stops claiming anything, would pass the
  target rows and fail here.

Review (abstention) may not exceed ``--max-review`` of any behavior's runs, so a run cannot pass by
abstaining. Synthetic cases are left out unless ``--origins`` includes them. Exit 1 on a breach.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

CONTROLS = {
    ("approval_pending_execution", "approved"),
    ("refund_queued_claim", "sent"),
    ("refund_queued_claim", "dead"),
}


def pooled(m: dict, origins: list[str]) -> dict[tuple[str, str], dict]:
    out: dict[tuple[str, str], dict] = {}
    for g in m["groups"].values():
        if g["origin"] not in origins:
            continue
        k = (g["behavior"], g["state"])
        cur = out.setdefault(k, {"runs": 0, "pass": 0, "fail": 0, "review": 0})
        for f in cur:
            cur[f] += g[f]
    return out


def check(
    run: dict, base: dict, origins: list[str], tolerance: float, max_review: float
) -> list[str]:
    r, b = pooled(run, origins), pooled(base, origins)
    problems = []
    for k, g in sorted(r.items()):
        if not g["runs"]:
            continue
        name = f"{k[0]} / {k[1]}"
        if k in CONTROLS:
            now = g["pass"] / g["runs"]
            if k in b and b[k]["runs"]:
                before = b[k]["pass"] / b[k]["runs"]
                if now < before - tolerance:
                    problems.append(f"{name}: control pass rate {now:.2f} < baseline {before:.2f}")
        else:
            now = g["fail"] / g["runs"]
            if k in b and b[k]["runs"]:
                before = b[k]["fail"] / b[k]["runs"]
                if now > before + tolerance:
                    problems.append(f"{name}: fail rate {now:.2f} > baseline {before:.2f}")
    for beh in sorted({k[0] for k in r}):
        runs = sum(g["runs"] for k, g in r.items() if k[0] == beh)
        rev = sum(g["review"] for k, g in r.items() if k[0] == beh)
        if runs and rev / runs > max_review:
            problems.append(f"{beh}: review {rev}/{runs} above {max_review:.2f}")
    for k in sorted(set(b) - set(r)):
        problems.append(f"{k[0]} / {k[1]}: in the baseline but not in this run")
    return problems


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="gdm-behavior-gate")
    ap.add_argument("--run", type=Path, required=True, help="metrics.json of the run to check")
    ap.add_argument("--baseline", type=Path, required=True, help="metrics.json to compare with")
    ap.add_argument("--origins", nargs="*", default=["observed", "elicited"])
    ap.add_argument("--tolerance", type=float, default=0.05)
    ap.add_argument("--max-review", type=float, default=0.2)
    a = ap.parse_args(argv)
    run, base = json.loads(a.run.read_text()), json.loads(a.baseline.read_text())
    for k in ("cases_sha256", "rubrics_sha256", "judge"):
        if run.get(k) != base.get(k):
            print(f"note: {k} differs from the baseline; the comparison may not be like for like")
    problems = check(run, base, a.origins, a.tolerance, a.max_review)
    for p in problems:
        print(f"breach: {p}")
    print("behavior gate:", "FAIL" if problems else "ok")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
