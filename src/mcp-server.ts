import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Pool } from 'pg';
import { z } from 'zod';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw Error('DATABASE_URL is required for the MCP server');
const pool = new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 3000, query_timeout: 2500 });
pool.on('error', () => console.error('MCP database connection failed'));
const server = new McpServer({ name: 'policydesk-employee', version: '1.0.0' });
server.registerTool('get_own_annual_leave', {
  title: 'Get own annual leave balance',
  description: 'Returns annual leave balance and snapshot date for the fixed synthetic demo principal only.',
  inputSchema: { employeeId: z.literal('E102') },
  outputSchema: { annualDaysLeft: z.number().int().nonnegative(), asOf: z.iso.date() },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, async ({ employeeId }) => {
  try {
    // A fixed query, a bound parameter, a projected view and a read-only role.
    // MCP protocol clients cannot run SQL or switch to another employee.
    const result = await pool.query<{ annual_days_left: number; as_of: string }>(
      'SELECT annual_days_left, as_of::text AS as_of FROM helpdesk.demo_self_leave WHERE employee_id = $1',
      [employeeId],
    );
    const row = result.rows[0];
    if (!row) return { isError: true, content: [{ type: 'text', text: 'Leave snapshot unavailable.' }] };
    return { content: [{ type: 'text', text: 'Demo leave snapshot returned.' }], structuredContent: {
      annualDaysLeft: row.annual_days_left, asOf: row.as_of,
    } };
  } catch {
    return { isError: true, content: [{ type: 'text', text: 'Leave service unavailable.' }] };
  }
});

await server.connect(new StdioServerTransport());
// Stdout carries JSON-RPC only. Errors go to stderr without user or row data.
process.stdin.on('end', () => { void pool.end(); });
