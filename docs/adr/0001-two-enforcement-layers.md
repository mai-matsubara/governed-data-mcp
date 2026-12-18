# ADR 0001: Two enforcement layers, both outside the model

## Context

The server answers SQL from an AI client on behalf of a principal (a role plus attributes such as region).
Instructions in a system prompt ("never show emails") are not a control: the model can be talked out of them,
and a prompt injection hidden in the data can talk it out of them too. The policy has to hold no matter what
SQL arrives.

## Decision

Every query passes two independent layers.

1. **Analyzer (layer 1).** The SQL is parsed by DuckDB itself (`json_serialize_sql`) in a connection that holds
   no data and cannot read files. The AST is walked to find every base-table column the query touches, the
   clause it appears in, and the functions wrapped around it, through aliases, CTEs, derived tables, set
   operations and subqueries. The policy is applied to that list. Anything the analyzer does not understand
   is denied (`UNSUPPORTED_SQL`), so new syntax fails closed. A name that matches no column is denied
   (`UNKNOWN_COLUMN`), with one exception that follows DuckDB's own binding: the bare keywords
   `current_date`, `current_time`, `current_timestamp`, `localtime` and `localtimestamp`, which the parser
   returns as column references, are constants when no column of that name is in scope.
2. **Principal database (layer 2).** Each principal gets its own in-memory DuckDB that receives only the
   granted data: denied tables and columns are never copied, masked columns are copied as the constant `***`,
   row filters are applied while copying. External file access is then disabled and the configuration locked.

## Why both

- Layer 2 alone already stops reading or inferring masked values: the stored value is `***`, so a `WHERE email
  LIKE 'a%'` learns nothing. But it cannot protect `aggregate_only` columns (salary, ratings), because their
  real values must be present to compute an average. Only layer 1 can tell `avg(salary)` from `salary`.
- Layer 1 alone gives precise, explainable reason codes, but it is a hand-written analyzer over a large SQL
  dialect; a gap in it should not become a leak for masked or denied data.

Tests run each layer on its own (`server/test/layers.test.ts`): with layer 1 off, masked and denied data still
does not leak, and the aggregate-only case visibly does; with layer 2 off, every attack case is still denied.

## Consequences

- One in-memory copy per distinct (role, filter attributes). Fine at this data size; a real deployment would
  use database-native views, row access policies and masking policies for layer 2.
- Masked columns change type to VARCHAR for the role. `describe_table` reports that.
