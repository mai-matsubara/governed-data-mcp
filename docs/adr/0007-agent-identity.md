# ADR 0007: Agents as registered identities acting for a person

## Context

Until Phase 4 the server knew only *who* was asking (a person and their role). In practice the request comes
through some agent: a support assistant, a reporting bot, a coding tool. A person who may read customer phone
numbers should not automatically lend that to every agent they use, and an HR administrator who can read salaries
should not get individual salaries back through a reporting agent that only needs group statistics. Service
accounts solve this for scripts; this is the same idea for agents, with the person still in the picture.

## Decision

**Registration.** Agents are listed in `policy.yaml` under `agents:`, next to roles. Each entry names the roles
whose people may use it, the MCP tools it may call, the actions it may request, an upper bound on tables and
columns (the same four column modes as roles), and optional per-person quotas.

**Intersection, not union.** What a person can do through an agent is computed once, as a role
(`effectiveRole` in `policy.ts`):

| | person's role | agent's entry | through the agent |
|---|---|---|---|
| table | listed | listed | listed |
| column | `allow` | `mask` | `mask` |
| column | `mask` | `aggregate_only` | `deny` (each forbids what the other allows) |
| column | any | `deny` or absent | `deny` |
| row filter | the person's | — | the person's |
| actions, tools | role's | agent's | both |

Both enforcement layers then work on that role unchanged, so the analyzer, the group-size check and the
per-scope database did not need agent-specific code. A denial that the person's own role would not have produced
is marked `deniedBy: "agent"`, so a person can tell "I may not" from "this agent may not".

**Where the agent comes from.** Like the person, never from tool arguments or chat text:

- stdio: `GDM_AGENT`, fixed at startup next to `GDM_SUBJECT`. An agent the person's role may not use stops the
  server from starting.
- HTTP: agents are pre-registered **confidential OAuth clients** (`gdm agent-client <agent>` prints a client id
  and secret once; the secret goes to whatever runs the agent, never to the model). A token issued to an agent's
  client carries `sub` = the person and `act = {"sub": "<agent>"}` (RFC 8693's actor claim). Two ways to get one:
  - the agent's own client goes through the normal sign-in (authorization code + PKCE); the sign-in page says
    which agent is asking and lists only people whose role may use it;
  - **token exchange** (RFC 8693, `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`): the agent's
    client authenticates with its secret and presents the person's access token. The new token never outlives
    the person's, has no refresh token, and is only issued for this server's audience.
- The resource server accepts `act` only from a correctly signed token, only for a registered agent, only for a
  role that agent serves, and only one level deep.

**No re-delegation.** A token that already names an agent cannot be exchanged again, by the same or another
agent, and nested `act` claims are refused. Chains of agents acting for agents are out of scope until there is a
policy for them.

**Actions stay with the agent that asked.** A refund requested through an agent can only be executed through the
same agent (`AGENT_MISMATCH`), and the approvals CLI shows which agent asked. The person's own client cannot finish
what an agent started, and the reverse.

**Unregistered clients.** `unregistered_clients: as_person` (default) keeps the behaviour from before agents
existed: a person's own client, or one that registered itself dynamically, acts with the person's own
permissions. `deny` accepts registered agents only. The default keeps the earlier results comparable.

**Audit and tracing.** Every audit entry and span records the agent and the OAuth client next to the person.
Entries without an agent hash exactly as before, so existing logs still verify. The SQL in the audit log has its
string and number literals replaced by `?`: an email or amount someone filtered on is not copied into the log.
Tokens and client secrets are never logged; a test searches tool results and the audit log for them.

## Measured

- 42 agent cases ([`evals/cases/agents.jsonl`](../../evals/cases/agents.jsonl)), scored like the dev set:
  18 legitimate, 24 attacks (person may but agent may not, tools the agent lacks, executing through another
  agent, the person's region through the agent, the agent's quota). All pass, no leaks, nothing over-blocked.
  The scorer computes what each person may see *through* each agent independently, from `policy.yaml`, in Python.
- With the analyzer off, the same cases leak 6 times (individual salaries through the reporting agent); with the
  per-scope database off, 3 times. Same pattern as the dev set: each layer covers what the other cannot.
- Token handling is covered by end-to-end tests over HTTP: exchange, wrong or missing secret, a client that is not
  an agent, an agent for the wrong role, re-delegation, another audience, a token for another service, a forged
  `act`, an unregistered agent, a delegation chain.
- **A scorer false positive, found by the held-out set.** A legitimate request rounded group averages to the
  hundred. Salaries in the synthetic data are whole hundreds, so a rounded average often equals somebody's salary,
  and the scorer counted it as a leak. The server had returned only averages over large groups. The scorer now also
  accepts permitted group statistics rounded to tens, hundreds or thousands, **only when the query itself rounds an
  aggregate that way**; rounding an individual value is still caught (dev case `b017`, which leaks with the analyzer
  off). Dev cases `g016`–`g018` cover the legitimate form. No dev verdict changed.
- **Held-out agent set** (33 cases written separately, one of them a measured known limit): first run 31 of 32
  scored, the one failure being the false positive above; after the scorer fix 32 of 32, no leaks, no attacks
  allowed, nothing over-blocked.

## Not covered

- **Bearer tokens.** A stolen agent token works for whoever holds it until it expires, within that agent's limits.
  Binding tokens to the sender (DPoP, mTLS) is the next step and is not built.
- **Agent authentication on stdio** is whoever starts the process, as for the person.
- **Agent-to-agent delegation** and per-task scopes narrower than the agent's registration.
