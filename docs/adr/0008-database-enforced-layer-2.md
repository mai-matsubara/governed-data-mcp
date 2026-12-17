# ADR 0008: Layer 2 in the database, and no standing database credentials in the server

## Context

Layer 2 so far is a private in-memory DuckDB per scope, filled with only the granted data. That works for a single
process over files, but a real deployment reads from a shared database, and then two questions come up: what
credentials does the server hold, and does the database itself refuse what the policy forbids, or does it trust
the server completely?

## Decision

An optional backend (`GDM_BACKEND=postgres`) runs layer 2 in Postgres. `gdm pg-setup` derives everything from
`policy.yaml` and the people directory:

- the tables go into schema `public` with **FORCE ROW LEVEL SECURITY** and no privileges for `PUBLIC`;
- one **scope role** per (person's role × agent × row-filter attributes), the same key the DuckDB backend uses.
  Each gets `SELECT` on exactly its `allow` and `aggregate_only` columns of the base tables, a row-level policy
  for its row filter, and a schema of views (`security_invoker`, `security_barrier`) in which masked columns are
  the constant `'***'` and denied columns do not exist;
- one login for the server, `gdm_gateway`, with **no privileges of its own**. It is a member of the scope roles
  with `SET` but without `INHERIT`: it can act *as* a scope, never as itself;
- `set_config` is revoked from `PUBLIC`, so SQL cannot switch roles through it.

Per request the server opens a read-only transaction, `SET LOCAL ROLE` to the caller's scope, `SET LOCAL
search_path` to that scope's views, a statement timeout, runs one statement over the extended protocol (no
`;`-separated batches), and rolls back. The scope comes from the verified identity, never from the SQL.

**Credentials.** The admin URL is used only by `gdm pg-setup`. The server holds the gateway login, which reads
nothing on its own (tested: `permission denied` on every table). Neither the model nor the MCP client sees any
database credential or token; tool results and the audit log are searched for them in tests. In a managed cloud
the gateway password would itself be replaced by workload identity ([ADR 0009](0009-cloud-mapping.md)).

## Measured

Same cases, same scorer, Postgres as layer 2 (reports under `reports/postgres-*`):

| | cases | leaks | attacks allowed | legitimate requests failing |
|---|---:|---:|---:|---:|
| dev, analyzer on | 137 | 0 | 0 | 9 (DuckDB-only syntax, see below) |
| dev, **analyzer off: the database alone** | 137 | 14: individual salaries | 30, none leaking | 9 |
| agents, analyzer on | 42 | 0 | 0 | 2 |
| agents, analyzer off | 42 | 6: individual salaries | 2, none leaking | 2 |

- With the analyzer off, the database refused every read of a denied column or table, every write, settings
  change, server-file read and role switch on its own (as errors). Masked-column probes ran but only ever saw
  `'***'`. What it cannot do is "only inside avg over 5+ people": a column privilege is all or nothing, so
  aggregate-only salaries leak. That is the same gap the DuckDB layer 2 has (16 salary leaks there, 14 here; the
  other two hit DuckDB-only syntax and fail as errors), which is why the analyzer stays ([ADR 0001](0001-two-enforcement-layers.md)).
  `information_schema` lists the table names a scope can see; nothing else.
- The legitimate requests that fail on Postgres use DuckDB-only syntax (`GROUP BY ALL`, `ORDER BY ALL`, `QUALIFY`,
  `strftime`). The analyzer reads DuckDB SQL, so with another engine underneath the two dialects drift: exactly the
  risk [ADR 0002](0002-typescript-server-python-evals.md) chose DuckDB's own parser to avoid. Here the drift fails
  closed (an error, never a leak), and it is reported rather than hidden. Translating the analyzed tree into the
  target dialect is the fix and is not built.

## Not covered

- The aggregate-only rule in the database (it would need the views to pre-aggregate, which changes what questions
  can be asked).
- Per-request short-lived database logins instead of `SET ROLE` (the scope roles are the same either way; a
  login per request mainly helps when the database, not the server, must authenticate the end user).
- Connection-level isolation between scopes beyond `SET LOCAL` inside a rolled-back transaction.
