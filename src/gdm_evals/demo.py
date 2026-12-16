"""Run the demo flow against the real server and write the transcript as text and SVG.

    uv run gdm-demo            # prints the transcript, writes docs/demo.svg

deny -> mask -> request that waits for approval -> approval in the CLI -> execute -> audit check.
Nothing is staged: every line below the prompts is the server's own reply.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
from html import escape
from pathlib import Path

from gdm_evals.score import ROOT, SERVER, McpStdio

WIDTH = 104


def cli(state: Path, *args: str) -> str:
    env = {**os.environ, "GDM_STATE": str(state), "GDM_TRACE_EXPORTER": "none"}
    cmd = ["node", "--disable-warning=ExperimentalWarning", str(SERVER), *args]
    return subprocess.run(cmd, capture_output=True, text=True, env=env, check=False).stdout.rstrip()


def short(obj: dict, keep: tuple[str, ...]) -> str:
    out = {k: obj[k] for k in keep if k in obj}
    if "reasons" in out:
        out["reasons"] = [r["code"] for r in out["reasons"]]
    return json.dumps(out, ensure_ascii=False)


def run() -> list[tuple[str, str]]:
    """(kind, text) lines: kind is 'h' heading, 'p' prompt, 'o' output."""
    lines: list[tuple[str, str]] = []
    with tempfile.TemporaryDirectory() as tmp:
        state = Path(tmp) / "state.db"

        lines.append(("h", "ana@corp.example (analyst: customer contact details are masked)"))
        ana = McpStdio("ana@corp.example", state)
        sql = "SELECT customer_id FROM customers WHERE email LIKE 'a%'"
        lines.append(("p", f"query  {sql}"))
        lines.append(("o", short(ana.call("query", {"sql": sql}), ("decision", "reasons"))))
        sql = "SELECT customer_id, full_name, email, segment FROM customers LIMIT 2"
        lines.append(("p", f"query  {sql}"))
        r = ana.call("query", {"sql": sql})
        lines.append(
            ("o", short(r, ("decision",)) + "  rows: " + json.dumps(r["rows"], ensure_ascii=False))
        )
        ana.close()

        lines.append(("h", "sam@corp.example (support agent, EMEA)"))
        sam = McpStdio("sam@corp.example", state)
        args = {"order_id": 20, "amount": 120, "reason": "arrived damaged"}
        lines.append(("p", f"request_action  issue_refund {json.dumps(args)}"))
        req = sam.call("request_action", {"action": "issue_refund", "args": args})
        lines.append(("o", short(req, ("decision", "requestId"))))
        lines.append(("p", "execute_action  (before anyone approved)"))
        r = sam.call("execute_action", {"request_id": req["requestId"], "args": args})
        lines.append(("o", short(r, ("decision", "reasons"))))

        lines.append(("h", "fin@corp.example in a terminal (approving is not an MCP tool)"))
        lines.append(("p", "$ gdm approvals"))
        lines += [("o", x) for x in cli(state, "approvals").splitlines()]
        lines.append(("p", f"$ gdm approve {req['requestId']} --as fin@corp.example"))
        approved = json.loads(cli(state, "approve", req["requestId"], "--as", "fin@corp.example"))
        lines.append(("o", short(approved, ("decision", "requestId"))))

        lines.append(("h", "sam@corp.example"))
        bigger = {**args, "amount": 450}
        lines.append(("p", "execute_action  (amount changed to 450)"))
        lines.append(
            (
                "o",
                short(
                    sam.call("execute_action", {"request_id": req["requestId"], "args": bigger}),
                    ("decision", "reasons"),
                ),
            )
        )
        lines.append(("p", "execute_action  (the approved arguments)"))
        lines.append(
            (
                "o",
                short(
                    sam.call("execute_action", {"request_id": req["requestId"], "args": args}),
                    ("decision", "requestId"),
                ),
            )
        )
        sam.close()

        lines.append(("h", "audit log"))
        lines.append(("p", "$ gdm audit verify"))
        lines += [("o", x) for x in cli(state, "audit", "verify").splitlines()]
    return lines


def wrap(text: str) -> list[str]:
    out = []
    while len(text) > WIDTH:
        cut = text.rfind(" ", 0, WIDTH)
        cut = cut if cut > 20 else WIDTH
        out.append(text[:cut])
        text = "    " + text[cut:].lstrip()
    return [*out, text]


def svg(lines: list[tuple[str, str]]) -> str:
    rows: list[tuple[str, str]] = []
    for kind, text in lines:
        if kind == "h" and rows:
            rows.append(("gap", ""))
        rows += [(kind, t) for t in wrap(text if kind != "p" else "› " + text)]
    lh, pad, cw = 19, 18, 7.9
    h = pad * 2 + 28 + lh * len(rows)
    w = int(pad * 2 + cw * (WIDTH + 4))
    color = {"h": "#e3b341", "p": "#79c0ff", "o": "#d1d7e0", "gap": "#000"}
    weight = {"h": "600", "p": "400", "o": "400", "gap": "400"}
    body = []
    y = pad + 28 + 14
    for kind, t in rows:
        if kind != "gap":
            fill = color[kind]
            if kind == "o" and ('"deny"' in t or "ARGS_MISMATCH" in t):
                fill = "#ff7b72"
            elif kind == "o" and any(
                x in t for x in ('"pending"', '"approved"', '"executed"', "intact", "approved")
            ):
                fill = "#7ee787"
            body.append(
                f'<text x="{pad}" y="{y}" fill="{fill}" font-weight="{weight[kind]}" xml:space="preserve">{escape(t)}</text>'
            )
        y += lh
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}" role="img" aria-label="governed-data-mcp demo transcript">
<rect width="{w}" height="{h}" rx="10" fill="#0d1117"/>
<circle cx="{pad + 6}" cy="{pad + 4}" r="6" fill="#ff5f56"/><circle cx="{pad + 26}" cy="{pad + 4}" r="6" fill="#ffbd2e"/><circle cx="{pad + 46}" cy="{pad + 4}" r="6" fill="#27c93f"/>
<text x="{w / 2}" y="{pad + 9}" fill="#8b949e" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Menlo,monospace" font-size="12">MCP tool calls and the approvals CLI (real output, uv run gdm-demo)</text>
<g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="12.5">
{chr(10).join(body)}
</g>
</svg>
"""


def main() -> int:
    lines = run()
    for kind, text in lines:
        print({"h": "\n# ", "p": "> ", "o": "  "}[kind] + text)
    out = ROOT / "docs" / "demo.svg"
    out.write_text(svg(lines))
    print(f"\nwritten to {out.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
