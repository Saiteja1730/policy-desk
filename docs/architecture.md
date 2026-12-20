# Architecture

SecureDesk AI answers HR and IT questions from a fictional policy library, reads an
employee's own records through a permission-controlled tool service, and prepares write
requests that a person confirms. The system is built around one rule: **the model is never on
a path where it can authorize something, compute a limit, or write a record.**

## 1. Problem statement

An HR/IT helpdesk assistant fails in three expensive ways: it answers from a stale policy, it
shows one employee another employee's data, or it states a limit the policy does not contain.
A chat window over a vector store does all three. This project is an attempt to build the
same assistant with those failures designed out, and to measure whether it worked.

## 2. What the system is made of

```mermaid
flowchart TB
  subgraph Browser["Browser (no framework, one stylesheet)"]
    A1[Assistant<br/>text + voice]
    A2[My workspace]
    A3[Policy administration]
    A4[AI evaluation]
    A5[Security]
    A6[Agent traces]
  end

  subgraph App["Node 22 · TypeScript · Express 5"]
    M1[Session auth<br/>JWT cookie + server session]
    M2[CSRF · RBAC · rate limit<br/>correlation id · timeout]
    G[LangGraph workflow<br/>explicit state, bounded loops]
    R[Hybrid retrieval<br/>authorize → rewrite → vector + BM25 → RRF → rerank]
    RULE[Deterministic rules engine]
    W[Confirmed write path<br/>digest + idempotency key]
    OBS[Telemetry<br/>trace · spans · metrics]
    IDX[Indexing worker]
  end

  subgraph Data["Stateful services"]
    PG[(PostgreSQL 19<br/>four least-privilege roles<br/>RLS forced)]
    QD[(Qdrant<br/>chunk vectors)]
    RD[(Redis<br/>queue · cache · pub/sub)]
  end

  MCP[MCP tool service<br/>separate process, stdio<br/>own authorization]

  Browser -->|HTTP /api/v1| M2
  M2 --> M1 --> G
  G --> R --> QD
  R --> PG
  G --> RULE --> PG
  G --> W --> MCP
  G --> OBS
  G -->|read own record| MCP
  MCP -->|identity assertion| PG
  IDX --> QD
  IDX --> RD
  R --> RD
  A3 -->|upload · activate| IDX
```

Six pieces matter:

| Piece | What it is | Why it is separate |
| --- | --- | --- |
| HTTP application | Express 5, session auth, RBAC, CSRF, rate limits, correlation ids, timeouts | Every request has exactly one principal, attached in one place |
| Workflow | One LangGraph state machine with explicit state | A decision can be inspected after the fact instead of inferred from a transcript |
| Retrieval | Hybrid pipeline with authorization first | A section a role may not read never enters an index, a candidate list or a reranker batch |
| Tool service | MCP server in a child process, its own authorization | A bug in the app cannot widen a tool's permissions |
| Rules engine | Effective-dated rows evaluated in code | Numbers are computed, never generated |
| Telemetry | Trace, spans, metrics, attribution | "Which stage produced this answer" is a query, not an investigation |

## 3. High-level design

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant A as App (Express)
  participant S as Session store (PG)
  participant G as LangGraph
  participant R as Retrieval (Qdrant + BM25)
  participant M as MCP tool service
  participant D as PostgreSQL (RLS)
  participant T as Telemetry

  B->>A: POST /api/v1/chat {question} + session cookie + CSRF header
  A->>S: verify session row (hash of sid)
  S-->>A: employee id, role, expiry
  A->>G: question + Identity
  G->>G: redact → risk → intent → route
  alt policy question
    G->>R: retrieve (authorized chunks only)
    R-->>G: evidence + sufficiency verdict + scores
    G->>G: validate evidence → compose → validate output → citations
  else own record
    G->>M: get_my_leave_balance (signed assertion)
    M->>D: SELECT inside identity transaction
    D-->>M: this employee's row only
    M-->>G: record
  else write request
    G-->>B: prepared action (nothing written)
    B->>A: POST /api/v1/actions/:id/confirm {digest}
    A->>M: create_it_ticket (confirmation token + idempotency key)
    M->>D: INSERT with RLS + idempotency
  end
  G-->>A: Reply + trace
  A->>T: trace row, spans, metrics, audit entry
  A-->>B: answer, citations, request id
