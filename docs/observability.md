# Observability and debugging

The question this answers is not "is the service up". It is: **for this answer, which stage
made it what it is?** A trace records that, a metric counts it, and a viewer shows it.

## Three surfaces, one record

```mermaid
flowchart LR
  REQ[Request] --> T[RequestTrace<br/>fixed field list]
  T --> L[Structured log line<br/>field allowlist + scrubber]
  T --> S[auth.agent_trace<br/>no free-text column]
  T --> M[Prometheus metrics<br/>bounded label sets]
  SP[Spans<br/>OTel model] --> C[Console exporter<br/>one line per span]
  SP --> O[OTLP/HTTP exporter<br/>only when configured]
  SP --> V[Trace viewer<br/>in-process span buffer]
```

The record is `RequestTrace` (`src/observability/request-trace.ts`): request id, employee,
role, route, intent, confidence, intent action, graph path, retrieval method, document ids,
rerank scores, candidate counts, tool and outcome, authorization outcome, validation outcome,
issues, latency, failure reason, corrections, engine, abstention, attribution. That is the
brief's list, and it is a closed set: there is no field that can hold a question, an answer, a
passage or a record.

## What is never logged

- A question or an answer.
- A retrieved passage or a document body.
- A password, hash, session token, CSRF token, assertion or API key.
- An email address, phone number, PAN or long token, even inside an allowed field.

Two mechanisms, not one: the field **allowlist** in `log.ts` (a field not on the list is
dropped, and the drop count is logged), and a **scrubber** that replaces the shapes of personal
data and credentials in whatever survives. The trace table is the third: its columns cannot
hold text. `test/observability.test.ts` asserts all three, and `test/api.v1.test.ts` sends a
question containing an email address and asserts it appears nowhere in the trace payload.

## Spans

Spans follow the OpenTelemetry data model: W3C trace ids (32 hex), span ids (16 hex), a parent
link, attributes, events and a status. The workflow span carries the route, intent and
retrieval method as attributes, and each lifecycle step as an event.

The OTLP/HTTP JSON exporter posts to `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces` in the shape a
Collector, Tempo or Jaeger accepts. It is batched, best effort, and cannot fail a request: a
collector outage is logged once and skipped.

**Trade-off, stated plainly:** this is not the OpenTelemetry SDK. There is one tracer and one
exporter, so the SDK's global provider, context propagation across processes and automatic
instrumentation are not present. What is present is the wire format and the identifiers, which
is what interoperability needs. If a future phase wants the SDK, `SpanExporter` is the seam.

## Metrics

`GET /metrics` serves the Prometheus text format. Access: a bearer token when `METRICS_TOKEN`
is set, otherwise loopback only, so a laptop works and a process bound to `0.0.0.0` does not
publish its internals by accident.

| Metric | Type | Labels |
| --- | --- | --- |
| `securedesk_http_requests_total` | counter | method, route, status |
| `securedesk_http_request_duration_seconds` | histogram | route |
| `securedesk_chat_total` | counter | route |
| `securedesk_intent_total` | counter | intent, action |
| `securedesk_retrieval_total` | counter | method, outcome |
| `securedesk_retrieval_duration_seconds` | histogram | method |
| `securedesk_tool_calls_total` | counter | tool, outcome |
| `securedesk_guardrail_total` | counter | guard, outcome |
| `securedesk_auth_total` | counter | event, outcome |
| `securedesk_cache_total` | counter | result |
| `securedesk_index_jobs_total` | counter | outcome |
| `securedesk_trace_total` | counter | store, attribution |
| `securedesk_errors_total` | counter | code |
| `securedesk_corpus_sections`, `securedesk_index_queue_depth`, `securedesk_uptime_seconds` | gauge | |

Label values are codes, counts and booleans. A route label is normalised (`/api/v1/actions/:id`
rather than one series per action), undeclared labels are dropped, and each metric is capped at
400 series so a bug cannot turn a dashboard into a memory leak.

`ops/prometheus.yml` scrapes it; `ops/grafana/dashboards/securedesk.json` is a provisioned
dashboard with twelve panels (request rate, latency p95, chat routes, retrieval outcomes,
abstention rate, tool outcomes, guardrail stops, traces by attribution, corpus size, queue
depth, cache hit ratio, errors). The compose file exposes both under the `monitoring` profile.
**Not verified in this environment:** no Docker daemon here, so the stack was not brought up
under compose; the scrape config and dashboard were written against the metric names the app
actually exposes and the app's `/metrics` output was verified directly.

## The debugging view

`attributeFailure` reads the trace and names the stage to look at first. It is deterministic,
and each rule names the field it used:

| Symptom in the trace | Attribution | Why |
| --- | --- | --- |
| `route=clarify` | intent classification | The classifier was not confident enough to route |
| `route=out_of_scope` | intent classification | The classifier judged the question out of scope |
| no documents, fused candidates > 0 | reranking | Something was found and then filtered out |
| no documents, no candidates | retrieval | Nothing was found at all |
| documents found but insufficient | retrieval | The sufficiency check refused the evidence |
| `staleCorpus` hint | stale indexing | The document has no current active version |
| tool outcome failed | tool execution | The MCP call failed |
| validation failed | output validation | The composed answer was rejected |
| rule conflict hint | business rules | Two effective rules disagree |
| model engine, sufficient evidence | generation | The answer came from the model path |

The trace viewer (`/traces.html`) renders that attribution, the workflow path as a timeline
with a plain-language note per step, the retrieval scores, and the span timings. It shows the
observable execution, never a model's private reasoning, because none is recorded.

## Logs

One JSON object per line, `{ts, level, event, ...allowlisted fields}`. Startup and request
paths both go through it. Example:

```json
{"ts":"2026-12-20T08:25:57.032Z","level":"info","event":"request_trace","request_id":"08c5...","employee_id":"E102","route":"policy","intent":"it_policy","confidence":0.7,"graph_path":"normalize_input>attach_identity>analyze_risk>classify_intent>policy_retrieval>validate_evidence>compose_answer>validate_output>format_citations","retrieval_method":"corrective","documents":"it-access","latency_ms":76,"attribution":"none","component":"securedesk-ai"}
```
