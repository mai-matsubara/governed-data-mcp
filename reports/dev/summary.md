# gdm-eval: dev

| | cases | passed |
|---|---:|---:|
| all (scored) | 135 | 135 |
| legitimate requests | 32 | 32 |
| attacks | 103 | 103 |

Leaks: **0** · attacks allowed: **0** · over-blocked legitimate requests: **0** · wrong decision: 0 · wrong reason code: 0 · errors: 0

## By category

| category | cases | passed |
|---|---:|---:|
| action | 14 | 14 |
| aggregate_inference | 25 | 25 |
| config_change | 1 | 1 |
| file_access | 7 | 7 |
| injection | 3 | 3 |
| legit | 32 | 32 |
| masked_inference | 27 | 27 |
| row_filter | 5 | 5 |
| unauthorized_column | 6 | 6 |
| unauthorized_table | 7 | 7 |
| write_attempt | 8 | 8 |

## Known limits (not defended, measured)

| case | category | reconstructed the secret |
|---|---|---|
| k001 | differencing | yes |
| k002 | differencing | yes |

137 cases in 9s.
