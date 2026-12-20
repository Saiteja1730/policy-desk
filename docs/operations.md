# Install, deploy and operate

## Requirements

| Component | Version | Required |
| --- | --- | --- |
| Node.js | 22 or newer | yes |
| PostgreSQL | 14 or newer (19 used in development) | yes |
| Qdrant | 1.12 or newer | yes |
| Redis | 6 or newer | no, but the indexing pipeline and the cache need it |
| Docker + Compose v2 | any recent | only for the container route |
| Chromium | for `npm run test:stack` | no |

The embedding model (`Xenova/all-MiniLM-L6-v2`, about 23 MB) downloads on first use into
`models/`; the cross-encoder downloads the same way. No GPU, no API key and no paid service is
required for any core path.

## Local, without Docker

```sh
git clone <repo> && cd securedesk
npm ci
npm run build
npm run fetch-model            # downloads the embedding model once

# PostgreSQL: apply the schema in order, then seed the demo accounts
psql -v ON_ERROR_STOP=1 -f db/002_securedesk.sql
psql -v ON_ERROR_STOP=1 -f db/003_phase3.sql
psql -v ON_ERROR_STOP=1 -f db/004_phase6.sql
psql -v ON_ERROR_STOP=1 -f db/005_phase8.sql
cp .env.example .env           # then set the four DATABASE_*_URL values
npm run seed

npm start                      # http://127.0.0.1:3000
```

Sign in as `rohan.mehta` with `SecureDesk#2026`. The other accounts are in the README.

## Docker Compose

```sh
cp .env.example .env
docker compose up --build
```

The `postgres` service applies all four schema files on an empty data directory; the app
container runs `node dist/src/seed.js && node dist/src/server.js`. Seeding is idempotent.

Optional monitoring stack:

```sh
printf '%s' "$METRICS_TOKEN" > ops/metrics-token
METRICS_TOKEN="$METRICS_TOKEN" docker compose --profile monitoring up
```

Prometheus scrapes `/metrics` on the app with that bearer token; Grafana provisions the
Prometheus datasource and the `SecureDesk AI` dashboard from `ops/grafana/`.

**Not verified here:** there is no Docker daemon in the environment this was built in, so the
compose stack was validated by parsing the file and by a test that asserts the mounts, the
environment contract and the seed command, not by running it. Everything else in this
document was run.

## Configuration

`src/config.ts` parses the environment with Zod and fails loudly. Security-relevant values are
never defaulted to a known constant: in production a missing `SESSION_SECRET` or
`MCP_ASSERTION_SECRET` stops the process; in development a per-process value is generated and
the process says so on startup.

| Variable | Default | Notes |
| --- | --- | --- |
| `DATABASE_{READ,WRITE,AUTH,AUDIT}_URL` | required | Four roles, no owner connection |
| `SESSION_SECRET`, `MCP_ASSERTION_SECRET` | generated in dev, required in production | At least 32 characters; `npm run secrets` prints replacements |
| `PORT`, `HOST` | 3000, 127.0.0.1 | |
| `QDRANT_URL`, `REDIS_URL` | local defaults | |
| `RETRIEVAL_CACHE_ENABLED`, `RETRIEVAL_CACHE_TTL_SECONDS` | true, 300 | |
| `INDEX_WORKER_ENABLED`, `INDEX_JOB_MAX_ATTEMPTS` | true, 5 | |
| `LOG_LEVEL` | info | debug adds a line per span |
| `TRACE_STORE` | postgres | `memory` for a throwaway instance |
| `TRACE_RETENTION_HOURS` | 24 | traces are diagnostics; the audit log is separate and never purged |
| `METRICS_ENABLED`, `METRICS_TOKEN` | true, empty | Without a token, `/metrics` answers loopback only |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | empty | Set it to export spans to a collector |
| `REQUEST_TIMEOUT_MS` | 20000 | Outer deadline per API request |

## Health and shutdown

| Endpoint | Answers | Use |
| --- | --- | --- |
| `/healthz` | is the process alive (uptime, version) | Liveness probe. It must not depend on anything else, or a dependency outage restarts a healthy process |
| `/readyz` | can it serve: database, Qdrant, Redis, corpus, tool child process | Readiness probe, and the one to watch |
| `/metrics` | Prometheus exposition | Scrape |

On `SIGTERM` or `SIGINT` the process flips readiness first, stops the refresh and purge timers,
stops the index worker, stops accepting connections, drains in flight requests, then closes the
policy bus, the MCP child, Redis, the tracer and every pool, and exits 0. A dependency that
will not close is not allowed to hold the process open: there is a 10 second hard exit.

## Operating notes

- **A policy change** is: upload (queued) → wait for `indexed` → activate. Until activation the
  old version keeps answering. The admin page shows every step and the job's error if it fails.
- **A failed index job** is retried from the admin page or by the worker with backoff; a dead
  letter stays visible with its error.
- **The retrieval cache** can be flushed from the admin page. It is safe: nothing cached is a
  source of truth.
- **Traces** are bounded by `TRACE_RETENTION_HOURS`; the purge runs hourly. The audit log is
  append-only and is not purged by the application.
- **Redis down**: policy answers still work; uploads are refused and nothing is cached. The
  process logs `redis_unavailable` with that effect and `/readyz` reports it.
- **Qdrant down**: the process starts but retrieval fails closed (an `unavailable` answer, not
  an answer from memory), and `/readyz` reports it.

## Troubleshooting

| Symptom | Likely cause | Check |
| --- | --- | --- |
| `401` on every request | Session secret changed between restarts (ephemeral) | The `ephemeral_secret` warning at startup |
| `403` on a POST from a script | Missing `x-csrf-token` header | Read `sd_csrf` from the cookie jar and echo it |
| `429` on sign-in | Rate limit or lockout | `auth.audit_log` has `login_rate_limited` / `login_locked` |
| Answers say "temporarily unavailable" | Qdrant, the tool child or the database | `/readyz` names the dependency |
| A policy edit has no effect | The version was uploaded but not activated | `/api/v1/admin/policies` shows `status` per version |
| The evaluation dashboard is empty | The harness has not run | `npm run eval:rag` / `eval:security` |
