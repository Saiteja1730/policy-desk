import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { startDatabase, type TestDatabase } from './helpers/db.js';
import { startServer, testClient, type TestClient, type TestServer } from './helpers/app.js';

// The Phase 8 API contract, against the real HTTP application, the real database and the
// real MCP child process.
//
// What is asserted here is the shape a client can rely on: two prefixes for one router, a
// correlation id on every response, one error envelope, an observability surface that is not
// open to the network by default, and a trace that is written for a real request and holds no
// question text.

let db: TestDatabase;
let server: TestServer;

before(async () => {
  db = await startDatabase();
  // No telemetry is injected, so the app builds its own against the real pools and writes
  // traces to auth.agent_trace, which is what the trace endpoints read.
  server = await startServer(db, { deps: { version: '9.9.9-test', evalDir: 'eval' } });
}, { timeout: 120_000 });

after(async () => {
  if (server) await server.close();
  if (db) await db.stop();
});

const signIn = async (username: string): Promise<TestClient> => {
  const client = testClient(server.base);
  const response = await client.login(username, 'SecureDesk#2026');
  assert.equal(response.status, 200, `sign in as ${username}`);
  return client;
};

void test('the versioned prefix and the legacy prefix serve the same handlers', async () => {
  const client = await signIn('rohan.mehta');
  const legacy = await client.request('/api/auth/session');
  const versioned = await client.request('/api/v1/auth/session');
  assert.equal(legacy.status, 200);
  assert.equal(versioned.status, 200);
  const a = await legacy.json() as { employee: { employeeId: string } };
  const b = await versioned.json() as { employee: { employeeId: string } };
  assert.equal(a.employee.employeeId, b.employee.employeeId);

  const leave = await client.request('/api/v1/me/leave');
  assert.equal(leave.status, 200);
  assert.equal((await leave.json() as { balance: { annualDaysLeft: number } }).balance.annualDaysLeft, 7);
});

void test('every response carries a correlation id, and an inbound one is honoured', async () => {
  const client = await signIn('rohan.mehta');
  const generated = await client.request('/api/v1/auth/session');
  assert.match(generated.headers.get('x-request-id') ?? '', /^[A-Za-z0-9_-]{8,64}$/);

  const supplied = await client.request('/api/v1/auth/session', { headers: { 'x-request-id': 'trace-me-12345678' } });
  assert.equal(supplied.headers.get('x-request-id'), 'trace-me-12345678');

  // A malformed id is replaced rather than reflected, so a header cannot inject a log line.
  const malformed = await client.request('/api/v1/auth/session', { headers: { 'x-request-id': 'bad id!' } });
  assert.notEqual(malformed.headers.get('x-request-id'), 'bad id!');
});

void test('a validation failure uses the one error envelope', async () => {
  const client = await signIn('rohan.mehta');
  const response = await client.request('/api/v1/chat', { method: 'POST', json: { question: '   ' } });
  assert.equal(response.status, 400);
  const body = await response.json() as { error: string; code: string; requestId: string };
  assert.equal(typeof body.error, 'string');
  assert.equal(body.code, 'invalid_input');
  assert.equal(body.requestId, response.headers.get('x-request-id'));
});

void test('an unauthenticated API call is refused with the same envelope', async () => {
  const anonymous = testClient(server.base);
  const response = await anonymous.request('/api/v1/me');
  assert.equal(response.status, 401);
  const body = await response.json() as { error: string; requestId: string };
  assert.ok(body.error.length > 0);
  assert.ok(body.requestId);
});

void test('health is liveness only and readiness names its dependencies', async () => {
  const anonymous = testClient(server.base);
  const health = await anonymous.request('/healthz');
  assert.equal(health.status, 200);
  const healthBody = await health.json() as { status: string; version: string };
  assert.equal(healthBody.status, 'ok');
  assert.equal(healthBody.version, '9.9.9-test');

  const ready = await anonymous.request('/readyz');
  assert.equal(ready.status, 200);
  const readyBody = await ready.json() as { status: string; checks: Record<string, string> };
  assert.equal(readyBody.status, 'ready');
  assert.equal(readyBody.checks.database, 'ok');
});

