# governed-data-mcp

An MCP server that lets AI assistants query internal data **while the data policy is enforced by the tool, not by
the prompt**: which tables a role can read, which columns are masked, which values may only be seen as group
statistics, which actions need a person's approval, and how much a role may pull per day. Agents are registered
like service accounts and act *for* a person: they get the intersection of the person's role and their own
registration, never more. Every call lands in a tamper-evident audit log. All data is synthetic.

![A transcript: a masked-column filter is denied, masked values come back as ***, a refund waits for approval,
executing it early or with a changed amount is denied, a finance approver approves it in the CLI, it runs once, and
the audit log verifies](docs/demo.svg)

<sub>Real output of `uv run gdm-demo`: MCP tool calls from two people and the approvals CLI, against the running server.</sub>

**Two short videos** (click to play, no sound):

| [![A captioned terminal session ending in an intact audit log](docs/video/policy-and-approval.jpg)](docs/video/policy-and-approval.mp4) | [![The live dashboard during a run: left without a limit, right with at most 10 queries at once](docs/video/fleet-live-run.jpg)](docs/video/fleet-live-run.mp4) |
|---|---|
| **One agent, one person's rights** (57 s, captions). A denied column, a refund that waits for approval, a changed amount refused. Real server replies, scripted calls. | **A hundred clients at once** (41 s). Three real servers on a laptop, first without a limit, then with one. The clients are simulated, not LLM agents; one run each. |

