# Document indexing lifecycle

A policy edit becomes visible only when a fully indexed version is activated. That sentence is
the whole design; everything below exists to make it true.

```mermaid
stateDiagram-v2
  [*] --> pending: upload (parsed, hashed, sections stored)
  pending --> indexing: worker claims the job
  indexing --> indexed: chunk count == stored chunk count
  indexing --> failed: parse, embed or upsert error
  failed --> indexing: retry (bounded attempts, backoff)
  indexed --> active: administrator activates
  active --> superseded: a newer version is activated
  active --> retired: the document is retired
  pending --> [*]: deleted before indexing
```

## Upload

1. **Parse**: Markdown (headings become sections) or PDF (one section per page, first line as
   heading; a scanned page is reported as a warning rather than silently empty).
2. **Validate**: reject prompt-injection text, personal data, duplicate headings, bodies
   outside 40 to 1400 characters, and oversized documents, before anything is stored.
3. **Hash**: SHA-256 over format, title, headings, pages and normalised bodies. Two uploads of
   identical content are the same version; the `UNIQUE` constraint is the duplicate detector.
4. **Store**: a `pending` version with its sections, and an index job.

## Index

The worker chunks the version, looks every chunk up in `embedding_cache` by text hash, embeds
only the misses, writes chunk rows, upserts Qdrant points, and then requires
`countByVersion == chunkCount` before marking the version `indexed`. A failed run marks the
version `failed` and rethrows, so the status screen never claims an index that does not exist.

## Activation

Activation is a transaction that:

1. proves the version is `indexed` and its chunk count matches;
2. sets `policy_active` for the document;
3. marks the previous version `superseded`;
4. increments `policy_corpus_epoch`;
5. deletes cache entries from the previous epoch;
6. publishes a change message so every process reloads the corpus.

A partially indexed version cannot reach step 1, which is what "a partial index can never
become the source of truth" means in practice. `test/indexing.test.ts` proves it by failing an
index run and asserting the activation is refused.

## The queue

| Layer | What it holds |
| --- | --- |
| Redis list | Dispatch: which job to run next |
| Redis sorted set | Delayed retries |
| Redis list | Dead letters |
| PostgreSQL `index_job` | The truth: status, attempts, last error, idempotency key |

`UNIQUE (idempotency_key)` makes a repeated upload or enqueue a no-op. `RPOPLPUSH` plus a
conditional `UPDATE ... WHERE status IN ('queued','retrying')` is the atomic claim, so two
workers cannot run the same job. Failures back off from 2 s to 30 s and stop at
`INDEX_JOB_MAX_ATTEMPTS`. A job stuck in `running` is reclaimed after 15 minutes.

## Cache invalidation

The retrieval cache key includes the corpus epoch and fingerprint, so activation makes every
entry from the previous epoch unreachable; they are also deleted, so they do not linger. A
document change therefore cannot leave a stale citation behind: the cached entry is keyed to a
corpus that no longer exists.

## Visible status

`GET /api/v1/admin/policies` returns documents, versions, job counts, queue depth and the
corpus epoch; `/api/v1/admin/policies/:id` returns one document's versions and jobs;
`POST /api/v1/admin/policies/jobs/:id/retry` requeues a failed job. The admin page renders all
of it, and a failed job shows its error rather than disappearing.

## What is not handled

No scheduled re-crawl of an external source, no diff review before activation (an
administrator compares versions by reading them), no rollback button beyond activating the
previous version again, and no per-document embedding model. These are listed in
`docs/limitations.md`.
