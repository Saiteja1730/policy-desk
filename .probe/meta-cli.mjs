import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const c = new Client({ name: 'probe-client', version: '1.0.0' });
await c.connect(new StdioClientTransport({ command: process.execPath, args: ['/home/sandbox/policy-desk/.probe/meta-srv.mjs'], stderr: 'inherit' }));
const r = await c.callTool({ name: 'probe', arguments: {}, _meta: { identityAssertion: 'abc.def' } });
console.log('structured:', JSON.stringify(r.structuredContent));
await c.close();
