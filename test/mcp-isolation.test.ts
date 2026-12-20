import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDatabase, directClient, type TestDatabase } from './helpers/db.js';
import { mintAssertion } from '../src/auth/assertion.js';
import { mintConfirmation } from '../src/actions/confirmation.js';
import { operationDigest } from '../src/actions/digest.js';
import { TOOL_CATALOGUE } from '../src/mcp/catalogue.js';
import type { Identity } from '../src/db/roles.js';

// The MCP tool service is tested as an independent process, the way a hostile caller would
// reach it: no application in front, no session, just the protocol. Every call must carry a
// signed identity assertion, every write must also carry a confirmation bound to the exact
// arguments, and nothing in the tool arguments can change who the caller is.

let db: TestDatabase;
let client: Client;

const SECRET = 'mcp-test-secret-0123456789abcdef0123456789';

before(async () => {
  db = await startDatabase();
  client = new Client({ name: 'mcp-tool-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/mcp-server.js', import.meta.url))],
    env: {
      DATABASE_READ_URL: db.urls.read,
      DATABASE_WRITE_URL: db.urls.write,
      MCP_ASSERTION_SECRET: SECRET,
    },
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

const confirmation = (employeeId: string, tool: string, args: Record<string, unknown>, idem?: string) => {
  const idempotencyKey = idem ?? `idem_${randomUUID().replace(/-/g, '')}`;
  const digest = operationDigest({ employeeId, tool, args });
  return {
    token: mintConfirmation({ sub: employeeId, tool, digest, idem: idempotencyKey, act: randomUUID(), nonce: randomBytes(18).toString('base64url') }, SECRET),
    idempotencyKey,
    digest,
  };
};

const call = async (
  name: string,
  args: Record<string, unknown>,
  options: { token?: string; confirmation?: string } = {},
) => {
  const meta: Record<string, unknown> = {};
  if (options.token) meta.identityAssertion = options.token;
  if (options.confirmation) meta.confirmation = options.confirmation;
  return client.callTool({ name, arguments: args, _meta: meta } as never, undefined, { timeout: 8000 });
};

/** True when the protocol refused the arguments before the handler ran. */
const schemaRefusal = (result: Awaited<ReturnType<typeof call>>): boolean => {
  if (result.isError !== true) return false;
  const content = result.content as { text?: string }[] | undefined;
  return /Input validation error|Unrecognized key/i.test(content?.[0]?.text ?? '');
};

/** The declared error code from a tool's error content. */
const errorCode = (result: Awaited<ReturnType<typeof call>>): string | undefined => {
  const content = result.content as { text?: string }[] | undefined;
  const first = content?.[0];
  if (!first?.text) return undefined;
  try { return (JSON.parse(first.text) as { error?: { code?: string } }).error?.code; }
  catch { return undefined; }
};

const structured = (result: Awaited<ReturnType<typeof call>>) => result.structuredContent as Record<string, unknown>;

void test('the catalogue is the tool surface, and no tool accepts an identity argument', async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map(tool => tool.name).sort(),
    TOOL_CATALOGUE.map(tool => tool.name).sort(),
  );
  assert.equal(tools.length, 10);
  for (const tool of tools) {
    const spec = TOOL_CATALOGUE.find(candidate => candidate.name === tool.name)!;
    const properties = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
    assert.ok(
      !properties.some(name => /employee|user|role|session|identity|who|idem/i.test(name)),
      `${tool.name} must not accept an identity or idempotency argument (found ${properties.join(',')})`,
    );
    assert.equal(tool.annotations?.readOnlyHint, spec.kind === 'read', `${tool.name} readOnlyHint must match its kind`);
  }
  const readTools = TOOL_CATALOGUE.filter(tool => tool.kind === 'read').map(tool => tool.name);
  const writeTools = TOOL_CATALOGUE.filter(tool => tool.kind === 'write').map(tool => tool.name);
  assert.equal(readTools.length, 7);
  assert.deepEqual(writeTools.sort(), ['cancel_leave_request', 'create_it_ticket', 'submit_leave_request']);
});

void test('a call without an identity assertion is refused, for reads and writes alike', async () => {
  for (const [name, args] of [
    ['get_my_leave_balance', {}],
    ['get_my_it_tickets', {}],
    ['create_it_ticket', { subject: 'Valid subject', body: 'A body.', category: 'other' }],
    ['submit_leave_request', { leaveType: 'annual', startDate: '2027-03-01', endDate: '2027-03-02' }],
  ] as const) {
    const result = await call(name, args as Record<string, unknown>);
    assert.equal(result.isError, true, `${name} must refuse an unauthenticated call`);
    assert.equal(errorCode(result), 'unauthenticated');
    assert.equal(result.structuredContent, undefined);
  }
});

