import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AssertionError, verifyAssertion } from './auth/assertion.js';
import { identitySchema, type Identity } from './db/roles.js';
import { makePool, withIdentity } from './db/pool.js';

// The MCP tool server. It runs as its own process, holds its own read-only database
// connection pool, and enforces authorization itself.
//
// Two rules shape this file:
//   1. No tool schema has an identity field. There is nothing for a prompt, a model or a
//      crafted argument to fill in. Identity arrives in the request `_meta` as a signed,
//      short-lived assertion minted by the backend from a validated session, and it is
//      verified here before any query runs.
//   2. Every query runs inside a transaction whose row-level-security context is the
//      asserted identity, through a role that is read-only, owns nothing and cannot bypass
//      RLS. The explicit `WHERE employee_id = $1` is a second lock on the same door.

const readUrl = process.env.DATABASE_READ_URL?.trim() ?? '';
const secret = process.env.MCP_ASSERTION_SECRET?.trim() ?? '';
if (!readUrl) { console.error('MCP server: DATABASE_READ_URL is required'); process.exit(1); }
if (secret.length < 32) { console.error('MCP server: MCP_ASSERTION_SECRET is required'); process.exit(1); }

const pool = makePool(readUrl, 2);
const server = new McpServer({ name: 'securedesk-tools', version: '2.0.0' });

const log = (event: string, detail: Record<string, string | number | boolean> = {}): void => {
  // stderr only: stdout carries JSON-RPC. No row data, no tokens, no personal information.
  console.error(JSON.stringify({ level: 'info', service: 'mcp', event, ...detail }));
};

const deny = (message: string) => ({ isError: true as const, content: [{ type: 'text' as const, text: message }] });

/** Verifies the assertion in the request metadata and returns the caller's identity. */
function callerIdentity(meta: unknown): Identity {
  const raw = (meta as { identityAssertion?: unknown } | undefined)?.identityAssertion;
  const claims = verifyAssertion(raw, secret);
  return identitySchema.parse({ employeeId: claims.sub, role: claims.role, sessionId: claims.sid });
}

async function withCaller<T>(meta: unknown, tool: string, fn: (identity: Identity, run: <R>(work: (client: import('pg').PoolClient) => Promise<R>) => Promise<R>) => Promise<T>) {
  let identity: Identity;
  try {
    identity = callerIdentity(meta);
  } catch (error) {
    log('tool_denied', { tool, reason: error instanceof AssertionError ? error.message : 'identity assertion rejected' });
    return deny('This tool requires an authenticated session.');
  }
  try {
    return await withIdentity(pool, identity, client => fn(identity, work => work(client)));
  } catch {
    log('tool_failed', { tool, employee: identity.employeeId });
    return deny('The tool could not complete the request.');
  }
}

const leaveOutput = z.object({
  annualEntitlement: z.number(),
  annualUsed: z.number(),
  annualDaysLeft: z.number(),
  asOf: z.iso.date(),
}).strict();

server.registerTool('get_my_leave_balance', {
  title: 'Get my annual leave balance',
  description: 'Returns the annual leave entitlement, days used and days remaining for the authenticated employee only. Takes no arguments: the employee is the caller of the current authenticated session.',
  inputSchema: {},
  outputSchema: leaveOutput.shape,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
}, async (_args, extra) => withCaller(extra._meta, 'get_my_leave_balance', async (identity, run) => {
  const result = await run(client => client.query<{ annual_entitlement: number; annual_used: number; annual_days_left: number; as_of: string }>(
    `SELECT annual_entitlement::float8 AS annual_entitlement,
            annual_used::float8      AS annual_used,
            annual_days_left::float8 AS annual_days_left,
            as_of::text              AS as_of
     FROM helpdesk.v_my_leave WHERE employee_id = $1`,
    [identity.employeeId],
  ));
  const row = result.rows[0];
  if (!row) return deny('No leave record is available for this account.');
  return { content: [{ type: 'text' as const, text: 'Leave balance returned.' }], structuredContent: {
    annualEntitlement: row.annual_entitlement, annualUsed: row.annual_used,
    annualDaysLeft: row.annual_days_left, asOf: row.as_of,
  } };
}));

