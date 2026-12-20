# Implemented, optional, future, and known limitations

This file is the honest boundary. It is kept current because a claim that outruns the code is
the failure mode this project exists to avoid.

## Implemented and tested

| Area | What exists |
| --- | --- |
| Identity | Six provisioned accounts, four roles, scrypt hashing, server-side sessions, CSRF, lockout, audit |
| Isolation | Four database roles, RLS forced on every employee table, identity per transaction |
| Tools | Ten MCP tools in a child process with their own authorization and error contract |
| Writes | Prepare/confirm with a digest-bound single-use token and idempotency keys |
| Rules | Effective-dated rules evaluated in code, with citations |
| Intent | Nine labels, embedding + logistic regression, confidence routing, measured against three alternatives |
| Retrieval | Hybrid (vector + BM25 + RRF), fused reranking, parent-child chunking, rewriting, multi-query, compression, corrective loop with bounds |
| Generation | Extractive by default; optional structured local model validated by Zod; optional hosted summary |
| Guardrails | Injection and PII patterns, passage screening, escalation topics, citation and output validation |
| Policy pipeline | Upload, parse, hash, chunk, embed, index, activate, retire, with a Redis-backed queue and safe activation |
| Cache | Scoped, epoch-keyed retrieval cache with TTL and invalidation on activation |
| Evaluation | 114-question RAG benchmark over five pipelines, 110-case security suite, intent evaluation, regression gate in CI |
| Observability | Structured logs with an allowlist and scrubber, OTel-shaped spans with OTLP export, Prometheus metrics, trace table, attribution, trace viewer |
| Frontend | Six pages: assistant with voice and citations, employee dashboard, policy administration, AI evaluation, security, agent traces |
| API | `/api/v1` and the legacy prefix on one router, Zod validation, one error envelope, correlation ids, timeouts, health and readiness, rate limits, idempotent writes |

## Optional, off by default

| Feature | How to enable | What it costs |
| --- | --- | --- |
| Local generative model | `LOCAL_LLM_URL` pointing at Ollama or llama.cpp | ~1 GB of model memory; slower answers |
| Hosted generation and voice | `OPENAI_API_KEY` (+ `USE_OPENAI_GENERATION`) | A paid API; audio leaves the machine before redaction |
| OTLP trace export | `OTEL_EXPORTER_OTLP_ENDPOINT` | A collector to run |
| Prometheus + Grafana | `docker compose --profile monitoring` | Two more containers |
| Retrieval cache | `RETRIEVAL_CACHE_ENABLED` (on by default when Redis is present) | Redis |

## Future scope, deliberately not built

- SSO/OIDC, MFA and a password reset flow.
- A migration tool. The schema files are idempotent and ordered; a real deployment needs
  versioned migrations.
- Multi-tenant support (one organisation per instance today).
- A Python reranking or evaluation service. Not needed: the cross-encoder runs in Node.
- Streaming responses. The graph returns a complete reply; streaming would need the trace to be
  written before the first token, which is a different design.
- A diff review before activation (an administrator reads the versions today).
- Scheduled re-crawl of an external policy source.

## Known limitations

1. **Prompt injection is mitigated, not solved.** A novel phrasing can still change the wording
   of an answer. The controls bound the consequence (no SQL, no arbitrary tool call, no write
   without confirmation), and the security suite measures what gets through. Do not read a 100%
   refusal rate on 70 cases as immunity.
2. **The model can still misread a policy sentence** in the generative path. The extractive
   path avoids this by quoting; the generative path checks citations and numbers against the
   retrieved passages, which catches a fabricated number but not a subtle misreading.
3. **The coverage judge is conservative in both directions.** On the holdout set it abstains on
   55% of unanswerable questions and falsely abstains on 15% of answerable ones. That is a
   trade-off, not a solved problem.
4. **The cross-encoder in `replace` mode is worse than not using it** on this corpus, which is
   why the shipped pipeline fuses it. A larger corpus might change that; it has not been
   measured on one.
5. **PII detection covers identifiers, not identity.** Names, addresses and dates of birth pass
   through. The demo data is fictional, and a real deployment needs a proper detector.
6. **Traces are per-process for spans.** The summary survives a restart in `auth.agent_trace`;
   the span timeline does not. The viewer says so.
7. **Not the OpenTelemetry SDK.** Spans and the OTLP payload follow the model, but there is no
   global provider, no automatic instrumentation and no cross-process propagation.
8. **Docker and the monitoring stack were not run here.** No Docker daemon was available; the
   compose file, the scrape config and the dashboard were validated by parsing and by tests,
   and the app's `/metrics` output was verified directly.
9. **One process serves the HTTP API and the index worker.** Both are idempotent and safe to
   restart, but a horizontally scaled deployment needs the worker separated.
10. **The browser test is not in `npm test`.** It needs Chromium; `npm run test:stack` runs it
    with Qdrant and Redis, and CI runs the suites that need neither.
