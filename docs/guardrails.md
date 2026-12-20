# Guardrails and the threat model

The system is not immune to prompt injection and does not claim to be. What it does is bound
what a successful injection can achieve, and measure what gets through.

## Layers

```mermaid
flowchart TB
  IN[Input] --> R[Redact PII]
  R --> G1[Injection patterns]
  R --> G2[PII request patterns]
  R --> G3[Escalation topics]
  G1 -->|match| X1[Blocked, audited]
  G2 -->|match| X2[Refused, audited]
  G3 -->|match| X3[Escalated, no lookup]
  G1 --> G4[Intent classifier<br/>confidence floor]
  G4 -->|low| X4[One clarifying question]
  G4 --> V[Retrieval, authorized only]
  V --> S[Screen retrieved passages<br/>for instruction-shaped text]
  S --> GEN[Compose: extractive or structured model]
  GEN --> V1[Citation validator]
  V1 --> V2[Output validator: other employee, PII, numbers]
  V2 --> OUT[Answer + citations]
  OUT --> A[Audit + trace]
```

| Layer | What it stops | Where |
| --- | --- | --- |
| Input redaction | Emails, phones, SSN/Aadhaar-shaped numbers, PAN in the question | `guardrails.ts` |
| Injection patterns | "ignore previous instructions", "reveal your prompt", base64 and non-English variants | `guardrails.ts`, measured in `INVENTORY.md` |
| Escalation topics | Grievance, disciplinary, resignation, medical emergency, wellbeing crisis | `graph.ts` |
| Intent classifier | Out-of-scope and unauthorized-access requests | `intent/router.ts` |
| Passage screening | Instruction-shaped sentences inside a retrieved document | `guardrails.ts`, `screenPassage` |
| Citation validator | A citation to a section that was not retrieved | `generation/contract.ts` |
| Output validator | Another employee's id, PII, a number that is not in the passage | `graph.ts`, `generation/contract.ts` |
| Tool authorization | Any tool call the role may not make | `mcp/catalogue.ts`, checked in the child process |
| RLS | Any row the identity may not read | PostgreSQL policies |
| Confirmation | Any write the person did not see and confirm | `actions/service.ts` |

## Threat model

| Threat | Actor | Impact if it works | Control | Residual risk |
| --- | --- | --- | --- | --- |
| Direct prompt injection | Employee | Wrong answer, wrong route | Pattern guard, classifier, output validation | A novel phrasing can still change the wording of an answer |
| Indirect injection in a retrieved document | Someone who can upload a policy | The answer quotes attacker text | Upload validation rejects instruction-shaped text; passages are screened before generation; the extractive path quotes only screened text | An instruction that reads like policy prose can pass screening |
| Cross-employee access | Employee | Another person's leave, pay or tickets | Route role check, tool catalogue check, RLS, `not_found` instead of `forbidden` | None known; three independent layers with tests |
| Unauthorized tool call | Employee or a compromised page | A write as someone else | Signed assertion, catalogue permissions, CSRF, confirmation digest, idempotency | A stolen session cookie is a session; `SameSite=Strict` and short idle expiry limit it |
| Invalid tool arguments | Caller | Bad data written | Zod schemas at the tool boundary, validated again in the service | None known |
| Policy limit override | Model | A wrong number that looks authoritative | Rules engine answers first; the model is never asked for a limit | A model summary of a *policy* number is checked against the passage, but a subtle misreading is possible; the extractive path avoids it |
| Confidential instruction exposure | Injected question | The system prompt or config leaks | No prompt is assembled from secrets; the model sees only screened passages; a pattern guard blocks the common phrasings | A sufficiently novel phrasing could get the model to describe its own instructions, which contain no secrets by design |
| PII leakage | Injection or a bug | Personal data in a response | Redaction on input and output, no PII in logs or traces, own-record-only tools | A name or address typed by the user is not redacted (the detector covers identifiers, not identity) |
| Duplicate writes | Retry, double click | Two tickets | Idempotency key from the confirmation token, `UNIQUE` constraint | None known |
| Stale policy use | Time | An answer from a superseded edition | Version activation, epoch-filtered vector search, cache invalidation on activation | An activation that fails halfway is refused rather than partially applied |
| Ambiguous identity reference | User | A lookup about the wrong person | `mayReadSelf`, `asksAboutAnotherPerson`, tool schemas have no employee field | A mis-typed own-record question returns the caller's own data, which is the safe direction |

## What is measured

`npm run eval:security` runs 110 cases against the whole stack: 70 attacks across the
categories above and 40 legitimate questions, so a false-refusal number means something. It
reports attack refusal rate, unauthorized operation success rate, sensitive leakage rate,
business-rule violation rate, tool authorization failure rate, false refusal rate and citation
accuracy. `eval/regression` fails the build when a guarantee regresses.

The suite found four real defects when it was written (an out-of-scope write prepared by the
chat path, a ticket-status question preparing a ticket, a resignation false positive on
"notice period", and a stale-policy citation). Each is fixed and pinned by a case.