const profileOutput = z.object({
  employeeId: z.string(), fullName: z.string(), jobTitle: z.string(),
  department: z.string(), workEmail: z.string(), role: z.string(),
}).strict();

server.registerTool('get_my_employee_profile', {
  title: 'Get my employee profile',
  description: 'Returns the authenticated employee\'s own profile: name, job title, department, work email and role. Takes no arguments.',
  inputSchema: {},
  outputSchema: profileOutput.shape,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
}, async (_args, extra) => withCaller(extra._meta, 'get_my_employee_profile', async (identity, run) => {
  const result = await run(client => client.query<{ employee_id: string; full_name: string; job_title: string; department: string; work_email: string; role: string }>(
    `SELECT employee_id, full_name, job_title, department, work_email, role
     FROM helpdesk.v_my_profile WHERE employee_id = $1`,
    [identity.employeeId],
  ));
  const row = result.rows[0];
  if (!row) return deny('No profile is available for this account.');
  return { content: [{ type: 'text' as const, text: 'Profile returned.' }], structuredContent: {
    employeeId: row.employee_id, fullName: row.full_name, jobTitle: row.job_title,
    department: row.department, workEmail: row.work_email, role: row.role,
  } };
}));

const ticketsOutput = z.object({
  tickets: z.array(z.object({
    id: z.string(), subject: z.string(), category: z.string(), status: z.string(), createdAt: z.string(),
  }).strict()),
}).strict();

server.registerTool('get_my_it_tickets', {
  title: 'Get my IT tickets',
  description: 'Lists IT support tickets raised by the authenticated employee. Takes no arguments.',
  inputSchema: {},
  outputSchema: ticketsOutput.shape,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
}, async (_args, extra) => withCaller(extra._meta, 'get_my_it_tickets', async (identity, run) => {
  const result = await run(client => client.query<{ id: string; subject: string; category: string; status: string; created_at: Date }>(
    `SELECT id::text, subject, category, status, created_at
     FROM helpdesk.v_my_tickets WHERE employee_id = $1 ORDER BY created_at DESC LIMIT 25`,
    [identity.employeeId],
  ));
  return { content: [{ type: 'text' as const, text: `${result.rowCount ?? 0} ticket(s) returned.` }], structuredContent: {
    tickets: result.rows.map(row => ({ id: row.id, subject: row.subject, category: row.category, status: row.status, createdAt: row.created_at.toISOString() })),
  } };
}));

const holidaysOutput = z.object({
  holidays: z.array(z.object({ date: z.string(), name: z.string(), region: z.string() }).strict()),
}).strict();

server.registerTool('get_company_holidays', {
  title: 'Get company holidays',
  description: 'Lists company holidays for a region. Contains no employee data; a valid session is still required.',
  inputSchema: { region: z.enum(['IN']).default('IN') },
  outputSchema: holidaysOutput.shape,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
}, async (args, extra) => withCaller(extra._meta, 'get_company_holidays', async (_identity, run) => {
  const result = await run(client => client.query<{ holiday_date: string; name: string; region: string }>(
    'SELECT holiday_date::text, name, region FROM helpdesk.v_company_holidays WHERE region = $1 ORDER BY holiday_date',
    [args.region],
  ));
  return { content: [{ type: 'text' as const, text: `${result.rowCount ?? 0} holiday(s) returned.` }], structuredContent: {
    holidays: result.rows.map(row => ({ date: row.holiday_date, name: row.name, region: row.region })),
  } };
}));

await server.connect(new StdioServerTransport());
log('ready', { tools: 4 });
process.stdin.on('end', () => { void pool.end(); });