```

## 4. Low-level design

```text
src/
  app.ts                 HTTP surface: one router mounted at /api and /api/v1
  server.ts              bootstrap: config, pools, corpus, indexer, tools, telemetry, shutdown
  graph.ts               the LangGraph lifecycle (see docs/workflow.md)
  config.ts              zod-validated environment, fails loudly, never defaults a secret
  auth/                  passwords, sessions, JWT, cookies, CSRF, rate limits, audit
  db/                    pools, identity-scoped transactions, role definitions
  retrieval/             authorize, bm25, vector, chunk, fusion, rerank, rewrite, compress,
                         pipeline, corrective, evidence-service
  intent/                dataset, models, training, router, metrics
  answerability/         coverage judge and its training
  generation/            structured-output contract, local model client
  rules/                 rule book, engine, answers, calendar
  actions/               prepare/confirm, digest, service
  mcp/                   catalogue (the declarative tool list)
  mcp-client.ts          stdio client, assertion minting, schema validation
  mcp-server.ts          the child process: ten tools, its own authorization
  policy/                parse, hash, store, corpus, service, routes, bus
  indexing/              queue, indexer, worker, vector-store
  cache/                 retrieval cache with scope and epoch
  observability/         log, tracing, metrics, request-trace, trace-store, telemetry
  http/                  error envelope, request timeout
  api/                   insights: dashboard reads and the two admin actions
  eval/                  rag, security, regression, retrieval, abstention harnesses
public/                  seven pages, one stylesheet, ES modules, no build step
db/                      002 schema + RLS, 003 rules/writes, 004 versions, 005 traces
ops/                     Prometheus scrape config, Grafana provisioning and dashboard
```

## 5. Technology choices, and why

| Choice | Why | What it costs |
| --- | --- | --- |
| Node + TypeScript + Express 5 | The repository's existing stack; one language across the app, the MCP server and the tests | No built-in DI or module system beyond ES modules |
| LangGraph.js | Explicit state and conditional edges make the lifecycle auditable, and a bounded loop is a graph property rather than a convention | A dependency that owns the execution model |
| PostgreSQL with RLS | The database enforces isolation, so an application bug cannot leak another employee's row | Four roles, four connection strings, every query inside an identity transaction |
| Qdrant | Purpose-built vector search with payload filters, so authorization can be a query filter | One more service to run |
| Redis | The queue, the retrieval cache and the corpus-change bus | The app degrades rather than fails when it is down |
| transformers.js (MiniLM + a cross-encoder) | Local inference, no API key, no GPU | Slower than a hosted API; measured in `eval/rag` |
| Zod | One schema language for env, request bodies, tool arguments and model output | Some duplication at the HTTP edge |
| No frontend framework | The CSP allows `script-src 'self'` only, the pages are small, and a build step would add a toolchain for no user-visible gain | Manual DOM code, shared helpers in `public/app-shell.js` |
| Hand-rolled tracing and metrics | One tracer, one registry, no background exporter, and a test can assert the exact span tree | Not the OpenTelemetry SDK; see `docs/observability.md` for the trade-off |

## 6. Where the guarantees live

| Guarantee | Enforced by | Test |
| --- | --- | --- |
| Identity comes from a session, never from a request body | `auth/middleware.ts` attaches it; `graph.ts` re-parses it | `test/auth.api.test.ts` |
| An employee cannot read another employee's row | RLS policies plus the tool service's own check | `test/db-isolation.test.ts`, `test/mcp-isolation.test.ts` |
| A tool call is authorized independently of the app | `mcp/catalogue.ts` permissions, checked in the child process | `test/mcp-isolation.test.ts` |
| A write needs a human confirmation bound to what was shown | `actions/service.ts` digest + `confirmation_use` nonce | `test/write-path.test.ts` |
| A policy number cannot come from the model | `rules/engine.ts` answers before generation | `test/rules.test.ts` |
| A superseded policy cannot be cited | version activation + epoch-filtered vector search | `test/indexing.test.ts` |
| A cached answer is never reused across employees | cache key includes the scope hash | `test/indexing.test.ts` |
| A trace cannot hold a question or an answer | fixed column list, no free-text column | `test/api.v1.test.ts` |

## 7. What is deliberately not here

No agent swarm, no autonomous tool loop, no SQL generated by a model, no self-registration,
no background job that writes a business table, and no evaluation number that is not produced
by a script in this repository. `docs/limitations.md` lists the rest.
