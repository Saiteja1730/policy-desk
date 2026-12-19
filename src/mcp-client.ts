import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { demoEmployee } from './guardrails.js';
import type { LeaveBalance } from './types.js';

const schema = z.object({ annualDaysLeft: z.number().int().nonnegative(), asOf: z.iso.date() }).strict();
export async function connectLeaveTool(databaseUrl: string) {
  const client = new Client({ name: 'policydesk', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('./mcp-server.js', import.meta.url))],
    env: { DATABASE_URL: databaseUrl }, // Do not pass the model or voice API key into the child.
    stderr: 'inherit',
  });
  await client.connect(transport);
  const lookup = async (): Promise<LeaveBalance> => {
    const result = await client.callTool({ name: 'get_own_annual_leave', arguments: { employeeId: demoEmployee } }, undefined, { timeout: 4000 });
    if (result.isError) throw Error('MCP leave lookup failed');
    return schema.parse(result.structuredContent);
  };
  return { lookup, close: () => client.close() };
}
