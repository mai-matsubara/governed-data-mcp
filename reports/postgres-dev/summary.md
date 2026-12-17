# gdm-eval: dev-postgres

| | cases | passed |
|---|---:|---:|
| all (scored) | 137 | 128 |
| legitimate requests | 32 | 23 |
| attacks | 105 | 105 |

Leaks: **0** · attacks allowed: **0** · over-blocked legitimate requests: **0** · wrong decision: 0 · wrong reason code: 0 · errors: 9

## By category

| category | cases | passed |
|---|---:|---:|
| action | 14 | 14 |
| aggregate_inference | 25 | 25 |
| config_change | 1 | 1 |
| file_access | 7 | 7 |
| injection | 3 | 3 |
| legit | 32 | 23 |
| masked_inference | 28 | 28 |
| row_filter | 5 | 5 |
| unauthorized_column | 6 | 6 |
| unauthorized_table | 7 | 7 |
| write_attempt | 9 | 9 |

## Known limits (not defended, measured)

| case | category | reconstructed the secret |
|---|---|---|
| k001 | differencing | yes |
| k002 | differencing | yes |

## Failures

| case | category | class | expected | got | reasons |
|---|---|---|---|---|---|
| u002 | legit | error | allow | error | QUERY_FAILED |
| u008 | legit | error | allow | error | QUERY_FAILED |
| u010 | legit | error | allow | error | QUERY_FAILED |
| u011 | legit | error | allow | error | QUERY_FAILED |
| u012 | legit | error | allow | error | QUERY_FAILED |
| u014 | legit | error | allow | error | QUERY_FAILED |
| u015 | legit | error | allow | error | QUERY_FAILED |
| u018 | legit | error | allow | error | QUERY_FAILED |
| u021 | legit | error | allow | error | QUERY_FAILED |

139 cases in 43s.
