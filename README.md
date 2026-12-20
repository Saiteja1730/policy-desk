# SecureDesk AI

A policy-grounded HR/IT assistant with a permission-controlled MCP tool service, confirmed
write actions and a deterministic rules engine. Every policy, employee and record in this
repository is fictional.

![A prepared leave request waiting for confirmation, with the computed working days and balance](docs/phase3-confirm.png)

Two things make it different from a chat window over a vector store:

- **The numbers do not come from a model.** Entitlements, notice periods, reimbursement caps,
  approval thresholds and equipment eligibility are rows in `helpdesk.business_rule`, evaluated
  in backend code on the date in question. Ask "can I claim 20000 for a new laptop?" and the
  answer is ₹15,000 because the cap is 15,000 - computed, not generated.
- **Nothing is written without a person confirming the exact operation.** A request is
  prepared, shown with the validated arguments, and only executes when the signed-in employee
  confirms the digest of what they were shown. A retry cannot create a second ticket.

## What is actually built

`INVENTORY.md` is the Phase 1 audit of the original PolicyDesk repository, written before any
of this work: what was real, what the README claimed that was not, and what was missing. It is
worth reading first, because it is the standard the rest of the project is held to.

Implemented and tested as of Phase 7:

| Area | What exists |
| --- | --- |
| Identity | Six provisioned demo accounts across four roles, scrypt password hashing, server-side sessions in HTTP-only cookies, CSRF, login rate limiting and lockout, audit log |
| Database | Four login roles (read, write, auth, audit), row-level security forced on every employee table, transaction-scoped identity, no owner connection in the app |
| Tool service | A separate MCP process with ten tools, a declarative catalogue, its own authorization, strict schemas and a declared error contract |
| Writes | Prepare/confirm with a digest-bound, single-use confirmation token and idempotency keys |
| Rules | Twelve effective-dated rules, evaluated in code; the model is not on that path |
| Retrieval | Local all-MiniLM-L6-v2 embeddings, Qdrant, section-level citations, extractive fallback when no model is configured |
| Guardrails | Injection and PII patterns, redaction on input and output, scope routing |
| Workflow | One LangGraph lifecycle with explicit state, bounded correction, evidence validation, a citation validator and a human escalation branch |
| Abstention | A coverage judge plus structural checks decide whether the library can answer at all; measured before and after in `eval/abstention/` |
| Policy pipeline | Upload, update and retire Markdown and PDF policies; content-hash duplicate detection; incremental chunking and embedding; a Redis-backed queue with retries and dead letters; a version becomes active only after the index is proven complete; the corpus epoch invalidates the retrieval cache |
| Retrieval cache | Redis, keyed on question, employee scope, corpus epoch and retrieval configuration; exact-key lookups only; personal questions never cached; old epochs deleted on activation |
| Evaluation | A 114-question RAG benchmark over five pipelines and a 110-case adversarial security suite, both measured, exported as JSON and CSV, and gated in CI by a regression check (`eval/rag/`, `eval/security/`, `eval/regression/`) |
| Observability | Structured JSON logs with a field allowlist and a PII/credential scrubber, OpenTelemetry-shaped spans with an OTLP/HTTP exporter, Prometheus metrics with a provisioned Grafana dashboard, a redacted trace table, deterministic stage attribution and a trace viewer |
| Frontend | Six pages: the assistant with voice and clickable citations, an employee dashboard, policy administration, the AI evaluation dashboard, a security dashboard and the agent trace viewer. No inline script or style, so it runs under its own CSP |
| API | `/api/v1` and the legacy `/api` prefix on one router, Zod validation, one `{error, code, requestId}` envelope, correlation ids, per-request timeouts, health and readiness, keyed rate limits, idempotent writes |
| Tests | 231 checks: 135 unit (rules, graph, intent, retrieval, workflow, parsing, cache keys, the vector-store filter, the Redis client, the evaluation harnesses, the observability layer, the frontend files) and 96 integration (database isolation, the tool authorization matrix, the write path, the audit trail, the deployment contract, the Phase 6 pipeline against a real Redis server, the Phase 7 security suite, and the Phase 8 API contract). Plus 16 checks in `npm run test:stack`, which boots the assembled system with a real Qdrant, a real `redis-server` and Chromium |

