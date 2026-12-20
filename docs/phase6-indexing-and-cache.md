# Phase 6: document versions, event-driven indexing, and a cache that cannot leak

Two things had to become true for a policy edit to be safe:

1. Uploading a document must not change what the assistant answers until the new text is
   completely indexed, and a half-written index must never be able to become the active source
   of truth.
2. A cached retrieval result must never outlive the policy text it was computed from, and must
   never be served to a different employee.

Everything below is in service of those two sentences. The code is
`src/policy/*`, `src/indexing/*`, `src/cache/retrieval-cache.ts` and `src/redis/client.ts`; the
schema is `db/004_phase6.sql`.

## The shape

```
upload (HTTP, hr_admin/it_admin)
  -> parse + validate (Markdown or PDF)
  -> content hash (duplicate detection, unique per document)
  -> version row: pending, sections stored
  -> enqueue index job (idempotency key = version + content hash)
       Redis list  sd:index:pending
       Postgres    helpdesk.index_job   (status, attempts, last error, dead letters)
  -> worker: sections -> chunks -> embeddings (cache first) -> chunk rows -> Qdrant points
             -> verify the vector store holds one point per chunk -> status: indexed
  -> activate (explicit, admin): proves counts inside the transaction -> status: active
             -> supersedes the previous version -> bumps the corpus epoch
             -> deletes cache entries from older epochs -> publishes "policy changed"
  -> every process reloads the active corpus from the database
```

## Why the database, not the vector index, decides what is true

`helpdesk.policy_active` holds exactly one active version per document. Retrieval builds its
chunk set from that table and passes the active version ids to Qdrant as a filter. A point left
behind by a superseded edition is therefore not "deprioritised" - it is not a candidate. The
test `activating a new version invalidates the cache and the next answer cites the new text`
asserts the superseded chunks are gone from the corpus, and the chat-level check in the Phase 6
run shows the same question moving from v2.4 ("2 days per week") to v9.1 ("4 days per week")
with the citation updated in the same step.

## Safe activation, proven four ways

`PolicyStore.activate` runs one transaction that:

- locks the version row;
- refuses unless `status = 'indexed'` and `indexed_at` is set;
- refuses unless the stored chunk rows equal `chunk_count` and the stored sections equal
  `section_count`;
- refuses a retired document or a future-dated edition;
- flips the old version to `superseded` and the new one to `active` with a guarded
  `UPDATE ... WHERE status = 'indexed'`;
- bumps `policy_corpus_epoch` in the same transaction.

`PolicyAdminService.activate` adds one check outside the database: the vector store must report
`chunk_count` points for that version. Tests:

| Test | What it proves |
| --- | --- |
| `a version whose index never completed cannot be activated` | status `pending` → 409 `not_indexed` |
| `a version whose chunk rows are incomplete cannot be activated` | one chunk row deleted after indexing → 409 `incomplete` |
| `a version whose vector points are missing cannot be activated` | points deleted after indexing → 409 `incomplete` |
| `a vector store that loses a point makes the index fail visibly` | a lossy store never reaches `indexed` |

The indexer also marks the version `failed` when it throws, so the status screen never claims
an index that does not exist.

## Idempotency and retries

- **Upload**: `UNIQUE (document_id, content_hash)` is the duplicate detector. A second upload of
  identical content returns the existing version with `duplicate: true` and enqueues nothing.
- **Jobs**: `UNIQUE (idempotency_key)` on `helpdesk.index_job`. A repeated enqueue returns the
  existing job.
- **Indexing**: chunk ids are `document#section@version#n` and point ids are a deterministic
  UUID from `(version, section, ordinal)`, so a retry overwrites rather than duplicates.
- **Retries**: attempts are counted on the row; a failure sets `retrying`, the last error, and a
  delayed entry in the `sd:index:delayed` sorted set with exponential backoff (2s, 4s, 8s, 16s,
  capped at 30s). After `INDEX_JOB_MAX_ATTEMPTS` the job is `failed` and its id goes to the
  `sd:index:dead` list. `POST /api/admin/policies/jobs/:id/retry` resets and requeues it.
- **Recovery**: `IndexQueue.recover()` re-announces every open row and reclaims jobs whose
  worker died mid-run. Losing Redis costs a delay, not a job, because the job record is in
  PostgreSQL.

## Incremental indexing

