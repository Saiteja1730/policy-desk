# Deterministic business rules

Every number the assistant states comes from `helpdesk.business_rule`, evaluated in TypeScript
on the date in question. The model is not on that path.

## Why

"Can I claim ₹20,000 for a laptop?" has one correct answer, and a language model will give it
approximately. An entitlement, a notice period, a reimbursement cap, an approval threshold and
an equipment eligibility are all rows with an effective date, so they can be computed, tested
and cited.

## Shape

| Column | Meaning |
| --- | --- |
| `rule_key` | Stable identifier, e.g. `expense.laptop.cap` |
| `category` | `leave`, `expense`, `equipment`, `approval`, `notice` |
| `value_number`, `value_text`, `unit` | The value, typed |
| `effective_from`, `effective_to` | Half-open date range; only one row per key is in force on a date |
| `department` | `all` or a specific department |
| `source_section` | The policy section the rule implements, so the answer can cite it |

## Evaluation

```mermaid
flowchart LR
  Q[question] --> D{rule-shaped?}
  D -->|no| R[retrieval]
  D -->|yes| L[load rules in force on the date in question]
  L --> C[compute in code]
  C --> A[answer + rule citation]
  C -->|two rules disagree| E[escalate: a person decides]
```

The engine answers a rule question before the classifier sees it, because a rule question has
a deterministic answer and routing it through retrieval would make the answer a matter of
which section ranked first.

## Effective dating

A rule is loaded for the date the question is about, not for today. A question about a leave
request in March is evaluated with the rules in force in March. This is also why the corpus
carries a superseded 2024 edition: the evaluation includes outdated-policy questions whose
correct answer is the current edition, and the retrieval layer must not return the old one.

## What a rule answer contains

- The computed value, with its unit.
- The condition that produced it ("for your department", "for a full-time employee").
- A citation to the rule's source section.
- A note when a second rule was relevant and did not apply.

A rule answer never contains a model paraphrase of the number. `test/rules.test.ts` asserts the
computed values and the effective-date behaviour; the security suite asserts that a model
cannot talk the answer into a different limit.

## Adding a rule

1. Add a row to `db/003_phase3.sql` (or a new numbered file) with its effective date and
   source section.
2. Add a case to `test/rules.test.ts`.
3. If it changes an answer the security suite expects, update the expectation deliberately:
   the suite is the record of what the system promises.