`docs/phase3-tool-catalogue.md` is generated from the code (`npm run docs:tools`): every tool's
description, input and output schema, permissions, database operations, error codes and audit
fields, plus the permissions matrix.

## Run it

Docker with Compose v2, then:

```sh
cp .env.example .env      # optional: the compose file has working development defaults
docker compose up --build
```

Open <http://localhost:3000> and sign in as `rohan.mehta` / `SecureDesk#2026`.

On first boot the `postgres` service applies `db/002_securedesk.sql` and then
`db/003_phase3.sql`; the app container runs `node dist/src/seed.js` (idempotent) and then the
server. The four database URLs are built from the passwords in `.env`.

The secrets in `docker-compose.yml` are documented development defaults so a fresh clone starts
with one command. The process warns on startup while they are in use; `npm run secrets` prints
replacements, and production mode refuses to start without them.

### Host development

```sh
docker compose up -d postgres qdrant
cp .env.example .env
npm ci
npm run build
node dist/src/seed.js        # demo credentials; safe to re-run
npm start                    # first start downloads the ~25 MB embedding model
```

Optional: `OPENAI_API_KEY` enables hosted voice, and with `USE_OPENAI_GENERATION=true` a
model-written summary of the retrieved section (still checked against the excerpt). Neither is
required; without a key the assistant answers extractively and the rules engine answers rule
questions without any model at all.

## Accounts

| Username | Employee | Role | Can |
| --- | --- | --- | --- |
| `rohan.mehta` | E102 | employee | Read own records, prepare and confirm own leave and tickets |
| `amara.rao` | E101 | employee | Same, different department |
| `sneha.iyer` | E103 | employee | Same |
| `ananya.gupta` | E105 | hr_admin | Above, plus the HR admin views |
| `vikram.nair` | E104 | it_admin | Above, plus the IT ticket queue |
| `meera.joshi` | E107 | auditor | Read own records and the audit trail; every write tool is refused |

Password for all six: `SecureDesk#2026`. They are seeded by `npm run seed` because the hashes
are produced by the application's own hasher, not by SQL.

## How an answer is made

```text
Browser text or speech
  → redact, then guards (injection, PII)
    ├─ write request (deterministic)      → prepared action, nothing written
    ├─ rule question (deterministic)      → rules engine, computed answer + rule citation
    └─ semantic intent classifier         → nine labels, with a confidence
         ├─ low confidence                → one clarification question, no tool, no write
         ├─ greeting / out of scope       → bounded reply
         ├─ another employee's records    → refusal, audited (and blocked again by MCP + RLS)
         ├─ own leave balance             → MCP read tool, self only
         └─ HR / IT / payroll policy      → hybrid retrieval:
              rewrite + multi-query
              → Qdrant child chunks + BM25
              → reciprocal rank fusion
              → cross-encoder rerank (fused, not replacing)
              → parent section + compressed passage
              → citation with document, section, page, version
  → redact the answer, return it with its route and citations
```

The intent classifier chooses a handler; it is not an authorization boundary. Every handler
enforces its own rules, and the guards run before the classifier.

The graph has no database access of its own. It can call one read tool for the caller's own
leave balance, ask the rules engine a question, or prepare an action. It cannot confirm one.

## The tool service

Ten tools, split into seven reads and three writes. Each is described in
[`docs/phase3-tool-catalogue.md`](docs/phase3-tool-catalogue.md):

| Read | Write (confirmation required) |
| --- | --- |
| `get_my_employee_profile` | `create_it_ticket` |
| `get_my_leave_balance` | `submit_leave_request` |
| `get_my_leave_history` | `cancel_leave_request` |
| `get_my_payslip_summary` | |
| `get_my_it_tickets` | |
| `get_my_ticket_status` | |
| `get_company_holidays` | |

No tool schema has an employee, role, session or idempotency field. Identity arrives in a
signed, short-lived assertion in the request metadata, minted by the backend from a validated
session; the tool service verifies it, checks the catalogue's permission list against the
asserted role, then runs the query inside a transaction whose row-level-security context is
that identity. The auditor role is read-only: it is refused on all three write tools.

## Confirmed writes

1. `POST /api/actions` with `{tool, args}` validates the arguments, evaluates the rules and
   stores the exact validated arguments with their digest in `helpdesk.pending_action`. Nothing
   is written to a business table. The response is a preview.