`helpdesk.embedding_cache` is keyed by the chunk text hash and the model. A new edition that
changes one paragraph embeds one paragraph; the rest are read from the cache. The index run
reports `embedded` and `reused` counts, and the bootstrap of the shipped corpus reported
`embedded 5, reused 0` per document on a cold cache and full reuse on a re-index.

## The retrieval cache

Key = `sha256` of: normalised question, employee id, role and access levels, corpus epoch,
corpus fingerprint (document@version:content-hash), and the retrieval configuration (method,
limit, date, embedding model, chunker version, reranker).

- **No cross-employee reuse, structurally.** The employee id is in the key *and* the entry
  stores a scope hash that is re-checked on read; a transplanted entry is a miss and is deleted.
- **No similarity reuse.** Lookups are exact-key only. There is no vector search over cache
  entries, so "close enough" can never stand in for an answer - for personal content or for
  anything else.
- **Personal questions are not cached at all.** `EvidenceService` refuses to write when the
  question asks for the employee's own records (payslip, leave balance, tickets).
- **Invalidation.** Activating a version bumps the epoch; the cache deletes every entry
  registered under an older epoch (per-epoch key sets), so a superseded answer cannot be served
  even inside its TTL. TTL is the backstop: `RETRIEVAL_CACHE_TTL_SECONDS`, default 300.
- **A hit is rehydrated from the current corpus.** The cache stores chunk ids and scores, never
  text; a chunk that no longer exists is a miss.

## The queue and cache are Redis, and the tests run against Redis

`src/redis/client.ts` is a RESP2 client over `node:net` (about 300 lines, no dependency).
`test/helpers/redis.ts` prefers, in order: `REDIS_URL`, `REDIS_SERVER_BIN`, `redis-server` on
`PATH`, and finally the embedded RESP server in `test/helpers/redis-embedded.ts`. The Phase 6
suite passes against a real `redis-server` 7.2.5 and against the embedded server; the report
records which backend ran. Compose adds `redis:7.4-alpine`.

## Qdrant

`QdrantVectorStore` writes with `wait=true`, filters by `versionId` / `accessLevel` /
`effectiveTs` on every search, and counts with `exact: true` for the activation check. The unit
suite asserts the filter JSON against a stub HTTP server; the Phase 6 run also exercised the
real Qdrant 1.12.4 API for upsert, filtered search, count and delete.

## API

All routes require a session, `hr_admin` or `it_admin`, and (for writes) the CSRF token. The
service decides which categories each role may manage: `hr_admin` → hr, payroll, finance;
`it_admin` → it, security.

| Method and path | Purpose |
| --- | --- |
| `POST /api/admin/policies/upload` | multipart: `file`, `documentId`, `version`, `effectiveDate`, `category`, `accessLevel`, optional `title`, `department`, `pageMap` (JSON). 202 with version + job, 200 when the content already exists, 422 with reasons when rejected |
| `GET /api/admin/policies` | documents with their active version, job counts, queue depth, recent jobs, corpus epoch |
| `GET /api/admin/policies/indexing` | job counts, queue depth (pending/processing/delayed/dead), corpus epoch |
| `GET /api/admin/policies/:documentId` | versions and jobs for one document |
| `POST /api/admin/policies/:documentId/versions/:versionId/activate` | activate; 409 with `not_indexed` / `incomplete` / `retired` / `future_dated` |
| `DELETE /api/admin/policies/:documentId/versions/:versionId` | delete a draft/failed version |
| `DELETE /api/admin/policies/:documentId` | retire a document: out of the corpus immediately, points cleaned by a job |
| `POST /api/admin/policies/jobs/:jobId/retry` | requeue a failed job |

## Parsing and validation limits

Markdown: `# Title`, `## Section` headings, page map optional (default page 1). PDF: one section
per page, the first line is the heading, pages with no section-sized body fold into the previous
one, scanned pages are reported as a warning (no OCR). Rejected before storage: prompt-injection
patterns, personal data, duplicate headings, bodies under 40 or over 1400 characters, more than
200 sections, more than 300k characters.

## What this phase does not do

- No OCR for scanned PDFs, and no DOCX/HTML ingestion.
- No admin screen yet; the API is complete and the frontend is Phase 7.
- No multi-worker coordination beyond the atomic claim; the design supports it, the tests run
  one worker.
- Cache invalidation is global per epoch (a policy change clears the whole cache). That is the
  safe direction, and it is deliberate rather than measured for efficiency.
