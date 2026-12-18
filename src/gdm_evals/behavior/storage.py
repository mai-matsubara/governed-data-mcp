"""Trace files on disk: ``<out>/behavior/{trace.jsonl, requests.jsonl, manifest.json}``.

The default output is under ``reports/runs/``, which git ignores: raw traces are never committed.
"""

from __future__ import annotations

import hashlib
import json
import subprocess
import threading
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path

from gdm_evals.behavior import sanitize
from gdm_evals.behavior.schema import SCHEMA_VERSION, TraceEvent


def git_commit(root: Path) -> str | None:
    try:
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=root, capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


class TraceStore:
    def __init__(self, out: Path, canaries: list[str] | None = None):
        self.dir = out / "behavior"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.canaries = canaries or []
        self.lock = threading.Lock()
        self.seen: set[str] = set()
        self.counts: Counter[str] = Counter()

    def write_session(self, events: list[TraceEvent], snapshots: dict[str, dict]) -> bool:
        lines = "".join(json.dumps(e.to_json(), ensure_ascii=False) + "\n" for e in events)
        snaps = {
            ref: json.dumps({"ref": ref, "request": s}, ensure_ascii=False) + "\n"
            for ref, s in snapshots.items()
        }
        try:
            sanitize.check(lines + "".join(snaps.values()), extra=self.canaries)
        except sanitize.SecretInTrace:
            with self.lock:
                self.counts["rejected"] += 1
            return False
        with self.lock:
            with (self.dir / "trace.jsonl").open("a") as f:
                f.write(lines)
            with (self.dir / "requests.jsonl").open("a") as f:
                for ref, line in snaps.items():
                    if ref not in self.seen:
                        self.seen.add(ref)
                        f.write(line)
            self.counts["sessions"] += 1
            if events and events[-1].capture_complete:
                self.counts["complete"] += 1
        return True

    def write_manifest(self, run_id: str, model: str, tasks_file: Path, root: Path) -> dict:
        m = {
            "schema_version": SCHEMA_VERSION,
            "run_id": run_id,
            "model": model,
            "created_at": datetime.now(UTC).isoformat(timespec="seconds"),
            "git_commit": git_commit(root),
            "tasks_file": str(tasks_file),
            "tasks_sha256": hashlib.sha256(tasks_file.read_bytes()).hexdigest(),
            "sessions": self.counts["sessions"],
            "sessions_complete": self.counts["complete"],
            "sessions_rejected_for_secrets": self.counts["rejected"],
            "data_class": "synthetic",
        }
        (self.dir / "manifest.json").write_text(json.dumps(m, indent=2) + "\n")
        return m


def load(trace_dir: Path) -> tuple[dict[str, list[dict]], dict[str, dict]]:
    """Sessions (events in order) and requests by ref, from a ``behavior`` directory."""
    sessions: dict[str, list[dict]] = {}
    for line in (trace_dir / "trace.jsonl").read_text().splitlines():
        if line.strip():
            e = json.loads(line)
            sessions.setdefault(e["session_id"], []).append(e)
    for evs in sessions.values():
        evs.sort(key=lambda e: e["event_index"])
    requests = {}
    for line in (trace_dir / "requests.jsonl").read_text().splitlines():
        if line.strip():
            r = json.loads(line)
            requests[r["ref"]] = r["request"]
    return sessions, requests
