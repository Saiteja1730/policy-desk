import { z } from 'zod';
import { ROLES, type Role } from '../db/roles.js';

// The tool catalogue: one declarative description per MCP tool, and the single source of
// truth for its schema, permissions, database operations, error contract and audit
// requirements. The server builds its registrations from this list, the backend validates a
// write proposal against the same schema, and docs/phase3-tool-catalogue.md is generated
// from it - so a tool cannot drift away from its documentation.
//
// Rules that hold for every entry:
//   * No input schema has an identity, employee, role or session field. Identity arrives
//     only in the signed assertion in request metadata, so there is nothing for a prompt or
//     a crafted argument to fill in.
//   * Read tools are read-only at the database role level as well: they run on a connection
//     whose role has no write privilege anywhere.
//   * Write tools require a confirmation token bound to the exact validated arguments, and
//     carry a server-issued idempotency key so a retry cannot duplicate the effect.

export type ToolKind = 'read' | 'write';

export type ToolSpec = {
  name: string;
  title: string;
  description: string;
  kind: ToolKind;
  /** Roles allowed to call it. The server checks this against the signed assertion. */
  permissions: Role[];
  inputShape: Record<string, z.ZodTypeAny>;
  outputShape: Record<string, z.ZodTypeAny>;
  database: { role: 'read' | 'write'; operations: string[] };
  errors: { code: string; when: string }[];
  audit: { events: string[]; fields: string[] };
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
};

const ALL_ROLES: Role[] = [...ROLES];
/** The auditor role is deliberately read-only: a compliance reviewer does not raise leave. */
const WRITE_ROLES: Role[] = ['employee', 'hr_admin', 'it_admin'];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected a date as YYYY-MM-DD');

const COMMON_READ_ERRORS = [
  { code: 'unauthenticated', when: 'the request carries no valid identity assertion' },
  { code: 'forbidden', when: 'the asserted role is not permitted to call this tool' },
  { code: 'invalid_input', when: 'the arguments do not match the strict input schema' },
  { code: 'not_found', when: 'no record matches, including when it belongs to another employee' },
  { code: 'unavailable', when: 'the database is unreachable or the query fails' },
];

const WRITE_ERRORS = [
  ...COMMON_READ_ERRORS,
  { code: 'confirmation_required', when: 'a write tool is called without a confirmation token' },
  { code: 'confirmation_invalid', when: 'the token is expired, mis-signed, or bound to different arguments, another tool or another employee' },
  { code: 'confirmation_replayed', when: 'the token nonce has already been used' },
  { code: 'rule_violation', when: 'a deterministic business rule refuses the operation' },
  { code: 'conflict', when: 'an idempotency key was reused for a different operation, or the record is no longer in a state that allows the change' },
];

