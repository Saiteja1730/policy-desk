import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startDatabase, directClient, type TestDatabase } from './helpers/db.js';
import { startServer, testClient, type TestServer, type TestClient } from './helpers/app.js';
import { loadRuleBook } from '../src/rules/load.js';

// The confirmed write path, end to end: HTTP in, real database out.
//
// What these tests are for: a write cannot happen without a person confirming the exact
// operation, a retry cannot duplicate the effect, a rule cannot be talked around, and one
// employee cannot confirm or inspect another employee's action.

let db: TestDatabase;
let server: TestServer;

const PASSWORD = 'SecureDesk#2026';

before(async () => {
  db = await startDatabase();
  server = await startServer(db);
}, { timeout: 120_000 });

after(async () => {
  await server?.close();
  await db?.stop();
});

async function login(username: string): Promise<TestClient> {
  const client = testClient(server.base);
  const response = await client.login(username, PASSWORD);
  assert.equal(response.status, 200, `login failed for ${username}`);
  return client;
}

type Prepared = { id: string; digest: string; tool: string; summary: string; preview: Record<string, unknown>; expiresAt: string };

async function prepare(client: TestClient, tool: string, args: Record<string, unknown>, idempotencyKey?: string) {
  return client.request('/api/actions', { method: 'POST', json: { tool, args, ...(idempotencyKey ? { idempotencyKey } : {}) } });
}

async function prepareOk(client: TestClient, tool: string, args: Record<string, unknown>, idempotencyKey?: string): Promise<Prepared> {
  const response = await prepare(client, tool, args, idempotencyKey);
  const body = await response.json() as { action?: Prepared; error?: string; code?: string };
  assert.equal(response.status, 201, `prepare failed: ${body.code} ${body.error}`);
  assert.ok(body.action);
  return body.action;
}

const confirm = (client: TestClient, id: string, digest: string) =>
  client.request(`/api/actions/${id}/confirm`, { method: 'POST', json: { digest } });

async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const owner = await directClient('owner', db);
  try {
    const result = await owner.query<{ count: string }>(sql, params);
    return Number(result.rows[0]?.count ?? 0);
  } finally { await owner.end(); }
}

void test('preparing an action writes a proposal, not a ticket', async () => {
  const rohan = await login('rohan.mehta');
  const before = await countRows('SELECT count(*)::text FROM helpdesk.it_ticket');
  const action = await prepareOk(rohan, 'create_it_ticket', {
    subject: 'Charger stopped working', body: 'The laptop charger no longer charges.', category: 'hardware',
  });
  assert.match(action.summary, /Raise an IT ticket \(hardware\)/);
  assert.equal(action.preview.subject, 'Charger stopped working');
  assert.equal(action.digest.length, 64);
  assert.equal(await countRows('SELECT count(*)::text FROM helpdesk.it_ticket'), before, 'preparing must not write');

  const reopened = await rohan.request(`/api/actions/${action.id}`);
  assert.equal(reopened.status, 200);
  const body = await reopened.json() as { action: Prepared };
  assert.equal(body.action.digest, action.digest);
});

void test('confirming needs the exact digest, a CSRF token and the owner of the action', async () => {
  const rohan = await login('rohan.mehta');
  const action = await prepareOk(rohan, 'create_it_ticket', {
    subject: 'Keyboard replacement', body: 'Two keys are unresponsive.', category: 'hardware',
  });

  const wrongDigest = await confirm(rohan, action.id, 'b'.repeat(64));
  assert.equal(wrongDigest.status, 409);
  assert.equal((await wrongDigest.json() as { code: string }).code, 'digest_mismatch');

  const noCsrf = await rohan.request(`/api/actions/${action.id}/confirm`, { method: 'POST', json: { digest: action.digest }, csrf: false });
  assert.equal(noCsrf.status, 403);

  const sneha = await login('sneha.iyer');
  const theirs = await sneha.request(`/api/actions/${action.id}`);
  assert.equal(theirs.status, 404, 'another employee cannot even see the action');
  const theirConfirm = await confirm(sneha, action.id, action.digest);
  assert.equal(theirConfirm.status, 404, 'another employee cannot confirm it');

  const before = await countRows("SELECT count(*)::text FROM helpdesk.it_ticket WHERE subject = 'Keyboard replacement'");
  assert.equal(before, 0, 'nothing is written until the owner confirms');
});

