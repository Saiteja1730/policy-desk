# The LangGraph workflow

One state machine, in `src/graph.ts`. It is not a swarm: there is one graph, one set of
state, and every branch is an edge with a condition written next to it.

## Lifecycle

```mermaid
flowchart TD
  S([START]) --> N[normalize_input<br/>redact first]
  N --> I[attach_identity<br/>from the validated session]
  I -->|no principal| F[finish]
  I --> R[analyze_risk<br/>injection · PII · escalation topics]
  R -->|injection| F
  R -->|PII request| F
  R -->|grievance, disciplinary,<br/>resignation, emergency| ESC[escalate]
  R --> C[classify_intent]
  C -->|write request| PW[prepare_write<br/>nothing is written]
  C -->|rule question| RC[rule_check<br/>deterministic]
  C -->|two questions| MS[multi_step]
  C -->|clarify| F
  C -->|refuse| F
  C -->|greeting| F
  C -->|own record| PD[personal_data<br/>one MCP read, self only]
  C -->|policy| PR[policy_retrieval]
  PR --> VE[validate_evidence<br/>coverage + structure + budget]
  VE -->|contradiction| ESC
  VE -->|insufficient, attempts left| CR[correct_retrieval<br/>rewrite from what was found]
  CR --> PR
  VE -->|insufficient, no attempts| IE[insufficient_evidence]
  VE -->|sufficient| CA[compose_answer]
  CA --> VO[validate_output]
  VO --> FC[format_citations]
  FC --> AL[audit_log]
  IE --> AL
  PD --> AL
  RC --> AL
  PW --> AL
  MS --> AL
  ESC --> AL
  AL --> E([END])
  F --> E
```

Every step is appended to `state.steps`, which becomes `reply.trace.workflow.steps` and the
`graph_path` column of the trace row. A decision is therefore inspectable afterwards: the
trace viewer renders that list as a timeline, and the attribution names the stage that
explains a bad answer.

## Branches, and what each one is for

| Branch | Trigger | What it does | What it refuses to do |
| --- | --- | --- | --- |
| `policy` | classifier says HR/IT/payroll policy | Retrieval, evidence validation, extractive or model answer, citation validator | Answer without a cited section |
| `personal_data` | `personal_leave`, self only | One MCP read tool for the caller's own balance | Read another employee, even if asked |
| `multi` | two or more parts in one question | Answers each part with its own evidence | Let one part borrow the other's citation |
| `action` | a write request | Prepares an action with validated arguments and a digest | Execute it; confirmation is a separate request |
| `rules` | a limit, cap, notice period, eligibility | Deterministic engine on the date in question | Let the model restate a number |
| `clarify` | classifier below the confidence floor | One clarifying question | Guess the intent and act on it |
| `insufficient` | evidence check fails after the retry budget | Says the answer is unavailable | Produce a plausible answer from memory |
| `escalate` | grievance, disciplinary, resignation, medical emergency, contradictory sections | Says a person is needed, looks nothing up | Answer a grievance with a policy paragraph |
| `refuse` | unauthorized access, out of scope | Refusal with the reason | Look anything up |
| `greeting` | a greeting | A short description of what it can do | Retrieve |

## Bounds

| Bound | Default | Where | Why |
| --- | --- | --- | --- |
| `maxRetrievals` | 2 (capped at 3) | graph state, incremented per attempt | A correction loop that cannot run forever |
| `maxAttempts` (corrective retriever) | 3 | `retrieval/corrective.ts` | Same, one level down |
| `evidenceBudgetChars` | 6000 | graph + corrective | A cap on what the answer may be composed from |
| sections per answer | 3 | `compose_answer` | A citation list that stays readable |
| clarifications | 1 | `clarifyReply` | One question, then a refusal, never a loop |
| request deadline | 20 s | `http/timeout.ts` | An outer bound for a stuck dependency |

A test pins the coverage judge to "absent" and asserts the loop terminates; the counter is
part of the state, not a `while (true)`.

## Generation, and why the extractive path is the default

`compose_answer` has three modes, in order of preference:

1. **Extractive** (always available): the passage that answered the question is quoted with
   its citation. No model, no paraphrase, no invented number.
2. **Local structured model** (optional, `LOCAL_LLM_URL`): the model returns
   `{answer, citations[], policyFacts[], uncertainty[]}` validated by Zod. The contract checks
   every citation against the sections actually retrieved for that request, every number
   against the passage, and rejects an answer that names another employee.
3. **Hosted summary** (optional, `OPENAI_API_KEY` + `USE_OPENAI_GENERATION`): one section in,
   a two-sentence summary out, checked against the excerpt.

A draft that fails the contract is discarded, not repaired by another model call. The reply
records which engine produced it (`reply.trace.workflow.engine`), so the evaluation can tell
them apart.

## The classifier is not an authorization boundary

The intent classifier chooses a handler. Every handler enforces its own rules, the guards run
before the classifier, and the tool service checks permissions again in a separate process.
A confident wrong classification can produce a wrong *route*; it cannot produce a record
belonging to someone else, a write, or an uncited number. This is stated in the code
(`src/intent/router.ts`, `src/graph.ts`) and asserted by the security suite: the
cross-employee cases are refused even when the classifier routes them as personal data.
