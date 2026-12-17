# ADR 0010: Calls that arrive at the same time, retries, and an audit log that cannot be written

## Context

Every limit in [ADR 0004](0004-approvals-quotas-audit.md) is a read followed later by a write: count today's
queries, run the query, write the audit entry; sum what was refunded on an order, look the order up, record the
refund. Between the read and the write the server awaits the database, so other calls run in between. Tests that
send calls together with `Promise.all` ([`server/test/concurrency.test.ts`](../../server/test/concurrency.test.ts))
were written first, against the code before this change:

| Sent together | Expected | Before this change |
|---|---|---|
| 5 queries when 1 is left of the daily 50 | 1 allowed | 5 allowed |
| 2 queries of 400 rows on a 500-row daily budget | at most 500 rows | 800 rows |
| 5 refund requests of 45 (auto-approved up to 150 a day) | 3 approved automatically | 5 (225) |
| 4 requests when 1 is left of the daily 20 | 1 created | 4 |
| 2 approved refunds on one order, each 60% of it, executed together | 1 executed | see below |

The two refunds were executed correctly, one of them refused, in every natural run: through one DuckDB
connection and through the Postgres connection pool alike. In one Node process the step from "the order lookup
answered" to "the refund is recorded" has no further `await`, so the first call finishes before the second
lookup's answer is handled. The window opens when both lookups answer in the same turn of the event loop, which a
test can force, and when two server processes share the state file (stdio and HTTP at once, or two replicas).
Forced, and with two processes, both refunds went through and the order was refunded 120%.

## Decision

**Check and write in one transaction.** SQLite `BEGIN IMMEDIATE` takes the write lock at the start, so the reads
inside it see every earlier write, from this process or another one on the same file.

- **Refunds.** The order lookup stays outside (it runs in the requester's own database, through their row
  filter). Inside the transaction the server reads the request's status and the sum already refunded on the order
  again, then moves the request to `executed` and records the refund, or refuses with `AMOUNT_EXCEEDS_ORDER`. The
  order's amount comes from the earlier lookup; orders do not change while the server runs, and a deployment where
  they can would need the refund ledger and the order in one database, or a lock on the order there.
- **Requests.** The daily count and the auto-approved total are read again in the transaction that inserts the
  request.
- **Query quotas: reserve, then settle.** Before a query runs, one transaction counts today's audit entries plus
  the reservations of queries still running, and reserves one call and the rows this query may return (what is
  left of the budget, at most `max_rows`). The result is cut to the reserved rows. The query's audit entry
  removes the reservation in the same transaction that writes it, so usage is never counted twice or not at all.
  The cost: while a query holds the rest of the row budget, a second query is refused rather than queued, even if
  the first returns fewer rows. A reservation left by a process that died stops counting after 10 minutes.

**Idempotency keys.** `request_action` takes an optional `idempotency_key`. The same person sending the same key
with the same action, arguments and agent gets the first request back (`replayed: true`) instead of a second one;
the same key with anything different is refused (`IDEMPOTENCY_KEY_REUSED`). Keys are unique per person
(`UNIQUE(requester, idempotency_key)`), and the lookup is repeated inside the inserting transaction, so retries
sent together also yield one request. `execute_action` needs no key: a request runs once by its state transition.

**The audit entry commits with the change.** Before this change a request, an approval or a refund was committed
first and its audit entry written afterwards. With the audit write failing (tested by a trigger that aborts every
insert), the caller got an error and no data, but the request existed and the refund was recorded with no audit
entry. Now the state change runs inside the audit entry's transaction: both commit or neither does. Reads already
failed closed (rows are returned only after their entry is written) and still do.

## Not covered

- An external payment system. Recording a refund here is the effect; a real one would call a payment API, which
  cannot join this transaction. That needs an outbox (record the intent with the audit entry, a worker sends it
  with the request id as the provider's idempotency key) and reconciliation. Not built.
- Several servers on several machines. The guarantees rest on one SQLite file and its lock; replicas would move
  the ledger, quotas and audit to a shared database with the same transactions (row locks or serializable).
- The quota's row reservation is coarse (one query may hold the whole budget), and a reservation from a crashed
  process holds its quota for up to 10 minutes.

Later: state shared by servers on several machines, and quota rows charged when a query settles instead of
reserved before it runs, are in [ADR 0011](0011-shared-state-postgres.md).