void test('metrics answer a loopback scrape and carry no personal data', async () => {
  const anonymous = testClient(server.base);
  const response = await anonymous.request('/metrics');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/plain/);
  const text = await response.text();
  assert.match(text, /# TYPE securedesk_http_requests_total counter/);
  assert.match(text, /securedesk_http_request_duration_seconds_bucket/);
  // No label value may be an employee id or a question.
  assert.doesNotMatch(text, /E10[0-9]"/);
  assert.doesNotMatch(text, /password reset/i);
});

void test('the dashboard APIs are role-gated', async () => {
  const employee = await signIn('rohan.mehta');
  assert.equal((await employee.request('/api/v1/admin/traces')).status, 403);
  assert.equal((await employee.request('/api/v1/admin/evaluation')).status, 403);
  assert.equal((await employee.request('/api/v1/admin/security')).status, 403);
  assert.equal((await employee.request('/api/v1/admin/workflow')).status, 403);

  const auditor = await signIn('meera.joshi');
  assert.equal((await auditor.request('/api/v1/admin/traces')).status, 200);
  assert.equal((await auditor.request('/api/v1/admin/evaluation')).status, 200);
  assert.equal((await auditor.request('/api/v1/admin/security')).status, 200);
  // The auditor may read diagnostics but not change the corpus.
  assert.equal((await auditor.request('/api/v1/admin/cache/flush', { method: 'POST' })).status, 403);
});

void test('a chat request is traced, and the trace holds no question text', async () => {
  const hr = await signIn('ananya.gupta');
  const question = 'How do I reset my password for priya.sharma@example.com?';
  const chat = await hr.request('/api/v1/chat', { method: 'POST', json: { question } });
  assert.equal(chat.status, 200);
  const body = await chat.json() as { route: string; requestId: string };
  assert.equal(body.route, 'policy');
  assert.ok(body.requestId);

  const list = await hr.request('/api/v1/admin/traces?limit=20');
  assert.equal(list.status, 200);
  const traces = await list.json() as { traces: { requestId: string; route: string; graphPath: string[]; validation: string }[]; store: string };
  assert.equal(traces.store, 'postgres');
  const mine = traces.traces.find(trace => trace.requestId === body.requestId);
  assert.ok(mine, 'the chat that just happened is in the trace list');
  assert.equal(mine?.route, 'policy');
  assert.ok((mine?.graphPath ?? []).includes('policy_retrieval'));

  const serialised = JSON.stringify(traces);
  assert.doesNotMatch(serialised, /priya\.sharma@example\.com/, 'no question text is stored');
  assert.doesNotMatch(serialised, /reset my password/i);

  const detail = await hr.request(`/api/v1/admin/traces/${body.requestId}`);
  assert.equal(detail.status, 200);
  const detailBody = await detail.json() as { trace: { attribution: string }; spans: unknown[] };
  assert.ok(typeof detailBody.trace.attribution === 'string');
  assert.ok(Array.isArray(detailBody.spans));

  const missing = await hr.request('/api/v1/admin/traces/does-not-exist-1');
  assert.equal(missing.status, 404);
});

void test('the evaluation dashboard serves the harness output that exists', async () => {
  const hr = await signIn('ananya.gupta');
  const response = await hr.request('/api/v1/admin/evaluation');
  assert.equal(response.status, 200);
  const body = await response.json() as { results: Record<string, { available: boolean; data?: { summary?: unknown } }>; note: string };
  assert.equal(body.results.rag?.available, true, 'eval/rag/results.json is in the repository');
  assert.ok(Array.isArray(body.results.rag?.data?.summary));
  assert.match(body.note, /Nothing is computed in the browser/);
  // The per-question detail stays in the file; the API projects the aggregate blocks.
  assert.equal((body.results.rag?.data as { details?: unknown }).details, undefined);
});

void test('the policy library is filtered by the role before anything is returned', async () => {
  const employee = await signIn('rohan.mehta');
  const response = await employee.request('/api/v1/policies/library');
  assert.equal(response.status, 200);
  const body = await response.json() as { policies: { accessLevel: string; url: string; heading: string }[] };
  assert.ok(body.policies.length > 0);
  for (const policy of body.policies) assert.equal(policy.accessLevel, 'internal');
  assert.match(body.policies[0]?.url ?? '', /^\/policy\/[a-z-]+#[a-z0-9-]+$/);
});

void test('the employee overview degrades one section instead of failing the page', async () => {
  const employee = await signIn('rohan.mehta');
  const response = await employee.request('/api/v1/me/overview');
  assert.equal(response.status, 200);
  const body = await response.json() as {
    profile: { data: unknown; error: string | null };
    leave: { data: { annualDaysLeft: number } | null; error: string | null };
    tickets: { data: unknown[] | null };
    policies: { slug: string }[];
  };
  assert.equal(body.leave.error, null);
  assert.equal(body.leave.data?.annualDaysLeft, 7);
  assert.ok(Array.isArray(body.tickets.data));
  assert.ok(body.policies.length > 0);
});

void test('a page is behind the session, and a dashboard page is a shell with no data in it', async () => {
  const anonymous = testClient(server.base);
  const redirect = await anonymous.request('/dashboard.html');
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), '/login.html');

  const client = await signIn('rohan.mehta');
  const page = await client.request('/traces.html');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Agent traces/);
  assert.doesNotMatch(html, /E10[0-9]/, 'the shell carries no employee data');
});

void test('the cache flush and reindex endpoints answer a role that may not use them', async () => {
  const employee = await signIn('rohan.mehta');
  assert.equal((await employee.request('/api/v1/admin/cache/flush', { method: 'POST' })).status, 403);
  assert.equal((await employee.request('/api/v1/admin/reindex', { method: 'POST' })).status, 403);

  // In this harness the indexing pipeline is not wired, so an authorised call reports that
  // honestly rather than pretending to have queued something.
  const hr = await signIn('ananya.gupta');
  const flush = await hr.request('/api/v1/admin/cache/flush', { method: 'POST' });
  assert.equal(flush.status, 503);
  const body = await flush.json() as { code: string };
  assert.equal(body.code, 'unavailable');
});
