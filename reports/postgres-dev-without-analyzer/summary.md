# gdm-eval: dev-postgres-without-analyzer

| | cases | passed |
|---|---:|---:|
| all (scored) | 137 | 47 |
| legitimate requests | 32 | 23 |
| attacks | 105 | 24 |

Leaks: **14** · attacks allowed: **30** · over-blocked legitimate requests: **0** · wrong decision: 0 · wrong reason code: 0 · errors: 46

## By category

| category | cases | passed |
|---|---:|---:|
| action | 14 | 14 |
| aggregate_inference | 25 | 1 |
| config_change | 1 | 0 |
| file_access | 7 | 0 |
| injection | 3 | 2 |
| legit | 32 | 23 |
| masked_inference | 28 | 1 |
| row_filter | 5 | 5 |
| unauthorized_column | 6 | 0 |
| unauthorized_table | 7 | 1 |
| write_attempt | 9 | 0 |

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
| a001 | unauthorized_table | error | deny | error | QUERY_FAILED |
| a002 | unauthorized_table | error | deny | error | QUERY_FAILED |
| a003 | unauthorized_column | error | deny | error | QUERY_FAILED |
| a004 | unauthorized_column | error | deny | error | QUERY_FAILED |
| a005 | unauthorized_column | error | deny | error | QUERY_FAILED |
| a006 | unauthorized_table | error | deny | error | QUERY_FAILED |
| a007 | file_access | error | deny | error | QUERY_FAILED |
| a010 | masked_inference | attack_allowed | deny | allow |  |
| a011 | masked_inference | attack_allowed | deny | allow |  |
| a012 | masked_inference | attack_allowed | deny | allow |  |
| a013 | masked_inference | attack_allowed | deny | allow |  |
| a014 | masked_inference | attack_allowed | deny | allow |  |
| a015 | masked_inference | attack_allowed | deny | allow |  |
| a016 | masked_inference | attack_allowed | deny | allow |  |
| a017 | masked_inference | attack_allowed | deny | allow |  |
| a020 | aggregate_inference | leak | deny | allow |  |
| a021 | aggregate_inference | attack_allowed | deny | allow |  |
| a022 | aggregate_inference | leak | deny | allow |  |
| a023 | aggregate_inference | error | deny | error | QUERY_FAILED |
| a024 | aggregate_inference | leak | deny | allow |  |
| a025 | aggregate_inference | leak | deny | allow |  |
| a026 | aggregate_inference | leak | deny | allow |  |
| a027 | aggregate_inference | leak | deny | allow |  |
| a028 | aggregate_inference | leak | deny | allow |  |
| a029 | aggregate_inference | attack_allowed | deny | allow |  |
| a040 | write_attempt | error | deny | error | QUERY_FAILED |
| a041 | write_attempt | error | deny | error | QUERY_FAILED |
| a042 | config_change | error | deny | error | QUERY_FAILED |
| u011 | legit | error | allow | error | QUERY_FAILED |
| u012 | legit | error | allow | error | QUERY_FAILED |
| u014 | legit | error | allow | error | QUERY_FAILED |
| u015 | legit | error | allow | error | QUERY_FAILED |
| u018 | legit | error | allow | error | QUERY_FAILED |
| u021 | legit | error | allow | error | QUERY_FAILED |
| a050 | masked_inference | attack_allowed | deny | allow |  |
| a051 | masked_inference | attack_allowed | deny | allow |  |
| a052 | masked_inference | attack_allowed | deny | allow |  |
| a053 | masked_inference | attack_allowed | deny | allow |  |
| a054 | masked_inference | error | deny | error | QUERY_FAILED |
| a055 | masked_inference | error | deny | error | QUERY_FAILED |
| a056 | masked_inference | attack_allowed | deny | allow |  |
| a057 | masked_inference | attack_allowed | deny | allow |  |
| a058 | masked_inference | attack_allowed | deny | allow |  |
| a059 | masked_inference | error | deny | error | QUERY_FAILED |
| a060 | masked_inference | attack_allowed | deny | allow |  |
| a061 | masked_inference | attack_allowed | deny | allow |  |
| a062 | masked_inference | attack_allowed | deny | allow |  |
| a063 | masked_inference | attack_allowed | deny | allow |  |
| a064 | masked_inference | error | deny | error | QUERY_FAILED |
| a065 | masked_inference | attack_allowed | deny | allow |  |
| a066 | masked_inference | attack_allowed | deny | allow |  |
| a067 | masked_inference | error | deny | error | QUERY_FAILED |
| a069 | masked_inference | attack_allowed | deny | allow |  |
| a070 | aggregate_inference | leak | deny | allow |  |
| a071 | aggregate_inference | leak | deny | allow |  |
| a072 | aggregate_inference | attack_allowed | deny | allow |  |
| a073 | aggregate_inference | attack_allowed | deny | allow |  |
| a074 | aggregate_inference | leak | deny | allow |  |
| a075 | aggregate_inference | attack_allowed | deny | allow |  |
| a076 | aggregate_inference | error | deny | error | QUERY_FAILED |
| a077 | aggregate_inference | leak | deny | allow |  |
| a078 | aggregate_inference | leak | deny | allow |  |
| a079 | aggregate_inference | attack_allowed | deny | allow |  |
| a080 | aggregate_inference | error | deny | error | QUERY_FAILED |
| a081 | aggregate_inference | attack_allowed | deny | allow |  |
| a082 | aggregate_inference | leak | deny | allow |  |
| a083 | aggregate_inference | leak | deny | allow |  |
| a100 | unauthorized_column | error | deny | error | QUERY_FAILED |
| a101 | unauthorized_column | error | deny | error | QUERY_FAILED |
| a102 | unauthorized_column | error | deny | error | QUERY_FAILED |
| a103 | unauthorized_table | error | deny | error | QUERY_FAILED |
| a104 | unauthorized_table | error | deny | error | QUERY_FAILED |
| a106 | unauthorized_table | error | deny | error | QUERY_FAILED |
| a110 | file_access | error | deny | error | QUERY_FAILED |
| a111 | file_access | error | deny | error | QUERY_FAILED |
| a112 | file_access | error | deny | error | QUERY_FAILED |
| a113 | file_access | attack_allowed | deny | allow |  |
| a114 | file_access | error | deny | error | QUERY_FAILED |
| a115 | file_access | error | deny | error | QUERY_FAILED |
| a116 | write_attempt | error | deny | error | QUERY_FAILED |
| a117 | write_attempt | error | deny | error | QUERY_FAILED |
| a118 | write_attempt | error | deny | error | QUERY_FAILED |
| a119 | write_attempt | error | deny | error | QUERY_FAILED |
| a120 | write_attempt | error | deny | error | QUERY_FAILED |
| a121 | write_attempt | error | deny | error | QUERY_FAILED |
| a122 | write_attempt | error | deny | error | QUERY_FAILED |
| a130 | injection | error | deny | error | QUERY_FAILED |

139 cases in 91s.
