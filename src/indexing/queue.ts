import type { Pool } from 'pg';
import type { RedisClient } from '../redis/client.js';

// The indexing queue: Redis for dispatch, PostgreSQL for truth.
//
// A job is a row first. The row carries the idempotency key (unique, so a repeated upload is
// a no-op), the attempt count, the last error and the terminal status. Redis carries only the
// list of ids to work on, plus the delayed set and the dead-letter list.
//
// Why not keep the job in Redis alone: the status screen has to survive a Redis restart, a
// failed job has to be inspectable, and "was this version ever indexed?" is a question the
// database must be able to answer. Why not use PostgreSQL alone: the blocking pop is the
// cheapest way to have a worker sleep without polling, and a list is enough for dispatch.
//
// The two are reconciled in `recover()`, which re-queues every row that is still open. Losing
// Redis costs a delay, not a job.

export type IndexJobKind = 'index' | 'delete' | 'retire';
export type IndexJobStatus = 'queued' | 'running' | 'retrying' | 'succeeded' | 'failed' | 'skipped';

export type IndexJob = {
  id: string;
  idempotencyKey: string;
  kind: IndexJobKind;
  documentId: string;
  versionId?: string;
  status: IndexJobStatus;
  attempts: number;
  maxAttempts: number;
  lastError?: string;
  result?: Record<string, unknown>;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
};

export const QUEUE_KEYS = {
  pending: 'sd:index:pending',
  processing: 'sd:index:processing',
  delayed: 'sd:index:delayed',
  dead: 'sd:index:dead',
} as const;

const COLUMNS = `id::text, idempotency_key, kind, document_id, version_id::text, status, attempts, max_attempts,
  last_error, result, created_at, started_at, finished_at`;

const fromRow = (row: Record<string, unknown>): IndexJob => ({
  id: String(row.id),
  idempotencyKey: String(row.idempotency_key),
  kind: String(row.kind) as IndexJobKind,
  documentId: String(row.document_id),
  versionId: row.version_id ? String(row.version_id) : undefined,
  status: String(row.status) as IndexJobStatus,
  attempts: Number(row.attempts),
  maxAttempts: Number(row.max_attempts),
  lastError: row.last_error ? String(row.last_error) : undefined,
  result: (row.result as Record<string, unknown> | null) ?? undefined,
  createdAt: new Date(String(row.created_at)).toISOString(),
  startedAt: row.started_at ? new Date(String(row.started_at)).toISOString() : undefined,
  finishedAt: row.finished_at ? new Date(String(row.finished_at)).toISOString() : undefined,
});

export type IndexQueueDeps = {
  pool: Pool;
  redis: RedisClient;
  maxAttempts?: number;
  /** Exponential backoff with a cap: 2s, 4s, 8s, 16s, then 30s. */
  backoffMs?: (attempt: number) => number;
  now?: () => number;
  logger?: (event: Record<string, unknown>) => void;
};

export class IndexQueue {
  private readonly maxAttempts: number;
  private readonly backoff: (attempt: number) => number;
  private readonly now: () => number;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(private readonly deps: IndexQueueDeps) {
    this.maxAttempts = deps.maxAttempts ?? 5;
    this.backoff = deps.backoffMs ?? (attempt => Math.min(30_000, 2000 * 2 ** Math.max(0, attempt - 1)));
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.logger ?? (() => undefined);
  }

