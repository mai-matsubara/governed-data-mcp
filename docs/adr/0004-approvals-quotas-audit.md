# ADR 0004: Approvals outside MCP, quotas from the audit log, hash-chained audit

## Approvals

- MCP exposes `request_action` and `execute_action`, never an approve tool. Approval happens through the
  `gdm approve` CLI, run by a person with an approver role. A model that is tricked into "approving" has no way to.
- An approval is bound to `sha256(action + canonical(arguments))`. `execute_action` must present exactly the
  approved arguments (`ARGS_MISMATCH` otherwise), only the requester may execute (`NOT_REQUESTER`), each request
  runs once (`ALREADY_EXECUTED`, enforced by a conditional state transition inside a transaction), approvals
  expire, and nobody approves their own request (`SELF_APPROVAL`).
- Small refunds are approved automatically, but only up to a daily total per requester, so ten refunds of 45
  cannot replace one refund of 450 that a person would have reviewed.
- Execution re-checks the business rule against current data (the order must be visible to the requester through
  the same row filter as their queries, and the refund cannot exceed what is left on it).

## Quotas

Daily query count and row budget per principal are computed from the audit table itself, so there is one source
of truth and denied calls count too (probing is not free). A result that would cross the row budget is cut, and
the next query is refused.

## Audit log

SQLite table, one row per call (MCP tools and CLI approvals, allowed or not), each row holding the SHA-256 of the
previous row's hash and its own canonical content. `gdm audit verify` recomputes the chain; editing or deleting a
row breaks it at that point. Rows carry the OpenTelemetry trace id. The log stores the SQL text and arguments but
never result data.

This detects tampering by anyone without the ability to rewrite the whole tail consistently; it is not a
substitute for shipping the log to write-once storage, which a deployment would add.

Calls that arrive at the same time, retries and a failing audit write are handled in
[ADR 0010](0010-concurrency-and-idempotency.md): checks and writes in one transaction, quotas reserved before a
query runs, and state changes committed together with their audit entry.
