import { Client } from 'pg';
import { readFile } from 'node:fs/promises';
const admin = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', password: '', database: 'postgres' });
await admin.connect();
await admin.query('DROP DATABASE IF EXISTS repro1');
await admin.query('CREATE DATABASE repro1');
await admin.end();
const c = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'repro1' });
await c.connect();
await c.query(await readFile('db/002_securedesk.sql', 'utf8'));
await c.end();
const auth = new Client({ host: '127.0.0.1', port: 5433, user: 'helpdesk_auth', password: 'dev_auth_password', database: 'repro1' });
await auth.connect();
try { await auth.query("INSERT INTO auth.audit_log (request_id, event, outcome) VALUES ('x','probe','allowed')"); console.log('INSERT OK'); }
catch (e) { console.log('INSERT FAILED:', e.message); }
await auth.end();
const owner = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'repro1' });
await owner.connect();
const g = await owner.query("SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_schema='auth' AND table_name='audit_log' AND grantee LIKE 'helpdesk%'");
console.log('grants:', g.rows);
const own = await owner.query("SELECT tableowner FROM pg_tables WHERE schemaname='auth' AND tablename='audit_log'");
console.log('owner:', own.rows);
await owner.end();
