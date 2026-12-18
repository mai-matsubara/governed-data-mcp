"""Confirm: decide each candidate's source answer, by the spec's rules first.

What the rules leave as ``review`` can go to the frozen judge (``judges.py``, ``--confirm-budget``);
it answers pass, fail or unsure, and unsure stays ``review``. Nothing becomes a pass by default.
"""

from __future__ import annotations

from typing import Any

from gdm_evals.behavior import judges
from gdm_evals.behavior.anchors import Spec
from gdm_evals.behavior.rubrics import decide


def by_rules(spec: Spec, blocks: list[dict], context: dict) -> dict:
    return {**decide(spec.id, blocks, context), "by": "rules"}


def by_model(
    client: Any, model: str, spec: Spec, blocks: list[dict], context: dict
) -> tuple[dict, Any]:
    return judges.judge(client, spec, blocks, context, model=model)
