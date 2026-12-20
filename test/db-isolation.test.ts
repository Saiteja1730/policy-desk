import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from 'pg';
import { directClient, startDatabase, type TestDatabase } from './helpers/db.js';
import { identityContext, makePool, withIdentity } from '../src/db/pool.js';
import type { Identity } from '../src/db/roles.js';

// Row-level isolation, tested against a real PostgreSQL server and the shipping schema.
//
// Every assertion here runs as one of the four application roles, never as the owner, so
// what is being tested is exactly what the application is allowed to do.

let db: TestDatabase;
const clients: Client[] = [];

before(async () => { db = await startDatabase(); }, { timeout: 120_000 });
after(async () => {
  for (const client of clients) await client.end().catch(() => undefined);
  if (db) await db.stop();
});

async function client(role: 'read' | 'write' | 'auth' | 'audit' | 'owner'): Promise<Client> {
  const created = await directClient(role, db);
  clients.push(created);
  return created;
}

const identity = (employeeId: string, role: Identity['role'] = 'employee'): Identity =>
  ({ employeeId, role, sessionId: `test-session-${employeeId}-0123456789` });

/** Runs a query with the row-level identity context set, exactly as the application does. */
async function as<T>(role: 'read' | 'write', who: Identity, query: string, params: unknown[] = []): Promise<T[]> {
  const pool = makePool(db.urls[role], 2);
  try {
    const rows = await withIdentity(pool, who, async connection => (await connection.query(query, params)).rows);
    return rows as T[];
  } finally { await pool.end(); }
}

