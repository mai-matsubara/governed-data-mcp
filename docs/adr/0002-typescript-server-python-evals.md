# ADR 0002: TypeScript server, Python data and evaluation; DuckDB as the SQL parser

## Decision

- The MCP server, the policy engine and (later) OAuth live in `server/` and are written in TypeScript with the
  official MCP TypeScript SDK and `@duckdb/node-api`.
- The synthetic data generator, attack cases, scoring and the regression gate are Python (`uv`), so they can be
  run and extended without touching the server, and so the scorer talks to the server only through MCP, like
  any other client.
- SQL is parsed with DuckDB's own parser (`json_serialize_sql`), not a separate SQL library. The analyzer then
  sees exactly the dialect that executes, including DuckDB-specific syntax (`GROUP BY ALL`, `SELECT * EXCLUDE`,
  `FROM`-first queries). A second parser that disagrees with the executor on one construct would be a bypass.

## Consequences

- The AST format is DuckDB's internal serialization and can change between DuckDB versions. The version is
  pinned in `package-lock.json`, and the analyzer denies node types it does not recognise.
- The group-size check rewrites the AST and turns it back into SQL with `json_deserialize_sql`, so it measures
  the same FROM / WHERE / GROUP BY the user wrote.
