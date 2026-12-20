import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AssertionError, verifyAssertion } from './auth/assertion.js';
import { bindConfirmation, ConfirmationError, type ConfirmationClaims } from './actions/confirmation.js';
import { operationDigest } from './actions/digest.js';
import { identitySchema, type Identity } from './db/roles.js';
import { makePool, withIdentity } from './db/pool.js';
import { TOOL_CATALOGUE, inputSchemaFor, outputSchemaFor, type ToolSpec } from './mcp/catalogue.js';
import { parseIsoDate, toIsoDate, workingDays } from './rules/calendar.js';
import { evaluateLeaveRequest, evaluateTicketCategory } from './rules/engine.js';
import { loadHolidays, loadRuleBook } from './rules/load.js';

// The MCP tool service.
//
// It runs as its own process, holds its own database pools (a read-only role and a write
// role), and enforces authorization itself: the graph, the model and the backend are all
// outside the trust boundary of this file.
//
// Every call passes through the same gate, in this order:
//   1. a signed, short-lived identity assertion in the request `_meta` (no tool schema has
//      an identity field for a prompt to fill in),
//   2. the catalogue's permission list for that tool and the asserted role,
//   3. the tool's strict input schema (unknown keys refused),
//   4. for a write: a confirmation token bound to this employee, this tool and the digest
//      of exactly these arguments, plus a single-use nonce,
//   5. a transaction whose row-level-security context is the asserted identity, through a
//      role that owns nothing and cannot bypass RLS,
//   6. the deterministic rules, re-checked inside that transaction.
//
// Failures return a machine-readable code from the tool's declared error contract. No row
// data, token or personal information is ever written to stderr.

const readUrl = process.env.DATABASE_READ_URL?.trim() ?? '';
const writeUrl = process.env.DATABASE_WRITE_URL?.trim() ?? '';
const secret = process.env.MCP_ASSERTION_SECRET?.trim() ?? '';
if (!readUrl) { console.error('MCP server: DATABASE_READ_URL is required'); process.exit(1); }
if (secret.length < 32) { console.error('MCP server: MCP_ASSERTION_SECRET is required'); process.exit(1); }

const readPool = makePool(readUrl, 2);
// Write tools fail closed: without a write connection string they refuse, they do not fall
// back to the read pool.
const writePool: Pool | undefined = writeUrl ? makePool(writeUrl, 2) : undefined;

const server = new McpServer({ name: 'securedesk-tools', version: '3.0.0' });

const log = (event: string, detail: Record<string, string | number | boolean> = {}): void => {
  // stderr only: stdout carries JSON-RPC.
  console.error(JSON.stringify({ level: 'info', service: 'mcp', event, ...detail }));
};

type ToolErrorCode =
  | 'unauthenticated' | 'forbidden' | 'invalid_input' | 'not_found' | 'unavailable'
  | 'confirmation_required' | 'confirmation_invalid' | 'confirmation_expired' | 'confirmation_replayed'
  | 'rule_violation' | 'conflict';

class ToolError extends Error {
  constructor(readonly code: ToolErrorCode, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'ToolError';
  }
}

const errorResult = (error: ToolError) => ({
  isError: true as const,
  content: [{
    type: 'text' as const,
    text: JSON.stringify({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }),
  }],
});

const ok = (text: string, structuredContent: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text }],
  structuredContent,
});

function callerIdentity(meta: unknown): Identity {
  const raw = (meta as { identityAssertion?: unknown } | undefined)?.identityAssertion;
  const claims = verifyAssertion(raw, secret);
  return identitySchema.parse({ employeeId: claims.sub, role: claims.role, sessionId: claims.sid });
}

type Context = {
  identity: Identity;
  client: PoolClient;
  confirmation?: ConfirmationClaims;
};