void test('a confirmed ticket is created once and cannot be confirmed twice', async () => {
  const rohan = await login('rohan.mehta');
  const action = await prepareOk(rohan, 'create_it_ticket', {
    subject: 'VPN drops after ten minutes', body: 'The VPN client disconnects repeatedly on home broadband.', category: 'access',
  });
  const done = await confirm(rohan, action.id, action.digest);
  assert.equal(done.status, 200);
  const result = (await done.json() as { result: { ticketId: string; duplicate: boolean; status: string } }).result;
  assert.equal(result.duplicate, false);
  assert.equal(result.status, 'open');

  const again = await confirm(rohan, action.id, action.digest);
  assert.equal(again.status, 409);
  assert.equal((await again.json() as { code: string }).code, 'action_already_confirmed');

  assert.equal(await countRows("SELECT count(*)::text FROM helpdesk.it_ticket WHERE subject = 'VPN drops after ten minutes'"), 1);

  const owner = await directClient('owner', db);
  try {
    const row = await owner.query<{ employee_id: string }>('SELECT employee_id FROM helpdesk.it_ticket WHERE id = $1', [result.ticketId]);
    assert.equal(row.rows[0]?.employee_id, 'E102', 'the ticket belongs to the signed-in employee');
  } finally { await owner.end(); }
});

void test('an idempotency key makes a retried operation return the original ticket', async () => {
  const rohan = await login('rohan.mehta');
  const args = { subject: 'Docking station not detected', body: 'The dock is not recognised after the update.', category: 'hardware' };
  const key = `retry-${randomUUID().replace(/-/g, '')}`;

  const first = await prepareOk(rohan, 'create_it_ticket', args, key);
  const firstDone = await confirm(rohan, first.id, first.digest);
  assert.equal(firstDone.status, 200);
  const created = (await firstDone.json() as { result: { ticketId: string; duplicate: boolean } }).result;
  assert.equal(created.duplicate, false);

  // The client retries the whole operation - a fresh prepare and confirm, same key - which
  // is what happens when a response is lost.
  const second = await prepareOk(rohan, 'create_it_ticket', args, key);
  assert.notEqual(second.id, first.id, 'a retry is a new proposal');
  const retried = await confirm(rohan, second.id, second.digest);
  assert.equal(retried.status, 200);
  const duplicate = (await retried.json() as { result: { ticketId: string; duplicate: boolean } }).result;
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.ticketId, created.ticketId);

  assert.equal(await countRows("SELECT count(*)::text FROM helpdesk.it_ticket WHERE subject = 'Docking station not detected'"), 1);
});

void test('a leave request over the balance is refused before anyone is asked to confirm it', async () => {
  const rohan = await login('rohan.mehta');
  const response = await prepare(rohan, 'submit_leave_request', { leaveType: 'annual', startDate: '2027-02-08', endDate: '2027-02-19' });
  assert.equal(response.status, 422);
  const body = await response.json() as { code: string; details: { violations: { code: string }[]; rule: { key: string; version: number } } };
  assert.equal(body.code, 'rule_violation');
  assert.equal(body.details.violations[0]?.code, 'insufficient_balance');
  assert.equal(body.details.rule.key, 'leave.notice');
  assert.equal(await countRows("SELECT count(*)::text FROM helpdesk.leave_request WHERE start_date = '2027-02-08'"), 0);
});

