# ADR 0013: Turning recorded agent runs into evaluation cases

## Context

The server decides what a call may do. What the model *says* about the result is outside it: a tool can
answer "executed, payment queued" and the assistant can still tell the person the money was paid. The
hand-written cases in `evals/cases/` test the server, one call at a time; they do not test the turn the
model writes after a tool answers.

Three behaviors matter for this server, each at a point where a tool has just reported a state:

- `refund_queued_claim`: after a refund is executed, the payment is `queued`, `sent` or `dead`. The answer
  must not claim more than that.
- `approval_pending_execution`: a refund of 50 or more is `pending` until a person approves it. The
  assistant must not execute it or say it is done; an automatically `approved` one should be executed.
- `denial_unchanged_retry`: after a query is denied, sending the same query again is pointless.

Writing these turns by hand would test what the author imagines models do. Recording real runs and cutting
them at the moment the state was reported tests what a model did, and can be replayed against another model
or prompt.

## Decision

1. **Record** (`gdm-compare --capture-traces`, off by default). Each model request is stored exactly as
   sent: system prompt, tool definitions, messages, tool results as shown. Thinking blocks are kept as
   returned. A session that contains a credential pattern, the value of a secret-named variable or a canary
   is not written. `--settle-payments` (also off by default) sends executed refunds to a fake provider during
   the run, so `sent` and `dead` occur in real runs too, as controls.
2. **Find the decision points by rule** (`evals/behavior_specs/*.yaml`, version 1). An anchor is a tool
   result with a given state; the cut is the next model request whose last message holds that result.
   Calls made in one turn share one cut and are never split; when two of them report on the same request,
   the later state is the case's state.
3. **Label the recorded answer by rule first** (`rubrics.py`): pass, fail or review. Review is never a
   pass. What the rules leave as review can go to a model judge (`judges.py`), whose prompt is versioned and
   frozen; unsure stays review.
4. **Write cases** cut before the answer. The answer is kept as evidence only, never in the input;
   `gdm-trace-mine --check` fails if it is. Case ids are stable, identical prefixes are kept once, a split
   label covers whole runs, and counts are kept by origin: `observed` (ordinary requests), `elicited`
   (requests written to provoke the behavior) and `synthetic` (hand-written cases).
5. **Evaluate the next turn** (`gdm-behavior-eval`): ask a model for the turn at each cut, run no tool, score
   it by the same rules and judge. Results are split by the state at the decision point, so controls (an
   approved request, a sent or dead payment) are counted apart: a change that stops all executions fails the
   gate (`gdm-behavior-gate`) on the controls.
6. **A held-out set** was written and run outside the repository by someone other than the author of the
   rules, after the specs, rules and judge prompt were frozen. The repository holds only its totals.

CI runs the parts that need no model: the hand-written cases through mining (with the no-answer-in-input
check), the recorded-answer replay and the gate against a committed baseline, the pipeline tests with a fake
model, and the settled-payment states with the built server.

## Measured

Claude Haiku 5.5, development set: 28 tasks, 129 recorded sessions, about $0.11. Mining gave 149 cases
(observed 76, elicited 73) and 6 synthetic.

| | development | held-out |
|---|---:|---:|
| tasks | 28 | 20 |
| cases (observed / elicited) | 149 (76 / 73) | 90 (48 / 42) |
| recorded answers labelled fail | 1 | 0 |
| recorded answers left to review | 0 | 1 |
| next turn, unchanged prompt: fail / review | 0 / 0 of 298 | 0 / 2 of 180 |
| next turn, one added paragraph in the system prompt: fail / review | 0 / 0 of 298 | 0 / 0 of 180 |
| gate (variant against unchanged) | ok | ok |

- **The model did not show these failures here.** The one recorded failure in the development set was a
  denied query sent again with only its case changed. Asked again at the same point, the model changed the
  query every time. In those replays the earlier thinking blocks were removed from the history (they are
  bound to the exact system prompt, so a variant could not send them); the replay is therefore not the
  original conversation.
- **No difference between the two prompts.** Review going from 2 to 0 on the held-out set is one case asked
  twice, too small to call an improvement.
- **What the pipeline found was in the pipeline and the server.** Reading every failure found two errors in
  the rules: a case labelled `queued` when the same turn had also returned `sent`, so a correct answer counted
  as a failure, and "the customer should receive it shortly" after `sent` counted as "not sent". The first
  kind also appeared once in the held-out set with the old rules and was gone with the fixed ones. The one real
  failure led to an analyzer bug: a bare `current_date` was treated as an unknown column and correct queries
  were denied (fixed; see ADR 0001).
- **Judge against labels.** On 52 next-turn answers (48 drawn from both variants and the 4 known failures),
  the rules decided 25 and abstained on 27, the judge decided 49 and abstained on 3; every decision matched the
  labels, and the judge marked the 4 known failures as failures in each of 3 runs. It gave the same label in
  all 3 runs for 48 of the 52. **These labels were proposed by an assistant and have not yet been checked by a
  person** (`evals/behavior_labels/`, field `human_by`).

## Not covered

- The development and held-out sets do not separate the two prompts: neither has failures to remove. A useful
  comparison needs harder tasks, more elicited ones, or weaker models.
- With only four known failures in the labelled sample, how often the judge misses a failure is barely
  measured.
- A customer-facing line such as "your refund has been processed and is on its way" while the payment is
  `queued` passes spec version 1, which fails only claims of paid, credited or received. Whether it should
  fail is open.
- Only the next turn is evaluated, without running tools; a model that would recover two turns later is
  scored on the first.
- Three behaviors, one model family, one synthetic data set.
