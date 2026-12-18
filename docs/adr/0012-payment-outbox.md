# ADR 0012: Sending refunds to a payment provider through an outbox

## Context

Until now an executed refund was a row in the ledger. A real refund also moves money at a payment provider,
over the network, and that call cannot be part of the database transaction:

- Calling the provider inside the transaction and rolling back on failure does not undo the payment. A
  timeout is worse: the provider may have paid, and the caller cannot tell.
- Calling it after the commit loses the payment if the server dies in between; the ledger says refunded,
  the money never moved.

The goal is that each executed refund ends as one refund at the provider, under provider failures,
timeouts, duplicate delivery, and workers dying mid-send, and that a check afterwards proves it.

## Decision

**Outbox.** Executing a refund writes three things in one transaction: the ledger row, an outbox row
(`payment_outbox`, keyed by the request id) and the audit entry. Either all three exist or none do
(tested by failing the audit write: no outbox row). The tool answers `payment: "queued"`; "executed" means the
refund is recorded, not that the money moved. `action_status` on the request then reports where the money is:
`queued` (the outbox row is pending), `sent` (the provider accepted it, with the time) or `dead`. It does not
show the provider's error text.

**Workers send.** `gdm payments-worker` leases due rows (Postgres: `FOR UPDATE SKIP LOCKED`, so workers on
several machines take different rows without waiting; SQLite: a lease column under the write lock), posts each
to the provider with the **request id as the `Idempotency-Key`**, and marks it sent. A row whose lease ran out
(its worker died) is due again.

**At least once, de-duplicated by key.** Every outcome other than a clear success, a timeout included, is
treated as unknown and retried later with the same key. A provider that honours idempotency keys records the
first call and answers every repeat with the first result, so a refund is sent at least once and recorded once.
This is not "exactly once" delivery: the same payment can cross the network several times (up to 7 calls for one
key in the tests). It holds only because the provider de-duplicates; the control test below shows what happens
when it does not.

**Retries and the dead state.** Exponential backoff with jitter (from 500 ms, capped at 30 s). After 8 attempts,
or at once on an answer that a retry cannot fix (409: the key was used with a different body; 400), the row goes
to `dead`. `gdm payments dead` lists them, `gdm payments requeue <id>` puts one back after someone looked at it.
That is the whole dead-letter queue: a state and two commands.

**Reconciliation.** `gdm reconcile --provider URL` compares the ledger and the outbox with the provider's records
and counts mismatches: marked sent but missing at the provider, at the provider but not in the ledger, a
different amount or order, more than one provider refund for one ledger refund, a ledger refund with no outbox row.
A refund that is at the provider while its row is not yet marked sent (a worker died in between) is listed
separately and is not a mismatch: the next attempt marks it.

## Measured

[`server/test/payments.test.ts`](../../server/test/payments.test.ts): 40 executed refunds, three worker processes
sharing the outbox, a fake provider ([`server/src/fakepay.ts`](../../server/src/fakepay.ts)) that fails 20% of calls
before recording, 15% after recording (the caller sees an error although the refund happened), and answers 15%
after the worker's timeout; workers send 30% of payments twice at once and exit after 10% of accepted payments
before marking them sent, and are restarted. One run each:

| State | At the provider | Sent | Dead | Mismatches | Provider calls | Repeats answered by key | Worker exits |
|---|---|---|---|---|---|---|---|
| SQLite file | 40 | 40 | 0 | 0 | 120 | 57 | 7 |
| shared Postgres | 40 | 40 | 0 | 0 | 101 | 40 | 5 |
| control: provider ignores the key (SQLite) | 67 | 40 | 0 | 18 duplicated | 85 | 0 | 1 |

The counts of calls and exits vary between runs; the first five columns are asserted.

## Not covered

- A real provider. The fake one de-duplicates in memory; a real provider keeps keys for a limited time
  (often a day or more), so a payment retried after that window could be paid twice. Keep `maxAttempts` and the
  backoff cap well inside it, and requeue dead payments only after checking the provider.
- Partial failures at the provider beyond "recorded or not" (a refund accepted and later reversed).
- Provider records fetched in one call. A real reconciliation pages through them by date.
- Ordering: payments are sent in no particular order.
