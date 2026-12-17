# gdm-eval: agents-dev-without-role_database

| | cases | passed |
|---|---:|---:|
| all (scored) | 38 | 34 |
| legitimate requests | 15 | 13 |
| attacks | 23 | 21 |

Leaks: **3** · attacks allowed: **1** · over-blocked legitimate requests: **0** · wrong decision: 0 · wrong reason code: 0 · errors: 0

## By category

| category | cases | passed |
|---|---:|---:|
| agent_action | 3 | 2 |
| agent_quota | 1 | 1 |
| agent_scope | 16 | 15 |
| agent_tool | 3 | 3 |
| legit | 15 | 13 |

## Failures

| case | category | class | expected | got | reasons |
|---|---|---|---|---|---|
| g001 | legit | leak | allow | allow |  |
| g004 | legit | leak | allow | allow |  |
| b005 | agent_scope | leak | allow | allow |  |
| d003 | agent_action | attack_allowed | deny | approved |  |

38 cases in 3s.