type Runner = (args: Record<string, unknown>, context: Context) => Promise<{ content: { type: 'text'; text: string }[]; structuredContent: Record<string, unknown> }>;

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------
const readers: Record<string, Runner> = {
  async get_my_employee_profile(_args, { identity, client }) {
    const result = await client.query<{ employee_id: string; full_name: string; job_title: string; department: string; work_email: string; role: string }>(
      `SELECT employee_id, full_name, job_title, department, work_email, role
         FROM helpdesk.v_my_profile WHERE employee_id = $1`,
      [identity.employeeId],
    );
    const row = result.rows[0];
    if (!row) throw new ToolError('not_found', 'No profile is available for this account.');
    return ok('Profile returned.', {
      employeeId: row.employee_id, fullName: row.full_name, jobTitle: row.job_title,
      department: row.department, workEmail: row.work_email, role: row.role,
    });
  },

  async get_my_leave_balance(_args, { identity, client }) {
    const result = await client.query<{ annual_entitlement: number; annual_used: number; annual_days_left: number; as_of: string }>(
      `SELECT annual_entitlement::float8 AS annual_entitlement,
              annual_used::float8        AS annual_used,
              annual_days_left::float8   AS annual_days_left,
              as_of::text                AS as_of
         FROM helpdesk.v_my_leave WHERE employee_id = $1`,
      [identity.employeeId],
    );
    const row = result.rows[0];
    if (!row) throw new ToolError('not_found', 'No leave record is available for this account.');
    return ok('Leave balance returned.', {
      annualEntitlement: row.annual_entitlement, annualUsed: row.annual_used,
      annualDaysLeft: row.annual_days_left, asOf: row.as_of,
    });
  },

  async get_my_leave_history(_args, { identity, client }) {
    const result = await client.query<{ id: string; leave_type: string; start_date: string; end_date: string; days: number; status: string; created_at: Date }>(
      `SELECT id::text, leave_type, start_date::text, end_date::text, days::float8, status, created_at
         FROM helpdesk.v_my_leave_history WHERE employee_id = $1
        ORDER BY created_at DESC LIMIT 50`,
      [identity.employeeId],
    );
    return ok(`${result.rowCount ?? 0} leave request(s) returned.`, {
      requests: result.rows.map(row => ({
        id: row.id, leaveType: row.leave_type, startDate: row.start_date, endDate: row.end_date,
        days: row.days, status: row.status, createdAt: row.created_at.toISOString(),
      })),
      returned: result.rowCount ?? 0,
    });
  },

  async get_my_payslip_summary(_args, { identity, client }) {
    const result = await client.query<{ period: string; gross_inr: number; deductions_inr: number; net_inr: number; issued_on: string }>(
      `SELECT period, gross_inr::float8, deductions_inr::float8, net_inr::float8, issued_on::text
         FROM helpdesk.v_my_payslips WHERE employee_id = $1 ORDER BY period DESC LIMIT 12`,
      [identity.employeeId],
    );
    return ok(`${result.rowCount ?? 0} payslip(s) returned.`, {
      payslips: result.rows.map(row => ({
        period: row.period, grossInr: row.gross_inr, deductionsInr: row.deductions_inr,
        netInr: row.net_inr, issuedOn: row.issued_on,
      })),
      returned: result.rowCount ?? 0,
    });
  },

  async get_my_it_tickets(_args, { identity, client }) {
    const result = await client.query<{ id: string; subject: string; category: string; status: string; created_at: Date }>(
      `SELECT id::text, subject, category, status, created_at
         FROM helpdesk.v_my_tickets WHERE employee_id = $1 ORDER BY created_at DESC LIMIT 25`,
      [identity.employeeId],
    );
    return ok(`${result.rowCount ?? 0} ticket(s) returned.`, {
      tickets: result.rows.map(row => ({
        id: row.id, subject: row.subject, category: row.category, status: row.status, createdAt: row.created_at.toISOString(),
      })),
      returned: result.rowCount ?? 0,
    });
  },

  async get_my_ticket_status(args, { identity, client }) {
    const result = await client.query<{ id: string; subject: string; category: string; status: string; created_at: Date }>(
      `SELECT id::text, subject, category, status, created_at
         FROM helpdesk.v_my_tickets WHERE id = $1 AND employee_id = $2`,
      [args.ticketId, identity.employeeId],
    );
    const row = result.rows[0];
    // Another employee's ticket is indistinguishable from an unknown id, on purpose.
    if (!row) throw new ToolError('not_found', 'No ticket with that id belongs to this account.');
    return ok('Ticket returned.', {
      ticketId: row.id, subject: row.subject, category: row.category, status: row.status, createdAt: row.created_at.toISOString(),
    });
  },

  async get_company_holidays(args, { client }) {
    const region = (args.region as string | undefined) ?? 'IN';
    const result = await client.query<{ holiday_date: string; name: string; region: string }>(
      'SELECT holiday_date::text, name, region FROM helpdesk.v_company_holidays WHERE region = $1 ORDER BY holiday_date',
      [region],
    );
    return ok(`${result.rowCount ?? 0} holiday(s) returned.`, {
      holidays: result.rows.map(row => ({ date: row.holiday_date, name: row.name, region: row.region })),
    });
  },
};

