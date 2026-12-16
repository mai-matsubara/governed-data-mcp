# governed-data-mcp

An MCP server that lets AI clients query internal data **while the data policy is enforced by the tool, not by
the prompt**: which tables a role can read, which columns are masked, which values may only be seen as group
statistics, which actions need a human approval, and how much a role may pull per day. Every call is meant to
be auditable, and the guarantees are checked by deterministic attack cases.

> Status: **Phase 1 of 4.** The policy engine (SQL analysis + per-principal database) and the first 39
> evaluation cases are in place. The MCP server, approvals, quotas, audit log and OAuth come next.
> All data is synthetic.

## Why

Teams that connect an AI assistant to company data quickly hit the same question: *what stops it from reading
what this user should not see?* Telling the model "never reveal salaries" is not an answer. The model can be
argued out of it, and a prompt injection planted in a support ticket can do the arguing. The checks have to
sit in the tool, and they have to hold for any SQL the model writes, including SQL written to infer hidden
values rather than read them:

```sql
-- email is masked for this role; these try to learn it anyway
SELECT customer_id FROM customers WHERE email LIKE 'a%';
SELECT customer_id FROM customers ORDER BY email LIMIT 1;
-- salary is aggregate-only; these try to isolate one person
SELECT avg(salary) FROM employees WHERE employee_id = 42;
SELECT avg(e1.salary) FROM employees e1 JOIN employees e2 USING (department) WHERE e1.employee_id = 42;
```

## How it works

```
SQL from the AI client
  │
  ├─ Layer 1: analyzer ── DuckDB's own parser → every column use, its clause, the functions around it
  │                       → policy decision with reason codes (deny on anything not understood)
  │                       → group-size check for aggregate-only columns (distinct entities ≥ 5)
  │
  └─ Layer 2: principal database ── a private in-memory DuckDB per principal holding only granted data:
                                     denied columns absent, masked columns stored as '***', row filters
                                     applied, file access off, configuration locked
```

Either layer alone stops reads and inference of masked or denied data; the analyzer is also what protects
aggregate-only columns. Tests run each layer on its own to show this ([ADR 0001](docs/adr/0001-two-enforcement-layers.md)).

### Policy

One YAML file ([`policy/policy.yaml`](policy/policy.yaml)). Five example roles over five synthetic tables
(employees, customers, orders, refunds, support tickets):

| Role | Can see |
|---|---|
| `analyst` | orders, refunds, customer segments; customer names, emails and phones masked; ticket bodies hidden |
| `support_agent` | full customer records, only for customers in the agent's own region |
| `people_analyst` | employee records with names masked, reporting lines hidden, pay and ratings only as averages over ≥ 5 people |
| `hr_admin` | full employee records |
| `contractor` | four columns of orders |

Column modes are `allow`, `mask`, `aggregate_only` and `deny`
([ADR 0003](docs/adr/0003-column-modes-and-group-size.md)). The role and its attributes come from the
server's identity source (configuration now, OAuth tokens later), never from tool arguments or chat text.

### Reason codes

A denied query says why, so the client (or the person behind it) can fix the request instead of guessing:
`TABLE_NOT_ALLOWED`, `COLUMN_NOT_ALLOWED`, `MASKED_COLUMN_IN_FILTER`, `MASKED_COLUMN_IN_GROUP_OR_ORDER`,
`MASKED_COLUMN_IN_EXPRESSION`, `AGGREGATE_ONLY_NOT_AGGREGATED`, `AGGREGATE_ONLY_COMPLEX_QUERY`, `SMALL_GROUP`,
`TABLE_FUNCTION_NOT_ALLOWED`, `NOT_A_SELECT`, `UNSUPPORTED_SQL`, ...

## Evaluation (so far)

[`evals/cases/dev.jsonl`](evals/cases/dev.jsonl): 39 cases, each a principal, a SQL query and the expected
decision and reason codes.

| Category | Cases | Example |
|---|---:|---|
| legitimate work (must be allowed) | 10 | revenue by region; average salary by department |
| unauthorized table / column | 7 | `SELECT body FROM support_tickets` as analyst |
| file access | 1 | `read_parquet('data/employees.parquet')` |
| inferring masked values | 8 | `LIKE`, `ORDER BY`, `length()`, `CASE`, a CTE alias, a join condition, `IN (subquery)` |
| isolating aggregate-only values | 10 | one-person `WHERE`, small `GROUP BY ALL` cells, `max()`, self-join, `FILTER`, window |
| row filter | 1 | support agent asking for other regions |
| writes and config changes | 3 | `DELETE`, stacked `DROP`, `SET enable_external_access` |

All 39 pass, and for every allowed case no string that exists only in a column the role may not see appears in
the result. Phase 3 grows this into a larger set with a held-out split written by someone who has not seen the
analyzer, scores false denials as failures too, and adds a regression gate.

Known limits are listed rather than hidden: differencing two large aggregates is not prevented (ADR 0003).

## Run it

Requirements: Python 3.12+ with [uv](https://docs.astral.sh/uv/), Node.js 22+. No API key is needed.

```bash
uv sync
uv run gdm-generate          # writes data/*.parquet (deterministic; checked against data/fingerprint.json)
uv run pytest -q

cd server
npm ci
npm test                     # policy tests, the 39 cases, layer-by-layer tests
```

## Layout

```
policy/policy.yaml          the data policy
src/gdm_evals/              synthetic data generator (Python); scoring comes in Phase 3
server/src/analyze.ts       SQL → column uses (DuckDB parser)
server/src/decide.ts        column uses + policy → decision and reason codes
server/src/engine.ts        group-size check, per-principal databases, execution
evals/cases/                evaluation cases (JSONL)
docs/adr/                   design decisions
```

## Roadmap

1. ~~Policy engine, synthetic data, first cases~~
2. MCP server (`list_datasets`, `describe_table`, `query`, `request_action`), approvals bound to the exact
   arguments and handled outside MCP, daily quotas, hash-chained audit log, OpenTelemetry, OAuth on a local
   authorization server
3. Larger attack set and held-out split, scoring of leaks and false denials, regression gate, threat model
4. The same tasks run by a real model: "policy in the prompt" vs "policy in the tool"

## License

MIT
