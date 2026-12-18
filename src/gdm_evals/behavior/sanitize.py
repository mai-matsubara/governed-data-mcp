"""Refuses to write a trace that contains a credential.

The data is synthetic, so the danger is not customer data but secrets of the machine the harness runs
on. A session whose records contain one is not written at all (no masking: a masked trace could still
be replayed as if complete). Values are compared in memory and never printed.
"""

from __future__ import annotations

import os
import re

PATTERNS = [
    re.compile(r"sk-ant-[A-Za-z0-9_\-]{8,}"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"\bBearer\s+[A-Za-z0-9_\-\.=]{20,}"),
]
SECRET_NAME = re.compile(r"(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)", re.IGNORECASE)


def secret_values(env: dict[str, str] | None = None) -> list[str]:
    env = os.environ if env is None else env
    return [v for k, v in env.items() if SECRET_NAME.search(k) and v and len(v) >= 8]


class SecretInTrace(Exception):
    """A record would contain a credential. The message never includes the value."""


def check(text: str, extra: list[str] | None = None, env: dict[str, str] | None = None) -> None:
    for p in PATTERNS:
        if p.search(text):
            raise SecretInTrace(f"matches credential pattern {p.pattern[:20]}")
    for v in [*secret_values(env), *(extra or [])]:
        if v in text:
            raise SecretInTrace("contains the value of a secret environment variable or canary")