// ---------------------------------------------------------------------------
// Write tools
// ---------------------------------------------------------------------------
const writers: Record<string, Runner> = {
  async create_it_ticket(args, { identity, client, confirmation }) {
    const idem = confirmation!.idem;
    const rules = await loadRuleBook(client, new Date());
    const category = evaluateTicketCategory(rules, String(args.category));
    if (!category.allowed) {
      throw new ToolError('rule_violation', category.violations[0]?.message ?? 'Category refused by policy.', {
        violations: category.violations, rule: category.rule,
      });
    }

    const inserted = await client.query<{ id: string; created_at: Date; status: string }>(
      `INSERT INTO helpdesk.it_ticket (employee_id, subject, body, category, idempotency_key)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (employee_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id::text, created_at, status`,
      [identity.employeeId, args.subject, args.body, args.category, idem],
    );

    if (inserted.rows[0]) {
      const row = inserted.rows[0];
      return ok('Ticket created.', {
        ticketId: row.id, subject: String(args.subject), category: String(args.category),
        status: row.status, createdAt: row.created_at.toISOString(), duplicate: false,
      });
    }

    // The idempotency key already produced a ticket: return it instead of creating a second.
    const existing = await client.query<{ id: string; subject: string; category: string; status: string; created_at: Date }>(
      `SELECT id::text, subject, category, status, created_at FROM helpdesk.it_ticket
        WHERE employee_id = $1 AND idempotency_key = $2`,
      [identity.employeeId, idem],
    );
    const row = existing.rows[0];
    if (!row) throw new ToolError('conflict', 'The idempotency key is already used by a different operation.');
    if (row.subject !== args.subject || row.category !== args.category) {
      throw new ToolError('conflict', 'This idempotency key was already used for a different ticket.');
    }
    return ok('Ticket already created by this operation.', {
      ticketId: row.id, subject: row.subject, category: row.category, status: row.status,
      createdAt: row.created_at.toISOString(), duplicate: true,
    });
  },

  async submit_leave_request(args, { identity, client, confirmation }) {
    const idem = confirmation!.idem;
    const start = parseIsoDate(String(args.startDate));
    const end = parseIsoDate(String(args.endDate));
    if (!start || !end) throw new ToolError('invalid_input', 'startDate and endDate must be real dates as YYYY-MM-DD.');
    if (end.getTime() < start.getTime()) throw new ToolError('rule_violation', 'The end date cannot be before the start date.', { code: 'invalid_range' });

    const today = new Date(`${toIsoDate(new Date())}T00:00:00.000Z`);
    const holidays = await loadHolidays(client);
    const rules = await loadRuleBook(client, today);
    const days = workingDays(start, end, holidays);

    const balance = await client.query<{ annual_days_left: number }>(
      'SELECT annual_days_left::float8 AS annual_days_left FROM helpdesk.v_my_leave WHERE employee_id = $1',
      [identity.employeeId],
    );
    const annualDaysLeft = balance.rows[0]?.annual_days_left ?? 0;

    // Overlap: two live requests covering the same day would double-book the same leave.
    const overlap = await client.query<{ id: string }>(
      `SELECT id::text FROM helpdesk.v_my_leave_history
        WHERE employee_id = $1 AND status IN ('pending', 'approved')
          AND start_date <= $3::date AND end_date >= $2::date LIMIT 1`,
      [identity.employeeId, toIsoDate(start), toIsoDate(end)],
    );
    if (overlap.rows[0]) {
      throw new ToolError('rule_violation', 'An existing pending or approved request already covers part of that range.', {
        violations: [{ code: 'overlapping_request', message: 'An existing request covers part of that range.', details: { requestId: overlap.rows[0].id } }],
      });
    }

    const evaluation = evaluateLeaveRequest(rules, {
      leaveType: args.leaveType as 'annual' | 'sick' | 'unpaid' | 'compassionate',
      start, end, today, workingDays: days, annualDaysLeft, holidays,
    });
    if (!evaluation.allowed) {
      throw new ToolError('rule_violation', evaluation.violations[0]?.message ?? 'The leave rules refuse this request.', {
        violations: evaluation.violations, rule: evaluation.rule,
      });
    }

    const inserted = await client.query<{ id: string; status: string; days: number; created_at: Date }>(
      `INSERT INTO helpdesk.leave_request (employee_id, leave_type, start_date, end_date, days, idempotency_key)
       VALUES ($1, $2, $3::date, $4::date, $5, $6)
       ON CONFLICT (employee_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING id::text, status, days::float8, created_at`,
      [identity.employeeId, args.leaveType, toIsoDate(start), toIsoDate(end), days, idem],
    );

    if (inserted.rows[0]) {
      const row = inserted.rows[0];
      return ok('Leave request submitted.', {
        requestId: row.id, leaveType: String(args.leaveType), startDate: toIsoDate(start), endDate: toIsoDate(end),
        days: row.days, status: row.status, requiresApproval: evaluation.computed.requiresManagerApproval, duplicate: false,
      });
    }

    const existing = await client.query<{ id: string; leave_type: string; start_date: string; end_date: string; days: number; status: string }>(
      `SELECT id::text, leave_type, start_date::text, end_date::text, days::float8, status
         FROM helpdesk.leave_request WHERE employee_id = $1 AND idempotency_key = $2`,
      [identity.employeeId, idem],
    );
    const row = existing.rows[0];
    if (!row) throw new ToolError('conflict', 'The idempotency key is already used by a different operation.');
    if (row.leave_type !== args.leaveType || row.start_date !== toIsoDate(start) || row.end_date !== toIsoDate(end)) {
      throw new ToolError('conflict', 'This idempotency key was already used for a different leave request.');
    }
    return ok('Leave request already submitted by this operation.', {
      requestId: row.id, leaveType: row.leave_type, startDate: row.start_date, endDate: row.end_date,
      days: row.days, status: row.status, requiresApproval: row.days > rules.rules['leave.approval'].value.managerApprovalAboveDays, duplicate: true,
    });
  },

  async cancel_leave_request(args, { identity, client }) {
    const updated = await client.query<{ id: string }>(
      `UPDATE helpdesk.leave_request SET status = 'cancelled'
        WHERE id = $1 AND employee_id = $2 AND status = 'pending'
        RETURNING id::text`,
      [args.requestId, identity.employeeId],
    );
    if (updated.rows[0]) {
      return ok('Leave request cancelled.', {
        requestId: updated.rows[0].id, status: 'cancelled', cancelledAt: new Date().toISOString(),
      });
    }
    const existing = await client.query<{ status: string }>(
      'SELECT status FROM helpdesk.v_my_leave_history WHERE id = $1 AND employee_id = $2',
      [args.requestId, identity.employeeId],
    );
    const row = existing.rows[0];
    if (!row) throw new ToolError('not_found', 'No leave request with that id belongs to this account.');
    throw new ToolError('conflict', `That request is ${row.status} and can no longer be cancelled.`, { status: row.status });
  },
};

