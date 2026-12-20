import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { roleSchema, type Identity } from '../db/roles.js';

// Server-side sessions. The cookie carries an opaque 256-bit session id inside a signed JWT;
// the database holds only a SHA-256 of that id, so a database dump cannot be replayed as a
// session. Every request re-reads the session row, which means logout, revocation and role
// changes take effect immediately instead of waiting for a token to expire.

const sidBytes = 32;
const csrfBytes = 32;
export const hashToken = (value: string): string => createHash('sha256').update(value).digest('hex');

const sessionRowSchema = z.object({
  employee_id: z.string().regex(/^E\d{3}$/),
  role: roleSchema,
  full_name: z.string().min(1),
  status: z.string(),
  csrf_hash: z.string().min(32),
  created_at: z.date(),
  last_seen_at: z.date(),
  expires_at: z.date(),
  revoked_at: z.date().nullable(),
});
export type SessionRecord = z.infer<typeof sessionRowSchema>;

export type NewSession = { sid: string; csrfToken: string; identity: Identity; fullName: string; expiresAt: Date };

export async function createSession(pool: Pool, input: {
  employeeId: string; role: Identity['role']; fullName: string; ttlMinutes: number; ip?: string | null; userAgent?: string | null;
}): Promise<NewSession> {
  const sid = randomBytes(sidBytes).toString('base64url');
  const csrfToken = randomBytes(csrfBytes).toString('base64url');
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await pool.query(
    `INSERT INTO auth.session (sid_hash, csrf_hash, employee_id, role, expires_at, ip, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6::inet, $7)`,
    [hashToken(sid), hashToken(csrfToken), input.employeeId, input.role, expiresAt,
      input.ip ?? null, input.userAgent?.slice(0, 300) ?? null],
  );
  return {
    sid, csrfToken, fullName: input.fullName, expiresAt,
    identity: { employeeId: input.employeeId, role: input.role, sessionId: sid },
  };
}

/**
 * Resolves a session id to an identity, or null when the session is unknown, revoked,
 * expired, idle for too long, or belongs to an employee who is no longer active.
 * The role returned is the employee's current role, not the one stamped at login.
 */
export async function loadSession(pool: Pool, sid: string, idleMinutes: number, now = new Date()): Promise<SessionRecord | null> {
  if (!sid || sid.length < 16 || sid.length > 128) return null;
  const result = await pool.query(
    'SELECT employee_id, role, full_name, status, csrf_hash, created_at, last_seen_at, expires_at, revoked_at FROM auth.resolve_session($1)',
    [hashToken(sid)],
  );
  const parsed = sessionRowSchema.safeParse(result.rows[0]);
  if (!parsed.success) return null;
  const row = parsed.data;
  if (row.revoked_at) return null;
  if (row.expires_at.getTime() <= now.getTime()) return null;
  if (now.getTime() - row.last_seen_at.getTime() > idleMinutes * 60_000) return null;
  if (row.status !== 'active') return null;
  return row;
}

/** Sliding expiry, written at most once a minute per session to keep the write path cheap. */
export async function touchSession(pool: Pool, sid: string, idleMinutes: number): Promise<void> {
  await pool.query(
    `UPDATE auth.session SET last_seen_at = now()
     WHERE sid_hash = $1 AND revoked_at IS NULL AND last_seen_at < now() - interval '60 seconds'
       AND expires_at > now()`,
    [hashToken(sid)],
  );
  void idleMinutes;
}

export async function revokeSession(pool: Pool, sid: string, reason: string): Promise<void> {
  await pool.query(
    `UPDATE auth.session SET revoked_at = now(), revoked_reason = $2
     WHERE sid_hash = $1 AND revoked_at IS NULL`,
    [hashToken(sid), reason.slice(0, 100)],
  );
}

export async function revokeAllForEmployee(pool: Pool, employeeId: string, reason: string): Promise<number> {
  const result = await pool.query(
    `UPDATE auth.session SET revoked_at = now(), revoked_reason = $2
     WHERE employee_id = $1 AND revoked_at IS NULL`,
    [employeeId, reason.slice(0, 100)],
  );
  return result.rowCount ?? 0;
}

export async function deleteExpiredSessions(client: Pool | PoolClient): Promise<number> {
  const result = await client.query(`DELETE FROM auth.session WHERE expires_at < now() - interval '7 days'`);
  return result.rowCount ?? 0;
}

/** The CSRF token presented by the browser must hash to the value stored for this session. */
export function csrfMatches(presented: string, storedHash: string): boolean {
  if (typeof presented !== 'string' || presented.length < 16 || presented.length > 200) return false;
  const a = Buffer.from(hashToken(presented), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && a.equals(b);
}