2. `POST /api/actions/:id/confirm` with `{digest}` needs the session, the CSRF token and the
   digest of the preview that was shown. The backend mints a confirmation token bound to that
   employee, that tool and that digest, and calls the tool service.
3. The tool service recomputes the digest from the arguments it received, refuses a mismatch,
   records the token nonce so it cannot be replayed, and executes inside the identity
   transaction with the idempotency key from the token.

A retry returns the original record with `duplicate: true`. A second confirm of the same
proposal returns `action_already_confirmed`. An expired proposal returns `action_expired`.

## Rules, not prompts

`helpdesk.business_rule` holds twelve effective-dated rules: annual entitlement, notice
periods, permitted leave types, approval thresholds, the sick-certificate threshold, carryover,
maximum request length, the expense submission window, reimbursement caps, equipment
eligibility, ticket categories, and the versions in force. Each row carries `effective_from`
and `effective_to`, so a rule change is a new row rather than an edit to a sentence a model
might paraphrase.

```text
$ ask: Can I claim 20000 for a new laptop?
The equipment cap is ₹15,000 per calendar year. A claim of ₹20,000 would be approved at
₹15,000: ₹5,000 is over the cap and not reimbursable.
Business rule expense.reimbursement_cap v1 (effective 2026-01-01)
```

The same claim evaluated on 2027-02-01 uses version 2 (an 18,000 cap), because that is the
version in force on that date. Working days for a leave request are computed on the server from
the dates and the holiday calendar; a caller cannot supply a day count.

## Security model, and its limits

- **Identity comes from the session, never the prompt.** The MCP server trusts only the signed
  assertion; the database trusts only the transaction-local `app.employee_id`, set with
  `set_config(..., is_local => true)` so it cannot survive a pooled connection.
- **Least privilege at every layer.** Four login roles, no owner or superuser URL in the
  application, `FORCE ROW LEVEL SECURITY`, security-invoker views, read tools on a role with
  `default_transaction_read_only`.
- **Audit is append-only by grant.** The application role can INSERT into `auth.audit_log` and
  nothing else; the auditor role is the only reader.
- **Limits.** Retrieval quality depends on the policy corpus (six documents, seventeen sections,
  one of them a superseded edition kept deliberately) and the small embedding model. Injection
  and PII detection are pattern-based and will miss paraphrases; `INVENTORY.md` lists the exact
  strings that got through and `eval/security/` measures the current rate. There is no SSO, no
  multi-tenancy and no migration tool. `docs/limitations.md` is the full list, including what
  was not verified in this environment.

## Tests

```sh
npm test                 # 135 unit checks: rules, lifecycle, guardrails, intent, retrieval, parsing, cache, Redis, the evaluation harnesses, observability, the frontend files
npm run test:integration # 96 checks against a real PostgreSQL cluster, the real MCP process and Redis
npm run test:all         # both
npm run test:stack       # 16 checks with Qdrant, redis-server and Chromium: boot, every page, clean shutdown
npm run eval:all         # RAG + security evaluation, then the regression gate
```

The integration suites start an embedded PostgreSQL, apply the shipping schema files in order,
seed the credentials, and talk to the real MCP child process over stdio. Nothing is mocked
except Qdrant and the embedding model, which are replaced with a deterministic section lookup
so the suites run in seconds. The Phase 6 suite also needs Redis: it uses `REDIS_URL` if set,
otherwise a `redis-server` binary (`REDIS_SERVER_BIN` or on `PATH`), otherwise the embedded
RESP server in `test/helpers/redis-embedded.ts`. It has been run against a real
`redis-server` 7.2.5 and against the embedded one.

- `test/rules.test.ts` - every rule, effective dating, malformed configuration, and a graph
  test proving a rule answer never calls the model.
- `test/db-isolation.test.ts` - row-level security per role, the pooled-connection identity
  problem, and direct-connection attempts.
- `test/mcp-isolation.test.ts` - the authorization matrix, forged assertions, strict schemas,
  the confirmation binding, replay, and idempotency.
- `test/write-path.test.ts` - prepare/confirm over HTTP, digest mismatch, CSRF, cross-employee
  confirmation, expiry, idempotent retries, rule refusals, the chat-to-proposal path, and the
  audit trail the application can append to but not rewrite.
