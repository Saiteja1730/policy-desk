import type { Pool } from 'pg';
import type { Logger } from './log.js';
import { fromRow, toRow, type RequestTrace, type TraceRow } from './request-trace.js';

// Where a trace goes after a request finishes.
//
// Two implementations, one interface, chosen at startup:
//   * PgTraceStore  - auth.agent_trace, the durable one. Used by the running app.
//   * MemoryTraceStore - a bounded ring buffer. Used by tests, and as the fallback when the
//     trace table is not present (a database migrated before Phase 8, or a read-only test
//     harness), so tracing never becomes a reason for the app to fail a request.
//
// Recording is fire-and-forget from the request's point of view: a failed insert is logged
// and counted, never thrown. Diagnostics must not break the thing they observe.

export type TraceFilter = { employeeId?: string; route?: string; attribution?: string; limit?: number };

export type TraceStore = {
  readonly kind: 'postgres' | 'memory';
  record(trace: RequestTrace): Promise<void>;
  recent(filter?: TraceFilter): Promise<(RequestTrace & { ts?: string })[]>;
  get(requestId: string): Promise<(RequestTrace & { ts?: string }) | undefined>;
  purge(olderThanHours: number): Promise<number>;
  count(): Promise<number>;
};

const DEFAULT_LIMIT = 50;

export class MemoryTraceStore implements TraceStore {
  readonly kind = 'memory' as const;
  private readonly traces: (RequestTrace & { ts: string })[] = [];
  constructor(private readonly capacity = 500) {}

  async record(trace: RequestTrace): Promise<void> {
    this.traces.push({ ...trace, ts: new Date().toISOString() });
    while (this.traces.length > this.capacity) this.traces.shift();
  }

  async recent(filter: TraceFilter = {}): Promise<(RequestTrace & { ts?: string })[]> {
    const limit = Math.min(filter.limit ?? DEFAULT_LIMIT, 200);
    return this.traces
      .filter(trace => !filter.employeeId || trace.employeeId === filter.employeeId)
      .filter(trace => !filter.route || trace.route === filter.route)
      .filter(trace => !filter.attribution || trace.attribution === filter.attribution)
      .slice(-limit)
      .reverse();
  }

  async get(requestId: string): Promise<(RequestTrace & { ts?: string }) | undefined> {
    return this.traces.find(trace => trace.requestId === requestId);
  }

  async purge(olderThanHours: number): Promise<number> {
    const cutoff = Date.now() - olderThanHours * 3_600_000;
    const before = this.traces.length;
    for (let index = this.traces.length - 1; index >= 0; index--) {
      const trace = this.traces[index];
      if (trace && Date.parse(trace.ts) < cutoff) this.traces.splice(index, 1);
    }
    return before - this.traces.length;
  }

  async count(): Promise<number> { return this.traces.length; }
}

const COLUMNS = [
  'request_id', 'employee_id', 'role', 'route', 'intent', 'confidence', 'intent_action',
  'graph_path', 'retrieval_method', 'document_ids', 'rerank_scores', 'tool', 'tool_outcome',
  'authorization_outcome', 'validation_outcome', 'issues', 'latency_ms', 'failure_reason', 'corrections',
  'engine', 'abstained', 'attribution', 'attribution_reasons',
] as const;

export class PgTraceStore implements TraceStore {
  readonly kind = 'postgres' as const;
  /**
   * Two pools, because the grants are two: the auth role may insert and purge, the audit
   * role may read. One connection string would have meant giving either role more than it
   * needs for this table.
   */
  constructor(
    private readonly pools: { write: Pool; read: Pool },
    private readonly logger?: Logger,
  ) {}

  async record(trace: RequestTrace): Promise<void> {
    const row = toRow(trace);
    const placeholders = COLUMNS.map((_, index) => `$${index + 1}`).join(', ');
    const values = COLUMNS.map(column => {
      const value = (row as unknown as Record<string, unknown>)[column];
      if (column === 'rerank_scores') return value === null ? null : JSON.stringify(value);
      return value ?? null;
    });
    try {
      // No ON CONFLICT here, deliberately. Postgres needs SELECT rights on the arbiter to
      // resolve a conflict, and this role has none: the read policy belongs to the audit
      // role. A duplicate request id is impossible in practice (it is a UUID minted per
      // request), so a unique violation is treated as "already recorded" instead.
      await this.pools.write.query(
        `INSERT INTO auth.agent_trace (${COLUMNS.join(', ')}) VALUES (${placeholders})`,
        values,
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') return;
      this.logger?.warn('trace_write_failed', { component: 'tracing', reason: (error as Error).message.slice(0, 120) });
    }
  }

  async recent(filter: TraceFilter = {}): Promise<(RequestTrace & { ts?: string })[]> {
    const limit = Math.min(filter.limit ?? DEFAULT_LIMIT, 200);
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (filter.employeeId) { values.push(filter.employeeId); conditions.push(`employee_id = $${values.length}`); }
    if (filter.route) { values.push(filter.route); conditions.push(`route = $${values.length}`); }
    if (filter.attribution) { values.push(filter.attribution); conditions.push(`attribution = $${values.length}`); }
    values.push(limit);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await this.pools.read.query<TraceRow & { ts: string }>(
      `SELECT ${COLUMNS.join(', ')}, ts FROM auth.agent_trace ${where} ORDER BY ts DESC LIMIT $${values.length}`,
      values,
    );
    return result.rows.map(row => fromRow({ ...row, rerank_scores: parseScores(row.rerank_scores) }));
  }

  async get(requestId: string): Promise<(RequestTrace & { ts?: string }) | undefined> {
    const result = await this.pools.read.query<TraceRow & { ts: string }>(
      `SELECT ${COLUMNS.join(', ')}, ts FROM auth.agent_trace WHERE request_id = $1`, [requestId]);
    const row = result.rows[0];
    return row ? fromRow({ ...row, rerank_scores: parseScores(row.rerank_scores) }) : undefined;
  }

  async purge(olderThanHours: number): Promise<number> {
    const result = await this.pools.write.query(
      `DELETE FROM auth.agent_trace WHERE ts < now() - make_interval(hours => $1)`, [olderThanHours]);
    return result.rowCount ?? 0;
  }

  async count(): Promise<number> {
    const result = await this.pools.read.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.agent_trace');
    return Number(result.rows[0]?.n ?? 0);
  }
}

const parseScores = (value: unknown): { id: string; fused: number; rerank: number }[] | null => {
  if (Array.isArray(value)) return value as { id: string; fused: number; rerank: number }[];
  if (typeof value === 'string') {
    try { return JSON.parse(value) as { id: string; fused: number; rerank: number }[]; } catch { return null; }
  }
  return null;
};
