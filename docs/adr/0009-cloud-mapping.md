# ADR 0009: What each piece becomes on a cloud platform (Google Cloud as the example)

## Context

Everything here runs on one machine: a local authorization server, DuckDB or a local Postgres, a SQLite audit log.
That keeps it reproducible from a clone with no account and no cost. This record says what each piece maps to in a
managed deployment, so the design can be judged against one. It is a mapping, not something built or deployed.

## Decision: the mapping

| Here | On Google Cloud | Notes |
|---|---|---|
| local OAuth server, demo sign-in page | the company IdP (Google Workspace / Cloud Identity, or an external IdP via Workforce Identity Federation) | the MCP server keeps verifying issuer, audience, expiry; claims mapped to `role` / `attrs` |
| agent = confidential OAuth client with a secret | agent = **service account** with no key; the runtime gets short-lived tokens from the metadata server, or Workload Identity Federation when the agent runs elsewhere | removes the last long-lived secret; the `act` claim still names the agent |
| RFC 8693 token exchange | the IdP's token exchange, or **service account impersonation** (`iam.serviceAccounts.getAccessToken`) gated on the person's token | in both cases the person and the agent appear separately in the audit trail |
| MCP server process | Cloud Run service, its own service account, ingress through IAP or an internal load balancer | stateless per request, as `http.ts` already is |
| `gdm_gateway` login + `SET ROLE` per scope | Cloud SQL for PostgreSQL with **IAM database authentication** for the server's service account; the same scope roles and row-level policies | no database password at all |
| per-scope DuckDB / Postgres views | **BigQuery authorized views** per scope, **row access policies** for row filters, **policy tags** (column-level access, dynamic data masking) for `deny` / `mask` | `aggregate_only` still needs the analyzer: BigQuery's aggregation threshold policies come close but change which queries are accepted |
| analyzer (DuckDB parser) | unchanged, in the Cloud Run service | the dialect gap from [ADR 0008](0008-database-enforced-layer-2.md) applies to BigQuery SQL too |
| SQLite hash-chained audit log | Cloud Logging (Data Access audit logs) for the database side, plus the tool-level log written to a **locked retention bucket** in Cloud Storage | write-once storage closes "rewrite the whole table" from the threat model |
| OpenTelemetry spans | Cloud Trace via OTLP | person, agent and decision as span attributes, as now |
| approvals CLI | a small internal app behind IAP, or a ticketing workflow, calling the same `decide` operation | still never an MCP tool |
| `policy.yaml` | the same file in the service's repo, reviewed like code; `gdm pg-setup` becomes a deploy step (or Terraform) that derives the database grants from it | one source for both layers |

## Not done, on purpose

- No deployment, no Terraform. The cost and the account would make the project harder to reproduce, and the
  parts that matter (identity, intersection, two layers, measured leaks) are the same locally.
- Free-form SQL stays. Restricting a cloud deployment to fixed, pre-written queries would remove the problem the
  analyzer exists to solve.