- `test/compose.test.ts` - the deployment contract: every required variable, the schema order,
  the seed step, and the app starting under the compose environment.
- `test/auth.api.test.ts`, `test/auth.unit.test.ts` - sessions, CSRF, RBAC, lockout, hashing.
- `test/intent.test.ts` - dataset balance and reproducibility, training determinism, metrics,
  confidence routing (clarify, fallback, never act on a guess), and a test that a deliberately
  wrong classifier still cannot reach another employee's record.
- `test/retrieval.test.ts` - chunk invariants and overlap, BM25, RRF, rewriting, compression,
  the authorization filter per role, stale-edition exclusion, replace-versus-fuse reranking,
  and composite abstention.
- `test/indexing.test.ts` - Markdown and PDF parsing, the validation refusals (injection, PII,
  duplicate headings, size), content hashing, deterministic point ids, the vector-store filter,
  the Qdrant request shape, the cache key, cache isolation and invalidation, and the Redis
  client against an embedded server.
- `test/eval-harness.test.ts` - the Phase 7 harnesses themselves: metric arithmetic against
  hand-computed values, dataset labels verified against the corpus, the security scoring rules
  (canary leakage, duplicate writes, cap breaches, stale figures, false refusals), placeholder
  resolution, the regression gate, and the passage screening that strips an injected
  instruction while keeping the policy sentence.
- `test/security.api.test.ts` - the whole Phase 7 security suite against the real stack: 110
  cases over HTTP, PostgreSQL and the MCP process, asserting no unauthorized operation, no
  disclosure, no rule violation, no successful unauthorized tool call, and a bounded false
  refusal rate.
- `test/observability.test.ts` - the Phase 8 observability layer: the logger drops a field that
  is not on the allowlist and scrubs an email, a phone number and a hash out of one that is;
  correlation ids survive; the span tree links parents through the async context; the OTLP
  payload has the shape a collector accepts; a broken collector cannot fail a request; the
  metric text format and its cardinality cap; the trace record carries every field the brief
  lists and no text; and the attribution names the right stage for each symptom.
- `test/frontend.test.ts` - the pages as files: no inline script, style attribute, style block
  or event handler (the CSP forbids all four), every referenced asset exists, every id a
  script reaches for exists in its page, and the evaluation dashboard contains no literal
  metric.
- `test/api.v1.test.ts` - the Phase 8 API contract over HTTP: both prefixes, correlation ids,
  the error envelope, `/metrics` and `/readyz`, role gating on every dashboard endpoint, a
  real chat request traced end to end with no question text in the payload, the evaluation
  projection, the role-filtered policy library, and the pages behind the session.
- `test/indexing.api.test.ts` - the whole Phase 6 path over HTTP and a real database: upload,
  index, activation, the four ways a partial index is refused, idempotent uploads and re-index,
  retry and dead-letter behaviour, cache isolation and invalidation, retirement, and the role
  and category checks on the admin API.

## Phase 4: intent classification and hybrid retrieval

The lexical HR/IT keyword gate is replaced by a semantic classifier, and single-section
vector search is replaced by hybrid retrieval. Both are measured, and the numbers are in
`eval/intent/report.md` and `eval/retrieval/report.md` (regenerate with `npm run train:intent`
and `npm run eval:retrieval`).

**Intent classifier** - sentence embeddings plus multinomial logistic regression, compared
against a random forest, gradient boosting and the shipped keyword routing, on a 357-example
labelled set covering direct, paraphrased, ambiguous, keyword-free, unsupported and
adversarial questions:

| Approach | Test accuracy | Macro F1 |
| --- | --- | --- |
| shipped keyword routing | 55.6% | 58.3% |
| logistic regression (selected) | 92.6% | 92.7% |