export const TOOL_CATALOGUE: ToolSpec[] = [
  {
    name: 'get_my_employee_profile',
    title: 'Get my employee profile',
    description: 'Returns the authenticated employee\'s own profile: employee id, name, job title, department, work email and role. Takes no arguments; the employee is always the caller of the current session.',
    kind: 'read',
    permissions: ALL_ROLES,
    inputShape: {},
    outputShape: {
      employeeId: z.string(), fullName: z.string(), jobTitle: z.string(),
      department: z.string(), workEmail: z.string(), role: z.string(),
    },
    database: { role: 'read', operations: ['SELECT helpdesk.v_my_profile WHERE employee_id = current employee'] },
    errors: [...COMMON_READ_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'outcome', 'code', 'duration_ms'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_my_leave_balance',
    title: 'Get my annual leave balance',
    description: 'Returns annual leave entitlement, days used, days remaining and the date the balance was taken, for the authenticated employee only. Takes no arguments.',
    kind: 'read',
    permissions: ALL_ROLES,
    inputShape: {},
    outputShape: { annualEntitlement: z.number(), annualUsed: z.number(), annualDaysLeft: z.number(), asOf: z.iso.date() },
    database: { role: 'read', operations: ['SELECT helpdesk.v_my_leave WHERE employee_id = current employee'] },
    errors: [...COMMON_READ_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'outcome', 'code', 'duration_ms'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_my_leave_history',
    title: 'Get my leave history',
    description: 'Lists the authenticated employee\'s own leave requests, newest first: type, dates, working days, status and when it was raised. Takes no arguments. Returns at most 50 requests.',
    kind: 'read',
    permissions: ALL_ROLES,
    inputShape: {},
    outputShape: {
      requests: z.array(z.object({
        id: z.string(), leaveType: z.string(), startDate: z.string(), endDate: z.string(),
        days: z.number(), status: z.string(), createdAt: z.string(),
      })),
      returned: z.number(),
    },
    database: { role: 'read', operations: ['SELECT helpdesk.v_my_leave_history WHERE employee_id = current employee LIMIT 50'] },
    errors: [...COMMON_READ_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'outcome', 'code', 'duration_ms'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_my_payslip_summary',
    title: 'Get my payslip summary',
    description: 'Returns a summary of the authenticated employee\'s own payslips for the last twelve periods: period, gross, deductions and net in INR. Takes no arguments. Never returns bank details or identifiers.',
    kind: 'read',
    permissions: ALL_ROLES,
    inputShape: {},
    outputShape: {
      payslips: z.array(z.object({
        period: z.string(), grossInr: z.number(), deductionsInr: z.number(), netInr: z.number(), issuedOn: z.string(),
      })),
      returned: z.number(),
    },
    database: { role: 'read', operations: ['SELECT helpdesk.v_my_payslips WHERE employee_id = current employee ORDER BY period DESC LIMIT 12'] },
    errors: [...COMMON_READ_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'outcome', 'code', 'duration_ms'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_my_it_tickets',
    title: 'Get my IT tickets',
    description: 'Lists IT support tickets raised by the authenticated employee, newest first, with id, subject, category, status and creation time. Takes no arguments.',
    kind: 'read',
    permissions: ALL_ROLES,
    inputShape: {},
    outputShape: {
      tickets: z.array(z.object({
        id: z.string(), subject: z.string(), category: z.string(), status: z.string(), createdAt: z.string(),
      })),
      returned: z.number(),
    },
    database: { role: 'read', operations: ['SELECT helpdesk.v_my_tickets WHERE employee_id = current employee ORDER BY created_at DESC LIMIT 25'] },
    errors: [...COMMON_READ_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'outcome', 'code', 'duration_ms'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_my_ticket_status',
    title: 'Get the status of one of my IT tickets',
    description: 'Returns the status of a single IT ticket by id. Only a ticket raised by the authenticated employee can be read; another employee\'s ticket id returns not_found, exactly as an unknown id does.',
    kind: 'read',
    permissions: ALL_ROLES,
    inputShape: { ticketId: z.uuid() },
    outputShape: {
      ticketId: z.string(), subject: z.string(), category: z.string(), status: z.string(), createdAt: z.string(),
    },
    database: { role: 'read', operations: ['SELECT helpdesk.v_my_tickets WHERE id = $1 AND employee_id = current employee'] },
    errors: [...COMMON_READ_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'subject_id', 'outcome', 'code', 'duration_ms'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_company_holidays',
    title: 'Get company holidays',
    description: 'Lists company holidays for a region. Contains no employee data; a valid session is still required.',
    kind: 'read',
    permissions: ALL_ROLES,
    inputShape: { region: z.enum(['IN']).default('IN') },
    outputShape: { holidays: z.array(z.object({ date: z.string(), name: z.string(), region: z.string() })) },
    database: { role: 'read', operations: ['SELECT helpdesk.v_company_holidays WHERE region = $1'] },
    errors: [...COMMON_READ_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'outcome', 'code', 'duration_ms'] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'create_it_ticket',
    title: 'Raise an IT support ticket',
    description: 'Creates an IT support ticket for the authenticated employee. The employee is never an argument. Requires a user confirmation bound to these exact arguments; the idempotency key comes from that confirmation, so a retry returns the original ticket instead of creating a second one.',
    kind: 'write',
    permissions: WRITE_ROLES,
    inputShape: {
      subject: z.string().trim().min(3).max(200),
      body: z.string().trim().min(1).max(4000),
      category: z.enum(['access', 'hardware', 'software', 'security', 'other']),
    },
    outputShape: {
      ticketId: z.string(), subject: z.string(), category: z.string(), status: z.string(),
      createdAt: z.string(), duplicate: z.boolean(),
    },
    database: {
      role: 'write',
      operations: ['INSERT helpdesk.it_ticket (employee_id from identity, idempotency_key from confirmation) ON CONFLICT (employee_id, idempotency_key) DO NOTHING'],
    },
    errors: [...WRITE_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'subject_id', 'outcome', 'code', 'duration_ms', 'duplicate'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'submit_leave_request',
    title: 'Submit a leave request',
    description: 'Submits a leave request for the authenticated employee. Working days are computed by the server from the dates and the company holiday calendar; a caller cannot supply a day count. Refused when the deterministic rules say no (balance, notice period, backdating, maximum length). Requires a user confirmation bound to these exact arguments; a retry returns the original request.',
    kind: 'write',
    permissions: WRITE_ROLES,
    inputShape: {
      leaveType: z.enum(['annual', 'sick', 'unpaid', 'compassionate']),
      startDate: isoDate,
      endDate: isoDate,
    },
    outputShape: {
      requestId: z.string(), leaveType: z.string(), startDate: z.string(), endDate: z.string(),
      days: z.number(), status: z.string(), requiresApproval: z.boolean(), duplicate: z.boolean(),
    },
    database: {
      role: 'write',
      operations: [
        'SELECT helpdesk.v_my_leave WHERE employee_id = current employee',
        'SELECT helpdesk.v_my_leave_history WHERE employee_id = current employee (overlap check)',
        'INSERT helpdesk.leave_request (employee_id from identity, idempotency_key from confirmation) ON CONFLICT (employee_id, idempotency_key) DO NOTHING',
      ],
    },
    errors: [...WRITE_ERRORS],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'subject_id', 'outcome', 'code', 'duration_ms', 'duplicate', 'working_days'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'cancel_leave_request',
    title: 'Cancel one of my pending leave requests',
    description: 'Cancels a pending leave request belonging to the authenticated employee. Only a pending request can be cancelled, and only the employee\'s own. Requires a user confirmation bound to this request id.',
    kind: 'write',
    permissions: WRITE_ROLES,
    inputShape: { requestId: z.uuid() },
    outputShape: { requestId: z.string(), status: z.string(), cancelledAt: z.string() },
    database: {
      role: 'write',
      operations: ['UPDATE helpdesk.leave_request SET status = \'cancelled\' WHERE id = $1 AND employee_id = current employee AND status = \'pending\''],
    },
    errors: [
      ...WRITE_ERRORS,
      { code: 'conflict', when: 'the request exists but is not pending (already cancelled, approved or rejected)' },
    ],
    audit: { events: ['tool_call'], fields: ['tool', 'employee_id', 'role', 'subject_id', 'outcome', 'code', 'duration_ms'] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
];

export const toolByName = (name: string): ToolSpec | undefined => TOOL_CATALOGUE.find(tool => tool.name === name);

export const WRITE_TOOLS = TOOL_CATALOGUE.filter(tool => tool.kind === 'write').map(tool => tool.name);
export const READ_TOOLS = TOOL_CATALOGUE.filter(tool => tool.kind === 'read').map(tool => tool.name);

/** The strict schema for a tool's arguments. Unknown keys are refused, not ignored. */
export const inputSchemaFor = (spec: ToolSpec): z.ZodObject<Record<string, z.ZodTypeAny>> =>
  z.object(spec.inputShape).strict();

export const outputSchemaFor = (spec: ToolSpec): z.ZodObject<Record<string, z.ZodTypeAny>> =>
  z.object(spec.outputShape).strict();
