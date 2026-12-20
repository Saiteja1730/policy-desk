import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withIdentity, type Pools } from '../db/pool.js';
import type { Identity } from '../db/roles.js';
import { inputSchemaFor, toolByName, type ToolSpec } from '../mcp/catalogue.js';
import type { McpTools, WriteConfirmation } from '../mcp-client.js';
import { mintConfirmation } from './confirmation.js';
import { operationDigest } from './digest.js';
import { parseIsoDate, toIsoDate, workingDays } from '../rules/calendar.js';
import { evaluateLeaveRequest, evaluateTicketCategory, type Violation } from '../rules/engine.js';
import { loadHolidays, loadRuleBook } from '../rules/load.js';

// The confirmed write path.
//
// A write is never executed from a question. It goes through two steps that the backend
// owns, and the model takes part in neither:
//
//   prepare  validates the arguments against the tool's strict schema, evaluates the
//            deterministic rules, stores the exact validated arguments with their digest in
//            helpdesk.pending_action, and returns a preview for a person to read.
//
//   confirm  requires the signed-in employee, a CSRF-protected request and the digest of
//            the preview that was actually shown. It mints a confirmation token bound to
//            that employee, that tool and that digest, then calls the tool service, which
//            checks the binding again and enforces the idempotency key.
//
// Nothing here trusts text: not the question, not the model, not a client-supplied identity.

export type ActionErrorCode =
  | 'invalid_tool' | 'forbidden' | 'invalid_input' | 'rule_violation' | 'not_found' | 'conflict'
  | 'action_expired' | 'action_already_confirmed' | 'digest_mismatch' | 'unavailable';

export class ActionError extends Error {
  constructor(readonly code: ActionErrorCode, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'ActionError';
  }

  get status(): number {
    switch (this.code) {
      case 'invalid_tool': return 400;
      case 'forbidden': return 403;
      case 'invalid_input': return 400;
      case 'rule_violation': return 422;
      case 'not_found': return 404;
      case 'conflict': return 409;
      case 'action_expired': return 410;
      case 'action_already_confirmed': return 409;
      case 'digest_mismatch': return 409;
      default: return 503;
    }
  }
}

export type ActionPreview = {
  id: string;
  tool: string;
  summary: string;
  preview: Record<string, unknown>;
  digest: string;
  expiresAt: string;
  requiresConfirmation: true;
};

export type ActionDeps = {
  pools: Pools;
  tools: McpTools;
  confirmationSecret: string;
  /** Proposal lifetime. Short enough that a stale preview cannot be confirmed much later. */
  ttlMinutes?: number;
};

const DEFAULT_TTL_MINUTES = 10;
const IDEMPOTENCY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

type Proposal = { summary: string; preview: Record<string, unknown> };

/**
 * Validates a proposed write and stores it for confirmation. Does not perform the write.
 */