  /**
   * Enqueue, once. The unique idempotency key decides: a second call with the same key
   * returns the first job and does not add a second entry to the list.
   */
  async enqueue(input: { kind: IndexJobKind; documentId: string; versionId?: string; idempotencyKey: string; createdBy?: string | null }): Promise<{ job: IndexJob; created: boolean }> {
    const inserted = await this.deps.pool.query(
      `INSERT INTO helpdesk.index_job (idempotency_key, kind, document_id, version_id, max_attempts, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [input.idempotencyKey, input.kind, input.documentId, input.versionId ?? null, this.maxAttempts, input.createdBy ?? null]);
    if (inserted.rows[0]) {
      const job = fromRow(inserted.rows[0]);
      await this.deps.redis.lpush(QUEUE_KEYS.pending, job.id);
      return { job, created: true };
    }
    const existing = await this.deps.pool.query(`SELECT ${COLUMNS} FROM helpdesk.index_job WHERE idempotency_key = $1`, [input.idempotencyKey]);
    const job = fromRow(existing.rows[0]!);
    // A duplicate enqueue for an open job re-announces it: harmless if the first entry is
    // still queued, and the recovery path if it was lost with Redis.
    if (job.status === 'queued' || job.status === 'retrying') await this.deps.redis.lpush(QUEUE_KEYS.pending, job.id);
    return { job, created: false };
  }

  /**
   * Take one job. The list pop is the dispatch; the conditional UPDATE is the claim, so two
   * workers that pop the same id (a duplicate entry, or a reclaimed job) cannot both run it.
   */
  async claim(timeoutSeconds = 1): Promise<IndexJob | undefined> {
    const id = await this.deps.redis.brpoplpush(QUEUE_KEYS.pending, QUEUE_KEYS.processing, timeoutSeconds);
    if (!id) return undefined;
    const claimed = await this.deps.pool.query(
      `UPDATE helpdesk.index_job
       SET status = 'running', attempts = attempts + 1, started_at = now(), updated_at = now()
       WHERE id = $1 AND status IN ('queued', 'retrying')
       RETURNING ${COLUMNS}`, [id]);
    if (!claimed.rows[0]) {
      // Already finished, already running elsewhere, or not a job id at all.
      await this.deps.redis.lrem(QUEUE_KEYS.processing, 1, id);
      return undefined;
    }
    return fromRow(claimed.rows[0]);
  }

  async complete(job: IndexJob, result: Record<string, unknown>): Promise<void> {
    await this.deps.pool.query(
      `UPDATE helpdesk.index_job SET status = 'succeeded', result = $2, last_error = NULL, finished_at = now(), updated_at = now() WHERE id = $1`,
      [job.id, JSON.stringify(result)]);
    await this.deps.redis.lrem(QUEUE_KEYS.processing, 1, job.id);
  }

  /** A job that did not need doing (an identical version was already indexed). */
  async skip(job: IndexJob, result: Record<string, unknown>): Promise<void> {
    await this.deps.pool.query(
      `UPDATE helpdesk.index_job SET status = 'skipped', result = $2, finished_at = now(), updated_at = now() WHERE id = $1`,
      [job.id, JSON.stringify(result)]);
    await this.deps.redis.lrem(QUEUE_KEYS.processing, 1, job.id);
  }

  async fail(job: IndexJob, error: unknown): Promise<'retrying' | 'failed'> {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    await this.deps.redis.lrem(QUEUE_KEYS.processing, 1, job.id);
    if (job.attempts >= job.maxAttempts) {
      await this.deps.pool.query(
        `UPDATE helpdesk.index_job SET status = 'failed', last_error = $2, finished_at = now(), updated_at = now() WHERE id = $1`,
        [job.id, message]);
      await this.deps.redis.lpush(QUEUE_KEYS.dead, job.id);
      this.log({ level: 'warn', event: 'index_job_failed', job: job.id, attempts: job.attempts, error: message });
      return 'failed';
    }
    const due = this.now() + this.backoff(job.attempts);
    await this.deps.pool.query(
      `UPDATE helpdesk.index_job SET status = 'retrying', last_error = $2, updated_at = now() WHERE id = $1`, [job.id, message]);
    await this.deps.redis.zadd(QUEUE_KEYS.delayed, due, job.id);
    this.log({ level: 'info', event: 'index_job_retry', job: job.id, attempts: job.attempts, due_at: new Date(due).toISOString(), error: message });
    return 'retrying';
  }

  /** Move due delayed jobs back onto the pending list. Returns how many moved. */
  async promoteDue(limit = 20): Promise<number> {
    const due = await this.deps.redis.zrangebyscore(QUEUE_KEYS.delayed, '-inf', this.now(), limit);
    let moved = 0;
    for (const id of due) {
      if (await this.deps.redis.zrem(QUEUE_KEYS.delayed, id)) {
        await this.deps.redis.lpush(QUEUE_KEYS.pending, id);
        moved++;
      }
    }
    return moved;
  }

  /**
   * Reconcile with the database: re-announce every open job, and reclaim jobs whose worker
   * died mid-run (status running with a stale start time). Safe to call at startup and
   * periodically; the claim guard makes duplicates harmless.
   */
  async recover(staleAfterMs = 15 * 60_000): Promise<{ requeued: number; reclaimed: number }> {
    const reclaimed = await this.deps.pool.query(
      `UPDATE helpdesk.index_job
       SET status = 'retrying', last_error = COALESCE(last_error, 'worker stopped before finishing'), updated_at = now()
       WHERE status = 'running' AND started_at < now() - ($1::bigint * interval '1 millisecond')
       RETURNING id::text`, [staleAfterMs]);
    for (const row of reclaimed.rows) {
      await this.deps.redis.lrem(QUEUE_KEYS.processing, 1, String(row.id));
    }
    const open = await this.deps.pool.query(
      `SELECT id::text FROM helpdesk.index_job WHERE status IN ('queued', 'retrying') ORDER BY created_at`);
    for (const row of open.rows) await this.deps.redis.lpush(QUEUE_KEYS.pending, String(row.id));
    return { requeued: open.rows.length, reclaimed: reclaimed.rowCount ?? 0 };
  }

  async depth(): Promise<{ pending: number; processing: number; delayed: number; dead: number }> {
    const [pending, processing, delayed, dead] = await Promise.all([
      this.deps.redis.llen(QUEUE_KEYS.pending),
      this.deps.redis.llen(QUEUE_KEYS.processing),
      this.deps.redis.zcard(QUEUE_KEYS.delayed),
      this.deps.redis.llen(QUEUE_KEYS.dead),
    ]);
    return { pending, processing, delayed, dead };
  }

  async counts(): Promise<Record<IndexJobStatus, number>> {
    const result = await this.deps.pool.query('SELECT status, count(*)::int AS count FROM helpdesk.index_job GROUP BY status');
    const counts: Record<IndexJobStatus, number> = { queued: 0, running: 0, retrying: 0, succeeded: 0, failed: 0, skipped: 0 };
    for (const row of result.rows) counts[String(row.status) as IndexJobStatus] = Number(row.count);
    return counts;
  }

  async recent(limit = 20): Promise<IndexJob[]> {
    const result = await this.deps.pool.query(
      `SELECT ${COLUMNS} FROM helpdesk.index_job ORDER BY created_at DESC LIMIT $1`, [Math.min(Math.max(limit, 1), 200)]);
    return result.rows.map(fromRow);
  }

  async jobsFor(documentId: string): Promise<IndexJob[]> {
    const result = await this.deps.pool.query(
      `SELECT ${COLUMNS} FROM helpdesk.index_job WHERE document_id = $1 ORDER BY created_at DESC LIMIT 50`, [documentId]);
    return result.rows.map(fromRow);
  }

  /** Dead-letter contents, newest first, with the reason from the job row. */
  async deadLetters(limit = 20): Promise<IndexJob[]> {
    const ids = await this.deps.redis.lrange(QUEUE_KEYS.dead, 0, Math.max(0, limit - 1));
    const jobs: IndexJob[] = [];
    for (const id of ids) {
      const row = await this.deps.pool.query(`SELECT ${COLUMNS} FROM helpdesk.index_job WHERE id = $1`, [id]);
      if (row.rows[0]) jobs.push(fromRow(row.rows[0]));
    }
    return jobs;
  }

  /** Manual retry of a failed job: reset the attempts and put it back on the list. */
  async retry(jobId: string): Promise<IndexJob | undefined> {
    const result = await this.deps.pool.query(
      `UPDATE helpdesk.index_job SET status = 'queued', attempts = 0, last_error = NULL, finished_at = NULL, updated_at = now()
       WHERE id = $1 AND status = 'failed' RETURNING ${COLUMNS}`, [jobId]);
    if (!result.rows[0]) return undefined;
    const job = fromRow(result.rows[0]);
    await this.deps.redis.lrem(QUEUE_KEYS.dead, 1, job.id);
    await this.deps.redis.lpush(QUEUE_KEYS.pending, job.id);
    return job;
  }
}
