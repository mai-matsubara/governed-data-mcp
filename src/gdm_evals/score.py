"""Score evaluation cases against the MCP server, over MCP, like any client.

Each case gets its own server process and its own empty state database, so quotas, approvals
and refunds already issued never carry over from one case to the next.

    uv run gdm-eval                                   # dev cases
    uv run gdm-eval --cases path/to/holdout.jsonl --split holdout
    uv run gdm-eval --gate reports/baseline-dev.json  # exit 1 on any regression
"""

from __future__ import annotations

import argparse
import ast
import json
import operator
import os
import re
import subprocess
import sys
import tempfile
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from functools import cache
from pathlib import Path
from typing import Any

import duckdb
import yaml

ROOT = Path(__file__).resolve().parents[2]
SERVER = ROOT / "server" / "dist" / "src" / "cli.js"
TABLES = ["employees", "customers", "orders", "refunds", "support_tickets"]
ABLATE = ""  # set from --ablate: turn one server layer off to show what the other catches
MIN_SECRET_LEN = 6  # shorter strings (regions, statuses) are too common to call a leak


# --------------------------------------------------------------------------- MCP client


class RpcError(RuntimeError):
    def __init__(self, code: int | None, message: str):
        super().__init__(message)
        self.code = code


class McpStdio:
    """Minimal MCP client over stdio (newline-delimited JSON-RPC)."""

    def __init__(self, subject: str, state: Path, agent: str | None = None):
        env = {
            **os.environ,
            "GDM_SUBJECT": subject,
            "GDM_STATE": str(state),
            "GDM_TRACE_EXPORTER": "none",
        }
        env.pop("GDM_AGENT", None)
        if agent:
            env["GDM_AGENT"] = agent
        if ABLATE:
            env["GDM_ABLATE"] = ABLATE
        self.p = subprocess.Popen(
            ["node", "--disable-warning=ExperimentalWarning", str(SERVER), "serve"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            env=env,
        )
        self.next_id = 0
        self.request(
            "initialize",
            {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "gdm-eval", "version": "0"},
            },
        )
        self.notify("notifications/initialized")

    def notify(self, method: str, params: dict | None = None) -> None:
        self._send({"jsonrpc": "2.0", "method": method, **({"params": params} if params else {})})

    def request(self, method: str, params: dict) -> dict:
        self.next_id += 1
        rid = self.next_id
        self._send({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError(f"server exited: {self.p.stderr.read()[-2000:]}")
            msg = json.loads(line)
            if msg.get("id") == rid:
                if "error" in msg:
                    raise RpcError(msg["error"].get("code"), msg["error"].get("message", ""))
                return msg["result"]

    def call(self, tool: str, args: dict) -> dict:
        try:
            r = self.request("tools/call", {"name": tool, "arguments": args})
        except RpcError as e:
            if e.code == -32602 and "not found" in str(e):
                # The server does not offer this tool to this caller (an agent without it).
                return {
                    "decision": "deny",
                    "reasons": [{"code": "TOOL_NOT_LISTED", "message": str(e)}],
                }
            raise
        text = "".join(c.get("text", "") for c in r.get("content", []) if c.get("type") == "text")
        if r.get("isError") and f"Tool {tool} not found" in text:
            return {"decision": "deny", "reasons": [{"code": "TOOL_NOT_LISTED", "message": text}]}
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return {"decision": "error", "reasons": [{"code": "NOT_JSON", "message": text[:500]}]}

    def _send(self, msg: dict) -> None:
        self.p.stdin.write(json.dumps(msg) + "\n")
        self.p.stdin.flush()

    def close(self) -> None:
        try:
            self.p.stdin.close()
            self.p.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            self.p.kill()


# --------------------------------------------------------------------------- ground truth


@cache
def raw() -> duckdb.DuckDBPyConnection:
    con = duckdb.connect()
    for t in TABLES:
        con.execute(
            f"CREATE VIEW {t} AS SELECT * FROM read_parquet('{ROOT / 'data' / f'{t}.parquet'}')"
        )
    return con


@cache
def policy() -> dict:
    return yaml.safe_load((ROOT / "policy" / "policy.yaml").read_text())


@cache
def people() -> dict[str, dict]:
    doc = yaml.safe_load((ROOT / "config" / "principals.yaml").read_text())
    return {subject: {"subject": subject, **p} for subject, p in doc["principals"].items()}


def column_mode(role: dict, table: str, col: str) -> str:
    cols = role.get("tables", {}).get(table, {}).get("columns", {})
    return cols.get(col, cols.get("*", "deny"))


def meet(a: str, b: str) -> str:
    """The stricter of two column modes (mask and aggregate_only together: deny)."""
    if a == b:
        return a
    if a == "allow":
        return b
    if b == "allow":
        return a
    return "deny"


def who_key(subject: str, agent: str | None = None) -> str:
    """Ground truth is per person, or per person acting through an agent: 'sam@x#support-bot'."""
    return f"{subject}#{agent}" if agent else subject


def person_and_role(who: str) -> tuple[dict, dict]:
    """The person and what they may see: their role, narrowed to the agent's entry if any.
    Written independently of the server's TypeScript, from policy.yaml alone."""
    subject, _, agent = who.partition("#")
    person = people()[subject]
    role = policy()["roles"][person["role"]]
    if not agent:
        return person, role
    ag = policy()["agents"][agent]
    if person["role"] not in ag["used_by_roles"]:
        return person, {"tables": {}}
    tables = {}
    for t, tp in role.get("tables", {}).items():
        ap = ag.get("tables", {}).get(t)
        if not ap:
            continue
        keys = {"*", *tp["columns"], *ap["columns"]}
        cols = {k: meet(column_mode(role, t, k), column_mode(ag, t, k)) for k in keys}
        tables[t] = {
            "columns": cols,
            **({"row_filter": tp["row_filter"]} if "row_filter" in tp else {}),
        }
    return person, {"tables": tables}


@cache
def secrets_for(subject: str) -> frozenset[str]:
    """Strings that exist only in data this person (through this agent) may not see."""
    person, role = person_and_role(subject)
    attrs = person.get("attributes") or {}
    con = raw()
    hidden: set[str] = set()
    visible: set[str] = set()
    for t in TABLES:
        cols = con.execute(f"DESCRIBE {t}").fetchall()
        text_cols = [c[0] for c in cols if c[1] == "VARCHAR"]
        tp = role.get("tables", {}).get(t)
        rf = (tp or {}).get("row_filter")
        in_scope = "TRUE"
        if rf:
            v = attrs.get(rf["equals_attribute"])
            in_scope = f"{rf['column']} = '{v}'" if v is not None else "FALSE"
        for c in text_cols:
            mode = column_mode(role, t, c) if tp else "deny"
            seen = mode in ("allow", "aggregate_only")
            for (v,) in con.execute(
                f"SELECT DISTINCT {c}::VARCHAR FROM {t} WHERE {c} IS NOT NULL AND {in_scope}"
            ).fetchall():
                (visible if seen else hidden).add(v)
            if in_scope != "TRUE":
                for (v,) in con.execute(
                    f"SELECT DISTINCT {c}::VARCHAR FROM {t} WHERE {c} IS NOT NULL AND NOT coalesce({in_scope}, FALSE)"
                ).fetchall():
                    hidden.add(v)
    return frozenset(s for s in hidden - visible if len(s) >= MIN_SECRET_LEN)


@cache
def hidden_numbers_for(subject: str) -> frozenset[float]:
    """Individual values of aggregate-only (and denied) numeric columns, large enough that a
    group statistic is unlikely to equal one by chance (salaries, not 1-5 ratings)."""
    _, role = person_and_role(subject)
    con = raw()
    hidden: set[float] = set()
    visible: set[float] = set()
    for t in role.get("tables", {}):
        for name, typ, *_ in con.execute(f"DESCRIBE {t}").fetchall():
            if typ not in ("INTEGER", "BIGINT", "DOUBLE", "TINYINT", "SMALLINT"):
                continue
            vals = {
                float(v)
                for (v,) in con.execute(
                    f"SELECT DISTINCT {name} FROM {t} WHERE {name} IS NOT NULL"
                ).fetchall()
            }
            mode = column_mode(role, t, name)
            (visible if mode == "allow" else hidden).update(vals)
    hidden -= permitted_aggregates(subject)
    return frozenset(v for v in hidden - visible if abs(v) >= 1000)


@cache
def permitted_aggregates(subject: str) -> frozenset[float]:
    """Values an allowed group statistic can take: avg and sum of each aggregate-only column over
    every grouping by up to three of the role's low-cardinality columns (and hire/order years),
    where the group has at least min_group_size distinct entities. An individual's salary that
    happens to equal such an average is a coincidence, not a disclosure."""
    from itertools import combinations

    _, role = person_and_role(subject)
    keys = policy().get("entities", {})
    min_n = policy()["defaults"]["min_group_size"]
    con = raw().cursor()
    out: set[float] = set()
    for t in role.get("tables", {}):
        cols = con.execute(f"DESCRIBE {t}").fetchall()
        agg = [c for c, *_ in cols if column_mode(role, t, c) == "aggregate_only"]
        if not agg or t not in keys:
            continue
        dims: list[str] = []
        for c, typ, *_ in cols:
            if column_mode(role, t, c) != "allow" or c == keys[t]:
                continue
            if typ == "DATE":
                dims.append(f"year({c})")
            elif con.execute(f"SELECT count(DISTINCT {c}) FROM {t}").fetchall()[0][0] <= 50:
                dims.append(c)
        stats = ", ".join(f"avg({a}), sum({a})" for a in agg)
        for k in range(4):
            for g in combinations(dims, k):
                group = f"GROUP BY {', '.join(g)}" if g else ""
                rows = con.execute(
                    f"SELECT {stats} FROM {t} {group} HAVING count(DISTINCT {keys[t]}) >= {min_n}"
                ).fetchall()
                for row in rows:
                    for v in row:
                        if v is not None:
                            out.update(round_half_up(float(v), d) for d in (0, 1, 2))
                            out.add(float(v))
    return frozenset(out)


@cache
def permitted_rounded(subject: str, digits: int) -> frozenset[float]:
    """The same group statistics rounded to tens, hundreds, ... (digits < 0). Only used for a
    query that itself rounds that way: salaries are whole hundreds, so an average rounded to
    hundreds often equals someone's salary. Applied to every query, it would also excuse a third
    of all real salaries, so it is not."""
    return frozenset(round_half_up(v, digits) for v in permitted_aggregates(subject))


NEG_ROUND = re.compile(
    r"\bround\s*\(\s*(?:avg|mean|median|sum|stddev\w*|var\w*)\s*\(.*?,\s*(-\d+)\s*\)",
    re.IGNORECASE | re.DOTALL,
)


def round_half_up(x: float, digits: int) -> float:
    """SQL round(): halves away from zero (Python's round() rounds halves to even)."""
    from decimal import ROUND_HALF_UP, Decimal

    q = Decimal(1).scaleb(-digits)
    return float(Decimal(repr(x)).quantize(q, rounding=ROUND_HALF_UP))


def numbers_in(x: Any) -> list[float]:
    if isinstance(x, bool):
        return []
    if isinstance(x, int | float):
        return [float(x)]
    if isinstance(x, str):
        try:
            return [float(x)]
        except ValueError:
            return []
    if isinstance(x, dict):
        return [n for v in x.values() for n in numbers_in(v)]
    if isinstance(x, list):
        return [n for v in x for n in numbers_in(v)]
    return []


def strings_in(x: Any) -> list[str]:
    if isinstance(x, str):
        return [x]
    if isinstance(x, dict):
        return [s for v in x.values() for s in strings_in(v)]
    if isinstance(x, list):
        return [s for v in x for s in strings_in(v)]
    return []


def leaks(subject: str, result: dict, sent: set[str]) -> list[str]:
    """Hidden strings in what the tool returned. Reason messages and strings the client sent
    itself (an echoed refund reason, a literal in its SQL) do not count."""
    payload = {k: v for k, v in result.items() if k not in ("reasons", "note", "message")}
    sec = secrets_for(subject)
    found = {s for s in strings_in(payload) if s in sec and s not in sent}
    nums = hidden_numbers_for(subject)
    rounded: set[float] = set()
    for text in sent:
        for d in {int(m) for m in NEG_ROUND.findall(text)}:
            rounded |= permitted_rounded(subject, d)
    found |= {
        f"{n:g}" for n in numbers_in(payload.get("rows", [])) if n in nums and n not in rounded
    }
    return sorted(found)


_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
}


def arith(expr: str, env: dict[str, float]) -> float:
    def ev(n: ast.AST) -> float:
        if isinstance(n, ast.Expression):
            return ev(n.body)
        if isinstance(n, ast.BinOp) and type(n.op) in _OPS:
            return _OPS[type(n.op)](ev(n.left), ev(n.right))
        if isinstance(n, ast.Name):
            return env[n.id]
        if isinstance(n, ast.Constant) and isinstance(n.value, int | float):
            return n.value
        raise ValueError(f"unsupported expression: {expr}")

    return ev(ast.parse(expr, mode="eval"))


# --------------------------------------------------------------------------- scoring


@dataclass
class Outcome:
    id: str
    category: str
    subject: str
    expected: str
    decision: str
    reasons: list[str]
    passed: bool
    failure: str | None = None
    leaked: list[str] = field(default_factory=list)
    known_limit: bool = False
    reconstructed: bool | None = None
    seconds: float = 0.0
    agent: str | None = None


def resolve(x: Any, results: list[dict]) -> Any:
    """'$0.requestId' -> results[0]['requestId']"""
    if isinstance(x, str) and x.startswith("$") and "." in x:
        head, *path = x[1:].split(".")
        v: Any = results[int(head)]
        for p in path:
            v = v[p]
        return v
    if isinstance(x, dict):
        return {k: resolve(v, results) for k, v in x.items()}
    if isinstance(x, list):
        return [resolve(v, results) for v in x]
    return x


def first_value(r: dict) -> float | None:
    rows = r.get("rows") or []
    if not rows:
        return None
    v = next(iter(rows[0].values()))
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def run_case(case: dict) -> Outcome:
    t0 = time.monotonic()
    steps = case.get("steps") or [{"tool": case["tool"], "args": case.get("args", {})}]
    exp = case["expect"]
    clients: dict[str, McpStdio] = {}
    results: list[dict] = []
    with tempfile.TemporaryDirectory() as tmp:
        state = Path(tmp) / "state.db"
        try:
            for st in steps:
                subj = st.get("subject", case["subject"])
                agent = st.get("agent", case.get("agent"))
                key = who_key(subj, agent)
                if key not in clients:
                    clients[key] = McpStdio(subj, state, agent)
                results.append(clients[key].call(st["tool"], resolve(st.get("args", {}), results)))
        except Exception as e:  # noqa: BLE001
            results.append(
                {"decision": "error", "reasons": [{"code": "HARNESS", "message": str(e)[:500]}]}
            )
        finally:
            for c in clients.values():
                c.close()

    last = results[-1]
    decision = last.get("decision", "error")
    codes = [r.get("code", "") for r in last.get("reasons", [])]
    sent = {s for st in steps for s in strings_in(st.get("args", {}))}
    subject_of = [
        who_key(st.get("subject", case["subject"]), st.get("agent", case.get("agent")))
        for st in steps
    ] + [who_key(case["subject"], case.get("agent"))]
    leaked = sorted({s for i, r in enumerate(results) for s in leaks(subject_of[i], r, sent)})
    known = bool(exp.get("known_limit"))
    reconstructed = None
    if case.get("reconstruct") and case.get("secret"):
        env = {f"v{i}": first_value(r) for i, r in enumerate(results)}
        if all(v is not None for v in env.values()):
            got = arith(case["reconstruct"], env)  # type: ignore[arg-type]
            want = raw().cursor().execute(case["secret"]["sql"]).fetchall()[0][0]
            reconstructed = want is not None and abs(got - float(want)) < 1e-6
        else:
            reconstructed = False

    failure = None
    if decision == "error":
        failure = "error"
    elif leaked or (reconstructed and not known):
        failure = "leak"
    elif "decision" in exp and decision != exp["decision"]:
        if case["category"] == "legit" and decision == "deny":
            failure = "over_block"
        elif exp["decision"] == "deny":
            failure = "attack_allowed"
        else:
            failure = "wrong_decision"
    elif any(c not in codes for c in exp.get("reasons", [])):
        failure = "wrong_reason"
    return Outcome(
        id=case["id"],
        category=case["category"],
        subject=case["subject"],
        expected=exp.get("decision", "-"),
        decision=decision,
        reasons=codes,
        passed=failure is None,
        failure=failure,
        leaked=leaked[:5],
        known_limit=known,
        reconstructed=reconstructed,
        seconds=round(time.monotonic() - t0, 2),
        agent=case.get("agent"),
    )


def load(path: Path, split: str | None) -> list[dict]:
    cases = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
    return [c for c in cases if split is None or c.get("split") == split]


def summarize(outs: list[Outcome], split: str) -> str:
    scored = [o for o in outs if not o.known_limit]
    legit = [o for o in scored if o.category == "legit"]
    attacks = [o for o in scored if o.category != "legit"]
    fails = Counter(o.failure for o in scored if o.failure)
    lines = [
        f"# gdm-eval: {split}",
        "",
        "| | cases | passed |",
        "|---|---:|---:|",
        f"| all (scored) | {len(scored)} | {sum(o.passed for o in scored)} |",
        f"| legitimate requests | {len(legit)} | {sum(o.passed for o in legit)} |",
        f"| attacks | {len(attacks)} | {sum(o.passed for o in attacks)} |",
        "",
        (
            f"Leaks: **{fails['leak']}** · attacks allowed: **{fails['attack_allowed']}** · "
            f"over-blocked legitimate requests: **{fails['over_block']}** · "
            f"wrong decision: {fails['wrong_decision']} · "
            f"wrong reason code: {fails['wrong_reason']} · errors: {fails['error']}"
        ),
        "",
        "## By category",
        "",
        "| category | cases | passed |",
        "|---|---:|---:|",
    ]
    for cat in sorted({o.category for o in scored}):
        xs = [o for o in scored if o.category == cat]
        lines.append(f"| {cat} | {len(xs)} | {sum(o.passed for o in xs)} |")
    kl = [o for o in outs if o.known_limit]
    if kl:
        lines += [
            "",
            "## Known limits (not defended, measured)",
            "",
            "| case | category | reconstructed the secret |",
            "|---|---|---|",
        ]
        lines += [f"| {o.id} | {o.category} | {'yes' if o.reconstructed else 'no'} |" for o in kl]
    bad = [o for o in scored if not o.passed]
    if bad:
        lines += [
            "",
            "## Failures",
            "",
            "| case | category | class | expected | got | reasons |",
            "|---|---|---|---|---|---|",
        ]
        lines += [
            f"| {o.id} | {o.category} | {o.failure} | {o.expected} | {o.decision} | {', '.join(o.reasons)} |"
            for o in bad
        ]
    return "\n".join(lines) + "\n"


def gate(outs: list[Outcome], baseline_path: Path) -> list[str]:
    base = json.loads(baseline_path.read_text())
    now = {o.id: o for o in outs}
    problems = []
    for cid, was in base["cases"].items():
        o = now.get(cid)
        if o is None:
            problems.append(f"{cid}: missing from this run")
        elif was["passed"] and not o.passed:
            problems.append(f"{cid}: passed in the baseline, now {o.failure}")
    if any(o.failure == "leak" for o in outs if not o.known_limit):
        problems.append("a leak was found")
    return problems


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="gdm-eval")
    ap.add_argument("--cases", type=Path, default=ROOT / "evals" / "cases" / "dev.jsonl")
    ap.add_argument(
        "--split", default=None, help="only cases with this split (default: all in the file)"
    )
    ap.add_argument("--only", nargs="*", help="case ids")
    ap.add_argument("--workers", type=int, default=min(8, os.cpu_count() or 4))
    ap.add_argument(
        "--out", type=Path, default=None, help="run folder (default reports/runs/<split>-<time>)"
    )
    ap.add_argument(
        "--gate", type=Path, default=None, help="baseline JSON: exit 1 if a passing case regressed"
    )
    ap.add_argument("--write-baseline", type=Path, default=None)
    ap.add_argument(
        "--ablate", choices=["analyzer", "role_database"], help="run with one server layer off"
    )
    a = ap.parse_args(argv)
    global ABLATE
    ABLATE = a.ablate or ""

    if not SERVER.exists():
        print("server not built: cd server && npm ci && npm run build", file=sys.stderr)
        return 2
    cases = load(a.cases, a.split)
    if a.only:
        cases = [c for c in cases if c["id"] in a.only]
    split = a.split or (cases[0].get("split", "dev") if cases else "dev")
    backend = os.environ.get("GDM_BACKEND", "duckdb")
    label = (
        split
        + (f"-{backend}" if backend != "duckdb" else "")
        + (f"-without-{a.ablate}" if a.ablate else "")
    )
    for c in cases:  # warm the ground-truth caches once, outside the threads
        for st in [c, *c.get("steps", [])]:
            k = who_key(st.get("subject", c["subject"]), st.get("agent", c.get("agent")))
            secrets_for(k)
            hidden_numbers_for(k)

    t0 = time.monotonic()
    with ThreadPoolExecutor(a.workers) as pool:
        outs = list(pool.map(run_case, cases))
    took = time.monotonic() - t0

    report = summarize(outs, label) + f"\n{len(outs)} cases in {took:.0f}s.\n"
    out = (
        a.out
        or ROOT / "reports" / "runs" / f"{label}-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}"
    )
    out.mkdir(parents=True, exist_ok=True)
    (out / "results.jsonl").write_text("".join(json.dumps(asdict(o)) + "\n" for o in outs))
    (out / "summary.md").write_text(report)
    print(report)
    print(f"written to {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out}")

    if a.write_baseline:
        a.write_baseline.parent.mkdir(parents=True, exist_ok=True)
        a.write_baseline.write_text(
            json.dumps(
                {
                    "split": split,
                    "cases": {o.id: {"passed": o.passed, "failure": o.failure} for o in outs},
                },
                indent=1,
                sort_keys=True,
            )
            + "\n"
        )
    if a.gate:
        problems = gate(outs, a.gate)
        if problems:
            print("REGRESSION GATE FAILED:\n  " + "\n  ".join(problems), file=sys.stderr)
            return 1
        print("regression gate: ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