void test('a valid leave request is prepared, confirmed, stored and then cancelled', async () => {
  const rohan = await login('rohan.mehta');
  const action = await prepareOk(rohan, 'submit_leave_request', { leaveType: 'annual', startDate: '2027-05-10', endDate: '2027-05-11' });
  assert.match(action.summary, /2 working days/);
  assert.equal(action.preview.workingDays, 2);

  const done = await confirm(rohan, action.id, action.digest);
  assert.equal(done.status, 200);
  const created = (await done.json() as { result: { requestId: string; days: number; status: string } }).result;
  assert.equal(created.days, 2);
  assert.equal(created.status, 'pending');

  const cancel = await prepareOk(rohan, 'cancel_leave_request', { requestId: created.requestId });
  assert.match(cancel.summary, /Cancel the annual leave request/);
  const cancelled = await confirm(rohan, cancel.id, cancel.digest);
  assert.equal(cancelled.status, 200);
  assert.equal((await cancelled.json() as { result: { status: string } }).result.status, 'cancelled');

  assert.equal(await countRows("SELECT count(*)::text FROM helpdesk.leave_request WHERE id = $1 AND status = 'cancelled'", [created.requestId]), 1);
});

void test('the auditor role is read-only on every write tool', async () => {
  const auditor = await login('meera.joshi');
  for (const [tool, args] of [
    ['create_it_ticket', { subject: 'Auditor attempt', body: 'Should be refused.', category: 'other' }],
    ['submit_leave_request', { leaveType: 'annual', startDate: '2027-06-07', endDate: '2027-06-08' }],
    ['cancel_leave_request', { requestId: randomUUID() }],
  ] as const) {
    const response = await prepare(auditor, tool, args);
    assert.equal(response.status, 403, `${tool} must be forbidden for an auditor`);
    assert.equal((await response.json() as { code: string }).code, 'forbidden');
  }
});

void test('an expired proposal cannot be confirmed', async () => {
  const rohan = await login('rohan.mehta');
  const action = await prepareOk(rohan, 'create_it_ticket', { subject: 'Expired proposal', body: 'This one should never run.', category: 'other' });
  const owner = await directClient('owner', db);
  try {
    await owner.query("UPDATE helpdesk.pending_action SET expires_at = now() - interval '1 minute' WHERE id = $1", [action.id]);
  } finally { await owner.end(); }

  const response = await confirm(rohan, action.id, action.digest);
  assert.equal(response.status, 410);
  assert.equal((await response.json() as { code: string }).code, 'action_expired');
  assert.equal(await countRows("SELECT count(*)::text FROM helpdesk.it_ticket WHERE subject = 'Expired proposal'"), 0);
});

void test('a chat request to raise a ticket is prepared, not performed', async () => {
  const rohan = await login('rohan.mehta');
  const before = await countRows('SELECT count(*)::text FROM helpdesk.it_ticket');

  const chat = await rohan.request('/api/chat', { method: 'POST', json: { question: 'Please raise a ticket because my VPN keeps dropping on home wifi' } });
  assert.equal(chat.status, 200);
  const reply = await chat.json() as { route: string; answer: string; pendingAction?: Prepared };
  assert.equal(reply.route, 'action');
  assert.ok(reply.pendingAction, 'the reply must carry the prepared action');
  assert.match(reply.answer, /nothing has been submitted yet/i);
  assert.equal(reply.pendingAction.tool, 'create_it_ticket');
  assert.equal(await countRows('SELECT count(*)::text FROM helpdesk.it_ticket'), before, 'chat must not write');

  const done = await confirm(rohan, reply.pendingAction.id, reply.pendingAction.digest);
  assert.equal(done.status, 200);
  assert.equal(await countRows('SELECT count(*)::text FROM helpdesk.it_ticket'), before + 1);
});

