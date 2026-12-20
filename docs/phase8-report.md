# Phase 8: observability, frontend, tests and documentation

This is the last build phase. It adds no new capability to the assistant; it makes the system
inspectable, gives it a real interface, and puts the whole thing on the record.

## 1. Observability

### The trace record

`src/observability/request-trace.ts` defines `RequestTrace`, the closed set of fields a request
leaves behind: request id, employee, role, route, intent, confidence, intent action, graph path,
retrieval method, document ids, section slugs, rerank scores, candidate counts, tool and
outcome, authorization outcome, validation outcome, issues, latency, failure reason,
corrections, engine, abstention, attribution and its reasons.

It is a closed set on purpose. `auth.agent_trace` has one column per field and no free-text
column, so a question, an answer or a passage cannot be stored even by mistake.

### Logs

One JSON object per line, `{ts, level, event, ...allowlisted fields}`. Two mechanisms:

- a **field allowlist**: a name that is not on the list is dropped and the drop count is logged;
- a **scrubber**: emails, phone numbers, scrypt hashes, JWTs, bearer tokens, PANs and long
  tokens are replaced in whatever survives.

Correlation ids are exempt from the scrubber, because a 32-character hex trace id is exactly
what a token scrubber looks for and exactly what a log line needs.

### Spans and OTLP

`src/observability/tracing.ts` implements the OpenTelemetry span model (W3C trace ids, span
ids, parent links, attributes, events, status) with an `AsyncLocalStorage` context, a memory
exporter, a console exporter that writes one structured line per span, and an OTLP/HTTP JSON
exporter for `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`.

**The trade-off, stated:** this is not the OpenTelemetry SDK. One tracer, one exporter, no
global provider, no automatic instrumentation, no cross-process propagation. What it keeps is
the wire format, which is what a collector needs.

### Metrics and the dashboard

Prometheus text at `/metrics`: counters and histograms for HTTP, chat routes, intents,
retrieval outcomes and latency, tool calls, guardrail decisions, auth outcomes, cache results,
index jobs, traces by attribution, errors by code, plus three gauges. Labels are codes and
counts; route labels are normalised; undeclared labels are dropped; each metric is capped at
400 series.

Access: a bearer token when `METRICS_TOKEN` is set, otherwise loopback only.

`ops/prometheus.yml` and `ops/grafana/dashboards/securedesk.json` (twelve panels) are wired into
an optional `monitoring` compose profile. **Not run here:** there is no Docker daemon in this
environment, so the scrape config and the dashboard were written against the metric names the
application actually exposes and the `/metrics` output was verified directly.

### The debugging view

`attributeFailure` reads the trace and names the stage to look at first, with the field it used
as the reason. It is deterministic and tested case by case: clarification means the classifier,
candidates filtered to none means the reranker, no candidates means retrieval, a document with
no current version means stale indexing, a failed tool means tool execution, a rejected draft
means output validation.

## 2. Frontend

Six pages, one stylesheet, one shared module, no framework and no build step:

| Page | Role | Data |
| --- | --- | --- |
| Assistant | everyone | `/api/v1/chat`, `/api/v1/actions`, `/api/v1/voice` |
| My workspace | everyone | `/api/v1/me/overview`, `/api/v1/policies/library` |
| Policy administration | HR, IT | `/api/v1/admin/policies`, `/admin/policies/:id`, upload, activate, retry, reindex, cache flush |
| AI evaluation | HR, IT, auditor | `/api/v1/admin/evaluation` |
| Security | HR, IT, auditor | `/api/v1/admin/security` |
| Agent traces | HR, IT, auditor | `/api/v1/admin/traces`, `/admin/traces/:id` |

The CSP is `default-src 'none'; script-src 'self'; style-src 'self'`, so there is no inline
script, no style attribute and no inline event handler anywhere; `test/frontend.test.ts`
asserts that as a file property. A page a role may not use renders a plain notice instead of a
broken panel, and the API refuses the data as well. Sample data is labelled on every page.
The evaluation dashboard contains no literal metric: a test asserts the file has no numeric
literal percentage, so every number it shows came from the harness output.

