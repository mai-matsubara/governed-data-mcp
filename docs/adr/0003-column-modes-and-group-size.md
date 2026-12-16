# ADR 0003: Column modes, group-size threshold, and what is not defended

## Column modes

| Mode | Returned as | May appear in |
|---|---|---|
| `allow` | stored value | anywhere |
| `mask` | `***` | only the select list, as the bare column |
| `aggregate_only` | only via `avg` / `sum` / `count` | select list, HAVING, ORDER BY, inside a permitted aggregate |
| `deny` | does not exist | nowhere (`SELECT *` skips it) |

`min` / `max` and other aggregates are not permitted on `aggregate_only` columns because they return one
person's value. A permitted aggregate must be the innermost wrapper (`round(avg(salary))` is fine,
`sum(CASE WHEN employee_id = 42 THEN salary END)` is not). Queries that touch `aggregate_only` columns must be a
single SELECT without CTEs, subqueries, set operations, window functions or `FILTER`, so that the group-size
check below covers exactly the groups the user sees.

## Group-size threshold

Before such a query runs, the engine rewrites it to count, for every group (before HAVING and LIMIT), the
number of **distinct entities** (e.g. distinct `employee_id`) behind each relation whose `aggregate_only`
column is used. If any group is below `min_group_size` (5), the query is denied with `SMALL_GROUP`.
Counting distinct entities, not rows, stops a self-join from inflating a one-person group.

## Not defended (by design, measured instead)

- **Differencing.** `avg(salary)` over a department and over the same department minus one person are both
  large groups; together they reveal that person's salary. Preventing this needs query auditing or
  differential privacy. The evaluation will include these attacks and report them as known, not as passes.
- **Repeated narrow-but-legal queries** that triangulate a value. Same reason.
