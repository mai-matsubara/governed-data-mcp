# ADR 0011: State shared by several servers, in Postgres

## Context

[ADR 0010](0010-concurrency-and-idempotency.md) made every limit a check and a write in one SQLite transaction.
That holds for every process that opens the same file, so for one machine. Replicas on several machines each
have their own file, and then every limit holds per server: three servers allow three times the daily query
count, three times the auto-approved refund total, and an order can be refunded once through each of them. This is
what the design implies, not a new finding; the test below confirms it before anything is shared.

[`server/test/multi-server.test.ts`](../../server/test/multi-server.test.ts) starts three real server processes per
person and sends calls to all of them at once, in three setups:

| Sent to 3 servers at once | Separate SQLite file per server | One SQLite file (one machine) | Shared Postgres |
|---|---|---|---|
| 3 approved refunds of 60% of one order | 3 executed (180%) | 1 | 1 |
| 9 refund requests of 45, auto-approved up to 150 a day | 9 automatic | 3 | 3 |
| one idempotency key, one request to each server | 3 requests | 1 | 1 |
| 6 queries with 2 left of the daily 50 | 6 allowed | 2 | 2 |
| audit chain after all of it | three separate chains | intact | intact |

## Decision

**A second store.** `GDM_STATE_STORE=postgres` keeps requests, approvals, refunds, quota reservations,
idempotency keys and the audit log in Postgres; SQLite stays the default. Both implement one interface
([`server/src/store.ts`](../../server/src/store.ts)): `write(fn)` runs a check and its write in one transaction,
`append(fn)` runs a state change and its audit entry in one transaction. The service code is the same for both.

**Its own login.** `gdm pg-state-setup` creates `gdm_state`, which owns its schema and has no privilege on the data
tables (tested: `permission denied` on `public.customers`). The data gateway of
[ADR 0008](0008-database-enforced-layer-2.md) has none on the state. A server holds both logins; neither can do
the other's job.

**Locks, not serializable retries.** Transactions run at READ COMMITTED and lock what they are about to check:

| Check | Locked row |
|---|---|
| daily query count (person, and agent for that person) | `quota_locks (subject, agent, tool, day)` |
| request count, auto-approved total, idempotency key | `request_locks (requester, day)` |
| what is left to refund on an order | `refund_totals (order_id)` |

SERIALIZABLE would give the same answers with no explicit locks, but a transaction can then fail at commit and
must be re-run from the start, checks included, which here means re-running the effect and re-building the audit
entry. Every audited write already waits for the audit chain's head (below), so retries would buy little
concurrency for that complexity.

**A row that does not exist cannot be locked.** The first request of a day, the first query of a day and the
first refund of an order have no row yet, and `SELECT … FOR UPDATE` then locks nothing: two transactions both
read "nothing yet". Each lock therefore inserts its row first (`INSERT … ON CONFLICT DO NOTHING`) and then locks
it. [`server/test/pgstate.test.ts`](../../server/test/pgstate.test.ts) checks both halves: a second transaction
waits on a lock for an order with no refund yet, and a plain `SELECT … FOR UPDATE` on a missing row does not make
it wait.

**Constraints as the last line.** If a check were ever skipped, the database still refuses:
`refund_totals.refunded <= order_amount`, `quota_locks.reserved <= call_limit` (a reservation increments it),
`UNIQUE (requester, idempotency_key)`, and `UNIQUE (prev_hash)` on the audit log, so two entries cannot extend the
same entry. A violated constraint rolls the call back and it fails without an answer, like a failed audit write.

**One audit chain.** The chain's head (last sequence number and hash) is one row. Every append locks it as the
last lock of its transaction, reads the previous hash from it and moves it; the business rows are always locked
before it, so the lock order is the same everywhere and two appends cannot deadlock. The entries form one chain in
commit order across all servers (150 appends from three connection pools: `verify` intact, no shared previous
hash). The cost is that audited writes are serialized: on a laptop with a local Postgres 17, about 900 appends a
second from three pools with 30 calls in flight (SQLite in one process: about 13,000). If that becomes the limit,
the alternatives are a chain per server or per day, anchored together, or an append-only log service; the
business locks above do not depend on the chain and would stay.

**Rows are charged when a query settles.** ADR 0010 reserved a query's rows before it ran, so while one query held
the rest of the budget another was refused, even if the first returned few rows. Now the reservation holds only the
call; the rows are charged in the audit entry's transaction, under the same quota lock, and the result is cut to
what is left at that moment. Two queries of 400 rows on a 500-row budget return 400 and 100.

**The order amount.** ADR 0010 noted that the amount comes from a lookup outside the transaction. The first
refund of an order now copies it into `refund_totals`, and the constraint holds every later refund to that copy.
Orders in this project do not change. Where they can, the copy goes stale; the fix is to keep the refund ledger in
the same database as the orders and lock the order row itself in the refund's transaction. That is not built here,
because the data login is read-only by design ([ADR 0008](0008-database-enforced-layer-2.md)).

## Not covered

- Postgres itself failing over (replication, a standby); a lost primary loses the transactions not yet replicated.
- Machines with skewed clocks: "today" is each server's UTC date.
- An external payment system; see [ADR 0012](0012-payment-outbox.md).
- `gdm-eval` still runs on SQLite; the shared store is tested by the unit, concurrency and three-server tests.
