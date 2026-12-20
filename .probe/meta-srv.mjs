import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
const server = new McpServer({ name: 'meta-probe', version: '1.0.0' });
server.registerTool('probe', { title: 'probe', description: 'probe', inputSchema: {}, outputSchema: { seen: z.string() } },
  async (_args, extra) => ({ content: [{ type: 'text', text: 'ok' }], structuredContent: { seen: JSON.stringify(extra._meta ?? null) } }));
await server.connect(new StdioServerTransport());