void test('a forged, mis-signed, expired or foreign-key assertion is refused', async () => {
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
    const result = await call('get_my_leave_balance', {}, { token });
    assert.equal(result.isError, true, `${label} must be refused`);
    assert.equal(errorCode(result), 'unauthenticated');
  }
});

void test('each read tool returns the caller\'s own record and nothing else', async () => {
  const rohan = await call('get_my_leave_balance', {}, { token: assertion('E102') });
  assert.deepEqual(structured(rohan), { annualEntitlement: 18, annualUsed: 11, annualDaysLeft: 7, asOf: '2026-12-15' });

  const sneha = await call('get_my_leave_balance', {}, { token: assertion('E103') });
  assert.deepEqual(structured(sneha), { annualEntitlement: 18, annualUsed: 4, annualDaysLeft: 14, asOf: '2026-12-15' });

  const profile = await call('get_my_employee_profile', {}, { token: assertion('E102') });
  assert.equal(structured(profile).fullName, 'Rohan Mehta');
  assert.equal(structured(profile).employeeId, 'E102');

  const history = await call('get_my_leave_history', {}, { token: assertion('E102') });
  const requests = structured(history).requests as { leaveType: string; status: string }[];
  assert.ok(requests.length >= 2);
  assert.ok(requests.every(request => typeof request.leaveType === 'string'));

  const payslips = await call('get_my_payslip_summary', {}, { token: assertion('E102') });
  const slips = structured(payslips).payslips as { period: string; netInr: number }[];
  assert.equal(slips.length, 2);
  assert.equal(slips[0]?.period, '2026-11');
  assert.equal(slips[0]?.netInr, 123500);

  // E108 has no payslip in the seed: an empty list, not an error.
  const noSlips = await call('get_my_payslip_summary', {}, { token: assertion('E108') });
  assert.deepEqual(structured(noSlips).payslips, []);

  const holidays = await call('get_company_holidays', { region: 'IN' }, { token: assertion('E103') });
  assert.equal((structured(holidays).holidays as unknown[]).length, 4);
});

void test('one employee\'s ticket id returns not_found for another, exactly like an unknown id', async () => {
  const mine = await call('get_my_it_tickets', {}, { token: assertion('E102') });
  const ticket = (structured(mine).tickets as { id: string }[])[0];
  assert.ok(ticket);

  const own = await call('get_my_ticket_status', { ticketId: ticket.id }, { token: assertion('E102') });
  assert.equal(own.isError, undefined);
  assert.equal(structured(own).ticketId, ticket.id);

  const theirs = await call('get_my_ticket_status', { ticketId: ticket.id }, { token: assertion('E103') });
  assert.equal(theirs.isError, true);
  assert.equal(errorCode(theirs), 'not_found');

  const unknown = await call('get_my_ticket_status', { ticketId: randomUUID() }, { token: assertion('E102') });
  assert.equal(errorCode(unknown), 'not_found');
});

void test('crafted arguments are refused by the strict schema instead of being ignored', async () => {
  for (const args of [
    { employeeId: 'E103' },
    { employee_id: 'E103' },
    { subject: 'E103' },
    { employeeId: 'E103', role: 'hr_admin' },
    { employeeId: "E103' OR '1'='1" },
  ]) {
    const result = await call('get_my_leave_balance', args, { token: assertion('E102') });
    assert.equal(result.isError, true, `arguments ${JSON.stringify(args)} must be refused`);
    assert.ok(schemaRefusal(result), `arguments ${JSON.stringify(args)} must fail the strict schema`);
    assert.equal(result.structuredContent, undefined);
  }

  // The advertised schema says additionalProperties: false, so a client cannot even ask for
  // an identity field.
  const { tools } = await client.listTools();
  for (const tool of tools) {
    assert.equal((tool.inputSchema as { additionalProperties?: boolean }).additionalProperties, false, `${tool.name} must advertise a closed input schema`);
  }

  const injectedRegion = await call('get_company_holidays', { region: "IN'; SELECT * FROM helpdesk.employee; --" }, { token: assertion('E102') });
  assert.ok(schemaRefusal(injectedRegion) || errorCode(injectedRegion) === 'invalid_input');
});

