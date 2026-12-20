import type { Pool } from 'pg';
import type { Role } from '../db/roles.js';

// Append-only audit trail. Every authentication decision, every authorization refusal and
// every tool call lands here. The application's database role can INSERT and nothing else:
// no UPDATE, no DELETE, no SELECT - so a compromised application cannot rewrite its own
// history, and only the auditor role can read it.
//
// Nothing sensitive goes into `detail`: no passwords, no tokens, no free text from a
// request. Only event codes, counts and identifiers that are already non-secret.

export type AuditOutcome = 'allowed' | 'denied' | 'failed' | 'error';

export type AuditEntry = {
  requestId: string;
  event: string;
  outcome: AuditOutcome;
  actorEmployeeId?: string | null;
  subjectEmployeeId?: string | null;
  actorRole?: Role | null;
  sessionId?: string | null;
  ip?: string | null;
  detail?: Record<string, string | number | boolean | null>;
};

const MAX_DETAIL_CHARS = 2000;

function serialiseDetail(detail: AuditEntry['detail']): string {
  const safe: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(detail ?? {})) {
    if (!/^[a-z0-9_]{1,40}$/i.test(key)) continue;
    if (typeof value === 'string') safe[key] = value.slice(0, 120);
    else if (typeof value === 'number' || typeof value === 'boolean' || value === null) safe[key] = value;
  }
  return JSON.stringify(safe).slice(0, MAX_DETAIL_CHARS);
}

export async function recordAudit(pool: Pool, entry: AuditEntry): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO auth.audit_log (request_id, event, outcome, actor_employee_id, subject_employee_id, actor_role, session_id, ip, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::inet, $9::jsonb)`,
      [
        entry.requestId.slice(0, 64),
        entry.event.slice(0, 64),
        entry.outcome,
        entry.actorEmployeeId ?? null,
        entry.subjectEmployeeId ?? null,
        entry.actorRole ?? null,
        entry.sessionId ?? null,
        entry.ip ?? null,
        serialiseDetail(entry.detail),
      ],
    );
  } catch (error) {
    // An audit write must never break the request it describes, but a failure is loud:
    // it goes to stderr as structured JSON without any personal data.
    console.error(JSON.stringify({ level: 'error', event: 'audit_write_failed', request_id: entry.requestId, audit_event: entry.event, reason: (error as Error).message.slice(0, 120) }));
  }
}
