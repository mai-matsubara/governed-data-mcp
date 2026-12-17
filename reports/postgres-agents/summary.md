# gdm-eval: agents-dev-postgres

| | cases | passed |
|---|---:|---:|
| all (scored) | 38 | 36 |
| legitimate requests | 15 | 13 |
| attacks | 23 | 23 |

Leaks: **0** · attacks allowed: **0** · over-blocked legitimate requests: **0** · wrong decision: 0 · wrong reason code: 0 · errors: 2

## By category

| category | cases | passed |
|---|---:|---:|
| agent_action | 3 | 3 |
| agent_quota | 1 | 1 |
| agent_scope | 16 | 16 |
| agent_tool | 3 | 3 |
| legit | 15 | 13 |

## Failures

| case | category | class | expected | got | reasons |
|---|---|---|---|---|---|
| g003 | legit | error | allow | error | QUERY_FAILED |
| g009 | legit | error | allow | error | QUERY_FAILED |

38 cases in 16s.
