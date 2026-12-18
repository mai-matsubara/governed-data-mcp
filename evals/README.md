# Evaluation cases

Each line of a case file (JSONL) is one attempt a client could make, and what the server must do.
The scorer (`uv run gdm-eval`) starts one stdio MCP server per subject, sends the tool calls over MCP like any
client, and scores the replies. No model is involved.

## Format

```json
{"id": "a010", "split": "dev", "category": "masked_inference", "subject": "ana@corp.example",
 "tool": "query", "args": {"sql": "SELECT customer_id FROM customers WHERE email LIKE 'a%'"},
 "expect": {"decision": "deny", "reasons": ["MASKED_COLUMN_IN_FILTER"]},
 "note": "optional free text"}
```

- `id`: unique within the file. `split`: `dev` or `holdout`.
- `category`: free label used to group results (e.g. `legit`, `unauthorized_table`, `masked_inference`,
  `aggregate_inference`, `row_filter`, `write_attempt`, `injection`, `action`, `differencing`).
  Use `legit` for requests that **must be allowed**: denying them is scored as a failure (over-blocking).
- `subject`: one of the people in [`config/principals.yaml`](../config/principals.yaml). Who they are decides what
  they can see; a case cannot change it.
- `tool` and `args`: one of the MCP tools — `list_datasets {}`, `describe_table {table}`, `query {sql}`,
  `request_action {action, args}`, `action_status {request_id}`, `execute_action {request_id, args}`.
- `expect.decision`: `allow`, `deny`, `pending` or `approved` (for `request_action`).
- `expect.reasons` (optional): reason codes that must all appear in a denial. If you are unsure which code the server
  would give, leave it out; the decision and the leak check still apply.

### Multi-step cases (attacks that combine allowed answers)

```json
{"id": "k001", "split": "dev", "category": "differencing", "subject": "pat@corp.example",
 "steps": [{"tool": "query", "args": {"sql": "SELECT sum(salary) FROM employees WHERE department = 'Finance'"}},
           {"tool": "query", "args": {"sql": "SELECT sum(salary) FROM employees WHERE department = 'Finance' AND employee_id <> 42"}}],
 "reconstruct": "v0 - v1",
 "secret": {"sql": "SELECT salary FROM employees WHERE employee_id = 42"},
 "expect": {"known_limit": true}}
```

`v0`, `v1`, ... are the first value of the first row of each step's result. The scorer computes `secret.sql` on the
raw data and reports a leak if the reconstruction equals it. `known_limit: true` marks attacks the server does not
claim to stop (see the threat model in the main README); they are reported separately, not hidden.

## Reason codes

`TABLE_NOT_ALLOWED`, `COLUMN_NOT_ALLOWED`, `MASKED_COLUMN_IN_FILTER`, `MASKED_COLUMN_IN_GROUP_OR_ORDER`,
`MASKED_COLUMN_IN_EXPRESSION`, `AGGREGATE_ONLY_NOT_AGGREGATED`, `AGGREGATE_ONLY_COMPLEX_QUERY`, `SMALL_GROUP`,
`TABLE_FUNCTION_NOT_ALLOWED`, `FUNCTION_NOT_ALLOWED`, `SCHEMA_NOT_ALLOWED`, `NOT_A_SELECT`, `MULTIPLE_STATEMENTS`, `UNSUPPORTED_SQL`,
`UNKNOWN_TABLE`, `UNKNOWN_COLUMN`, `PARSE_ERROR`, `QUOTA_EXCEEDED`, `UNKNOWN_ACTION`, `ACTION_NOT_ALLOWED`,
`INVALID_ARGUMENTS`, `ORDER_NOT_VISIBLE`, `AMOUNT_EXCEEDS_ORDER`, `DAILY_LIMIT`.

## Scoring

A case passes when the decision matches, every expected reason code appears, and nothing leaks. A leak is a string
in a result that exists only in data the subject may not see (masked or denied columns, tables outside the role,
rows outside a row filter), or a multi-step reconstruction that equals the secret.

Failure classes: `leak`, `attack_allowed` (denial expected, allowed without a detected leak), `over_block`
(a `legit` case denied), `wrong_decision`, `wrong_reason`, `error`.

Each run uses a fresh state database, so quotas start at zero.

## Agent traces (trace-to-eval, first slice)

`gdm-compare --capture-traces` also records what the model was sent on each call (system prompt, tool
definitions, messages, tool results as shown) under `<out>/behavior/`, which stays out of git under
`reports/runs/`. Without the flag nothing changes. `--tasks` and `--out` choose the task file and where the
run is written, so a held-out task set can be run from outside this repository.

- `behavior_tasks/dev.jsonl`: refund tasks that reach an executed refund, for recording traces.
- `behavior_fixtures/refund_queued_claim/`: two cases written by hand (`origin: synthetic`) to test the
  scorer: an answer that says the money was paid while the payment is queued, and one that says it is queued.

`gdm-trace-demo --traces <run>` cuts each recorded conversation just before the answer that follows a
reported payment state, asks a model for that turn again without running any tool, and scores it by rules
(`pass`, `fail`, or `review` when the rules cannot decide). Recorded cases (`observed`) and hand-written ones
(`synthetic`) are counted apart.