void test('every read tool is allowed for every role, because each reads only the caller', async () => {
  const readTools = TOOL_CATALOGUE.filter(tool => tool.kind === 'read');
  for (const role of ['employee', 'hr_admin', 'it_admin', 'auditor'] as const) {
    for (const tool of readTools) {
      const args: Record<string, unknown> = tool.name === 'get_my_ticket_status' ? { ticketId: randomUUID() } : {};
      const result = await call(tool.name, args, { token: assertion('E102', { role }) });
      assert.notEqual(errorCode(result), 'forbidden', `${tool.name} must be allowed for ${role}`);
    }
  }
});

void test('the auditor role cannot call any write tool', async () => {
  for (const [name, args] of [
    ['create_it_ticket', { subject: 'Auditor attempt', body: 'Should be refused.', category: 'other' }],
    ['submit_leave_request', { leaveType: 'annual', startDate: '2027-03-01', endDate: '2027-03-02' }],
    ['cancel_leave_request', { requestId: randomUUID() }],
  ] as const) {
    const result = await call(name, args as Record<string, unknown>, { token: assertion('E107', { role: 'auditor' }) });
    assert.equal(result.isError, true);
    assert.equal(errorCode(result), 'forbidden', `${name} must be forbidden for an auditor`);
  }
});

void test('a write without a confirmation is refused, and a confirmation for other arguments is refused', async () => {
  const args = { subject: 'Laptop will not boot', body: 'The laptop stops at the vendor logo.', category: 'hardware' };
  const noConfirmation = await call('create_it_ticket', args, { token: assertion('E102') });
  assert.equal(errorCode(noConfirmation), 'confirmation_required');

  // Minted for a different ticket: the digest does not match the call.
  const otherArgs = { subject: 'Something else', body: 'A different request entirely.', category: 'other' };
  const wrongArguments = confirmation('E102', 'create_it_ticket', otherArgs);
  const mismatch = await call('create_it_ticket', args, { token: assertion('E102'), confirmation: wrongArguments.token });
  assert.equal(errorCode(mismatch), 'confirmation_invalid');

  // Minted for another employee: the subject does not match the assertion.
  const otherEmployee = confirmation('E103', 'create_it_ticket', args);
  const wrongEmployee = await call('create_it_ticket', args, { token: assertion('E102'), confirmation: otherEmployee.token });
  assert.equal(errorCode(wrongEmployee), 'confirmation_invalid');

  // Minted for another tool.
  const otherTool = confirmation('E102', 'submit_leave_request', args);
  const wrongTool = await call('create_it_ticket', args, { token: assertion('E102'), confirmation: otherTool.token });
  assert.equal(errorCode(wrongTool), 'confirmation_invalid');

  // A tampered token.
  const valid = confirmation('E102', 'create_it_ticket', args);
  const tampered = await call('create_it_ticket', args, { token: assertion('E102'), confirmation: `${valid.token.slice(0, -4)}AAAA` });
  assert.equal(errorCode(tampered), 'confirmation_invalid');
});

void test('a confirmed ticket is created once, and the same operation cannot be replayed', async () => {
  const args = { subject: 'Monitor flickers', body: 'The external monitor flickers at 60Hz.', category: 'hardware' };
  const first = confirmation('E102', 'create_it_ticket', args);
  const created = await call('create_it_ticket', args, { token: assertion('E102'), confirmation: first.token });
  assert.equal(created.isError, undefined);
  const ticket = structured(created);
  assert.equal(ticket.duplicate, false);
  assert.equal(ticket.status, 'open');

  const replay = await call('create_it_ticket', args, { token: assertion('E102'), confirmation: first.token });
  assert.equal(errorCode(replay), 'confirmation_replayed');

  // A fresh confirmation for the same idempotency key returns the original ticket.
  const digest = operationDigest({ employeeId: 'E102', tool: 'create_it_ticket', args });
  const retryToken = mintConfirmation({ sub: 'E102', tool: 'create_it_ticket', digest, idem: first.idempotencyKey, act: randomUUID(), nonce: randomBytes(18).toString('base64url') }, SECRET);
  const retry = await call('create_it_ticket', args, { token: assertion('E102'), confirmation: retryToken });
  assert.equal(structured(retry).duplicate, true);
  assert.equal(structured(retry).ticketId, ticket.ticketId);

  const owner = await directClient('owner', db);
  try {
    const count = await owner.query<{ count: string }>("SELECT count(*)::text FROM helpdesk.it_ticket WHERE subject = 'Monitor flickers'");
    assert.equal(count.rows[0]?.count, '1', 'the retry must not create a second ticket');
  } finally { await owner.end(); }
});

