import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startDatabase, type TestDatabase } from './helpers/db.js';
import { startServer, testClient, type TestServer } from './helpers/app.js';
import { loadConfig } from '../src/config.js';

// The deployment contract: docker-compose.yml, the Dockerfile and .env.example must describe
// the configuration the application actually needs. Phase 2 moved the app from one
// DATABASE_URL to four role URLs plus two secrets and a seed step, and the compose file kept
// the old single URL for a while - which meant `docker compose up` produced a container that
// could not start. This test is the regression guard, and it also starts the application with
// exactly the compose environment to prove those values work together.

let db: TestDatabase;
let server: TestServer;

const DEV_SESSION_SECRET = 'dev-only-session-secret-0123456789abcdef0123456789';
const DEV_ASSERTION_SECRET = 'dev-only-assertion-secret-0123456789abcdef01234567';

before(async () => {
  db = await startDatabase();
  // The compose environment, with the local database URLs substituted for the postgres
  // service name. Everything else is the value the file ships.
  server = await startServer(db, {
    env: {
      NODE_ENV: 'development',
      PORT: '3000',
      HOST: '0.0.0.0',
      DATABASE_READ_URL: db.urls.read,
      DATABASE_WRITE_URL: db.urls.write,
      DATABASE_AUTH_URL: db.urls.auth,
      DATABASE_AUDIT_URL: db.urls.audit,
      SESSION_SECRET: DEV_SESSION_SECRET,
      MCP_ASSERTION_SECRET: DEV_ASSERTION_SECRET,
      COOKIE_SECURE: 'false',
      SESSION_TTL_MINUTES: '480',
      SESSION_IDLE_MINUTES: '30',
      LOGIN_MAX_ATTEMPTS: '5',
      LOGIN_WINDOW_MINUTES: '15',
      API_RATE_LIMIT_PER_MINUTE: '60',
      QDRANT_URL: 'http://127.0.0.1:1',
      REDIS_URL: 'redis://127.0.0.1:1',
      RETRIEVAL_CACHE_ENABLED: 'true',
      INDEX_WORKER_ENABLED: 'true',
    },
  });
}, { timeout: 120_000 });

after(async () => {
  await server?.close();
  await db?.stop();
});

const REQUIRED_ENV = [
  'NODE_ENV', 'PORT', 'HOST',
  'DATABASE_READ_URL', 'DATABASE_WRITE_URL', 'DATABASE_AUTH_URL', 'DATABASE_AUDIT_URL',
  'SESSION_SECRET', 'MCP_ASSERTION_SECRET',
  'COOKIE_SECURE', 'QDRANT_URL', 'REDIS_URL', 'RETRIEVAL_CACHE_ENABLED', 'INDEX_WORKER_ENABLED',
];

void test('the compose file carries every variable the application requires, and no single DATABASE_URL', async () => {
  const compose = await readFile(join(process.cwd(), 'docker-compose.yml'), 'utf8');
  const appSection = compose.slice(compose.indexOf('  app:'), compose.indexOf('  postgres:'));
  for (const name of REQUIRED_ENV) {
    assert.match(appSection, new RegExp(`^\\s+${name}:`, 'm'), `docker-compose.yml must set ${name} for the app service`);
  }
  assert.doesNotMatch(appSection, /^\s+DATABASE_URL:/m, 'the app no longer reads a single DATABASE_URL');
  // The four role URLs must be distinct connections, not the same one repeated.
  const urls = new Set(['READ', 'WRITE', 'AUTH', 'AUDIT'].map(role => new RegExp(`DATABASE_${role}_URL: (\\S+)`).exec(appSection)?.[1]));
  assert.equal(urls.size, 4);
  assert.ok(!urls.has(undefined));
});

void test('compose applies the schema in order and seeds before the server starts', async () => {
  const compose = await readFile(join(process.cwd(), 'docker-compose.yml'), 'utf8');
  const initdb = [...compose.matchAll(/\.\/db\/(\S+\.sql):\/docker-entrypoint-initdb\.d\/(\S+):ro/g)].map(match => match[2]);
  assert.deepEqual(initdb, ['01-002_securedesk.sql', '02-003_phase3.sql', '03-004_phase6.sql', '04-005_phase8.sql'], 'the schema files are mounted in application order');
  assert.match(compose, /command: \['sh', '-c', 'node dist\/src\/seed\.js && node dist\/src\/server\.js'\]/);

  const dockerfile = await readFile(join(process.cwd(), 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /node dist\/src\/seed\.js && node dist\/src\/server\.js/, 'the image runs the same seed-then-serve command');
});

void test('.env.example documents the same variables and no stale ones', async () => {
  const example = await readFile(join(process.cwd(), '.env.example'), 'utf8');
  for (const name of REQUIRED_ENV) {
    assert.match(example, new RegExp(`^${name}=`, 'm'), `.env.example must document ${name}`);
  }
  assert.doesNotMatch(example, /^DATABASE_URL=/m, '.env.example must not offer the retired single URL');
});

void test('the application starts and serves a session under the compose environment', async () => {
  const client = testClient(server.base);
  const login = await client.login('rohan.mehta', 'SecureDesk#2026');
  assert.equal(login.status, 200, 'the seed step created the demo credentials the compose command relies on');

  const me = await client.request('/api/me/leave');
  assert.equal(me.status, 200);
  const body = await me.json() as { balance: { annualDaysLeft: number } };
  assert.equal(body.balance.annualDaysLeft, 7);

  const prepared = await client.request('/api/actions', {
    method: 'POST', json: { tool: 'create_it_ticket', args: { subject: 'Compose check', body: 'Prepared under the compose environment.', category: 'other' } },
  });
  assert.equal(prepared.status, 201, 'the write path works with the four role URLs from compose');
});

void test('a documented development secret is reported, and a real one is not', () => {
  const base = {
    NODE_ENV: 'production',
    DATABASE_READ_URL: db.urls.read, DATABASE_WRITE_URL: db.urls.write,
    DATABASE_AUTH_URL: db.urls.auth, DATABASE_AUDIT_URL: db.urls.audit,
  };
  const warned = loadConfig({ ...base, SESSION_SECRET: DEV_SESSION_SECRET, MCP_ASSERTION_SECRET: DEV_ASSERTION_SECRET });
  assert.equal(warned.warnings.length, 2);
  assert.match(warned.warnings[0] ?? '', /development default/);

  const real = loadConfig({ ...base, SESSION_SECRET: 'p'.repeat(48), MCP_ASSERTION_SECRET: 'q'.repeat(48) });
  assert.deepEqual(real.warnings, []);
  assert.deepEqual(real.ephemeralSecrets, []);
});

void test('production refuses to start without the secrets', () => {
  assert.throws(() => loadConfig({
    NODE_ENV: 'production',
    DATABASE_READ_URL: db.urls.read, DATABASE_WRITE_URL: db.urls.write,
    DATABASE_AUTH_URL: db.urls.auth, DATABASE_AUDIT_URL: db.urls.audit,
  }), /SESSION_SECRET is required/);
});