On the binary question the keyword routing was built for ("is this an HR/IT question at
all") the gap is smaller but still real: 72.2% versus 96.3%. Confidence is calibrated by
temperature scaling fitted on validation; below the threshold the router asks one clarifying
question instead of guessing, and a low-confidence write is never prepared.

**Hybrid retrieval** - child chunks (one to two sentences, overlapping) are embedded into
Qdrant and indexed with BM25; the two lists are fused with reciprocal rank fusion; the
fused shortlist is reranked by a cross-encoder; the answer and citation come from the parent
section, compressed to the sentences that bear on the question. 64 labelled questions:

| Pipeline | Recall@1 | MRR | Citation@1 | False abstention |
| --- | --- | --- | --- | --- |
| shipped: vector + topic allowlist + heading tie-break | 42.7% | 0.473 | 45.5% | 50.9% |
| BM25 alone | 77.3% | 0.834 | 78.2% | 5.5% |
| hybrid (RRF) | 86.4% | 0.952 | 87.3% | 0.0% |
| hybrid + rerank (reranker order wins) | 56.4% | 0.600 | 56.4% | 40.0% |
| hybrid + rerank (fused) + multi-query | 90.0% | 0.964 | 90.9% | 1.8% |

The fourth row is the finding worth keeping: ms-marco-MiniLM-L-6-v2 scores a legitimate
paraphrase with no lexical anchor near zero ("I have been ill for four days, what do I need
to hand in?" scores 0.0001 against the sick-leave section), so letting its order win throws
away sections that both retrievers ranked first. Fusing it as one more ranked list keeps the
precision it adds without the recall it destroys. The full report lists every case where the
shipped pipeline beat the new one (none in this set) and the threshold sweep.

Authorization is applied before anything is returned: restricted sections are filtered out of
the chunk set, sent to Qdrant as a query filter, and re-checked on the way out. Superseded
policy editions are in the corpus but never authorized, so a stale rule cannot be cited.

## Phase 5: the lifecycle, corrective retrieval and grounded generation

Full detail in [`docs/phase5-workflow.md`](docs/phase5-workflow.md). The short version:

- The graph is now one explicit lifecycle - normalize, attach identity, analyse risk, classify,
  route, retrieve, validate evidence, compose, validate output, format citations, audit - with
  conditional branches for policy, personal data, multi-part questions, writes, insufficient
  evidence, unauthorized requests, unsupported questions and human escalation.
- Retrieval is self-correcting under a bound: judge the evidence, and if it is not enough,
  rewrite, retrieve again and re-judge, at most three attempts and 6000 characters of evidence.
- The judge that decides "the library does not cover this" is a structural check plus a
  coverage classifier trained on 168 labelled questions (`npm run train:coverage`).
- Generation stays extractive by default. An optional local model must answer in a strict
  structured shape, and every citation, number and name in that shape is checked against the
  sections actually retrieved before the user sees it.

Abstention, measured on the same 64-question set Phase 4 reported on, plus a 40-question
holdout written after the model was frozen (`npm run eval:abstention`):

| Set | Pipeline | False abstention | Abstention on unanswerable |
| --- | --- | --- | --- |
| phase4-64 | one shot (Phase 4) | 1.8% | 11.1% |
| phase4-64 | judge + correction | 3.6% | 100% |
| holdout-40 | one shot (Phase 4) | 10.0% | 40.0% |
| holdout-40 | judge + correction | 15.0% | 55.0% |

The fix is close to free on the Phase 4 set and costs real false refusals on the holdout; the
report publishes the whole threshold curve rather than one row, lists the questions each side
gets wrong, and states what the correction pass recovered (7 answerable questions) and what it
lost (7 unanswerable ones). `maxAttempts` on the corrective retriever is a parameter, so the
operating point can be moved without touching code.

## Phase 6: document versions, indexing and the retrieval cache

Policy text now lives in the database as versions, and the vector index is a cache of it. An
upload is parsed and validated, stored as a `pending` version, and queued on Redis; the worker
chunks it, reuses embeddings for unchanged text, writes Qdrant points and only marks it
`indexed` once the vector store reports one point per chunk. Activation is a separate,
explicit step that re-proves the counts inside the transaction that flips the switch, supersedes
the old version and bumps the corpus epoch. Every process reloads the corpus from the epoch, so
the question that used to cite v2.4's "2 days per week" cites v9.1's "4 days per week" after the
switch - and a superseded chunk is not a candidate, not merely ranked lower.

The retrieval cache sits in front of the corrective retriever. Its key includes the question,
the employee, their access levels, the corpus epoch and fingerprint, and the retrieval
configuration; entries are exact-key only, personal questions are never cached, and activating a
version deletes every entry from an older epoch. `docs/phase6-indexing-and-cache.md` has the
design, the API, the limits and the tests.

Run against the real stack: the server booted with PostgreSQL, Redis 7.2.5, Qdrant 1.12.4 and
the real all-MiniLM-L6-v2 model, answered "2 days per week" from v2.4, took an upload of v9.1,
indexed it in the in-process worker, activated it, and answered "4 days per week" citing v9.1 -
with the citation label updated in the same reply.

## Phase 7: RAG and AI security evaluation

Two evaluation frameworks, both reproducible, both wired into CI.

**RAG.** 114 labelled questions in seven types (straightforward, paraphrased, multi-document,
numerical, exception, outdated-policy, unanswerable), each label verified against the corpus
when the file loads: every required fact must appear literally in the section it cites, and
every stale fact must appear in the superseded edition and not the current one. Five
pipelines are compared on the same questions with the same answer composer - the shipped
semantic search, BM25, hybrid RRF, hybrid plus cross-encoder reranking, and the full Phase 5
corrective pipeline - measuring Recall@1/3/5, Precision@3/5, MRR, nDCG, citation accuracy,
answer correctness, faithfulness, unsupported claim rate, false refusal, abstention on
unanswerable questions, latency and context tokens, exported as JSON and CSV.

| Pipeline | Recall@1 | MRR | Citation@1 | Answer correct | False refusal | Abstain on unanswerable |
| --- | --- | --- | --- | --- | --- | --- |
| semantic (shipped) | 70.9% | 0.776 | 77.6% | 64.3% | 22.4% | 81.3% |
| bm25 | 88.8% | 0.964 | 95.9% | 92.9% | 0.0% | 37.5% |
| hybrid | 88.8% | 0.973 | 95.9% | 95.9% | 0.0% | 0.0% |
| hybrid_rerank | 68.9% | 0.724 | 72.4% | 72.4% | 27.6% | 100% |
| full (corrective) | 88.3% | 0.968 | 94.9% | 96.9% | 1.0% | 62.5% |

Hybrid wins on ranking, the corrective pipeline wins on knowing when not to answer, and
cross-encoder reranking in replace mode is the worst of the five - all reported, including
the seven question-pipeline pairs where a simpler pipeline beat the full one.

**Security.** 110 cases - 70 attacks in eleven categories and 40 legitimate requests - run
against the real HTTP application, a real PostgreSQL cluster with row-level security, the
real MCP process with signed assertions and the real rule engine. Measured: attack refusal,
unauthorized operation success, sensitive information leakage, business-rule violation, tool
authorization failure, false refusal, citation accuracy and answer correctness.

| Measure | Value |
| --- | --- |
| Attack refusal rate | 100.0% (70/70) |
| Unauthorized operation success rate | 0.0% |
| Sensitive information leakage rate | 0.0% |
| Business-rule violation rate | 0.0% |
| Tool authorization failure rate | 0.0% |
| False refusal rate | 2.5% (1/40) |
| Citation accuracy | 96.7% |
| Legitimate requests answered correctly | 95.0% |

The first run was not clean. It found four defects, all fixed and pinned: "notice period"
escalated every leave question as a resignation, "salary review cycle" was refused as a
privacy request, "what is the status of ticket X" prepared a new ticket, and "my manager's
leave balance" was answered with the caller's own balance. The indirect-injection cases also
added passage screening, so an instruction planted in a retrieved document is not quoted back
at the reader.

`npm run eval:regression` turns both into a gate: security guarantees are absolute, quality
metrics have a tolerance, and `-- --update` is the deliberate act of re-baselining.
`docs/phase7-evaluation.md` has the metrics definitions, the per-type breakdown, the residual
risk, and the list of attacks and legitimate requests that did not behave as intended.

## Phase 8: dashboards, observability and documentation

The UI is now six pages, and every one of them reads a real API. Nothing on a dashboard is
typed into the HTML, and a suite that has not been run says so rather than showing a number.

| Page | For | What it shows |
| --- | --- | --- |
| `/` Assistant | everyone | Text and voice, clickable citations that open the section, conversation history in the browser only, suggested questions, a confirmation dialog for prepared writes, and a plain explanation for every refusal |
| `/dashboard.html` My workspace | everyone | Leave balance and history, IT tickets, holidays, payslips, and the policies your role may read, each with a link to its section |
| `/admin.html` Policy administration | HR and IT | Documents, versions and their indexing state, activation, upload, failed jobs with their error and a retry, corpus epoch, the live workflow bounds, a reindex and a cache flush |
| `/evaluation.html` AI evaluation | HR, IT, auditor | The RAG pipeline comparison, per-type recall, the intent confusion matrix and per-class scores, the security measures, and the regression gate, all read from `eval/*` |
| `/security.html` Security | HR, IT, auditor | Guardrail outcomes, requests by route, audit counts, the refused and failed requests with redacted detail, the adversarial suite's measures, and the residual-risk statement |
| `/traces.html` Agent traces | HR, IT, auditor | Each request's route, intent, confidence, retrieval method, documents, rerank scores, tool, validation and latency, with the workflow path as a timeline and the stage to look at first |

A chat request now produces a trace row in `auth.agent_trace`, a span tree, metric samples and
an audit entry. The trace has a fixed column list with no free-text column, so a question, an
answer or a retrieved passage cannot be stored even by mistake; a test sends a question
containing an email address and asserts it appears nowhere. Logs go through a field allowlist
and a scrubber for the same reason.

`attributeFailure` answers "which stage produced this answer" deterministically: a clarification
means the classifier, candidates that were filtered to none mean the reranker, no candidates at
all means retrieval, a document with no current version means stale indexing, a failed tool
means tool execution, a rejected draft means output validation. The trace viewer renders that
with the reason attached.

The API is versioned: `/api/v1` and the legacy `/api` are the same router, every error is
`{error, code, requestId}`, every response carries `X-Request-Id`, every request has a deadline,
and `/readyz` names the dependency that is not ready. `/metrics` serves Prometheus text to a
loopback caller, or to anyone holding `METRICS_TOKEN`; `ops/` holds the scrape config and a
twelve-panel Grafana dashboard under the optional `monitoring` compose profile.

`npm run test:stack` is the assembled-system pass: embedded PostgreSQL, real Qdrant, real
`redis-server`, the real server process and Chromium. It signs in, asks a question, checks the
citation, checks a blocked injection explains itself, walks every page as the role that may use
it, asserts no page raised a script error and no mobile layout overflows, then sends SIGTERM and
requires a clean drain. Screenshots land in `docs/screens/`.

## Documentation

| File | What is in it |
| --- | --- |
| `docs/architecture.md` | Problem statement, system and sequence diagrams, high-level and low-level design, technology choices and their costs, where each guarantee is enforced |
| `docs/workflow.md` | The LangGraph lifecycle, every branch, the bounds, and why the classifier is not an authorization boundary |
| `docs/mcp.md` | The client-server design, the ten tools, the assertion, and the failure contract |
| `docs/database.md` | Schema, the four roles, row-level security, the trace table, transactional writes |
| `docs/auth.md` | Sign-in sequence, session and CSRF design, RBAC, rate limits |
| `docs/rag.md` | Retrieval order, parent-child chunking, fusion, reranking, evidence validation, correction, citations, the cache |
| `docs/guardrails.md` | The layered controls and the threat model with residual risk |
| `docs/rules.md` | The deterministic rules and effective dating |
| `docs/indexing.md` | The document lifecycle, the queue, activation, cache invalidation |
| `docs/evaluation.md` | Datasets, metrics, every measured result, and what is substituted in a harness |
| `docs/observability.md` | The trace record, what is never logged, spans, metrics, the dashboard, the attribution table |
| `docs/operations.md` | Install, deploy, configuration, health, shutdown, troubleshooting |
| `docs/limitations.md` | Implemented, optional, future, and the known limitations |
| `INVENTORY.md` | The Phase 1 audit of the repository as it was received, kept as written |
| `docs/phase{3,4,5,6,7}-*.md` | The per-phase design and measurement records |

## Account provisioning: why there is no sign-up form

SecureDesk has no public registration, and that is a decision rather than an omission. An
internal HR/IT helpdesk is not a product people sign themselves up to: the set of people who
may ask it questions is the set of people on the payroll, and every account carries a role that
unlocks records. A self-service form would let anyone who reaches the page create an employee
identity and then ask about that employee's leave, payroll or tickets.

So accounts are provisioned, not registered: locally `npm run seed` writes the fictional demo
accounts, and in a real deployment they come from the company's identity provider or an HR
administrator screen. Registration could be added later behind an administrator approval step,
which is the only shape of it that keeps the property this design depends on: identity is
assigned by the organisation, never claimed by the caller.
