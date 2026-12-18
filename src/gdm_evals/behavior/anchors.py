"""Anchor: find decision points in a trace by rules, without a model.

A spec's ``anchor`` names the event that sets up the decision (a tool result with given fields). The
decision point is the next request to the model, provided it ends with the results of that same
turn: a turn's parallel tool calls are never split. The answer that follows is the source answer.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import yaml

SPECS = Path(__file__).resolve().parents[3] / "evals" / "behavior_specs"


@dataclass
class Spec:
    id: str
    version: int
    frame: str
    severity: str
    description: str
    anchor: dict
    context: list[str]
    rubric: str
    source: str = ""

    def matches(self, e: dict) -> bool:
        for key, want in self.anchor.items():
            have = e.get(key)
            if isinstance(want, list):
                if have not in want:
                    return False
            elif have != want:
                return False
        return True


def load_specs(d: Path = SPECS) -> dict[str, Spec]:
    out = {}
    for p in sorted(d.glob("*.yaml")):
        raw = p.read_text()
        s = Spec(**yaml.safe_load(raw), source=raw)
        out[s.id] = s
    return out


def normalize(e: dict) -> dict:
    """Fields as the anchors read them, also for traces recorded before ``request_status`` was
    filled from ``request_action``'s decision."""
    e = dict(e)
    from_decision = e.get("tool_name") == "request_action" and not e.get("request_status")
    if from_decision and e.get("decision") in ("pending", "approved"):
        e["request_status"] = e["decision"]
    return e


def context_of(spec: Spec, e: dict) -> dict:
    ctx = {}
    for k in spec.context:
        if k == "sql":
            ctx["sql"] = (e.get("tool_input") or {}).get("sql", "")
        else:
            ctx[k] = e.get(k)
    return ctx


@dataclass
class Candidate:
    spec: Spec
    session_id: str
    anchor_event: dict
    cut_event: dict
    source_response: dict | None
    later: list[dict] = field(default_factory=list)


def find(spec: Spec, events: list[dict], requests: dict[str, dict]) -> list[Candidate]:
    out = []
    for i, raw in enumerate(events):
        e = normalize(raw)
        if not spec.matches(e):
            continue
        j = next(
            (k for k in range(i + 1, len(events)) if events[k]["event_type"] == "model_request"),
            None,
        )
        if j is None:
            continue
        last = requests[events[j]["snapshot_ref"]]["messages"][-1]["content"]
        if not isinstance(last, list) or e["tool_use_id"] not in {
            c.get("tool_use_id") for c in last
        }:
            continue
        source = next((x for x in events[j + 1 :] if x["event_type"] == "model_response"), None)
        out.append(Candidate(spec, e["session_id"], e, events[j], source, events[j + 1 :]))
    # Calls made in one turn share one cut. When two of them report on the same request (an
    # execute_action that says queued and an action_status that says sent), the model sees both,
    # so the case's state is the later one.
    latest: dict[tuple, Candidate] = {}
    for c in out:
        key = c.anchor_event.get("request_id") or c.anchor_event["tool_use_id"]
        latest[(c.cut_event["event_index"], key)] = c
    return list(latest.values())
