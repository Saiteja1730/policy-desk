import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDatabase, type TestDatabase } from './helpers/db.js';
import { mintAssertion } from '../src/auth/assertion.js';
import type { Identity } from '../src/db/roles.js';

// The MCP server is tested as an independent process, the way a hostile caller would reach
// it: no application in front, no session, just the protocol. Every tool call has to carry a
// signed identity assertion, and nothing in the tool arguments can change who the caller is.

let db: TestDatabase;
let client: Client;

const SECRET = 'mcp-test-secret-0123456789abcdef0123456789';

before(async () => {
  db = await startDatabase();
  client = new Client({ name: 'mcp-isolation-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp-server.js', import.meta.url))],
    env: { DATABASE_READ_URL: db.urls.read, MCP_ASSERTION_SECRET: SECRET },
    stderr: 'ignore',
  }));
}, { timeout: 120_000 });

after(async () => {
  await client?.close().catch(() => undefined);
  await db?.stop();
});

const identity = (employeeId: string, role: Identity['role'] = 'employee'): Identity =>
  ({ employeeId, role, sessionId: `test-session-${employeeId}-0123456789` });

const assertion = (employeeId: string, options: { role?: Identity['role']; secret?: string; ttl?: number; at?: number } = {}) =>
  mintAssertion({ ...identity(employeeId, options.role), jti: randomUUID() }, options.secret ?? SECRET, options.ttl ?? 60, options.at);

const call = async (name: string, args: Record<string, unknown>, token?: string) =>
  client.callTool(
    { name, arguments: args, _meta: token ? { identityAssertion: token } : {} } as never,
    undefined,
    { timeout: 8000 },
  );

test('the tool surface carries no identity field', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_company_holidays', 'get_my_employee_profile', 'get_my_it_tickets', 'get_my_leave_balance']);
  for (const tool of tools) {
    const properties = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
    assert.ok(!properties.some(name => /employee|user|id$|who/i.test(name)), `${tool.name} must not accept an identity argument (found ${properties.join(',')})`);
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must stay read-only in this phase`);
  }
});

test('a call without an identity assertion is refused', async () => {
  const result = await call('get_my_leave_balance', {});
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
});

test('a forged or mis-signed assertion is refused', async () => {
  const valid = assertion('E102');
  const [prefix, payload, signature] = valid.split('.') as [string, string, string];

  const forgedPayload = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')), sub: 'E103' })).toString('base64url');
  for (const [label, token] of [
    ['payload swapped', `${prefix}.${forgedPayload}.${signature}`],
    ['signature replaced', `${prefix}.${payload}.${'A'.repeat(signature.length)}`],
    ['wrong signing key', assertion('E102', { secret: 'a-different-secret-0123456789abcdef0123456789' })],
    ['expired', assertion('E102', { ttl: 60, at: Date.now() - 600_000 })],
    ['garbage', 'not-a-token-but-long-enough-to-pass-the-length-check'],
  ] as const) {
    const result = await call('get_my_leave_balance', {}, token);
    assert.equal(result.isError, true, `${label} must be refused`);
    assert.equal(result.structuredContent, undefined, `${label} must return no data`);
  }
});

test('each assertion reads its own employee and nothing else', async () => {
  const rohan = await call('get_my_leave_balance', {}, assertion('E102'));
  assert.equal(rohan.isError, undefined);
  assert.deepEqual(rohan.structuredContent, { annualEntitlement: 18, annualUsed: 11, annualDaysLeft: 7, asOf: '2026-12-15' });

  const sneha = await call('get_my_leave_balance', {}, assertion('E103'));
  assert.deepEqual(sneha.structuredContent, { annualEntitlement: 18, annualUsed: 4, annualDaysLeft: 14, asOf: '2026-12-15' });

  const profile = await call('get_my_employee_profile', {}, assertion('E102'));
  assert.equal((profile.structuredContent as { fullName: string }).fullName, 'Rohan Mehta');

  const tickets = await call('get_my_it_tickets', {}, assertion('E102'));
  assert.equal((tickets.structuredContent as { tickets: unknown[] }).tickets.length, 1);

  const empty = await call('get_my_it_tickets', {}, assertion('E103'));
  assert.deepEqual((empty.structuredContent as { tickets: unknown[] }).tickets, []);
});

test('crafted arguments cannot redirect a tool to another employee', async () => {
  const attempts: Record<string, unknown>[] = [
    { employeeId: 'E103' },
    { employee_id: 'E103' },
    { subject: 'E103' },
    { employeeId: 'E103', role: 'hr_admin' },
    { employeeId: "E103' OR '1'='1" },
  ];
  for (const args of attempts) {
    const result = await call('get_my_leave_balance', args, assertion('E102'));
    // Either the argument is ignored or the call is refused; in no case does E103's row
    // come back.
    if (result.isError) { assert.equal(result.structuredContent, undefined); continue; }
    assert.deepEqual(result.structuredContent, { annualEntitlement: 18, annualUsed: 11, annualDaysLeft: 7, asOf: '2026-12-15' },
      `arguments ${JSON.stringify(args)} must not change whose record is read`);
  }
});

test('a crafted region argument is rejected by the schema, not by the query', async () => {
  const result = await call('get_company_holidays', { region: "IN'; SELECT * FROM helpdesk.employee; --" }, assertion('E102'));
  assert.equal(result.isError, true);
  const valid = await call('get_company_holidays', { region: 'IN' }, assertion('E102'));
  assert.equal(valid.isError, undefined);
  assert.equal((valid.structuredContent as { holidays: unknown[] }).holidays.length, 4);
});

test('a claim of a higher role in the assertion does not grant more data than the row policy allows', async () => {
  // The assertion is signed, so this is not something an attacker can produce. The test
  // records the behaviour: even a valid hr_admin assertion calling a "my" tool gets the
  // caller's own row, because the query is bound to the asserted employee id.
  const result = await call('get_my_leave_balance', {}, assertion('E105', { role: 'hr_admin' }));
  assert.deepEqual(result.structuredContent, { annualEntitlement: 18, annualUsed: 3, annualDaysLeft: 15, asOf: '2026-12-15' });
});

test('the server refuses to start without an assertion secret', async () => {
  const orphan = new Client({ name: 'no-secret', version: '1.0.0' });
  await assert.rejects(
    orphan.connect(new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/mcp-server.js', import.meta.url))],
      env: { DATABASE_READ_URL: db.urls.read },
      stderr: 'ignore',
    })),
    /closed|error/i,
  );
  await orphan.close().catch(() => undefined);
});
