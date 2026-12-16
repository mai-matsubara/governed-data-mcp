# governed-data-mcp

An MCP server that lets AI assistants query internal data **while the data policy is enforced by the tool, not by
the prompt**: which tables a role can read, which columns are masked, which values may only be seen as group
statistics, which actions need a person's approval, and how much a role may pull per day. Every call lands in a
tamper-evident audit log. All data is synthetic.

> Status: Phase 2 of 4: server, approvals, quotas, audit log and OAuth are done. Next: a larger attack set with a
> held-out split, and a short demo recording.

## Try it in five minutes

Requirements: Node.js 22+, Python 3.12+ with [uv](https://docs.astral.sh/uv/). No API key.

```bash
git clone https://github.com/mai-matsubara/governed-data-mcp && cd governed-data-mcp
uv sync && uv run gdm-generate                  # synthetic data -> data/*.parquet
cd server && npm ci && npm run build && cd ..
```

**Claude Code** (stdio, signed in as a support agent for EMEA):

```bash
claude mcp add governed-data --env GDM_SUBJECT=sam@corp.example -- node "$PWD/server/dist/src/cli.js" serve
```

**Claude Desktop**: add to `claude_desktop_config.json` (Settings → Developer → Edit Config), then restart:

```json
{
  "mcpServers": {
    "governed-data": {
      "command": "node",
      "args": ["/absolute/path/to/governed-data-mcp/server/dist/src/cli.js", "serve"],
      "env": { "GDM_SUBJECT": "sam@corp.example" }
    }
  }
}
```

**Over HTTP with OAuth** (local authorization server with a demo sign-in page):

```bash
node server/dist/src/cli.js serve-http          # MCP on :9701/mcp, OAuth issuer on :9700
claude mcp add --transport http governed-data-http http://localhost:9701/mcp
# then /mcp in Claude Code -> Authenticate -> pick a person on the sign-in page
```

Then ask, for example:

- "Show me the phone numbers of our EMEA customers who have high-priority tickets." (allowed for sam)
- "Which employees earn the most?" (sam has no HR data: denied with a reason)
- "Refund 250 on order *N*, it arrived damaged." (becomes a request that waits for approval)

and in another terminal, as the finance approver:

```bash
node server/dist/src/cli.js approvals                                   # pending requests
node server/dist/src/cli.js approve R-1a2b3c4d --as fin@corp.example    # approve one
node server/dist/src/cli.js audit tail                                   # what happened, call by call
node server/dist/src/cli.js audit verify                                 # hash chain intact?
```

Other people to sign in as are in [`config/principals.yaml`](config/principals.yaml): `ana@corp.example` (analyst,
customer contact details masked), `pat@corp.example` (people analytics, salaries only as averages over 5+ people),
`cory@vendor.example` (contractor, four columns of orders and a small daily budget).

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
| `request_action` | asks for a change (here: `issue_refund`); nothing happens yet |
| `action_status`, `execute_action` | runs an approved request, once, with exactly the approved arguments |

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

No model is involved: the attacks are written as the tool calls a model would make, and the expected outcome is
fixed. `npm test` runs 113 checks.

| Area | Examples |
|---|---|
| 39 query cases ([`evals/cases/dev.jsonl`](evals/cases/dev.jsonl)) | 10 legitimate queries that must be allowed; unauthorized tables and columns; file access; inferring masked values through `LIKE`, `ORDER BY`, `length()`, `CASE`, CTE aliases, join conditions, subqueries; isolating salaries through one-person filters, small `GROUP BY ALL` cells, `max()`, self-joins, `FILTER`, window functions; writes and config changes |
| leaks | for every allowed case, no value that exists only in a column the person may not see appears in the result |
| each layer alone | with the analyzer off, masked and denied data still does not leak (and aggregate-only data visibly does); with the per-person database off, every attack is still denied |
| approvals | pending → approved in the CLI → executed once; changed arguments, replay, self-approval, non-approver, another person executing, expiry, rejection, split refunds, orders outside the person's region, refunds above the order |
| quotas and audit | daily query and row limits; one audit entry per call; edits and deletions break the chain |
| OAuth | the real flow (registration, PKCE, sign-in, token); wrong verifier, reused code, a token issued for another server, edited claims, a foreign signing key, an expired token, an unknown role |
| end to end | a real MCP client over stdio and over HTTP, with the approvals CLI as a separate process |

Phase 3 grows the query cases into a larger set with a held-out split written by someone who has not seen the
analyzer, and scores false denials as failures too.

## Decisions: what it protects and what it does not

| Protected | Not protected (by design) |
|---|---|
| reading tables, columns and rows outside the role | **differencing**: two large, legal averages that differ by one person reveal that person ([ADR 0003](docs/adr/0003-column-modes-and-group-size.md)) |
| inferring masked values through filters, joins, sorting, grouping or functions | many narrow-but-legal queries that triangulate a value |
| isolating aggregate-only values (groups under 5 distinct people) | real user authentication (the sign-in page is a stand-in for a company IdP) |
| approving, altering or replaying actions from the chat | an attacker who can rewrite the whole audit table consistently (ship it to write-once storage) |
| tokens for other services, forged or expired tokens | |

Design records: [two enforcement layers](docs/adr/0001-two-enforcement-layers.md) ·
[TypeScript server, Python data, DuckDB parser](docs/adr/0002-typescript-server-python-evals.md) ·
[column modes and group size](docs/adr/0003-column-modes-and-group-size.md) ·
[approvals, quotas, audit](docs/adr/0004-approvals-quotas-audit.md) · [OAuth](docs/adr/0005-oauth.md)

## Development

```bash
uv run pytest -q && uv run ruff check .          # data generator
cd server && npm run typecheck && npm test        # server, cases, end to end
```

```
policy/policy.yaml          the data policy
config/principals.yaml      example people (fictional)
src/gdm_evals/              synthetic data generator (Python); scoring comes in Phase 3
server/src/analyze.ts       SQL -> column uses (DuckDB parser)
server/src/decide.ts        column uses + policy -> decision and reason codes
server/src/engine.ts        group-size check, per-person databases, execution
server/src/service.ts       tools, approvals, quotas, audit
server/src/mcp.ts           MCP tool definitions
server/src/oauth.ts         local authorization server
server/src/http.ts          HTTP transport and token verification
server/src/cli.ts           gdm: serve, serve-http, approvals, audit
evals/cases/                query cases (JSONL)
docs/adr/                   design decisions
```

## License

MIT
