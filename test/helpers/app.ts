import type { AddressInfo } from 'node:net';
import { loadConfig, type Config } from '../../src/config.js';
import { createApp, type AppDeps } from '../../src/app.js';
import { makePools, type Pools } from '../../src/db/pool.js';
import { connectTools, type McpTools } from '../../src/mcp-client.js';
import type { PolicySearch } from '../../src/search.js';
import type { Section } from '../../src/types.js';
import type { TestDatabase } from './db.js';

// Starts the real HTTP application against the real database and the real MCP tool server.
// Only Qdrant and the embedding model are replaced, with a deterministic policy search, so
// the suite runs in seconds and never depends on a vector store being up. Everything under
// test - sessions, cookies, CSRF, RBAC, row-level security, MCP authorization - is real.

export const SESSION_SECRET = 'test-session-secret-0123456789abcdef0123456789';
export const ASSERTION_SECRET = 'test-assertion-secret-0123456789abcdef01234567';

export const fixtureSections: Section[] = [
  {
    id: 1, slug: 'password-reset', heading: 'Password reset', doc: 'it-access', title: 'Accounts and access',
    body: 'Use the self-service password reset portal and verify with your registered MFA method. If you cannot complete verification, open an IT ticket from the helpdesk portal. IT will never ask for your password or an MFA code.',
  },
  {
    id: 2, slug: 'annual-leave-entitlement', heading: 'Annual leave entitlement', doc: 'hr-leave', title: 'Annual and sick leave',
    body: 'Full-time employees receive **18 working days of paid annual leave** per calendar year. Part-time entitlement is prorated.',
  },
];

export const fakeSearch: PolicySearch = async question => {
  if (/password|mfa|login/i.test(question)) return [fixtureSections[0]!];
  if (/annual leave entitlement|how many days of (annual )?leave do/i.test(question)) return [fixtureSections[1]!];
  return [];
};

export type TestServer = {
  base: string;
  config: Config;
  pools: Pools;
  tools: McpTools;
  close(): Promise<void>;
};

export async function startServer(
  database: TestDatabase,
  options: { search?: PolicySearch; env?: Record<string, string>; deps?: Partial<AppDeps> } = {},
): Promise<TestServer> {
  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: '0',
    HOST: '127.0.0.1',
    DATABASE_READ_URL: database.urls.read,
    DATABASE_WRITE_URL: database.urls.write,
    DATABASE_AUTH_URL: database.urls.auth,
    DATABASE_AUDIT_URL: database.urls.audit,
    SESSION_SECRET,
    MCP_ASSERTION_SECRET: ASSERTION_SECRET,
    COOKIE_SECURE: 'false',
    SESSION_TTL_MINUTES: '60',
    SESSION_IDLE_MINUTES: '30',
    LOGIN_MAX_ATTEMPTS: '5',
    LOGIN_WINDOW_MINUTES: '15',
    API_RATE_LIMIT_PER_MINUTE: '120',
    QDRANT_URL: 'http://127.0.0.1:1',
    ...options.env,
  });
  const pools = makePools(config.database);
  const tools = await connectTools({
    databaseReadUrl: config.database.read,
    databaseWriteUrl: config.database.write,
    assertionSecret: config.mcpAssertionSecret,
  });
  const app = createApp({
    config, pools, search: options.search ?? fakeSearch, sections: fixtureSections, tools,
    actions: { pools, tools, confirmationSecret: config.mcpAssertionSecret },
    ...options.deps,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    config,
    pools,
    tools,
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()));
      await tools.close().catch(() => undefined);
      await Promise.all(Object.values(pools).map(pool => pool.end().catch(() => undefined)));
    },
  };
}

type CookieJar = Map<string, string>;

export type TestClient = {
  cookies: CookieJar;
  request(path: string, init?: RequestInit & { json?: unknown; csrf?: boolean }): Promise<Response>;
  login(username: string, password: string): Promise<Response>;
};

/** A fetch wrapper with a cookie jar and automatic CSRF headers, like a browser would do. */
export function testClient(base: string): TestClient {
  const cookies: CookieJar = new Map();
  const request = async (path: string, init: RequestInit & { json?: unknown; csrf?: boolean } = {}) => {
    const headers = new Headers(init.headers);
    if (cookies.size) headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
    if (init.json !== undefined) headers.set('content-type', 'application/json');
    const csrf = cookies.get('sd_csrf');
    if (init.csrf !== false && csrf && !headers.has('x-csrf-token')) headers.set('x-csrf-token', csrf);
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
      redirect: 'manual',
    });
    for (const raw of response.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const index = pair?.indexOf('=') ?? -1;
      if (!pair || index < 1) continue;
      const name = pair.slice(0, index);
      const value = pair.slice(index + 1);
      if (!value) cookies.delete(name);
      else cookies.set(name, value);
    }
    return response;
  };
  return {
    cookies,
    request,
    login: (username, password) => request('/api/auth/login', { method: 'POST', json: { username, password } }),
  };
}