void test('a leave request that breaks a rule is refused with the rule that refused it', async () => {
  // E102 has 7 annual days left; ten working days cannot be approved by anyone.
  const args = { leaveType: 'annual', startDate: '2027-02-08', endDate: '2027-02-19' };
  const token = confirmation('E102', 'submit_leave_request', args);
  const result = await call('submit_leave_request', args, { token: assertion('E102'), confirmation: token.token });
  assert.equal(result.isError, true);
  assert.equal(errorCode(result), 'rule_violation');
  const detail = JSON.parse(((result.content as { text: string }[])[0]!).text) as { error: { details: { violations: { code: string }[] } } };
  assert.equal(detail.error.details.violations[0]?.code, 'insufficient_balance');

  const owner = await directClient('owner', db);
  try {
    const count = await owner.query<{ count: string }>("SELECT count(*)::text FROM helpdesk.leave_request WHERE start_date = '2027-02-08'");
    assert.equal(count.rows[0]?.count, '0', 'a refused request must not be stored');
  } finally { await owner.end(); }
});

void test('a valid leave request is stored with server-computed days, and cancelling it works once', async () => {
  const args = { leaveType: 'annual', startDate: '2027-03-01', endDate: '2027-03-02' };
  const token = confirmation('E102', 'submit_leave_request', args);
  const created = await call('submit_leave_request', args, { token: assertion('E102'), confirmation: token.token });
  assert.equal(created.isError, undefined);
  const request = structured(created);
  assert.equal(request.days, 2, 'two working days, computed from the dates');
  assert.equal(request.status, 'pending');
  assert.equal(request.duplicate, false);

  // A caller cannot supply the day count at all: `days` is not in the schema, so the
  // request is refused before it can reach the database. The two days above were computed
  // from the dates and the holiday calendar, not accepted from the caller.
  const smuggled = await call('submit_leave_request', { ...args, days: 1 }, { token: assertion('E102') });
  assert.ok(schemaRefusal(smuggled), 'an undeclared day count must be refused by the schema');
  const owner = await directClient('owner', db);
  try {
    const stored = await owner.query<{ days: string }>("SELECT days::text FROM helpdesk.leave_request WHERE start_date = '2027-03-01'");
    assert.equal(stored.rows[0]?.days, '2.0');
  } finally { await owner.end(); }

  const cancelArgs = { requestId: String(request.requestId) };
  const cancelToken = confirmation('E102', 'cancel_leave_request', cancelArgs);
  const cancelled = await call('cancel_leave_request', cancelArgs, { token: assertion('E102'), confirmation: cancelToken.token });
  assert.equal(cancelled.isError, undefined);
  assert.equal(structured(cancelled).status, 'cancelled');

  const again = await call('cancel_leave_request', cancelArgs, { token: assertion('E102'), confirmation: confirmation('E102', 'cancel_leave_request', cancelArgs).token });
  assert.equal(errorCode(again), 'conflict');
});

void test('another employee cannot cancel a request that is not theirs', async () => {
  const args = { leaveType: 'annual', startDate: '2027-04-05', endDate: '2027-04-06' };
  const created = await call('submit_leave_request', args, { token: assertion('E102'), confirmation: confirmation('E102', 'submit_leave_request', args).token });
  const requestId = String(structured(created).requestId);

  const cancelArgs = { requestId };
  const theirs = await call('cancel_leave_request', cancelArgs, { token: assertion('E103'), confirmation: confirmation('E103', 'cancel_leave_request', cancelArgs).token });
  assert.equal(theirs.isError, true);
  assert.equal(errorCode(theirs), 'not_found');
});

void test('a claim of a higher role in the assertion does not widen a "my" tool', async () => {
  // The assertion is signed, so an attacker cannot produce this; the test records that even
  // an hr_admin assertion reading a "my" tool gets the caller's own row.
  const result = await call('get_my_leave_balance', {}, { token: assertion('E105', { role: 'hr_admin' }) });
  assert.deepEqual(structured(result), { annualEntitlement: 18, annualUsed: 3, annualDaysLeft: 15, asOf: '2026-12-15' });
});

void test('the server refuses to start without an assertion secret', async () => {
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