## 3. Backend

- `/api/v1` and `/api` are one router mounted twice, so the two cannot drift.
- One error envelope `{error, code, requestId}`, including the 401 and 403 paths.
- `X-Request-Id` on every response, generated or accepted from a validated header.
- A per-request deadline (`REQUEST_TIMEOUT_MS`, 20 s) with a `request_timeout` code.
- `/healthz` for liveness only; `/readyz` names the database, Qdrant, Redis, the corpus and the
  tool child process, and the in-flight count.
- Graceful shutdown: readiness flips, timers stop, the worker stops, connections drain, the bus,
  the MCP child, Redis, the tracer and every pool close, and the process exits 0.
- Keyed rate limits on chat, actions and uploads; idempotent writes unchanged.

## 4. Tests

| Suite | Checks |
| --- | --- |
| Unit | 135, including 20 for the observability layer and 8 for the frontend files |
| Integration | 96, including 13 for the API contract, against a real PostgreSQL cluster, the real MCP process and a real `redis-server` |
| Assembled stack (`npm run test:stack`) | 16: boot with every dependency ready, corpus active, sign-in, a cited answer, a blocked injection with its explanation, the employee dashboard, two role refusals, the evaluation dashboard, policy administration, the trace viewer opening a real trace, the security dashboard, no page script error, no mobile overflow, clean SIGTERM drain |

## 5. Defects this phase found and fixed

Writing the tests and the browser pass found six real defects. Each is fixed and covered:

1. **The trace insert failed under RLS.** `INSERT ... ON CONFLICT DO NOTHING` needs SELECT
   rights on the arbiter, and the writer role has none, so every trace insert raised a policy
   violation and was swallowed by the fire-and-forget write. Fixed by inserting without
   `ON CONFLICT` and treating a unique violation as "already recorded".
2. **Span attributes set at creation were dropped.** The tracer seeded an empty attribute map
   and never copied the attributes passed to `startSpan`, so every span lost the fields that
   make it useful. Found by the first OTLP assertion.
3. **A frontend POST with a body but no explicit method sent no CSRF header.** `api()` keyed
   the header off `options.method`; the chat call passes only a body. Fixed by deciding on the
   effective method.
4. **A dashboard table stringified an element.** The cell builder passed the rendered value as
   a `text` property, so an anchor became its `href` and the policy column showed a URL instead
   of the section name. Found by looking at the screenshot.
5. **Payslip amounts rendered as zero.** The table read `gross`/`net`; the tool returns
   `grossInr`/`netInr`.
6. **401 and 403 responses had no `code` or `requestId`.** The one error envelope stopped at the
   auth middleware. Fixed in both.

The compose contract test was also updated to assert the fourth schema mount, which is a
deliberate change to a documented contract rather than a test loosened to pass.

## 6. What is verified, and what is not

| Claim | Status |
| --- | --- |
| 231 automated checks pass | Verified in this environment |
| The assembled system boots, serves six pages, and shuts down cleanly | Verified: `npm run test:stack`, 16/16 |
| Traces are written to PostgreSQL and hold no question text | Verified by test |
| The screenshots in `docs/screens/` show the real pages with real data | Verified by inspection |
| `docker compose up` works | **Not verified**: no Docker daemon here. The file is parsed and its contract is tested |
| Prometheus and Grafana render the dashboard | **Not verified**: no Docker daemon here. The config and dashboard are written against the exposed metric names |
| The local generative model path works end to end | **Not verified here**: no Ollama or llama.cpp in this environment. The contract, the validator and the fallback are tested with a stub model |
| The system resists prompt injection in general | **Not claimed.** 70 adversarial cases are refused; that is a measurement, not immunity |
