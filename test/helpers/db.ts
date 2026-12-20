import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { Client } from 'pg';
import { seedCredentials } from '../../src/seed.js';

// Test database bootstrap.
//
// A real PostgreSQL cluster is started for the test process (embedded binaries, no Docker,
// no network) and the production schema is applied to it unmodified. Nothing in these tests
// is a stand-in for the database: the row-level security, the role grants and the pooled
// connection behaviour under test are the ones that ship.

export type TestDatabase = {
  port: number;
  urls: { owner: string; read: string; write: string; auth: string; audit: string };
  stop(): Promise<void>;
};

const DEV_PASSWORDS = {
  read: 'dev_read_password',
  write: 'dev_write_password',
  auth: 'dev_auth_password',
  audit: 'dev_audit_password',
};

let portCursor = 5600 + Math.floor(Math.random() * 200);

export async function startDatabase(): Promise<TestDatabase> {
  const port = portCursor++;
  const databaseDir = await mkdtemp(join(tmpdir(), 'securedesk-pg-'));
  const cluster = new EmbeddedPostgres({
    databaseDir,
    port,
    user: 'postgres',
    password: 'postgres',
    authMethod: 'password',
    persistent: false,
    autoRehydrateSymlinks: true,
    onLog: () => undefined,
    onError: () => undefined,
  });
  await cluster.initialise();
  await cluster.start();
  await cluster.createDatabase('securedesk');

  const admin = new Client({ host: '127.0.0.1', port, user: 'postgres', password: 'postgres', database: 'securedesk' });
  try {
    // Tests run from the repository root (npm test / npm run test:*), so the shipping
    // schema files are read from there rather than from a copy under dist/. They are applied
    // in the same order as docker-compose's initdb mount, so the test database is built the
    // way a fresh deployment is built.
    const schemaFiles = ['002_securedesk.sql', '003_phase3.sql', '004_phase6.sql', '005_phase8.sql'];
    const schemas = await Promise.all(schemaFiles.map(file => readFile(join(process.cwd(), 'db', file), 'utf8')));
    await admin.connect();
    for (const schema of schemas) await admin.query(schema);
  } catch (error) {
    // A failed bootstrap must not leave a database server behind holding the test process.
    await admin.end().catch(() => undefined);
    await cluster.stop().catch(() => undefined);
    throw error;
  }
  await admin.end().catch(() => undefined);

  const host = `127.0.0.1:${port}/securedesk`;
  const urls = {
    owner: `postgresql://postgres:postgres@${host}`,
    read: `postgresql://helpdesk_read:${DEV_PASSWORDS.read}@${host}`,
    write: `postgresql://helpdesk_write:${DEV_PASSWORDS.write}@${host}`,
    auth: `postgresql://helpdesk_auth:${DEV_PASSWORDS.auth}@${host}`,
    audit: `postgresql://helpdesk_audit_read:${DEV_PASSWORDS.audit}@${host}`,
  };

  await seedCredentials(urls.auth);

  return {
    port,
    urls,
    async stop() {
      await cluster.stop().catch(() => undefined);
    },
  };
}

/** A direct client for assertions that must run outside the application's own code paths. */
export async function directClient(role: keyof TestDatabase['urls'], database: TestDatabase): Promise<Client> {
  const client = new Client({ connectionString: database.urls[role] });
  await client.connect();
  return client;
}
