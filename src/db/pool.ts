import { Pool, type PoolClient } from 'pg';
import { identitySchema, type Identity } from './roles.js';

// One pool per database role. The application never holds a connection string for an owner
// or a superuser, so a bug in the application cannot grant itself privileges it was not
// given at deploy time.
export type Pools = { read: Pool; write: Pool; auth: Pool; audit: Pool };

export function makePool(connectionString: string, max = 8): Pool {
  // A managed Postgres can be suspended when idle and takes a moment to resume, and the
  // first connection also pays a TLS handshake over the network. Three seconds was tuned for
  // a database on the same host; on a hosted database that produced
  // "Connection terminated due to connection timeout" on the first query after a cold start.
  const connectTimeoutMs = Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 10_000);
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: Number.isFinite(connectTimeoutMs) ? connectTimeoutMs : 10_000,
    idleTimeoutMillis: 30_000,
    query_timeout: 3000,
    application_name: 'securedesk',
  });
  // A pool-level error must not take the process down; the next checkout will reconnect.
  pool.on('error', () => undefined);
  return pool;
}

export function makePools(urls: { read: string; write: string; auth: string; audit: string }): Pools {
  return {
    read: makePool(urls.read),
    write: makePool(urls.write),
    auth: makePool(urls.auth),
    audit: makePool(urls.audit),
  };
}

export async function closePools(pools: Pools): Promise<void> {
  await Promise.all(Object.values(pools).map(pool => pool.end().catch(() => undefined)));
}

/**
 * Runs `fn` inside a transaction whose row-level-security context is the supplied identity.
 *
 * The pooled-connection problem, and why this is shaped the way it is:
 *
 *  - A pool hands out an arbitrary connection, and a connection outlives the request that
 *    used it. If identity were set with a session-level `SET app.employee_id = ...`, the
 *    next request to borrow that connection would inherit the previous user's identity.
 *    That is the classic cross-tenant leak in a pooled deployment.
 *  - So identity is set with `set_config(name, value, is_local => true)`, which PostgreSQL
 *    scopes to the current transaction. COMMIT and ROLLBACK both discard it, and the
 *    `finally` block guarantees one of the two runs before the client is released.
 *  - The value is passed as a bound parameter, never interpolated into SQL.
 *  - If the identity is not a valid shape, nothing is set and no query runs. A missing
 *    context makes `current_setting('app.employee_id', true)` NULL, and every policy
 *    compares against NULL, which is never true: the default is deny.
 */
export async function withIdentity<T>(pool: Pool, identity: Identity, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const parsed = identitySchema.parse(identity);
  const client = await pool.connect();
  let open = false;
  try {
    await client.query('BEGIN');
    open = true;
    await client.query('SELECT set_config($1, $2, true), set_config($3, $4, true)', [
      'app.employee_id', parsed.employeeId, 'app.role', parsed.role,
    ]);
    const result = await fn(client);
    await client.query('COMMIT');
    open = false;
    return result;
  } catch (error) {
    if (open) { try { await client.query('ROLLBACK'); } catch { /* the connection is already gone */ } }
    throw error;
  } finally {
    client.release();
  }
}

/** A transaction with no row-level identity, for tables that are not employee-scoped. */
export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let open = false;
  try {
    await client.query('BEGIN');
    open = true;
    const result = await fn(client);
    await client.query('COMMIT');
    open = false;
    return result;
  } catch (error) {
    if (open) { try { await client.query('ROLLBACK'); } catch { /* ignore */ } }
    throw error;
  } finally {
    client.release();
  }
}

/** Reads the transaction-local identity context. Used by tests to prove it is cleared. */
export async function identityContext(client: PoolClient): Promise<{ employeeId: string | null; role: string | null }> {
  const result = await client.query<{ employee_id: string | null; role: string | null }>(
    `SELECT nullif(current_setting('app.employee_id', true), '') AS employee_id,
            nullif(current_setting('app.role', true), '') AS role`,
  );
  const row = result.rows[0];
  return { employeeId: row?.employee_id ?? null, role: row?.role ?? null };
}