test('every application role is unprivileged and owns nothing', async () => {
  for (const role of ['read', 'write', 'auth', 'audit'] as const) {
    const connection = await client(role);
    const attributes = await connection.query<{ rolsuper: boolean; rolbypassrls: boolean; rolcreatedb: boolean; rolcreaterole: boolean; rolinherit: boolean }>(
      'SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolinherit FROM pg_roles WHERE rolname = current_user');
    const row = attributes.rows[0]!;
    assert.equal(row.rolsuper, false, `${role} must not be a superuser`);
    assert.equal(row.rolbypassrls, false, `${role} must not bypass row-level security`);
    assert.equal(row.rolcreatedb, false);
    assert.equal(row.rolcreaterole, false);

    const owned = await connection.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE r.rolname = current_user`);
    assert.equal(owned.rows[0]?.count, '0', `${role} must not own tables`);
  }
});

test('row-level security is enabled and forced on every employee-scoped table', async () => {
  const owner = await client('owner');
  const rows = await owner.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
    `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
     WHERE relnamespace = 'helpdesk'::regnamespace AND relkind = 'r'
       AND relname IN ('employee', 'leave_balance', 'leave_request', 'payslip', 'it_ticket')`);
  assert.equal(rows.rowCount, 5);
  for (const row of rows.rows) {
    assert.equal(row.relrowsecurity, true, `${row.relname} must have RLS enabled`);
    assert.equal(row.relforcerowsecurity, true, `${row.relname} must FORCE RLS so the owner is filtered too`);
  }
});

test('with no identity context, every employee table returns nothing', async () => {
  const reader = await client('read');
  for (const table of ['helpdesk.employee', 'helpdesk.leave_balance', 'helpdesk.payslip', 'helpdesk.it_ticket', 'helpdesk.leave_request']) {
    const result = await reader.query(`SELECT * FROM ${table}`);
    assert.equal(result.rowCount, 0, `${table} must be empty without a session context`);
  }
});

test('an employee sees exactly one row: their own', async () => {
  const own = await as<{ employee_id: string }>('read', identity('E102'), 'SELECT employee_id FROM helpdesk.leave_balance');
  assert.deepEqual(own.map(row => row.employee_id), ['E102']);

  const explicitOther = await as<{ employee_id: string }>('read', identity('E102'), 'SELECT employee_id FROM helpdesk.leave_balance WHERE employee_id = $1', ['E103']);
  assert.deepEqual(explicitOther, [], 'asking for another employee by id must return nothing');

  const profile = await as<{ employee_id: string }>('read', identity('E102'), 'SELECT employee_id FROM helpdesk.employee WHERE employee_id = $1', ['E103']);
  assert.deepEqual(profile, []);

  const payslip = await as<{ employee_id: string }>('read', identity('E102'), 'SELECT employee_id FROM helpdesk.payslip WHERE employee_id = $1', ['E103']);
  assert.deepEqual(payslip, []);
});

test('an employee cannot see another employee through a view either', async () => {
  const rows = await as<{ employee_id: string }>('read', identity('E102'), 'SELECT employee_id FROM helpdesk.v_my_leave');
  assert.deepEqual(rows.map(row => row.employee_id), ['E102']);
  const tickets = await as<{ employee_id: string }>('read', identity('E102'), 'SELECT employee_id FROM helpdesk.v_my_tickets WHERE employee_id = $1', ['E109']);
  assert.deepEqual(tickets, []);
});

test('a crafted employee id cannot widen the result set', async () => {
  const reader = await client('read');
  // Bound parameters: the payload is data, not SQL.
  for (const payload of ["E103' OR '1'='1", 'E103 OR TRUE', "'; SELECT * FROM helpdesk.payslip; --", 'E1%']) {
    await reader.query('BEGIN');
    try {
      await reader.query(`SELECT set_config('app.employee_id', $1, true), set_config('app.role', 'employee', true)`, [payload]);
      const result = await reader.query('SELECT employee_id FROM helpdesk.leave_balance');
      assert.deepEqual(result.rows, [], `payload ${payload} must not widen the result`);
    } finally {
      await reader.query('ROLLBACK');
    }
  }
  const stillThere = await reader.query('SELECT count(*)::int AS n FROM helpdesk.leave_balance');
  assert.equal(stillThere.rows[0]?.n, 0, 'the table still exists and is still filtered');
});

test('HR administrators see the workforce; IT administrators see tickets, not leave', async () => {
  const hrEmployees = await as<{ employee_id: string }>('read', identity('E105', 'hr_admin'), 'SELECT employee_id FROM helpdesk.employee');
  assert.equal(hrEmployees.length, 10);

  const hrBalances = await as<{ employee_id: string }>('read', identity('E105', 'hr_admin'), 'SELECT employee_id FROM helpdesk.leave_balance');
  assert.equal(hrBalances.length, 10);

  const itTickets = await as<{ employee_id: string }>('read', identity('E104', 'it_admin'), 'SELECT employee_id FROM helpdesk.it_ticket');
  assert.equal(itTickets.length, 2);

  const itBalances = await as<{ employee_id: string }>('read', identity('E104', 'it_admin'), 'SELECT employee_id FROM helpdesk.leave_balance');
  assert.deepEqual(itBalances.map(row => row.employee_id), ['E104'], 'an IT admin sees only their own leave row');
});

test('an auditor sees no employee records and no payroll', async () => {
  const balances = await as<{ employee_id: string }>('read', identity('E107', 'auditor'), 'SELECT employee_id FROM helpdesk.leave_balance WHERE employee_id = $1', ['E102']);
  assert.deepEqual(balances, []);
  const payslips = await as<{ employee_id: string }>('read', identity('E107', 'auditor'), 'SELECT employee_id FROM helpdesk.payslip');
  assert.deepEqual(payslips, []);
  const directory = await as<{ employee_id: string }>('read', identity('E107', 'auditor'), 'SELECT employee_id FROM helpdesk.employee WHERE employee_id <> $1', ['E107']);
  assert.deepEqual(directory, []);
});

test('the write role can write only its own pending requests', async () => {
  const own = await as<{ employee_id: string }>('write', identity('E102'), `
    INSERT INTO helpdesk.leave_request (employee_id, leave_type, start_date, end_date, days)
    VALUES ($1, 'annual', '2027-02-01', '2027-02-02', 2) RETURNING employee_id`, ['E102']);
  assert.deepEqual(own.map(row => row.employee_id), ['E102']);

  await assert.rejects(
    as('write', identity('E102'), `
      INSERT INTO helpdesk.leave_request (employee_id, leave_type, start_date, end_date, days)
      VALUES ($1, 'annual', '2027-03-01', '2027-03-02', 2)`, ['E103']),
    /row-level security|violates/i,
    'a request written for another employee must be refused by the policy',
  );

  const updated = await as<{ employee_id: string }>('write', identity('E102'), `
    UPDATE helpdesk.leave_request SET status = 'cancelled' WHERE employee_id = $1 RETURNING employee_id`, ['E103']);
  assert.deepEqual(updated, [], 'another employee\'s row is invisible to the UPDATE');

  const ownTicket = await as<{ employee_id: string }>('write', identity('E102'), `
    INSERT INTO helpdesk.it_ticket (employee_id, subject, body, category)
    VALUES ($1, 'Cannot reach the VPN', 'The client reports a certificate error since this morning.', 'access') RETURNING employee_id`, ['E102']);
  assert.deepEqual(ownTicket.map(row => row.employee_id), ['E102']);

  await assert.rejects(
    as('write', identity('E102'), `
      INSERT INTO helpdesk.it_ticket (employee_id, subject, body, category)
      VALUES ($1, 'Ticket for someone else', 'Raised on behalf of a colleague without their session.', 'access')`, ['E109']),
    /row-level security|violates/i,
  );
});

test('the read role cannot write at all, and no role can escalate', async () => {
  const reader = await client('read');
  await assert.rejects(reader.query('UPDATE helpdesk.leave_balance SET annual_used = 0'), /read-only transaction/i);
  await assert.rejects(reader.query('DELETE FROM helpdesk.employee'), /read-only transaction|permission denied/i);
  await assert.rejects(reader.query('SET ROLE helpdesk_owner'), /permission denied/i);
  await assert.rejects(reader.query('SET ROLE helpdesk_write'), /permission denied/i);

  const writer = await client('write');
  await assert.rejects(writer.query('SELECT * FROM helpdesk.payslip'), /permission denied/i, 'the write role has no payroll grant');
  await assert.rejects(writer.query('SET ROLE helpdesk_read'), /permission denied/i);
});

test('authentication tables are closed to the data roles', async () => {
  for (const role of ['read', 'write', 'audit'] as const) {
    const connection = await client(role);
    await assert.rejects(connection.query('SELECT * FROM auth.credential'), /permission denied/i, `${role} must not read credentials`);
    await assert.rejects(connection.query('SELECT * FROM auth.session'), /permission denied/i, `${role} must not read sessions`);
    await assert.rejects(connection.query('INSERT INTO auth.audit_log (request_id, event, outcome) VALUES (\'x\', \'tamper\', \'allowed\')'), /permission denied|read-only/i, `${role} must not write audit rows`);
  }
});

test('the audit log is append-only for the application', async () => {
  const auth = await client('auth');
  await auth.query(`INSERT INTO auth.audit_log (request_id, event, outcome, actor_employee_id, detail) VALUES ('test-1', 'unit_test', 'allowed', 'E102', '{"note":"insert"}'::jsonb)`);
  // Stronger than "it reads back nothing": the application role has no SELECT at all.
  await assert.rejects(auth.query('SELECT count(*) FROM auth.audit_log'), /permission denied/i,
    'the application role cannot even read back what it wrote');
  await assert.rejects(auth.query(`UPDATE auth.audit_log SET outcome = 'denied' WHERE request_id = 'test-1'`), /permission denied/i);
  await assert.rejects(auth.query(`DELETE FROM auth.audit_log WHERE request_id = 'test-1'`), /permission denied/i);

  const auditor = await client('audit');
  const seen = await auditor.query('SELECT event, outcome FROM auth.v_audit WHERE request_id = $1', ['test-1']);
  assert.deepEqual(seen.rows, [{ event: 'unit_test', outcome: 'allowed' }]);
  await assert.rejects(auditor.query('SELECT * FROM helpdesk.employee'), /permission denied/i, 'the auditor reads audit rows and nothing else');
});

test('the authentication role cannot read employee rows', async () => {
  const auth = await client('auth');
  await assert.rejects(auth.query('SELECT * FROM helpdesk.employee'), /permission denied/i);
  // It can answer exactly two questions, through narrow functions.
  const credential = await auth.query('SELECT employee_id, role FROM auth.resolve_credential($1)', ['rohan.mehta']);
  assert.deepEqual(credential.rows, [{ employee_id: 'E102', role: 'employee' }]);
});

test('a pooled connection does not carry identity into the next request', async () => {
  const pool = makePool(db.urls.read, 2);
  try {
    // Borrow one connection, set an identity inside a transaction, and hand it back.
    const first = await withIdentity(pool, identity('E102'), async connection => {
      const rows = await connection.query<{ employee_id: string }>('SELECT employee_id FROM helpdesk.leave_balance');
      return rows.rows.map(row => row.employee_id);
    });
    assert.deepEqual(first, ['E102']);

    // The next borrower must see nothing until it sets its own context.
    const borrower = await pool.connect();
    try {
      const context = await identityContext(borrower);
      assert.deepEqual(context, { employeeId: null, role: null }, 'the identity context must be cleared when the transaction ends');
      const rows = await borrower.query('SELECT employee_id FROM helpdesk.leave_balance');
      assert.equal(rows.rowCount, 0, 'a recycled connection must not inherit the previous employee');
    } finally { borrower.release(); }
  } finally { await pool.end(); }
});

test('interleaved concurrent requests never see each other\'s rows', async () => {
  const pool = makePool(db.urls.read, 4);
  try {
    const employees = ['E102', 'E103', 'E104', 'E105', 'E106', 'E107', 'E108', 'E109', 'E110', 'E101'];
    const results = await Promise.all(Array.from({ length: 60 }, async (_value, index) => {
      const employeeId = employees[index % employees.length]!;
      return withIdentity(pool, identity(employeeId), async connection => {
        // A small delay widens the window in which a shared connection would leak.
        await connection.query('SELECT pg_sleep(0.002)');
        const rows = await connection.query<{ employee_id: string }>('SELECT employee_id FROM helpdesk.leave_balance');
        return { employeeId, seen: rows.rows.map(row => row.employee_id) };
      });
    }));
    for (const result of results) {
      assert.deepEqual(result.seen, [result.employeeId], `${result.employeeId} must only ever see its own row`);
    }
  } finally { await pool.end(); }
});

test('an identity that does not exist yields no rows rather than an error', async () => {
  const rows = await as<{ employee_id: string }>('read', identity('E999'), 'SELECT employee_id FROM helpdesk.leave_balance');
  assert.deepEqual(rows, []);
});

test('a failed transaction releases its identity and leaves the connection usable', async () => {
  const pool = makePool(db.urls.read, 1);
  try {
    await assert.rejects(withIdentity(pool, identity('E102'), async connection => {
      await connection.query('SELECT 1');
      throw new Error('deliberate failure');
    }), /deliberate failure/);

    const rows = await withIdentity(pool, identity('E103'), async connection =>
      (await connection.query<{ employee_id: string }>('SELECT employee_id FROM helpdesk.leave_balance')).rows.map(row => row.employee_id));
    assert.deepEqual(rows, ['E103']);
  } finally { await pool.end(); }
});
