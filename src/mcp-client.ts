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
// was handed, puts it in the request metadata, and sends no employee identifier in the
// tool arguments. The child process receives only what it needs: the read-only database URL
// and the assertion secret. It never sees the session secret, the model key or the auth
// database URL.

const leaveSchema = z.object({
  annualEntitlement: z.number(), annualUsed: z.number(), annualDaysLeft: z.number(), asOf: z.iso.date(),
}).strict();

const profileSchema = z.object({
  employeeId: z.string(), fullName: z.string(), jobTitle: z.string(),
  department: z.string(), workEmail: z.string(), role: z.string(),
}).strict();

const ticketsSchema = z.object({
  tickets: z.array(z.object({ id: z.string(), subject: z.string(), category: z.string(), status: z.string(), createdAt: z.string() }).strict()),
}).strict();

const holidaysSchema = z.object({
  holidays: z.array(z.object({ date: z.string(), name: z.string(), region: z.string() }).strict()),
}).strict();

export type Profile = z.infer<typeof profileSchema>;
export type Ticket = z.infer<typeof ticketsSchema>['tickets'][number];
export type Holiday = z.infer<typeof holidaysSchema>['holidays'][number];

export type ToolOutcome = { tool: string; ok: boolean; ms: number };
export type McpTools = {
  leaveBalance(identity: Identity): Promise<LeaveBalance>;
  profile(identity: Identity): Promise<Profile>;
  tickets(identity: Identity): Promise<Ticket[]>;
  holidays(identity: Identity, region?: 'IN'): Promise<Holiday[]>;
  close(): Promise<void>;
};

type CallToolParams = Parameters<Client['callTool']>[0];

export async function connectTools(options: { databaseReadUrl: string; assertionSecret: string }): Promise<McpTools> {
  const client = new Client({ name: 'securedesk-backend', version: '2.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-server.js', import.meta.url))],
    env: {
      DATABASE_READ_URL: options.databaseReadUrl,
      MCP_ASSERTION_SECRET: options.assertionSecret,
      NODE_ENV: process.env.NODE_ENV ?? 'development',
    },
    stderr: 'inherit',
  });
  await client.connect(transport);

  const call = async (identity: Identity, name: string, args: Record<string, unknown>, schema: z.ZodTypeAny): Promise<unknown> => {
    const assertion = mintAssertion({ ...identity, jti: randomUUID() }, options.assertionSecret);
    // `_meta` is the MCP extension point for request-scoped metadata. The SDK's TypeScript
    // type lists only the fields it knows about, so the object is widened deliberately.
    const params = { name, arguments: args, _meta: { identityAssertion: assertion } } as unknown as CallToolParams;
    const result = await client.callTool(params, undefined, { timeout: 5000 });
    if (result.isError) throw new ToolCallError(name, 'tool returned an error');
    const parsed = schema.safeParse(result.structuredContent);
    if (!parsed.success) throw new ToolCallError(name, 'tool returned an unexpected shape');
    return parsed.data;
  };

  return {
    async leaveBalance(identity) {
      const data = leaveSchema.parse(await call(identity, 'get_my_leave_balance', {}, leaveSchema));
      return { annualDaysLeft: data.annualDaysLeft, asOf: data.asOf, annualEntitlement: data.annualEntitlement, annualUsed: data.annualUsed };
    },
    async profile(identity) {
      return profileSchema.parse(await call(identity, 'get_my_employee_profile', {}, profileSchema));
    },
    async tickets(identity) {
      return ticketsSchema.parse(await call(identity, 'get_my_it_tickets', {}, ticketsSchema)).tickets;
    },
    async holidays(identity, region = 'IN') {
      return holidaysSchema.parse(await call(identity, 'get_company_holidays', { region }, holidaysSchema)).holidays;
    },
    close: () => client.close(),
  };
}

export class ToolCallError extends Error {
  constructor(readonly tool: string, message: string) { super(`${tool}: ${message}`); this.name = 'ToolCallError'; }
}