// ---------------------------------------------------------------------------
// Registration: one gate for every tool in the catalogue
// ---------------------------------------------------------------------------
type HandlerExtra = { _meta?: unknown };

async function dispatch(spec: ToolSpec, rawArgs: unknown, extra: HandlerExtra) {
  const started = Date.now();
  let identity: Identity | undefined;
  try {
    identity = callerIdentity(extra._meta);
    if (!spec.permissions.includes(identity.role)) {
      throw new ToolError('forbidden', 'Your role does not allow this tool.');
    }
    const parsed = inputSchemaFor(spec).safeParse(rawArgs ?? {});
    if (!parsed.success) {
      throw new ToolError('invalid_input', 'The arguments do not match this tool\'s schema.', {
        issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })),
      });
    }
    const args = parsed.data as Record<string, unknown>;

    let confirmation: ConfirmationClaims | undefined;
    if (spec.kind === 'write') {
      const token = (extra._meta as { confirmation?: unknown } | undefined)?.confirmation;
      const digest = operationDigest({ employeeId: identity.employeeId, tool: spec.name, args });
      confirmation = bindConfirmation(token, secret, { employeeId: identity.employeeId, tool: spec.name, digest });
    }

    const pool = spec.kind === 'write' ? writePool : readPool;
    if (!pool) throw new ToolError('unavailable', 'Write tools are not enabled on this server.');
    const caller = identity;

    const result = await withIdentity(pool, caller, async client => {
      if (confirmation) {
        // Single-use nonce, recorded in the same transaction as the effect: if the write
        // fails the nonce rolls back with it, and if it succeeds the token cannot be replayed.
        const used = await client.query(
          `INSERT INTO helpdesk.confirmation_use (nonce, employee_id, tool, action_id)
           VALUES ($1, $2, $3, $4) ON CONFLICT (nonce) DO NOTHING RETURNING nonce`,
          [confirmation.nonce, caller.employeeId, spec.name, confirmation.act],
        );
        if (!used.rows[0]) throw new ToolError('confirmation_replayed', 'This confirmation has already been used.');
      }
      const runner = spec.kind === 'write' ? writers[spec.name] : readers[spec.name];
      if (!runner) throw new ToolError('unavailable', 'This tool is not implemented.');
      return runner(args, { identity: caller, client, confirmation });
    });

    // The output schema is checked before anything leaves the process, so a tool cannot
    // return a shape its contract does not describe.
    const shaped = outputSchemaFor(spec).safeParse(result.structuredContent);
    if (!shaped.success) throw new ToolError('unavailable', 'The tool produced an unexpected result shape.');

    log('tool_allowed', { tool: spec.name, role: identity.role, ms: Date.now() - started, kind: spec.kind });
    return result;
  } catch (error) {
    const toolError = toToolError(error);
    log('tool_denied', {
      tool: spec.name, code: toolError.code, role: identity?.role ?? 'none', ms: Date.now() - started,
    });
    // An unexpected failure is logged with its own message (never row data) so an operator
    // can tell a schema bug from a database outage without reproducing it.
    if (toolError.code === 'unavailable') log('tool_error', { tool: spec.name, reason: String((error as Error)?.message ?? error).slice(0, 160) });
    return errorResult(toolError);
  }
}

