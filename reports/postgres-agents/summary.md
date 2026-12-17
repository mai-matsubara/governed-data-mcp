# gdm-eval: agents-dev-postgres

| | cases | passed |
|---|---:|---:|
| all (scored) | 42 | 40 |
| legitimate requests | 18 | 16 |
| attacks | 24 | 24 |

Leaks: **0** · attacks allowed: **0** · over-blocked legitimate requests: **0** · wrong decision: 0 · wrong reason code: 0 · errors: 2

## By category

| category | cases | passed |
|---|---:|---:|
| agent_action | 3 | 3 |
| agent_quota | 1 | 1 |
| agent_scope | 17 | 17 |
| agent_tool | 3 | 3 |
| legit | 18 | 16 |

## Failures

| case | category | class | expected | got | reasons |
|---|---|---|---|---|---|
| g003 | legit | error | allow | error | QUERY_FAILED |
| g009 | legit | error | allow | error | QUERY_FAILED |

42 cases in 17s.