export async function prepareAction(
  deps: ActionDeps,
  identity: Identity,
  input: { tool: string; args: unknown; idempotencyKey?: string },
): Promise<ActionPreview> {
  const spec = toolByName(input.tool);
  if (!spec || spec.kind !== 'write') throw new ActionError('invalid_tool', 'That is not a write action this helpdesk offers.');
  if (!spec.permissions.includes(identity.role)) {
    throw new ActionError('forbidden', 'Your role does not allow this action.', { required: spec.permissions.join(',') });
  }

  const parsed = inputSchemaFor(spec).safeParse(input.args ?? {});
  if (!parsed.success) {
    throw new ActionError('invalid_input', 'The action arguments are not valid.', {
      issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })),
    });
  }
  const args = parsed.data as Record<string, unknown>;

  const proposal = await describe(deps, identity, spec, args);
  const digest = operationDigest({ employeeId: identity.employeeId, tool: spec.name, args });
  const idempotencyKey = input.idempotencyKey === undefined
    ? `act_${randomUUID().replace(/-/g, '')}`
    : input.idempotencyKey;
  if (!IDEMPOTENCY_PATTERN.test(idempotencyKey)) {
    throw new ActionError('invalid_input', 'An idempotency key must be 8 to 64 characters of letters, digits, dash or underscore.');
  }
  const ttlMinutes = deps.ttlMinutes ?? DEFAULT_TTL_MINUTES;
  const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);

  const stored = await withIdentity(deps.pools.write, identity, async client => {
    // A double submit of the same proposal returns the same action rather than stacking two
    // confirmations for identical bytes.
    const open = await client.query<{ id: string; expires_at: Date; summary: string; preview: Record<string, unknown>; args_digest: string }>(
      `SELECT id::text, expires_at, summary, preview, args_digest FROM helpdesk.pending_action
        WHERE employee_id = $1 AND tool = $2 AND args_digest = $3 AND consumed_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC LIMIT 1`,
      [identity.employeeId, spec.name, digest],
    );
    const existing = open.rows[0];
    if (existing) {
      return { id: existing.id, digest: existing.args_digest, expiresAt: existing.expires_at, summary: existing.summary, preview: existing.preview };
    }
    const inserted = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO helpdesk.pending_action (employee_id, tool, args, args_digest, idempotency_key, summary, preview, expires_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7::jsonb, $8)
       RETURNING id::text, expires_at`,
      [identity.employeeId, spec.name, JSON.stringify(args), digest, idempotencyKey, proposal.summary, JSON.stringify(proposal.preview), expiresAt],
    );
    const row = inserted.rows[0];
    if (!row) throw new ActionError('unavailable', 'The action could not be prepared.');
    return { id: row.id, digest, expiresAt: row.expires_at, summary: proposal.summary, preview: proposal.preview };
  });

  return {
    id: stored.id,
    tool: spec.name,
    summary: stored.summary,
    preview: stored.preview,
    digest: stored.digest,
    expiresAt: stored.expiresAt.toISOString(),
    requiresConfirmation: true,
  };
}

/**
 * Executes a prepared action that the signed-in employee has confirmed.
 *
 * The digest must match the one the preview carried, so the operation the user saw is the
 * operation that runs. The claim on the row happens before the call and is released if the
 * call fails, so a failed attempt can be retried while a successful one cannot repeat.
 */
export async function confirmAction(
  deps: ActionDeps,
  identity: Identity,
  input: { actionId: string; digest: string; sessionId: string },
): Promise<Record<string, unknown>> {
  const row = await withIdentity(deps.pools.write, identity, async client => {
    const found = await client.query<{
      id: string; tool: string; args: Record<string, unknown>; args_digest: string; idempotency_key: string;
      consumed_at: Date | null; expires_at: Date;
    }>(
      `SELECT id::text, tool, args, args_digest, idempotency_key, consumed_at, expires_at
         FROM helpdesk.pending_action WHERE id = $1 AND employee_id = $2`,
      [input.actionId, identity.employeeId],
    );
    return found.rows[0];
  });

  if (!row) throw new ActionError('not_found', 'That action does not exist for this account.');
  if (row.consumed_at) throw new ActionError('action_already_confirmed', 'That action has already been confirmed.');
  if (row.expires_at.getTime() <= Date.now()) throw new ActionError('action_expired', 'That confirmation has expired. Ask again to prepare a fresh one.');
  if (row.args_digest !== input.digest) {
    throw new ActionError('digest_mismatch', 'The confirmed details do not match the prepared action.');
  }

  const spec = toolByName(row.tool);
  if (!spec || spec.kind !== 'write') throw new ActionError('invalid_tool', 'That action is no longer available.');
  if (!spec.permissions.includes(identity.role)) throw new ActionError('forbidden', 'Your role does not allow this action.');

  const claimed = await withIdentity(deps.pools.write, identity, async client => {
    const result = await client.query(
      `UPDATE helpdesk.pending_action SET consumed_at = now(), consumed_session = $3
        WHERE id = $1 AND employee_id = $2 AND consumed_at IS NULL RETURNING id`,
      [input.actionId, identity.employeeId, input.sessionId],
    );
    return Boolean(result.rows[0]);
  });
  if (!claimed) throw new ActionError('action_already_confirmed', 'That action has already been confirmed.');

  const confirmation: WriteConfirmation = {
    token: mintConfirmation({
      sub: identity.employeeId,
      tool: spec.name,
      digest: row.args_digest,
      idem: row.idempotency_key,
      act: row.id,
      nonce: randomBytes(18).toString('base64url'),
    }, deps.confirmationSecret),
    idempotencyKey: row.idempotency_key,
  };

  try {
    const result = await execute(deps, identity, spec, row.args, confirmation);
    await withIdentity(deps.pools.write, identity, client =>
      client.query('UPDATE helpdesk.pending_action SET result = $2::jsonb WHERE id = $1', [row.id, JSON.stringify(result)]));
    return result;
  } catch (error) {
    // Release the claim: nothing was written, so the employee may try again with a new
    // confirmation. The idempotency key is unchanged, so a retry that races the first
    // attempt still cannot create a second row.
    await withIdentity(deps.pools.write, identity, client =>
      client.query('UPDATE helpdesk.pending_action SET consumed_at = NULL, consumed_session = NULL WHERE id = $1', [row.id]))
      .catch(() => undefined);
    throw error;
  }
}

async function execute(
  deps: ActionDeps,
  identity: Identity,
  spec: ToolSpec,
  args: Record<string, unknown>,
  confirmation: WriteConfirmation,
): Promise<Record<string, unknown>> {
  try {
    switch (spec.name) {
      case 'create_it_ticket':
        return { ...(await deps.tools.createTicket(identity, args as { subject: string; body: string; category: string }, confirmation)) };
      case 'submit_leave_request':
        return { ...(await deps.tools.submitLeave(identity, args as { leaveType: string; startDate: string; endDate: string }, confirmation)) };
      case 'cancel_leave_request':
        return { ...(await deps.tools.cancelLeave(identity, args as { requestId: string }, confirmation)) };
      default:
        throw new ActionError('invalid_tool', 'That action is not implemented.');
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    const details = (error as { details?: Record<string, unknown> }).details;
    if (code === 'rule_violation') throw new ActionError('rule_violation', (error as Error).message, details);
    if (code === 'conflict') throw new ActionError('conflict', (error as Error).message, details);
    if (code === 'not_found') throw new ActionError('not_found', (error as Error).message, details);
    if (code === 'forbidden') throw new ActionError('forbidden', (error as Error).message, details);
    throw new ActionError('unavailable', 'The action could not be completed right now.');
  }
}

/**
 * Builds the human-readable summary and the structured preview for a proposal, and runs the
 * deterministic rules. A rule refusal happens here, before the user is asked to confirm
 * something that cannot succeed.
 */
async function describe(deps: ActionDeps, identity: Identity, spec: ToolSpec, args: Record<string, unknown>): Promise<Proposal> {
  if (spec.name === 'create_it_ticket') {
    const today = new Date(`${toIsoDate(new Date())}T00:00:00.000Z`);
    const rules = await loadRuleBook(deps.pools.read, today);
    const category = evaluateTicketCategory(rules, String(args.category));
    if (!category.allowed) throw ruleRefusal(category.violations, category.rule);
    return {
      summary: `Raise an IT ticket (${String(args.category)}): "${String(args.subject)}"`,
      preview: { subject: args.subject, body: args.body, category: args.category },
    };
  }

  if (spec.name === 'submit_leave_request') {
    const start = parseIsoDate(String(args.startDate));
    const end = parseIsoDate(String(args.endDate));
    if (!start || !end) throw new ActionError('invalid_input', 'Both dates must be real dates as YYYY-MM-DD.');
    if (end.getTime() < start.getTime()) throw new ActionError('rule_violation', 'The end date cannot be before the start date.', { violations: [{ code: 'invalid_range', message: 'The end date cannot be before the start date.' }] });

    const today = new Date(`${toIsoDate(new Date())}T00:00:00.000Z`);
    const { holidays, rules, balance } = await withIdentity(deps.pools.read, identity, async client => ({
      holidays: await loadHolidays(client),
      rules: await loadRuleBook(client, today),
      balance: (await client.query<{ annual_days_left: number }>(
        'SELECT annual_days_left::float8 AS annual_days_left FROM helpdesk.v_my_leave WHERE employee_id = $1',
        [identity.employeeId])).rows[0]?.annual_days_left ?? 0,
    }));

    const days = workingDays(start, end, holidays);
    const evaluation = evaluateLeaveRequest(rules, {
      leaveType: args.leaveType as 'annual' | 'sick' | 'unpaid' | 'compassionate',
      start, end, today, workingDays: days, annualDaysLeft: balance, holidays,
    });
    if (!evaluation.allowed) throw ruleRefusal(evaluation.violations, evaluation.rule);

    const approval = evaluation.computed.requiresManagerApproval ? ' Manager approval required.' : '';
    const type = String(args.leaveType);
    return {
      summary: `${type.charAt(0).toUpperCase()}${type.slice(1)} leave, ${toIsoDate(start)} to ${toIsoDate(end)} (${days} working day${days === 1 ? '' : 's'}).${approval}`,
      preview: {
        leaveType: args.leaveType, startDate: toIsoDate(start), endDate: toIsoDate(end), workingDays: days,
        annualDaysLeft: evaluation.computed.annualDaysLeft, annualDaysAfter: evaluation.computed.annualDaysAfter,
        requirements: evaluation.requirements,
      },
    };
  }

  if (spec.name === 'cancel_leave_request') {
    const row = await withIdentity(deps.pools.read, identity, async client =>
      (await client.query<{ id: string; leave_type: string; start_date: string; end_date: string; days: number; status: string }>(
        `SELECT id::text, leave_type, start_date::text, end_date::text, days::float8, status
           FROM helpdesk.v_my_leave_history WHERE id = $1 AND employee_id = $2`,
        [args.requestId, identity.employeeId])).rows[0]);
    if (!row) throw new ActionError('not_found', 'No leave request with that id belongs to this account.');
    if (row.status !== 'pending') throw new ActionError('conflict', `That request is ${row.status} and can no longer be cancelled.`, { status: row.status });
    return {
      summary: `Cancel the ${row.leave_type} leave request from ${row.start_date} to ${row.end_date} (${row.days} working days).`,
      preview: { requestId: row.id, leaveType: row.leave_type, startDate: row.start_date, endDate: row.end_date, days: row.days, status: row.status },
    };
  }

  throw new ActionError('invalid_tool', 'That action is not implemented.');
}

function ruleRefusal(violations: Violation[], rule: { key: string; version: number; effectiveFrom: string }): ActionError {
  return new ActionError('rule_violation', violations[0]?.message ?? 'The rules refuse this request.', { violations, rule });
}

/** Reads a prepared action, so a page can render it again after a reload. */
export async function getAction(deps: ActionDeps, identity: Identity, actionId: string): Promise<ActionPreview | null> {
  const row = await withIdentity(deps.pools.read, identity, async client =>
    (await client.query<{ id: string; tool: string; args_digest: string; summary: string; preview: Record<string, unknown>; expires_at: Date; consumed_at: Date | null }>(
      `SELECT id::text, tool, args_digest, summary, preview, expires_at, consumed_at
         FROM helpdesk.pending_action WHERE id = $1 AND employee_id = $2`,
      [actionId, identity.employeeId])).rows[0]);
  if (!row) return null;
  return {
    id: row.id, tool: row.tool, summary: row.summary, preview: row.preview,
    digest: row.args_digest, expiresAt: row.expires_at.toISOString(), requiresConfirmation: true,
  };
}

export type { Pool };