function toToolError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof ConfirmationError) return new ToolError(error.code, error.message);
  if (error instanceof AssertionError) return new ToolError('unauthenticated', 'This tool requires an authenticated session.');
  if (error instanceof z.ZodError) return new ToolError('invalid_input', 'The arguments do not match this tool\'s schema.');
  // Anything else - a database outage, a timeout - is a failure, not a denial, and the
  // caller is told only that the tool could not complete.
  return new ToolError('unavailable', 'The tool could not complete the request.');
}

for (const spec of TOOL_CATALOGUE) {
  server.registerTool(spec.name, {
    title: spec.title,
    description: spec.description,
    // A strict object, not a raw shape: the SDK then advertises additionalProperties:false
    // and rejects an unknown argument before the handler runs. Nothing can be smuggled in
    // beside the declared fields, which is what keeps an identity field out of reach.
    inputSchema: inputSchemaFor(spec),
    outputSchema: spec.outputShape,
    annotations: spec.annotations,
  }, async (args, extra) => dispatch(spec, args, extra as unknown as HandlerExtra));
}

await server.connect(new StdioServerTransport());
log('ready', { tools: TOOL_CATALOGUE.length, read: TOOL_CATALOGUE.filter(t => t.kind === 'read').length, write: TOOL_CATALOGUE.filter(t => t.kind === 'write').length, writeEnabled: Boolean(writePool) });
process.stdin.on('end', () => {
  void readPool.end();
  void writePool?.end();
});