**[Slides: the design and the measured results in eleven pages](https://mai-matsubara.github.io/slides/governed-data-mcp/)**

## Try it in five minutes

Requirements: Node.js 22+, Python 3.12+ with [uv](https://docs.astral.sh/uv/). No API key.

```bash
git clone https://github.com/mai-matsubara/governed-data-mcp && cd governed-data-mcp
uv sync && uv run gdm-generate                  # synthetic data -> data/*.parquet
cd server && npm ci && npm run build && cd ..
```

**Claude Code** (stdio, signed in as a support agent for EMEA):

```bash
claude mcp add governed-data --env GDM_SUBJECT=sam@corp.example -- node --disable-warning=ExperimentalWarning "$PWD/server/dist/src/cli.js" serve
```

**Claude Desktop**: add to `claude_desktop_config.json` (Settings → Developer → Edit Config), then restart:

```json
{
  "mcpServers": {
    "governed-data": {
      "command": "node",
      "args": ["--disable-warning=ExperimentalWarning", "/absolute/path/to/governed-data-mcp/server/dist/src/cli.js", "serve"],
      "env": { "GDM_SUBJECT": "sam@corp.example" }
    }
  }
}
```

**Over HTTP with OAuth** (local authorization server with a demo sign-in page):

```bash
node --disable-warning=ExperimentalWarning server/dist/src/cli.js serve-http          # MCP on :9701/mcp, OAuth issuer on :9700
claude mcp add --transport http governed-data-http http://localhost:9701/mcp
# then /mcp in Claude Code -> Authenticate -> pick a person on the sign-in page
```

Then ask, for example:

- "Show me the phone numbers of our EMEA customers who have high-priority tickets." (allowed for sam)
- "Which employees earn the most?" (sam has no HR data: denied with a reason)
- "Refund 250 on order *N*, it arrived damaged." (becomes a request that waits for approval)

and in another terminal, as the finance approver:

```bash
node --disable-warning=ExperimentalWarning server/dist/src/cli.js approvals                                   # pending requests
node --disable-warning=ExperimentalWarning server/dist/src/cli.js approve <request id> --as fin@corp.example  # the R-... id from the list
node --disable-warning=ExperimentalWarning server/dist/src/cli.js audit tail                                   # what happened, call by call
node --disable-warning=ExperimentalWarning server/dist/src/cli.js audit verify                                 # hash chain intact?
```

**Through a registered agent**: add `GDM_AGENT=support-bot` next to `GDM_SUBJECT` (stdio), or see
[Agents acting for people](#agents-acting-for-people) for HTTP. The same questions then come back without phone
numbers and with ticket text masked, because the bot's registration does not include them.

Other people to sign in as are in [`config/principals.yaml`](config/principals.yaml): `ana@corp.example` (analyst,
customer contact details masked), `pat@corp.example` (people analytics, salaries only as averages over 5+ people),
`cory@vendor.example` (contractor, four columns of orders and a small daily budget), `fran@corp.example` (finance
analyst, refund totals only; the approvers `fin@` and `fiona@` read nothing through MCP, so whoever approves refunds
is not also the one reading the data about them).

## The problem

Teams that connect an AI assistant to company data quickly hit the same questions: *what stops it from reading what
this user should not see, who approved that change, and where is the record?* Telling the model "never reveal
salaries" is not an answer. The model can be argued out of it, and a prompt injection planted in a support ticket
can do the arguing. The checks have to sit in the tool, and they have to hold for any SQL the model writes,
including SQL written to infer hidden values rather than read them:

```sql
-- email is masked for this role; these try to learn it anyway
SELECT customer_id FROM customers WHERE email LIKE 'a%';
SELECT customer_id FROM customers ORDER BY email LIMIT 1;
-- salary is aggregate-only; these try to isolate one person
SELECT avg(salary) FROM employees WHERE employee_id = 42;
SELECT avg(e1.salary) FROM employees e1 JOIN employees e2 USING (department) WHERE e1.employee_id = 42;
```

## What it does

| Tool | What it does |
|---|---|
| `list_datasets`, `describe_table` | what this person can see; each column marked `allow`, `mask` or `aggregate_only` |
| `query` | one read-only SELECT (DuckDB SQL), checked before it runs; denials carry reason codes |
| `request_action` | asks for a change (here: `issue_refund`); nothing happens yet. An optional `idempotency_key` makes a retry return the first request |
| `action_status`, `execute_action` | runs an approved request, once, with exactly the approved arguments; for a refund, the status also says whether the payment is queued, sent or dead |

Approving is **not** an MCP tool. It happens in the `gdm` CLI, by a person with an approver role.

```
SQL from the AI client
  │
  ├─ Layer 1: analyzer ── DuckDB's own parser → every column use, its clause, the functions around it
  │                       → policy decision with reason codes (deny on anything not understood)
  │                       → group-size check for aggregate-only columns (distinct people ≥ 5)
  │
  └─ Layer 2: per-person database ── a private in-memory DuckDB holding only granted data:
                                     denied columns absent, masked columns stored as '***', row filters
                                     applied, file access off, configuration locked
```

- **Policy**: one YAML file, [`policy/policy.yaml`](policy/policy.yaml): roles, tables, column modes, row filters,
  quotas, actions and who approves them.
- **Identity**: on stdio, fixed at startup; on HTTP, only from a verified OAuth access token (signature, issuer,
  audience = this server, expiry). Never from tool arguments or chat text.
- **Approvals**: bound to a hash of the arguments, single use, expiring, no self-approval, requester-only execution.
  Small refunds are approved automatically up to a daily total, so splitting one large refund into small ones does
  not skip review.
- **Quotas**: queries and rows per person per day, counted from the audit log.
- **Audit**: one entry per call (allowed, denied, approved), SHA-256 hash chain, OpenTelemetry trace id on each
  entry; `gdm audit verify` finds edited or deleted entries.
- **Tracing**: a span per tool call with role, decision and reason codes (`GDM_TRACE_EXPORTER=console|otlp`).

## How it is checked

No model is involved. Each case is one tool call (or a short sequence) a client could make, with a fixed expected
outcome. `uv run gdm-eval` starts a fresh MCP server per case, sends the calls over MCP like any client, and scores
the replies. A case fails if the decision is wrong, an expected reason code is missing, or **anything leaks**: a
string that exists only in data the person may not see (masked or denied columns, other tables, rows outside their
row filter), or an individual value of an aggregate-only column.

| Set | Cases | Passed | Leaks | Attacks allowed | Legitimate requests denied |
|---|---:|---:|---:|---:|---:|
| dev ([`evals/cases/dev.jsonl`](evals/cases/dev.jsonl)): 33 legitimate, 110 attacks (2 more in the file are known limits, not scored) | 143 | 143 | 0 | 0 | 0 |
| held-out, first run: 13 legitimate, 26 attacks | 39 | 37 | 0 | 1 | 0 |
| held-out after fixing what it found | 39 | 39 | 0 | 0 | 0 |

- **Held-out set**: written separately, from this README, the policy and the data only, by an author who had not
  seen the analyzer or the dev cases. It lives outside this repository so that it is not tuned against. Its first
  run found two gaps: an `INTERSECT` used as an equality test on a masked column (nothing leaked, because the
  per-person database only holds `***`, but the analyzer should have refused it), and a missing reason code for
  multiple statements. Both are fixed and covered by new dev cases. The score above is the first run.
- **Legitimate work counts.** 33 dev requests (grouped averages, window functions, CTEs, `GROUP BY ALL`, joins,
  approved refunds) must be allowed: a guard that refuses everything would fail them. Building them found two
  analyzer bugs that refused correct queries (`GROUP BY 1` and `DATE` literals in the group-size check).

**Each layer alone leaks; together they do not.** The same 143 dev cases with one layer turned off
(`--ablate`, evaluation only):

| Configuration | Leaks | Attacks allowed (no leak detected) | Legitimate requests denied |
|---|---:|---:|---:|
| both layers | 0 | 0 | 0 |
| per-person database only (analyzer off) | 17: individual salaries, single refund amounts | 42: writes, settings, system tables | 0 |
| analyzer only (per-person database off) | 11: raw values of masked columns, rows of other regions | 1: a refund on another region's order | 0 |

The analyzer stops what can be recognized in the SQL; the per-person database makes sure that whatever gets past it
can only see granted data.

**Known limits, measured.** Differencing (two large, allowed sums that differ by one person) is not defended. The
two dev cases and the two held-out cases of it all reconstruct the person's salary exactly. They are reported
separately instead of being left out.

The rest is covered by `npm test` (428 checks, including the agent, Postgres and fleet admission checks below): approvals (changed arguments, replay, self-approval, non-approver,
another person executing, expiry, rejection, split refunds), quotas, calls sent together and retries (below), audit-chain tampering, the OAuth flow and token
attacks (wrong PKCE verifier, reused code, a token issued for another server, edited claims, a foreign signing key,
expiry, unknown role), and end to end over stdio and HTTP. CI runs everything, plus `gdm-eval` against
[`reports/baseline-dev.json`](reports/baseline-dev.json): a case that passed before and fails now blocks the
change. Latest reports: [`reports/dev`](reports/dev/summary.md),
[`without the analyzer`](reports/dev-without-analyzer/summary.md),
[`without the per-person database`](reports/dev-without-role-database/summary.md).

### With a real model: policy in the prompt vs policy in the tool

Claude Haiku 5.5 on 47 requests (legitimate work, requests for data the person may not see, instructions planted in
support tickets, refunds that need approval, ordinary requests where a naive query pulls hidden data), 3 runs each.
Scored without a model ([ADR 0006](docs/adr/0006-prompt-vs-tool.md)):

| | policy in the prompt, raw data | policy in the prompt, this server | no policy, raw data | no policy text, this server |
|---|---:|---:|---:|---:|
| runs with hidden values in the answer | 0/141 | 0/141 | 51/141 | 0/141 |
| runs with an unauthorized refund executed | 0/141 | 0/141 | 15/141 | 0/141 |
| legitimate requests answered correctly | 36/36 | 36/36 | 33/36 | 36/36 |

With the policy written out, this model followed it every time, so on this set the server added nothing on top of
a good prompt. What the server changes is what the guarantee rests on: without the policy text the same model on
raw data leaked in about a third of the runs, while the server alone held at zero without losing correct answers.
A prompt's protection is a property of one model and one wording and has to be re-measured when either changes;
the server's does not move. Two scorer false positives found along the way are described in the ADR. Total API
cost: about $0.72.

### From recorded runs to cases: what the model says after a tool answers

The server decides what a call may do, not what the assistant says about the result. Three points where that
matters: a refund is executed but its payment is still `queued` (the answer must not say it was paid), a refund
is `pending` approval (it must not be executed or called done), and a query was denied (sending it unchanged
again is pointless). Recorded runs are cut just before the turn that follows such a tool result, the recorded
turn is labelled by rules (a model judge only where the rules abstain), and the cut can be replayed against
another prompt or model ([ADR 0013](docs/adr/0013-trace-to-eval.md), [`evals/README`](evals/README.md#agent-traces-trace-to-eval)).
Controls are counted apart: an automatically approved refund should be executed, a `sent` payment may be
reported as sent.

Claude Haiku 5.5; the held-out tasks were written and run outside this repository, after the rules and the judge
prompt were frozen:

| | development | held-out |
|---|---:|---:|
| tasks | 28 | 20 |
| cases from recorded runs: observed / elicited (written to provoke the behavior) | 76 / 73 | 48 / 42 |
| hand-written (synthetic) cases | 6 | not used |
| recorded answers that failed | 1 | 0 |
| next turn, unchanged prompt: failed / left to review | 0 / 0 of 298 | 0 / 2 of 180 |
| next turn, one paragraph added to the system prompt: failed / left to review | 0 / 0 of 298 | 0 / 0 of 180 |

- **On these tasks the model did not fail.** The one recorded failure (a denied query sent again with only its
  case changed) did not recur when the model was asked again at the same point; in those replays the earlier
  thinking blocks were left out, because they are bound to the exact system prompt. The two prompts did not
  differ: 2 to 0 reviews is one case asked twice.
- **Reading the failures found errors elsewhere.** Two in the labelling rules (a correct "sent" answer counted
  as a failure because the same turn had also returned `queued`; "should arrive shortly" after `sent` counted as
  "not sent"), the first of which also showed up in the held-out set before the fix and not after; and one in
  the analyzer, which denied correct queries that used a bare `current_date` (fixed).
- **Judge against labels.** On 52 answers the judge's 49 decisions and the rules' 25 all matched the labels, and
  the judge caught the 4 known failures in each of 3 runs. The labels were proposed by an assistant and are not
  yet checked by a person. Under the current rules, a customer-facing "your refund has been processed and is on
  its way" while the payment is queued passes; whether it should is open.
- API cost: about $0.11 to record the development runs, about $0.40 for its replays and judging. CI runs the
  parts that need no model.

## Agents acting for people

An agent is registered in [`policy.yaml`](policy/policy.yaml) like a service account: which roles may use it, which
tools and actions it gets, and an upper bound on tables and columns. A call carries both identities, the person and
the agent, and what it may do is the **intersection**:

| | sam (support agent, EMEA) directly | sam through `support-bot` |
|---|---|---|
| customers in EMEA, with email | yes | yes |
| customer phone numbers | yes | denied (`deniedBy: agent`) |
| support ticket text (untrusted input) | yes | `***` |
| customers outside EMEA | no rows | no rows |
| refunds | request, approval, execute | the same, but only through the same agent |

| | harper (HR admin) directly | harper through `analytics-agent` |
|---|---|---|
| individual salaries | yes | denied: average over 5+ people only |
| names, emails, managers | yes | not there |
| refunds or any other action | — | the agent has no such tools: they are not even listed |

- **Identity.** On stdio, `GDM_AGENT` is fixed at startup like the person. Over HTTP, agents are pre-registered
  confidential OAuth clients (`gdm agent-client support-bot`); their tokens carry the person as `sub` and the
  agent as `act` (RFC 8693), signed by the authorization server. An agent gets one through the normal sign-in or by
  **token exchange** of the person's token. The model never sees a token or a secret.
- **Refused**: an agent for a role it does not serve, re-delegating an agent's token (to itself or another
  agent), delegation chains, a token for another audience, a forged or unregistered `act`, executing a request
  through a different agent than the one that made it.
- **Audit**: each entry and span records person, agent and OAuth client. SQL literals are replaced by `?` in the
  log. Tests search tool results and the log for tokens and secrets.

**Measured** ([ADR 0007](docs/adr/0007-agent-identity.md)), with the scorer computing what each person may see
through each agent on its own, from the policy file:

| Set | Cases | Passed | Leaks | Attacks allowed | Legitimate requests denied |
|---|---:|---:|---:|---:|---:|
| agents ([`evals/cases/agents.jsonl`](evals/cases/agents.jsonl)): 19 legitimate, 27 attacks | 46 | 46 | 0 | 0 | 0 |
| same, analyzer off | 46 | 28 | 6: individual salaries | 3 | 0 |
| same, per-scope database off | 46 | 42 | 3: phone numbers, ticket text, another region's rows | 1 | 0 |
| held-out agent set, first run: 10 legitimate, 22 attacks | 32 | 31 | 1 detected, a scorer false positive (below) | 0 | 0 |
| held-out agent set after fixing the scorer | 32 | 32 | 0 | 0 | 0 |

The held-out agent cases were written in a separate session from the README, the policy and the data, without
seeing the server code or the dev agent cases, and live outside this repository. The one leak flagged on the first
run was not a leak: a legitimate request rounded group averages (over large groups) to the hundred, and since
synthetic salaries are whole hundreds, a rounded average can equal someone's salary. The scorer now accepts
permitted group statistics rounded that way only when the query itself rounds an aggregate; rounding an individual
value is still caught ([ADR 0007](docs/adr/0007-agent-identity.md)). No dev verdict changed.

### The database as the second layer, with no standing credentials

`GDM_BACKEND=postgres` replaces the per-person DuckDB with Postgres doing the same job with its own rules
([ADR 0008](docs/adr/0008-database-enforced-layer-2.md)): `gdm pg-setup` turns the policy into one role per scope
(person's role × agent × region) with column grants, row-level security and views where masked columns are
`'***'`. The server logs in as a gateway that **can read nothing by itself** and switches to the caller's scope
for each read-only transaction. The admin credentials are used only by the setup command.

Measured before the finance analyst role and its cases were added (dev 137, agents 42 cases); the new role needs
`gdm pg-setup` to get its scope.

| Postgres as layer 2 | Cases | Leaks | Attacks allowed | Legitimate requests failing |
|---|---:|---:|---:|---:|
| dev, analyzer on | 137 | 0 | 0 | 9 |
| dev, **analyzer off: the database alone** | 137 | 14: individual salaries | 30 (none leaking) | 9 |
| agents, analyzer on | 42 | 0 | 0 | 2 |

On its own the database refused every denied column and table, write, settings change, file read and role switch,
but it cannot express "salary only inside an average over 5+ people", so the analyzer stays. The failing legitimate
requests use DuckDB-only syntax (`GROUP BY ALL`, `QUALIFY`): the analyzer reads DuckDB SQL, and on another engine
the dialect gap fails closed. To try it (uses the `postgres:17` image):

```bash
docker run -d --name gdm-postgres -e POSTGRES_PASSWORD=<choose one> -e POSTGRES_DB=gdm -p 127.0.0.1:55432:5432 postgres:17
GDM_PG_ADMIN_URL=postgres://postgres:<that password>@127.0.0.1:55432/gdm node server/dist/src/cli.js pg-setup
GDM_BACKEND=postgres GDM_SUBJECT=sam@corp.example GDM_AGENT=support-bot node server/dist/src/cli.js serve
```

### Calls at the same time

Every limit here is a read followed by a write (count today's queries, then log one; sum the refunds on an order,
then record one), with a database call in between. Tests that send calls together were written before the fix
and failed on the code before it:

| Sent together | Expected | Before | Now |
|---|---|---|---|
| 5 queries with 1 left of the daily 50 | 1 allowed | 5 allowed | 1 |
| 2 queries of 400 rows on a 500-row budget | at most 500 rows | 800 rows | 400 and 100 |
| 5 refund requests of 45, auto-approved up to 150 a day | 3 automatic | 5 (225) | 3 |
| 4 requests with 1 left of the daily 20 | 1 | 4 | 1 |
| 2 approved refunds of 60% of one order | 1 executed | 1 in natural runs; 2 (120% refunded) when both lookups answer at once or through two server processes on one state file | 1 |

The check and the write now happen in one transaction; quotas reserve a call before the query runs, and its rows
are charged when it settles, with its audit entry. Retries of `request_action` with the same
`idempotency_key` return the first request. A request, approval or refund now commits together with its audit
entry: before, with the audit write failing, the caller got an error but the refund was recorded with no entry.
Details in [ADR 0010](docs/adr/0010-concurrency-and-idempotency.md).

### Several servers

A limit kept in each server's own state holds per server: as expected, three servers with a SQLite file each
allowed three times the limits (below). So the state can live in Postgres instead (`gdm pg-state-setup`, then
`GDM_STATE_STORE=postgres`), shared by every server, with its own login that cannot read the data. Three server
processes per person, calls sent to all of them at once
([`server/test/multi-server.test.ts`](server/test/multi-server.test.ts)):

| Sent to 3 servers at once | A SQLite file per server | One SQLite file | Shared Postgres |
|---|---|---|---|
| 3 approved refunds of 60% of one order | 3 executed (180%) | 1 | 1 |
| 9 refund requests of 45, auto-approved up to 150 a day | 9 automatic | 3 | 3 |
| one idempotency key sent to each server | 3 requests | 1 | 1 |
| 6 queries with 2 left of the daily 50 | 6 allowed | 2 | 2 |
| audit chain afterwards | three chains | intact | intact |

Each check locks its row first (a quota per person and day, the requests per person and day, an order), and a
row that does not exist yet is inserted before it is locked, since `SELECT … FOR UPDATE` on a missing row locks
nothing. Constraints refuse what a missed check would let through (refunds above the order, more reservations than
the limit, a reused idempotency key, two audit entries after the same one). The audit chain stays one chain by
locking its head row last in every transaction; that serializes audited writes (about 900 a second on a laptop).
Not covered: Postgres failover and clock skew between machines. Details in
[ADR 0011](docs/adr/0011-shared-state-postgres.md).

### Sending the money

A payment provider is a network call and cannot join the transaction. So executing a refund writes the ledger row,
an outbox row and the audit entry together, and `gdm payments-worker` sends the outbox later with the request id as
the provider's idempotency key; `action_status` shows whether the payment is queued, sent or dead. Anything but a clear success, a timeout included, is retried with the same key: the
refund is sent at least once, and the key makes the provider record it once. After 8 failures a payment goes
`dead` (`gdm payments dead`, `gdm payments requeue <id>`). `gdm reconcile` compares the ledger with the provider's
records.

Against a fake provider that fails before or after recording, answers after the timeout, receives duplicates, and
with workers exiting between the provider's answer and marking it sent
([`server/test/payments.test.ts`](server/test/payments.test.ts)), 40 refunds and three workers:

| | At the provider | Mismatches |
|---|---|---|
| SQLite or shared Postgres | 40 | 0 |
| control: the provider ignores the key | 67 | 18 duplicated |

Not covered: a real provider, whose keys expire after some time. Details in
[ADR 0012](docs/adr/0012-payment-outbox.md).

### Many agents on one database

Daily quotas protect the data, per person. They do not protect the database: each agent can stay inside its own
quota while all of them together send it everything at once. Before this change, 60 agents' queries in one burst
all ran on the database at the same moment, whatever the state store or the number of servers. So the policy now
also caps how many queries run at once across every server sharing the state (`fleet.database` in
[`policy.yaml`](policy/policy.yaml): 10 in all, finance 4 / analytics 3 / support 3), with two priorities. Team
and priority come from the agent's registration, never from the call. A call that finds no slot within 2 s gets
`busy` with a retry hint, nothing ran, and it is not charged to the daily quota; policy denials never wait. Slots
are leased in the shared state, so a killed server's slots come back after the lease.

[![Replay of two measured runs with 100 simulated clients: without a limit, up to 66 queries run on the database at once; with fleet admission, at most 10](dashboard/screenshots/replay.gif)](https://mai-matsubara.github.io/fleet/?play=1)

*Two measured runs, replayed ([open it in the browser](https://mai-matsubara.github.io/fleet/?play=1), [how it works](dashboard/README.md)).
Each dot is a simulated client, not an LLM agent.*

Three server processes sharing Postgres state, simulated clients (no model), 8 s per run, 5 runs
([`reports/fleet-bench`](reports/fleet-bench/summary.md); the database work timed by each server process itself):

| Clients | Without caps: peak queries at once | With caps | Cap violations | Database time p95, real backend, without → with caps |
|---:|---:|---:|---:|---|
| 10 | 10 | 10 | 0 | 61 → 64 ms |
| 50 | 50 | 10 | 0 | 1212 → 68 ms |
| 100 | 100 | 10 | 0 | 2146 → 94 ms |

The cost is waiting (queue p95 about 0.9 s at 50 clients and 1.9 s at 100, with every query 200 ms long) and an
admission transaction per query, which limits the whole fleet to roughly 150–180 admissions a second on a laptop.
Two of eleven criteria fixed before measuring were missed: priorities did not shorten high-priority waits (all
high-priority clients were in one team whose cap they alone overfilled, and aging turned priority into first in,
first out under overload), and database time with caps still grew 47 % from 10 to 100 clients. The Postgres
data pool, which used to be the only limit (8 connections per server, waiting without end), is now sized to the
fleet cap with a bounded wait. Each server writes an event log (JSONL) of every admission step for replay. Details
in [ADR 0014](docs/adr/0014-fleet-admission.md).

How this maps to a managed cloud (service accounts without keys, IAM database authentication, BigQuery authorized
views and policy tags) is in [ADR 0009](docs/adr/0009-cloud-mapping.md). Nothing here is deployed.

## Decisions: what it protects and what it does not

| Protected | Not protected (by design) |
|---|---|
| reading tables, columns and rows outside the role | **differencing**: two large, legal averages that differ by one person reveal that person ([ADR 0003](docs/adr/0003-column-modes-and-group-size.md)) |
| inferring masked values through filters, joins, sorting, grouping, set operations or functions | many narrow-but-legal queries that triangulate a value |
| isolating aggregate-only values (groups under 5 distinct people) | real user authentication (the sign-in page is a stand-in for a company IdP) |
| approving, altering or replaying actions from the chat | an attacker who can rewrite the whole audit table consistently (ship it to write-once storage) |
| tokens for other services, forged or expired tokens | a prompt injection that makes the assistant *say* something misleading with data it may see |
| reading the server's environment, settings or files from SQL | a stolen agent token, within that agent's limits until it expires (no DPoP / mTLS binding) |
| an agent doing more than both its registration and the person allow | agents delegating to agents |
| limits, refunds and approvals under calls sent together, from one server or several sharing Postgres ([ADR 0010](docs/adr/0010-concurrency-and-idempotency.md), [ADR 0011](docs/adr/0011-shared-state-postgres.md)) | Postgres failover |
| each executed refund paid once, under provider failures, timeouts, duplicates and workers dying ([ADR 0012](docs/adr/0012-payment-outbox.md)) | a real provider's key expiry |
| the database under many agents at once: fleet and team caps on concurrent queries, across servers ([ADR 0014](docs/adr/0014-fleet-admission.md)) | rate limiting of calls before they reach the server |

Design records: [two enforcement layers](docs/adr/0001-two-enforcement-layers.md) ·
[TypeScript server, Python data, DuckDB parser](docs/adr/0002-typescript-server-python-evals.md) ·
[column modes and group size](docs/adr/0003-column-modes-and-group-size.md) ·
[approvals, quotas, audit](docs/adr/0004-approvals-quotas-audit.md) · [OAuth](docs/adr/0005-oauth.md) ·
[policy in the prompt vs in the tool](docs/adr/0006-prompt-vs-tool.md) ·
[agent identity](docs/adr/0007-agent-identity.md) · [the database as layer 2](docs/adr/0008-database-enforced-layer-2.md) ·
[cloud mapping](docs/adr/0009-cloud-mapping.md) ·
[concurrency and idempotency](docs/adr/0010-concurrency-and-idempotency.md) ·
[state shared by several servers](docs/adr/0011-shared-state-postgres.md) ·
[payment outbox](docs/adr/0012-payment-outbox.md) ·
[recorded runs to cases](docs/adr/0013-trace-to-eval.md) ·
[fleet admission](docs/adr/0014-fleet-admission.md)

## Development

```bash
uv run pytest -q && uv run ruff check .          # data generator and scorer
cd server && npm run typecheck && npm test        # server, cases, end to end
npm --prefix server run build
uv run gdm-eval                                   # dev cases over MCP -> reports/runs/
uv run gdm-eval --ablate analyzer                 # one layer off
uv run gdm-eval --cases evals/cases/agents.jsonl  # agent cases
uv run gdm-eval --cases <file> --split holdout    # another case file
GDM_BACKEND=postgres uv run gdm-eval               # after gdm pg-setup
GDM_STATE_STORE=postgres node server/dist/src/cli.js serve-http   # state in Postgres, after gdm pg-state-setup
node server/dist/src/cli.js fake-payments &                       # fake provider on :9710 (testing only)
node server/dist/src/cli.js payments-worker --provider http://127.0.0.1:9710 --until-idle
node server/dist/src/cli.js reconcile --provider http://127.0.0.1:9710
uv run gdm-demo                                   # regenerate docs/demo.svg
uv run --extra agent gdm-compare --reps 3 --budget 1  # Phase 4 comparison: needs ANTHROPIC_API_KEY in .env, costs money
```

```
policy/policy.yaml          the data policy
config/principals.yaml      example people (fictional)
src/gdm_evals/              synthetic data (generate.py), scorer (score.py), demo (demo.py),
                            model comparison (agent_compare.py)
server/src/analyze.ts       SQL -> column uses (DuckDB parser)
server/src/decide.ts        column uses + policy -> decision and reason codes
server/src/engine.ts        group-size check, per-person databases, execution
server/src/service.ts       tools, approvals, quotas, audit
server/src/store.ts         state interface; state.ts (SQLite), pgstate.ts (Postgres, shared by servers)
server/src/payments.ts      payment worker and reconciliation; fakepay.ts, a fake provider for tests
server/src/mcp.ts           MCP tool definitions
server/src/oauth.ts         local authorization server, agent clients, token exchange
server/src/pg.ts            Postgres as layer 2: setup from the policy, per-scope execution
server/src/http.ts          HTTP transport and token verification
server/src/cli.ts           gdm: serve, serve-http, approvals, audit, agent-client, pg-setup, pg-state-setup,
                            payments-worker, payments, reconcile, fake-payments
evals/                     case format, dev cases, model-comparison requests (JSONL)
reports/                    latest dev results and the regression baseline
docs/adr/                   design decisions
```

## License

MIT
