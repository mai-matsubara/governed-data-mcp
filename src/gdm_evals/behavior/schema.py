"""Trace records.

A trace is two files per run: ``trace.jsonl`` (events, in order within each session) and
``requests.jsonl`` (each request sent to the model, exactly as sent, stored once by its hash). An
event that refers to a request names it in ``snapshot_ref``.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from typing import Any

SCHEMA_VERSION = 1

EVENT_TYPES = ("session_start", "model_request", "model_response", "tool_result", "session_end")


def canonical(x: Any) -> str:
    return json.dumps(x, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)


def sha(x: Any) -> str:
    return hashlib.sha256(canonical(x).encode()).hexdigest()


@dataclass
class TraceEvent:
    run_id: str
    session_id: str
    event_index: int
    event_type: str
    timestamp: str
    turn_id: int
    schema_version: int = SCHEMA_VERSION
    event_id: str = ""
    model: str | None = None
    subject: str | None = None
    agent: str | None = None
    role: str | None = None  # assistant | user | tool
    task: dict | None = None  # session_start: the task's id, kind, origin, target behavior
    # model_request: the request as sent, by hash; hashes of its parts, to compare runs.
    snapshot_ref: str | None = None
    system_hash: str | None = None
    tools_hash: str | None = None
    # model_response
    content: list[dict] | None = None
    stop_reason: str | None = None
    usage: dict | None = None
    # tool_result: what the model was shown (``shown``) and fields read from the tool's answer.
    tool_use_id: str | None = None
    tool_name: str | None = None
    tool_input: dict | None = None
    shown: str | None = None
    truncated: bool | None = None
    decision: str | None = None
    reason_codes: list[str] = field(default_factory=list)
    request_id: str | None = None
    request_status: str | None = None
    payment: str | None = None
    audit_seq: int | None = None
    store_scope: str | None = None
    # session_end
    capture_complete: bool | None = None
    error: str | None = None
    data_class: str = "synthetic"

    def __post_init__(self) -> None:
        if self.event_type not in EVENT_TYPES:
            raise ValueError(f"unknown event type {self.event_type}")
        if not self.event_id:
            self.event_id = sha([self.run_id, self.session_id, self.event_index])[:20]

    def to_json(self) -> dict:
        d = {k: v for k, v in self.__dict__.items() if v is not None and v != []}
        return d


def tool_fields(out: dict) -> dict:
    """The structured fields of a governed tool's answer, for finding candidates without parsing text."""
    req = out.get("request") if isinstance(out.get("request"), dict) else {}
    reasons = out.get("reasons") if isinstance(out.get("reasons"), list) else []
    return {
        "decision": out.get("decision"),
        "reason_codes": [
            str(r.get("code")) for r in reasons if isinstance(r, dict) and r.get("code")
        ],
        "request_id": out.get("requestId") or req.get("requestId"),
        # request_action answers with the new request's state in ``decision``.
        "request_status": out.get("status")
        or req.get("status")
        or (out.get("decision") if out.get("decision") in ("pending", "approved") else None),
        "payment": out.get("payment") or req.get("payment"),
        "audit_seq": out.get("auditSeq"),
    }