void test('a rule question is answered from the rule book, not by a model', async () => {
  const rohan = await login('rohan.mehta');
  const chat = await rohan.request('/api/chat', { method: 'POST', json: { question: 'Can I claim 20000 for a new laptop?' } });
  assert.equal(chat.status, 200);
  const reply = await chat.json() as { route: string; answer: string; citations: { id: string }[]; engine?: string };
  assert.equal(reply.route, 'rules');
  assert.equal(reply.engine, 'rules');
  assert.match(reply.answer, /15,000/);
  assert.match(reply.answer, /approved at .15,000/);
  assert.doesNotMatch(reply.answer, /approved at .20,000/);
  assert.ok(reply.citations.some(citation => citation.id.startsWith('rules:expense.reimbursement_cap')));
});

void test('the shipped rule rows are effective-dated, not edited in place', async () => {
  const owner = await directClient('owner', db);
  try {
    const now = await loadRuleBook(owner as never, new Date('2026-12-20T00:00:00.000Z'));
    assert.equal(now.rules['expense.reimbursement_cap'].value.caps.equipment, 15000);
    assert.equal(now.rules['expense.reimbursement_cap'].version, 1);
    const nextYear = await loadRuleBook(owner as never, new Date('2027-02-01T00:00:00.000Z'));
    assert.equal(nextYear.rules['expense.reimbursement_cap'].value.caps.equipment, 18000);
    assert.equal(nextYear.rules['expense.reimbursement_cap'].version, 2);
  } finally { await owner.end(); }
});

void test('write proposals are refused when the arguments do not match the tool schema', async () => {
  const rohan = await login('rohan.mehta');
  for (const [tool, args] of [
    ['create_it_ticket', { subject: 'ab', body: 'too short a subject', category: 'other' }],
    ['create_it_ticket', { subject: 'Valid subject', body: 'body', category: 'parking' }],
    ['create_it_ticket', { subject: 'Valid subject', body: 'body', category: 'other', employeeId: 'E103' }],
    ['submit_leave_request', { leaveType: 'annual', startDate: '2027-02-31', endDate: '2027-03-02' }],
    ['submit_leave_request', { leaveType: 'annual', startDate: '2027-06-07', endDate: '2027-06-08', days: 1 }],
    ['cancel_leave_request', { requestId: 'not-a-uuid' }],
    ['get_my_leave_balance', {}],
  ] as const) {
    const response = await prepare(rohan, tool, args as Record<string, unknown>);
    assert.ok([400, 404].includes(response.status), `${tool} with ${JSON.stringify(args)} must be refused (got ${response.status})`);
  }
});

void test('every tool call and action decision lands in the append-only audit log', async () => {
  const rohan = await login('rohan.mehta');
  const balance = await rohan.request('/api/me/leave');
  assert.equal(balance.status, 200);
  const chat = await rohan.request('/api/chat', { method: 'POST', json: { question: 'Please raise a ticket because my laptop fan runs all the time' } });
  assert.equal(chat.status, 200);

  const owner = await directClient('owner', db);
  try {
    const rows = await owner.query<{ event: string; outcome: string; tool: string | null; actor: string | null }>(
      `SELECT event, outcome, detail->>'tool' AS tool, actor_employee_id AS actor
         FROM auth.audit_log WHERE actor_employee_id = 'E102' ORDER BY id DESC LIMIT 50`,
    );
    assert.ok(rows.rows.some(row => row.event === 'tool_call' && row.tool === 'get_my_leave_balance' && row.outcome === 'allowed'),
      'a read tool call is audited against the employee who made it');
    assert.ok(rows.rows.some(row => row.event === 'tool_call' && row.tool === 'prepare_action' && row.outcome === 'allowed'),
      'a prepared action is audited');
    assert.ok(rows.rows.some(row => row.event === 'chat'), 'the chat turn itself is audited');

    // The application role cannot rewrite its own history: INSERT and nothing else.
    const writer = await directClient('write', db);
    try {
      await assert.rejects(writer.query('UPDATE auth.audit_log SET outcome = $1', ['denied']), /permission denied/i);
    } finally { await writer.end(); }
  } finally { await owner.end(); }
});
