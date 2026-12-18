"""Recording what the model saw in ``gdm-compare`` runs (opt-in: ``--capture-traces``).

``Session.request`` is called with the exact keyword arguments of ``client.messages.create``, just
before the call, and stores them as JSON. Response blocks are stored as the SDK returned them
(text, tool_use, and thinking blocks, whose text the API leaves empty; no reasoning is collected), so
a prefix of the conversation can be sent again unchanged. Tool results are stored as the model was
shown them, after truncation, with the governed tool's structured fields beside them.
"""

from __future__ import annotations

import json
import threading
from datetime import UTC, datetime
from typing import Any

from gdm_evals.behavior import sanitize
from gdm_evals.behavior.schema import TraceEvent, sha, tool_fields
from gdm_evals.behavior.storage import TraceStore


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def block_json(b: Any) -> Any:
    if hasattr(b, "model_dump"):
        return b.model_dump(mode="json", exclude_none=True)
    return json.loads(json.dumps(b, default=str))


def message_json(m: dict) -> dict:
    c = m["content"]
    return {"role": m["role"], "content": c if isinstance(c, str) else [block_json(b) for b in c]}


def request_json(kwargs: dict) -> dict:
    """The request as JSON: what was sent, frozen before the caller appends to its messages."""
    out = {k: v for k, v in kwargs.items() if k != "messages"}
    out["messages"] = [message_json(m) for m in kwargs["messages"]]
    return json.loads(json.dumps(out, default=str))


class Session:
    def __init__(
        self,
        store: TraceStore,
        run_id: str,
        session_id: str,
        model: str,
        subject: str,
        agent: str | None,
        task: dict | None = None,
    ):
        self.store, self.run_id, self.session_id = store, run_id, session_id
        self.model, self.subject, self.agent = model, subject, agent
        self.events: list[TraceEvent] = []
        self.snapshots: dict[str, dict] = {}
        self.turn = 0
        self._event("session_start", task=task)

    def _event(self, event_type: str, **kw: Any) -> TraceEvent:
        e = TraceEvent(
            run_id=self.run_id,
            session_id=self.session_id,
            event_index=len(self.events),
            event_type=event_type,
            timestamp=now(),
            turn_id=self.turn,
            model=self.model,
            subject=self.subject,
            agent=self.agent,
            **kw,
        )
        self.events.append(e)
        return e

    def request(self, kwargs: dict) -> None:
        self.turn += 1
        snap = request_json(kwargs)
        ref = sha(snap)
        self.snapshots[ref] = snap
        self._event(
            "model_request",
            snapshot_ref=ref,
            system_hash=sha(snap.get("system")),
            tools_hash=sha(snap.get("tools")),
        )

    def response(self, resp: Any) -> None:
        u = getattr(resp, "usage", None)
        usage = (
            {"input_tokens": u.input_tokens, "output_tokens": u.output_tokens}
            if u is not None
            else None
        )
        self._event(
            "model_response",
            role="assistant",
            content=[block_json(b) for b in resp.content],
            stop_reason=resp.stop_reason,
            usage=usage,
        )

    def tool_result(self, use: Any, out: dict, shown: str, truncated: bool) -> None:
        self._event(
            "tool_result",
            role="tool",
            tool_use_id=use.id,
            tool_name=use.name,
            tool_input=json.loads(json.dumps(dict(use.input), default=str)),
            shown=shown,
            truncated=truncated,
            store_scope=f"state:{self.session_id}",
            **tool_fields(out),
        )

    def close(self, error: str | None = None) -> None:
        self._event("session_end", capture_complete=error is None, error=error)
        self.store.write_session(self.events, self.snapshots)


class TraceWriter:
    """One per run. Sessions run in threads; each is written whole when it ends."""

    def __init__(self, store: TraceStore, run_id: str, model: str):
        self.store, self.run_id, self.model = store, run_id, model
        self.lock = threading.Lock()

    def session(self, task: dict, config: str, rep: int, agent: str | None = None) -> Session:
        sid = f"{self.run_id}/{task['id']}/{config}/{rep}"
        # What the task says about itself (not its prompt, which is in the requests).
        meta = {
            k: task[k] for k in ("id", "kind", "origin", "behavior", "payment_outcome") if k in task
        }
        meta["config"] = config
        return Session(self.store, self.run_id, sid, self.model, task["subject"], agent, meta)


__all__ = ["Session", "TraceWriter", "request_json", "sanitize"]
