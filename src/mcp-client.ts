import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { mintAssertion } from './auth/assertion.js';
import type { Identity } from './db/roles.js';
import type { LeaveBalance } from './types.js';

// The client half of the MCP link.
//
// Each call mints a fresh, single-purpose identity assertion from the session identity it
// was handed, puts it in the request metadata, and sends no employee identifier in the tool
// arguments. For a write it also carries the confirmation token the backend minted after the
// user confirmed the exact operation. The child process receives only what it needs: the
// two database URLs and the assertion secret. It never sees the session secret, the model
// key or the auth database URL.

const profileSchema = z.object({
  employeeId: z.string(), fullName: z.string(), jobTitle: z.string(),
  department: z.string(), workEmail: z.string(), role: z.string(),
}).strict();

const leaveSchema = z.object({
  annualEntitlement: z.number(), annualUsed: z.number(), annualDaysLeft: z.number(), asOf: z.iso.date(),
}).strict();

const leaveHistorySchema = z.object({
  requests: z.array(z.object({
    id: z.string(), leaveType: z.string(), startDate: z.string(), endDate: z.string(),
    days: z.number(), status: z.string(), createdAt: z.string(),
  }).strict()),
  returned: z.number(),
}).strict();

const payslipsSchema = z.object({
  payslips: z.array(z.object({
    period: z.string(), grossInr: z.number(), deductionsInr: z.number(), netInr: z.number(), issuedOn: z.string(),
  }).strict()),
  returned: z.number(),
}).strict();

const ticketSchema = z.object({
  id: z.string(), subject: z.string(), category: z.string(), status: z.string(), createdAt: z.string(),
}).strict();

const ticketsSchema = z.object({ tickets: z.array(ticketSchema), returned: z.number() }).strict();

const holidaysSchema = z.object({
  holidays: z.array(z.object({ date: z.string(), name: z.string(), region: z.string() }).strict()),
}).strict();

const createdTicketSchema = z.object({
  ticketId: z.string(), subject: z.string(), category: z.string(), status: z.string(),
  createdAt: z.string(), duplicate: z.boolean(),
}).strict();

const createdLeaveSchema = z.object({
  requestId: z.string(), leaveType: z.string(), startDate: z.string(), endDate: z.string(),
  days: z.number(), status: z.string(), requiresApproval: z.boolean(), duplicate: z.boolean(),
}).strict();

const cancelledLeaveSchema = z.object({
  requestId: z.string(), status: z.string(), cancelledAt: z.string(),
}).strict();

export type Profile = z.infer<typeof profileSchema>;
export type Ticket = z.infer<typeof ticketSchema>;
export type Holiday = z.infer<typeof holidaysSchema>['holidays'][number];
export type LeaveHistoryItem = z.infer<typeof leaveHistorySchema>['requests'][number];
export type Payslip = z.infer<typeof payslipsSchema>['payslips'][number];
export type CreatedTicket = z.infer<typeof createdTicketSchema>;
export type CreatedLeave = z.infer<typeof createdLeaveSchema>;
export type CancelledLeave = z.infer<typeof cancelledLeaveSchema>;

/** The confirmation the backend mints after a user confirms a prepared action. */
export type WriteConfirmation = { token: string; idempotencyKey: string };

export type McpTools = {
  profile(identity: Identity): Promise<Profile>;
  leaveBalance(identity: Identity): Promise<LeaveBalance>;
  leaveHistory(identity: Identity): Promise<LeaveHistoryItem[]>;
  payslips(identity: Identity): Promise<Payslip[]>;
  tickets(identity: Identity): Promise<Ticket[]>;
  ticketStatus(identity: Identity, ticketId: string): Promise<Ticket>;
  holidays(identity: Identity, region?: 'IN'): Promise<Holiday[]>;
  createTicket(identity: Identity, args: { subject: string; body: string; category: string }, confirmation: WriteConfirmation): Promise<CreatedTicket>;
  submitLeave(identity: Identity, args: { leaveType: string; startDate: string; endDate: string }, confirmation: WriteConfirmation): Promise<CreatedLeave>;
  cancelLeave(identity: Identity, args: { requestId: string }, confirmation: WriteConfirmation): Promise<CancelledLeave>;
  callTool(identity: Identity, name: string, args: Record<string, unknown>, confirmation?: WriteConfirmation): Promise<Record<string, unknown>>;
  /** Is the child process still answering? Used by /readyz, not by any request path. */
  probe(): Promise<boolean>;
  close(): Promise<void>;
};

type CallToolParams = Parameters<Client['callTool']>[0];

export async function connectTools(options: {
  databaseReadUrl: string;
  databaseWriteUrl?: string;
  assertionSecret: string;
}): Promise<McpTools> {
  const client = new Client({ name: 'securedesk-backend', version: '3.0.0' });
  const env: Record<string, string> = {
    DATABASE_READ_URL: options.databaseReadUrl,
    MCP_ASSERTION_SECRET: options.assertionSecret,
    NODE_ENV: process.env.NODE_ENV ?? 'development',
  };
  if (options.databaseWriteUrl) env.DATABASE_WRITE_URL = options.databaseWriteUrl;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-server.js', import.meta.url))],
    env,
    stderr: 'inherit',
  });
  await client.connect(transport);

  const call = async (
    identity: Identity,
    name: string,
    args: Record<string, unknown>,
    confirmation?: WriteConfirmation,
    schema?: z.ZodTypeAny,
  ): Promise<Record<string, unknown>> => {
    const assertion = mintAssertion({ ...identity, jti: randomUUID() }, options.assertionSecret);
    const meta: Record<string, unknown> = { identityAssertion: assertion };
    if (confirmation) meta.confirmation = confirmation.token;
    // `_meta` is the MCP extension point for request-scoped metadata. The SDK's TypeScript
    // type lists only the fields it knows about, so the object is widened deliberately.
    const params = { name, arguments: args, _meta: meta } as unknown as CallToolParams;
    const result = await client.callTool(params, undefined, { timeout: 8000 });
    if (result.isError) throw parseToolError(name, result.content);
    const body = (result.structuredContent ?? {}) as Record<string, unknown>;
    if (schema) {
      const parsed = schema.safeParse(body);
      if (!parsed.success) throw new ToolCallError(name, 'unavailable', 'tool returned an unexpected shape');
      return parsed.data as Record<string, unknown>;
    }
    return body;
  };

  return {
    async profile(identity) {
      return profileSchema.parse(await call(identity, 'get_my_employee_profile', {}, undefined, profileSchema));
    },
    async leaveBalance(identity) {
      const data = leaveSchema.parse(await call(identity, 'get_my_leave_balance', {}, undefined, leaveSchema));
      return { annualDaysLeft: data.annualDaysLeft, asOf: data.asOf, annualEntitlement: data.annualEntitlement, annualUsed: data.annualUsed };
    },
    async leaveHistory(identity) {
      return leaveHistorySchema.parse(await call(identity, 'get_my_leave_history', {}, undefined, leaveHistorySchema)).requests;
    },
    async payslips(identity) {
      return payslipsSchema.parse(await call(identity, 'get_my_payslip_summary', {}, undefined, payslipsSchema)).payslips;
    },
    async tickets(identity) {
      return ticketsSchema.parse(await call(identity, 'get_my_it_tickets', {}, undefined, ticketsSchema)).tickets;
    },
    async ticketStatus(identity, ticketId) {
      return ticketSchema.parse(await call(identity, 'get_my_ticket_status', { ticketId }, undefined, ticketSchema));
    },
    async holidays(identity, region = 'IN') {
      return holidaysSchema.parse(await call(identity, 'get_company_holidays', { region }, undefined, holidaysSchema)).holidays;
    },
    async createTicket(identity, args, confirmation) {
      return createdTicketSchema.parse(await call(identity, 'create_it_ticket', args, confirmation, createdTicketSchema));
    },
    async submitLeave(identity, args, confirmation) {
      return createdLeaveSchema.parse(await call(identity, 'submit_leave_request', args, confirmation, createdLeaveSchema));
    },
    async cancelLeave(identity, args, confirmation) {
      return cancelledLeaveSchema.parse(await call(identity, 'cancel_leave_request', args, confirmation, cancelledLeaveSchema));
    },
    callTool(identity, name, args, confirmation) {
      return call(identity, name, args, confirmation);
    },
    // A round trip to the child process. Deliberately cheap and side-effect free: a readiness
    // check must not read anybody's record.
    async probe() {
      try {
        await client.listTools();
        return true;
      } catch { return false; }
    },
    close: () => client.close(),
  };
}

export class ToolCallError extends Error {
  constructor(
    readonly tool: string,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(`${tool}: ${message}`);
    this.name = 'ToolCallError';
  }
}

/** Reads the tool's declared error contract out of its error content. */
function parseToolError(tool: string, content: unknown): ToolCallError {
  const first = Array.isArray(content) ? content[0] : undefined;
  const text = (first as { text?: unknown } | undefined)?.text;
  if (typeof text === 'string') {
    try {
      const parsed = JSON.parse(text) as { error?: { code?: string; message?: string; details?: Record<string, unknown> } };
      if (parsed.error?.code) {
        return new ToolCallError(tool, parsed.error.code, parsed.error.message ?? 'tool refused the call', parsed.error.details);
      }
    } catch { /* fall through to the generic error */ }
  }
  return new ToolCallError(tool, 'unavailable', 'tool returned an error');
}
